import Anthropic from "@anthropic-ai/sdk";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import type { StaffRecord } from "../domain.ts";
import { aiProviderIssue, aiStatus, creditsForCost, markAiConfiguredForTests, pdfPageCount, recordAiUsage, refreshAiSpend } from "../lib/ai/access.ts";
import { AI_REPORT_MODEL, AI_TEXT_MODEL, AI_VISION_MODEL, aiCostUsd, setTestModel } from "../lib/ai/claude.ts";
import { findClinicById, findClinicBySlug, updateClinic } from "../repositories/clinic.repository.ts";
import { createAiAddonService } from "../services/clinic/ai-addon.service.ts";
import { createLabReportService } from "../services/clinic/lab-report.service.ts";
import { classifyPatientMessage } from "../services/whatsapp/ai-front-desk.ts";

const staff = (role: StaffRecord["role"], clinicId: string | null) =>
  ({ id: `s-${role}`, clinicId, role, name: role, email: `${role}@x.test`, passwordHash: "", tokenVersion: 0, passwordSet: true, doctorId: null, deletedAt: null }) as StaffRecord;
const future = () => new Date(Date.now() + 30 * 86_400_000).toISOString();
const apiError = (status: number, message: string) => new Anthropic.APIError(status, { type: "error", error: { type: "x", message } }, message, new Headers());

