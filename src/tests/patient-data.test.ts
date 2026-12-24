import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import Fastify from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "@fastify/type-provider-zod";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import type { StaffRecord } from "../domain.ts";
import { csvCell } from "../lib/csv.ts";
import { AppError } from "../lib/errors.ts";
import { readImportAge, readImportDate, readImportGender, readImportPhone, readImportRow } from "../lib/patient-import.ts";
import { permissionsForRoute } from "../lib/permissions.ts";
import { clearRateLimits } from "../lib/rate-limit.ts";
import { savePrescription } from "../repositories/appointment.repository.ts";
import { findClinicBySlug } from "../repositories/clinic.repository.ts";
import { findPatientsByPhone, setMessagingOptOut, hasMessagingOptOut } from "../repositories/patient.repository.ts";
import { registerPatientDataRoutes } from "../routes/clinic/patient-data.route.ts";
import { createPatientDataService } from "../services/clinic/patient-data.service.ts";

const data = createPatientDataService();
const staff = (role: StaffRecord["role"], clinicId: string) =>
  ({ id: `s-${role}`, clinicId, role, name: role, email: `${role}@x.test`, passwordHash: "", tokenVersion: 0, passwordSet: true, doctorId: null, deletedAt: null }) as StaffRecord;
const read = async (lines: AsyncIterable<string>) => {
  let out = "";
  for await (const line of lines) out += line;
  return out;
};
const save = { dryRun: false, consent: true, includeSimilar: false };

describe("reading an old patient list", () => {
  test("mobiles as people type them and as Excel stores them", () => {
    for (const value of ["9825011122", "98250 11122", "+91 98250-11122", "09825011122", "919825011122", "9.825011122E9", "9825011122.0", "079-26581234 / 98250 11122", "'9825011122"])
      assert.equal(readImportPhone(value), "+919825011122", value);
    for (const value of ["", "12345", "2658123456", "+91982501112", "079-26581234", undefined]) assert.equal(readImportPhone(value), null, String(value));
  });

  test("dates are day first, two-digit years are never in the future, Excel day numbers work", () => {
    const today = "2026-12-24";
    for (const value of ["05/03/1990", "5-3-90", "1990-03-05", "5 Mar 1990", "05.03.1990", "32937", "1990-03-05 00:00:00"]) assert.equal(readImportDate(value, today), "1990-03-05", value);
    assert.equal(readImportDate("1/2/26", today), "2026-02-01");
    assert.equal(readImportDate("1/2/27", today), "1927-02-01");
    for (const value of ["31/02/1990", "13/13/2000", "hello", "01/01/2030", ""]) assert.equal(readImportDate(value, today), null, value);
  });

  test("ages, genders and empty words", () => {
    assert.deepEqual(["45", "45 yrs", "45/M", "8 months", "18 months", "10 days", "abc", "400"].map(readImportAge), [45, 45, 45, 0, 1, 0, null, null]);
    assert.deepEqual(["M", "female", "महिला", "Mr.", "?"].map(readImportGender), ["male", "female", "female", "male", null]);
    const row = readImportRow({ name: "Asha", lastName: "Patel", phone: "9825011122", allergies: "nil", conditions: "BP, sugar, bp", bloodGroup: "b +ve", address: "NA" });
    assert.ok("patient" in row);
    assert.equal(row.patient.name, "Asha Patel");
    assert.deepEqual(row.patient.allergies, []);
    assert.deepEqual(row.patient.conditions, ["BP", "Sugar"]);
    assert.equal(row.patient.bloodGroup, "B+");
    assert.equal(row.patient.address, null);
  });

  test("a cell can never run as a formula, and mobiles stay clean", () => {
    assert.equal(csvCell("=HYPERLINK(1)"), "'=HYPERLINK(1)");
    assert.equal(csvCell("+15551234567"), "+15551234567");
    assert.equal(csvCell('Flat 3, "A"'), '"Flat 3, ""A"""');
  });
});

describe("patient import and export", () => {
  let clinicId = "";
  let otherClinicId = "";
  let known = { id: "", name: "", phoneE164: "" };
  const count = () => collection("patients").countDocuments({ clinicId, deletedAt: null } as never);

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    otherClinicId = "other-clinic";
    const visit = (await collection<{ _id: string; patientId: string }>("appointments").findOne({ clinicId } as never))!;
    await collection("appointments").updateOne({ _id: visit._id } as never, { $set: { status: "done", visitDate: "2026-11-20", clinicalNotes: "=cmd" } } as never);
    await savePrescription(visit._id, { complaints: "Fever", diagnosis: "Viral fever", medicines: [{ medicineName: "Tab. Paracetamol 650mg", dosage: "1 Tab", duration: "3 Days", instruction: "TDS" }] });
    const patient = (await collection<{ _id: string; name: string; phoneE164: string }>("patients").findOne({ _id: visit.patientId } as never))!;
    known = { id: patient._id, name: patient.name, phoneE164: patient.phoneE164 };
    await collection("patients").insertOne({ _id: "elsewhere", clinicId: otherClinicId, name: "Other Clinic Person", nameKey: "other clinic person", phoneE164: "+919800012345", age: 30, language: "en", consentAt: "2026-01-01T00:00:00.000Z", consentVersion: "x", guardianName: null, deletedAt: null, createdAt: "2026-01-01T00:00:00.000Z" } as never);
  });
  after(async () => closeDatabase());

  test("a check saves nothing and says what would happen to each row", async () => {
    const before = await count();
    const { results } = await data.importRows(staff("receptionist", clinicId), {
      dryRun: true,
      consent: false,
      includeSimilar: false,
      rows: [
        { name: "Mahesh Patel", phone: "9825011122", age: "45" },
        { name: "MAHESH  PATEL", phone: "98250 11122" },
        { name: known.name.toUpperCase(), phone: known.phoneE164 },
        { name: `${known.name} Extra`, phone: known.phoneE164 },
        { name: "No Phone", phone: "" },
        { name: "Riya", phone: "9824012345", age: "9" },
      ],
    });
    assert.deepEqual(results.map((row) => row.status), ["new", "existing", "existing", "similar", "problem", "new"]);
    assert.equal(results[4]!.reason, "No mobile number");
    assert.equal(results[5]!.guardianMissing, true);
    assert.equal(await count(), before);
  });

  test("saving adds the new ones with details, touches nobody on file and messages nobody", async () => {
    const before = await count();
    const messages = await collection("messages").countDocuments({ clinicId } as never);
    const old = await collection("patients").findOne({ _id: known.id } as never);
    const rows = [
      { name: "Mahesh Patel", phone: "9825011122", birthDate: "05/03/1980", allergies: "Penicillin", address: "12, Ring Road #4", lastVisit: "02/03/2024", note: "Knee pain" },
      { name: "Sita Patel", phone: "9825011122", gender: "F" },
      { name: known.name, phone: known.phoneE164, address: "Changed" },
    ];
    await assert.rejects(data.importRows(staff("owner", clinicId), { ...save, consent: false, rows }), /agreed/);
    const { results } = await data.importRows(staff("owner", clinicId), { ...save, rows });
    assert.deepEqual(results.map((row) => row.status), ["added", "added", "existing"]);
    assert.equal(await count(), before + 2);
    assert.deepEqual(await collection("patients").findOne({ _id: known.id } as never), old);
    assert.equal(await collection("messages").countDocuments({ clinicId } as never), messages);
    const mahesh = (await findPatientsByPhone(clinicId, "+919825011122")).find((row) => row.name === "Mahesh Patel")!;
    assert.equal(mahesh.birthDate, "1980-03-05");
    assert.deepEqual(mahesh.medical.allergies, ["Penicillin"]);
    assert.equal(mahesh.medical.note, "Last visit before ClinicTurn: 02/03/2024. Knee pain");
    assert.equal(await collection("consent_log").countDocuments({ clinicId, patientId: mahesh.id, event: "given" } as never), 1);

    const again = await data.importRows(staff("owner", clinicId), { ...save, rows });
    assert.ok(again.results.every((row) => row.status === "existing"), "the same file twice adds nothing");
    assert.equal(await count(), before + 2);
  });

  test("two imports of one file at the same moment do not make doubles or fail", async () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({ name: `Person ${String.fromCharCode(65 + (i % 26))}${i}`, phone: `97000000${String(i).padStart(2, "0")}` }));
    const before = await count();
    await Promise.all([data.importRows(staff("owner", clinicId), { ...save, rows }), data.importRows(staff("owner", clinicId), { ...save, rows })]);
    assert.equal(await count(), before + 50);
  });

  test("a number that said STOP stays stopped after an import", async () => {
    await setMessagingOptOut(clinicId, "+919825011122", true);
    await data.importRows(staff("owner", clinicId), { ...save, rows: [{ name: "Gopal Patel", phone: "9825011122" }] });
    assert.equal(await hasMessagingOptOut(clinicId, "+919825011122"), true);
  });

  test("everyone as CSV: full mobiles, only this clinic, and it can be imported again", async () => {
    const csv = await read((await data.patientsCsv(staff("owner", clinicId))).lines);
    const lines = csv.trim().split("\r\n");
    assert.equal(lines.length, (await count()) + 1);
    assert.match(csv, /Mahesh Patel,9825011122,,\d+,1980-03-05,,"12, Ring Road #4"/);
    assert.ok(!csv.includes("Other Clinic Person"));
  });

  test("everyone's visits as CSV leaves out deleted patients", async () => {
    const csv = await read((await data.historyCsv(staff("owner", clinicId))).lines);
    assert.match(csv, /2026-11-20/);
    assert.match(csv, /Viral fever/);
    assert.match(csv, /Paracetamol 650mg 1 Tab TDS 3 Days/);
    assert.match(csv, /'=cmd/);
    await collection("patients").updateOne({ _id: known.id } as never, { $set: { deletedAt: "2026-12-01" } } as never);
    assert.ok(!(await read((await data.historyCsv(staff("owner", clinicId))).lines)).includes("Viral fever"));
    await collection("patients").updateOne({ _id: known.id } as never, { $set: { deletedAt: null } } as never);
  });

  test("one patient's history is a PDF, also in Hindi and with no visits", async () => {
    const { pdf, filename } = await data.historyPdf(staff("owner", clinicId), known.id);
    assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
    assert.match(filename, /-history-\d{4}-\d{2}-\d{2}\.pdf$/);
    await data.importRows(staff("owner", clinicId), { ...save, rows: [{ name: "रमेश पटेल", phone: "9825011133", note: "पुराना मरीज" }] });
    const hindi = (await findPatientsByPhone(clinicId, "+919825011133"))[0]!;
    assert.ok((await data.historyPdf(staff("owner", clinicId), hindi.id)).pdf.length > 1000);
    assert.equal(await collection("audits").countDocuments({ clinicId, action: "export_patient", entityId: known.id } as never), 1);
  });

  test("only the owner downloads; doctors do not import; other clinics' patients stay closed", async () => {
    for (const role of ["receptionist", "doctor"] as const) {
      await assert.rejects(data.patientsCsv(staff(role, clinicId)), /owner/);
      await assert.rejects(data.historyCsv(staff(role, clinicId)), /owner/);
      await assert.rejects(data.historyPdf(staff(role, clinicId), known.id), /owner/);
    }
    await assert.rejects(data.importRows(staff("doctor", clinicId), { ...save, rows: [{ name: "X Y", phone: "9825011199" }] }), /owner or reception/);
    await assert.rejects(data.historyPdf(staff("owner", clinicId), "elsewhere"), /not found/);
    for (const url of ["/patients/export/list.csv", "/patients/export/history.csv", "/patients/import/file", "/patients/:patientId/history.pdf"]) assert.deepEqual(permissionsForRoute(url), ["patients"], url);
  });

  test("the routes stream the files and refuse a list that is too long", async () => {
    clearRateLimits();
    let role: StaffRecord["role"] = "owner";
    const app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.setErrorHandler((error, _request, reply) => reply.status(error instanceof AppError ? error.statusCode : ((error as { statusCode?: number }).statusCode ?? 500)).send({ error: (error as Error).message }));
    registerPatientDataRoutes(app, data, async () => staff(role, clinicId));
    await app.ready();
    const list = await app.inject({ method: "GET", url: "/patients/export/list.csv" });
    assert.equal(list.statusCode, 200);
    assert.match(String(list.headers["content-disposition"]), /city-clinic-patients-/);
    assert.equal(list.body.charCodeAt(0), 0xfeff);
    assert.equal((await app.inject({ method: "GET", url: "/patients/export/history.csv" })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: `/patients/${known.id}/history.pdf` })).headers["content-type"], "application/pdf");
    const tooMany = await app.inject({ method: "POST", url: "/patients/import/file", payload: { dryRun: true, rows: Array.from({ length: 201 }, () => ({ name: "A B", phone: "9825011122" })) } });
    assert.equal(tooMany.statusCode, 400);
    role = "receptionist";
    assert.equal((await app.inject({ method: "GET", url: "/patients/export/list.csv" })).statusCode, 403);
    await app.close();
  });
});