describe("AI guard rails: Anthropic account, budget, credits, pricing", () => {
  let clinicId = "";
  let n = 0;
  const phone = () => `+9198110${String(n++).padStart(5, "0")}`;

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
  });
  after(async () => {
    setTestModel(null);
    markAiConfiguredForTests(false);
    delete process.env.AI_MONTHLY_BUDGET_USD;
    await closeDatabase();
  });

  test("defaults: Haiku for everything by default; prices never undercharge", () => {
    assert.equal(AI_TEXT_MODEL(), "claude-haiku-5-5");
    assert.equal(AI_VISION_MODEL(), "claude-haiku-5-5");
    assert.equal(AI_REPORT_MODEL(), "claude-haiku-5-5");
    assert.equal(aiCostUsd("claude-haiku-5-5", 1_000_000, 0), 0.1);
    assert.equal(aiCostUsd("claude-sonnet-5-5", 0, 1_000_000), 10);
    assert.equal(aiCostUsd("some-new-model", 1_000_000, 0), 10, "unknown models are priced high");
    // US$0.05 of Anthropic cost at ₹90 and 2x markup is ₹9, so 36 credits of ₹0.25.
    assert.equal(creditsForCost(0.05), 36);
  });

  test("an Anthropic billing failure pauses AI for every clinic and takes no credits", async () => {
    markAiConfiguredForTests(true);
    await updateClinic(clinicId, { ai: { enabled: true, activeUntil: future(), credits: 50 } });
    const clinic = (await findClinicById(clinicId))!;
    setTestModel(async () => {
      throw apiError(400, "Your credit balance is too low to access the Anthropic API.");
    });
    assert.equal(await classifyPatientMessage(clinic, phone(), "kal appointment chahiye"), null, "falls back to the normal menu");
    assert.equal((await findClinicById(clinicId))!.ai.credits, 50, "the failed call's credit came back");
    assert.match(aiProviderIssue() ?? "", /out of credit/);
    assert.equal(aiStatus(clinic.ai).reason, "unavailable");

    let reached = 0;
    setTestModel(async () => {
      reached += 1;
      return { intent: "booking" };
    });
    assert.equal(await classifyPatientMessage(clinic, phone(), "kal appointment chahiye"), null);
    assert.equal(reached, 0, "while paused, Claude is not called at all");
    const view = await createAiAddonService().get(staff("owner", clinicId));
    assert.equal(view.serverReady, false);
    assert.equal(view.reason, "unavailable");
    await assert.rejects(createAiAddonService().serverStatus(staff("owner", clinicId)), /ClinicTurn admins/);
    assert.match((await createAiAddonService().serverStatus(staff("superadmin", null))).issue ?? "", /out of credit/);
  });

  test("a rejected key pauses too; a one-off error does not", async () => {
    markAiConfiguredForTests(true);
    const clinic = (await findClinicById(clinicId))!;
    setTestModel(async () => {
      throw new Error("bad json");
    });
    await classifyPatientMessage(clinic, phone(), "fees kitni hai");
    assert.equal(aiProviderIssue(), null);
    setTestModel(async () => {
      throw apiError(401, "invalid x-api-key");
    });
    await classifyPatientMessage(clinic, phone(), "fees kitni hai");
    assert.match(aiProviderIssue() ?? "", /API key/);
  });

  test("the monthly budget stops AI once reached", async () => {
    markAiConfiguredForTests(true);
    process.env.AI_MONTHLY_BUDGET_USD = "1";
    await recordAiUsage({ clinicId, feature: "frontDesk", outcome: "booking", costUsd: 0.4 });
    await refreshAiSpend(true);
    assert.equal(aiProviderIssue(), null);
    await recordAiUsage({ clinicId, feature: "frontDesk", outcome: "booking", costUsd: 0.7 });
    assert.match(aiProviderIssue() ?? "", /budget/);
    delete process.env.AI_MONTHLY_BUDGET_USD;
    assert.equal(aiProviderIssue(), null);
  });

  test("an expensive call takes extra credits, never below zero", async () => {
    await updateClinic(clinicId, { ai: { enabled: true, activeUntil: future(), credits: 30 } });
    // 0.05 USD needs 36 credits; 8 were taken up front, so 28 more.
    await recordAiUsage({ clinicId, feature: "reportRead", outcome: "read", costUsd: 0.05 });
    assert.equal((await findClinicById(clinicId))!.ai.credits, 2);
    await recordAiUsage({ clinicId, feature: "reportRead", outcome: "read", costUsd: 1 });
    assert.equal((await findClinicById(clinicId))!.ai.credits, 0);
    const clinic = (await findClinicById(clinicId))!;
    assert.equal(aiStatus(clinic.ai).reason, "no_credits", "at zero every feature is off");
    const last = await collection<{ credits: number; costUsd: number }>("ai_usage").find({ clinicId } as never).sort({ at: -1 }).limit(1).toArray();
    assert.equal(last[0]!.costUsd, 1);
  });

  test("credits running out stops each feature; long PDFs are not read", async () => {
    markAiConfiguredForTests(true);
    let reached = 0;
    setTestModel(async () => {
      reached += 1;
      return { intent: "book", reportDate: "", labName: "", results: [] };
    });
    await updateClinic(clinicId, { ai: { enabled: true, activeUntil: future(), credits: 1 } });
    assert.equal(await classifyPatientMessage((await findClinicById(clinicId))!, phone(), "appointment chahiye"), "book");
    assert.equal((await findClinicById(clinicId))!.ai.credits, 0);
    assert.equal(await classifyPatientMessage((await findClinicById(clinicId))!, phone(), "appointment chahiye"), null, "the next message gets the menu");
    assert.equal(reached, 1);

    const patientId = (await collection<{ _id: string }>("patients").findOne({ clinicId, deletedAt: null } as never))!._id;
    const labs = createLabReportService();
    const pdf = (pages: number) => Buffer.from(`%PDF-1.4 ${"<< /Type /Page >> ".repeat(pages)}<< /Type /Pages >>`).toString("base64");
    assert.equal(pdfPageCount(Buffer.from(pdf(3), "base64")), 3);
    const kept = await labs.upload(staff("receptionist", clinicId), patientId, { fileName: "a.pdf", mimeType: "application/pdf", dataBase64: pdf(2) });
    assert.equal(kept.status, "stored", "no credits: kept as a file");
    await updateClinic(clinicId, { ai: { enabled: true, activeUntil: future(), credits: 40 } });
    const long = await labs.upload(staff("receptionist", clinicId), patientId, { fileName: "b.pdf", mimeType: "application/pdf", dataBase64: pdf(30) });
    assert.equal(long.status, "stored");
    assert.equal((await findClinicById(clinicId))!.ai.credits, 40, "a 30-page PDF takes nothing");
    await assert.rejects(labs.readAgain(staff("doctor", clinicId), patientId, long.id), /up to 12 pages/);
  });
});
