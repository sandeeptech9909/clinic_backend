import { randomUUID } from "node:crypto";
import { z } from "zod/v4";
import { collection, mongoOptions, transaction } from "../../db/database.ts";
import type { StaffRecord } from "../../domain.ts";
import { AppError } from "../../lib/errors.ts";
import { teethText } from "./teeth.ts";
import { getClinicTimeParts, getClinicToday, isValidIsoDate } from "../../lib/dates.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";
import { listClinicStaff } from "../../repositories/staff.repository.ts";
import {
  findDentalCase,
  findDentalClient,
  findDentalInvoice,
  insertDentalInvoice,
  nextDentalNumber,
  listDentalCases,
  listDentalClients,
  listDentalInvoices,
  updateDentalCase,
  updateDentalInvoice,
  dentalItemId,
  type DentalInvoicePayment,
} from "../../repositories/dental-lab.repository.ts";

const roles = ["manager", "reception", "technician", "delivery", "accounts"] as const;
type Role = (typeof roles)[number] | "owner";
const stages = [
  "pickup",
  "intake",
  "verified",
  "design",
  "production",
  "trial_ready",
  "trial_out",
  "trial_return",
  "correction",
  "finish",
  "qc",
  "ready",
] as const;
type Stage = (typeof stages)[number];
export type Work = {
  stage: Stage;
  technician?: string;
  driver?: string;
  paused?: boolean;
  reason?: string;
  source?: string;
  materials?: string;
  time?: string;
  instructions?: string;
  retry?: string;
  cost?: number;
  started?: string;
  approved?: string;
  trial?: string;
  claim?: string;
  approvedBy?: string;
};
const next: Record<Stage, Stage[]> = {
  pickup: ["intake"],
  intake: ["verified"],
  verified: ["design", "production", "finish"],
  design: ["production", "trial_ready", "finish"],
  production: ["trial_ready", "finish"],
  trial_ready: ["trial_out"],
  trial_out: ["trial_return"],
  trial_return: ["correction", "finish"],
  correction: ["design", "production", "trial_ready", "finish"],
  finish: ["qc"],
  qc: ["ready", "correction"],
  ready: ["correction"],
};
const signed = z.string().trim().max(300);
export const commandBody = z.object({
  id: z.string().min(1).max(100),
  action: z.enum([
    "assign",
    "configure",
    "reprice",
    "stage",
    "pause",
    "resume",
    "failed",
    "claim",
    "advance",
    "apply",
    "limit",
    "opening",
    "refund",
    "reversal",
    "credit",
    "withdraw",
  ]),
  role: z.enum(roles).optional(),
  stage: z.enum(stages).optional(),
  note: signed.optional(),
  date: z.string().max(10).optional(),
  time: z
    .string()
    .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$|^$/)
    .optional(),
  technician: signed.optional(),
  driver: signed.optional(),
  materials: signed.optional(),
  source: z.enum(["Impression", "Scan", "Both"]).optional(),
  instructions: signed.optional(),
  amount: z.number().min(0).max(10000000).optional(),
  receipt: signed.optional(),
  key: z.string().uuid().optional(),
  version: signed.optional(),
});
export type Command = z.infer<typeof commandBody>;
const permissions = () => collection<{ _id: string; labId: string; role: Role }>("dental_staff_roles");
const money = (v: number) => Math.round(v * 100) / 100;
const ledger = () =>
  collection<{
    _id: string;
    labId: string;
    clientId: string;
    amount: number;
    kind: string;
    note: string;
    by: string;
    date: string;
    invoice?: string;
  }>("dental_ledger");
// Advances count as cash on receipt. Applying them to an invoice only changes the balance.
export async function deposits(labId: string, clientId?: string) {
  const rows = await ledger()
    .find({ labId, ...(clientId ? { clientId } : {}), kind: { $in: ["advance", "withdraw"] } }, mongoOptions())
    .toArray();
  return rows.map((e) => ({ clientId: e.clientId, date: e.date, delta: e.kind === "advance" ? e.amount : -e.amount }));
}
const accounts = () =>
  collection<{ _id: string; labId: string; limit?: number; advance?: number; version: number }>("dental_credit");
const accountKey = (lab: string, client: string) => lab + "/" + client;
export async function roleOf(person: StaffRecord): Promise<Role> {
  if (person.role === "owner") return "owner";
  return (await permissions().findOne({ _id: person.id, labId: person.clinicId! }, mongoOptions()))?.role ?? "reception";
}
const denied = (): never => {
  throw new AppError(403, "This action is not part of your lab role.");
};
const reject = (message: string): never => {
  throw new AppError(409, message);
};
export async function access(person: StaffRecord, path: string, method: string) {
  const role = await roleOf(person);
  if (role === "owner") return person;
  if (role === "technician" && method === "GET" && path === "/cases/:caseId/files/:fileId") return person;
  if (role === "delivery" || role === "technician") return denied();
  if (role === "accounts") {
    if (
      /^\/(invoices|revenue|dues|reports)(\/|$)/.test(path) ||
      (method === "GET" && /^\/(clients|cases|rates|profile)(\/|$)/.test(path))
    )
      return person;
    return denied();
  }

  if (role === "reception" && /\/(dispatches|deliveries|remake)(\/|$)/.test(path) && method !== "GET") return denied();
  return person;
}

async function team(labId: string) {
  const rows = await listClinicStaff(labId);
  const assigned = new Map((await permissions().find({ labId }, mongoOptions()).toArray()).map((r) => [r._id, r.role]));
  return rows
    .filter((r) => r.role === "owner" || r.role === "receptionist")
    .map((r) => ({ id: r.id, name: r.name, role: r.role === "owner" ? "owner" : (assigned.get(r.id) ?? "reception") }));
}

export async function operations(staff: StaffRecord, code: string, zone: string) {
  const labId = staff.clinicId!,
    role = await roleOf(staff),
    finance = ["owner", "accounts"].includes(role);
  const today = getClinicToday(zone);
  const people = await team(labId);
  const clients = await listDentalClients(labId);
  const byId = new Map(clients.map((c) => [c.id, c]));
  const jobs =
    role === "accounts"
      ? []
      : (await listDentalCases({ labId }))
          .filter(
            (row) =>
              row.status !== "cancelled" &&
              (role === "technician"
                ? row.work?.technician === staff.id
                : role === "delivery"
                  ? row.work?.driver === staff.id
                  : true),
          )
          .map((row) => {
            const w = row.work;
            const stage = w?.stage ?? "intake",
              clinic = byId.get(row.clientId);
            const canManage = ["owner", "manager"].includes(role);
            const transitions = next[stage].filter(
              (to) =>
                canManage ||
                (role === "technician" && !["verified", "ready", "trial_out", "trial_return"].includes(to)) ||
                (role === "delivery" && ["intake", "trial_out", "trial_return"].includes(to)) ||
                (role === "reception" && ["intake", "verified", "trial_out", "trial_return"].includes(to)),
            );
            return {
              files:
                role === "delivery"
                  ? []
                  : row.files.filter((f) => role !== "technician" || !/^signature-|^delivery-/.test(f.fileName)),
              id: row.id,
              version: row.updatedAt,
              canReprice: role === "owner" && !row.invoiceId && !!row.rateId && (!row.remakeOf || row.remakeOf.chargeable),
              rate: role === "owner" ? row.agreedRate : null,
              order: dentalItemId(code, row),
              patient: role === "delivery" ? "" : row.patientName,
              clinic: clinic?.name ?? "-",
              address: clinic?.address,
              phone: clinic?.phone,
              work: row.workName,
              details:
                role === "delivery" ? "" : [row.teeth.length ? `Teeth ${teethText(row.teeth)}` : "", row.shade, row.material, row.notes].filter(Boolean).join(" · "),
              due: row.dueDate,
              urgent: row.urgent,
              status: row.status,
              stage,
              workflow: role === "delivery" ? { driver: w?.driver, retry: w?.retry, time: w?.time, reason: w?.reason } : w,
              transitions,
              remake: row.remakeOf?.reason,
              fault: row.remakeOf?.fault,
              original: row.remakeOf?.orderLabel,
              delivered: row.deliveredAt,
              trips: row.trips ?? [],
              history: row.timeline
                .filter(
                  (t) =>
                    (role !== "delivery" || ["dispatched", "delivered"].includes(t.status)) &&
                    (role === "owner" || !t.note?.startsWith("Agreed rate")),
                )
                .slice(-8)
                .map((t) => ({ by: t.byName, note: t.note, at: t.at, status: t.status })),
            };
          });
  const invoices = finance
    ? (await listDentalInvoices({ labId })).filter((i) => i.status !== "cancelled" && i.status !== "draft")
    : [];
  const balances = finance ? await accounts().find({ labId }).toArray() : [];
  const customers = finance
    ? clients.map((c) => {
        const acc = balances.find((a) => a._id === accountKey(labId, c.id));
        return {
          id: c.id,
          name: c.name,
          limit: acc?.limit ?? 0,
          advance: acc?.advance ?? 0,
          due: money(invoices.filter((i) => i.clientId === c.id).reduce((a, i) => a + i.balance, 0)),
        };
      })
    : [];
  return {
    role,
    today,
    minutes: getClinicTimeParts(zone).minutes,
    jobs,
    customers,
    people: ["manager", "owner", "reception"].includes(role) ? people : [],
    entries: finance ? await ledger().find({ labId }).sort({ date: -1 }).limit(100).toArray() : [],
    bills: invoices.map((i) => ({
      id: i.id,
      no: i.invoiceNo,
      clientId: i.clientId,
      due: i.dueDate,
      balance: i.balance,
      paid: i.paid,
      channel: i.channel,
      receipts: i.payments,
    })),
  };
}

export async function command(staff: StaffRecord, input: Command, zone: string) {
  const labId = staff.clinicId!,
    role = await roleOf(staff),
    manager = role === "manager" || role === "owner";
  const { id, action, note = "", stage } = input;
  if (action === "assign") {
    if (role !== "owner" || !input.role) return denied();
    if (!(await team(labId)).some((p) => p.id === id && p.role !== "owner")) return denied();
    await permissions().updateOne({ _id: id, labId }, { $set: { role: input.role } }, { upsert: true });
    await writeAudit({
      clinicId: labId,
      actor: staff.id,
      action: "dental.role",
      entity: "staff",
      entityId: id,
      detail: input.role,
    });
    return { ok: true };
  }
  if (["opening", "advance", "limit", "withdraw", "apply", "credit", "reversal", "refund"].includes(action)) {
    if (role !== "accounts" && role !== "owner") return denied();
    await changeBooks(staff, input, zone);
    return { ok: true };
  }
  const members = await team(labId);
  await transaction(async () => {
    const row = await findDentalCase(id);
    if (!row || row.labId !== labId || role === "accounts") return denied();
    if (row.updatedAt !== input.version) return reject("Order changed. Refresh before saving.");
    const work: Work = { stage: "intake", ...row.work };
    const tech = role === "technician" && work.technician === staff.id,
      driver = role === "delivery" && work.driver === staff.id;
    const office = role === "reception" || manager;
    if (!tech && !driver && !office) return denied();
    const now = new Date().toISOString();
    let status = row.status;
    if (["cancelled", "delivered"].includes(status)) return reject("Closed item. Open a linked remake for further work.");
    if (action === "reprice") {
      if (role !== "owner" || row.invoiceId || !row.rateId || (row.remakeOf && !row.remakeOf.chargeable)) return denied();
      if (!note || input.amount === undefined) return reject("Enter a new unit price and the reason.");
      await updateDentalCase(
        row.id,
        { agreedRate: money(input.amount) },
        {
          timeline: {
            status,
            by: staff.id,
            byName: staff.name,
            at: now,
            note: "Agreed rate " + (row.agreedRate ?? "list") + " → " + money(input.amount) + " · " + note,
          },
        },
      );
      return;
    }
    if (action === "configure") {
      if (!office) return denied();
      if (input.date && !isValidIsoDate(input.date)) return reject("Enter a valid delivery date.");
      if (input.time && !(input.date ?? row.dueDate)) return reject("Set a date for this delivery time.");
      for (const [key, type] of [
        ["driver", "delivery"],
        ["technician", "technician"],
      ] as const) {
        const member = input[key];
        if (member && !members.some((p) => p.id === member && ["owner", "manager", type].includes(p.role)))
          return reject("Select a member of this lab.");
        if (member !== undefined) work[key] = member;
      }
      if (input.stage === "pickup" && work.stage === "intake" && status !== "dispatched") work.stage = "pickup";
      const changed = (["source", "materials", "instructions"] as const).some(
        (field) => input[field] !== undefined && input[field] !== (work[field] ?? ""),
      );
      if (changed && status === "dispatched") return reject("Recall the work before changing production details.");
      if (changed && work.stage === "ready") {
        work.stage = "qc";
        work.approved = "";
      }
      if (input.source !== undefined) work.source = input.source;
      if (input.materials !== undefined) work.materials = input.materials;
      if (input.instructions !== undefined) work.instructions = input.instructions;
      if (input.time !== undefined) work.time = input.time;
    } else if (action === "failed") {
      if ((!driver && !office) || !["dispatched", "placed", "received"].includes(status)) return denied();
      if (status !== "dispatched" && work.stage !== "pickup") return reject("Select a pickup or a dispatched item.");
      if (!note || !input.date || !isValidIsoDate(input.date) || input.date < getClinicToday(zone))
        return reject("Give a reason and a new trip date.");
      work.retry = input.date;
      work.reason = note;
    } else if (action === "claim") {
      if (!manager || !row.remakeOf) return denied();
      if (!note || status === "dispatched") return reject("Review the claim before dispatch.");
      work.claim = note;
      work.approvedBy = staff.name;
      work.cost = input.amount ?? 0;
    } else if (action === "pause" || action === "resume") {
      if (!manager && !tech) return denied();
      if (status === "dispatched") return reject("Reschedule the trip instead.");
      if (action === "pause" && !note) return reject("Give the reason for the hold.");
      work.paused = action === "pause";
      work.reason = note;
    } else if (action === "stage" && stage) {
      if (!next[work.stage].includes(stage) || work.paused || status === "dispatched")
        return reject("Complete the current step first.");
      if (
        !manager &&
        !(tech && !["verified", "ready", "trial_out", "trial_return"].includes(stage)) &&
        !(driver && ["intake", "trial_out", "trial_return"].includes(stage)) &&
        !(office && ["intake", "verified", "trial_out", "trial_return"].includes(stage))
      )
        return denied();
      if (status === "placed" && stage !== "intake") return reject("Accept this clinic order first.");
      if (["trial_return", "correction", "ready"].includes(stage) && !note) return reject("Record feedback or quality approval.");
      if (stage === "verified" && (!work.materials || !work.source))
        return reject("Save intake type and material checklist first.");
      if (stage === "ready" && row.remakeOf && !work.claim) return reject("Review the remake before quality approval.");
      if (stage === "ready") work.approved = staff.name + " · " + note;
      if (stage === "trial_return") work.trial = note;
      if (stage === "intake") work.retry = "";
      if (!["verified", "intake"].includes(stage)) {
        work.started ??= now;
        status = stage.startsWith("trial_") ? "trial" : "in_progress";
      }
      if (stage === "correction") work.approved = "";
      work.stage = stage;
    } else return denied();
    await updateDentalCase(
      id,
      { work, status, ...(action === "configure" && input.date !== undefined ? { dueDate: input.date || null } : {}) },
      {
        timeline: {
          at: now,
          status,
          by: staff.id,
          byName: staff.name,
          note: [
            action,
            work.stage,
            note,
            action === "configure"
              ? members
                  .filter((p) => [work.technician, work.driver].includes(p.id))
                  .map((p) => p.name)
                  .join(", ")
              : "",
          ]
            .filter(Boolean)
            .join(" · "),
        },
      },
    );
  });
  return { ok: true };
}

// Serialize credit checks for each clinic with invoice issuance.
export async function checkLimit(labId: string, clientId: string, total: number) {
  const account = await accounts().findOneAndUpdate(
    { _id: accountKey(labId, clientId), labId },
    { $inc: { version: 1 } },
    { upsert: true, returnDocument: "after", ...mongoOptions() },
  );
  if (!account?.limit) return;
  const due = (await listDentalInvoices({ labId, clientId }))
    .filter((i) => !["draft", "cancelled"].includes(i.status))
    .reduce((sum, i) => sum + i.balance, 0);
  if (money(due + total - (account.advance ?? 0)) > account.limit) return reject("This bill exceeds the clinic credit limit.");
}

async function changeBooks(staff: StaffRecord, input: Command, zone: string) {
  const labId = staff.clinicId!,
    date = getClinicToday(zone);
  const { id, action, key, note } = input;
  const amount = money(input.amount ?? 0);
  if (!key || !note || (!amount && action !== "limit")) return reject("Enter an amount and reason.");
  await transaction(async () => {
    const eventId = labId + "/" + key;
    if (await ledger().findOne({ _id: eventId }, mongoOptions())) return;
    const standalone = ["opening", "limit", "advance", "withdraw"].includes(action);
    const invoice = standalone ? null : await findDentalInvoice(id);
    if (!standalone && (!invoice || invoice.labId !== labId || ["cancelled", "draft"].includes(invoice.status))) return denied();
    const clientId = invoice?.clientId ?? id;
    if (!(await findDentalClient(labId, clientId))) return denied();
    const filter = { _id: accountKey(labId, clientId), labId };
    const account = await accounts().findOne(filter, mongoOptions());
    let advance = account?.advance ?? 0;
    if (action === "advance") advance = money(advance + amount);
    if (["apply", "withdraw"].includes(action)) advance = money(advance - amount);
    if (advance < 0) return reject("Insufficient advance.");
    if (action === "opening") {
      if (await ledger().findOne({ labId, clientId, kind: "opening" }, mongoOptions()))
        return reject("Opening dues already recorded for this clinic.");
      const at = new Date().toISOString(),
        seq = await nextDentalNumber(labId + ":opening");
      await insertDentalInvoice({
        id: randomUUID(),
        labId,
        clientId,
        invoiceNo: "OPEN-" + seq,
        invoiceDate: date,
        dueDate: date,
        items: [
          {
            caseId: null,
            caseNo: null,
            service: "Opening balance",
            deliveryDate: null,
            details: note,
            units: 1,
            rate: amount,
            amount,
          },
        ],
        subtotal: amount,
        discount: 0,
        gstRate: 0,
        gstMode: "intra",
        cgst: 0,
        sgst: 0,
        igst: 0,
        total: amount,
        paid: 0,
        balance: amount,
        payments: [],
        status: "sent",
        channel: "none",
        issuedBy: staff.id,
        sentAt: at,
        notes: note,
        createdAt: at,
        updatedAt: at,
      });
    }
    if (invoice) {
      const original = invoice.payments.find((p) => p.id === input.receipt);
      const negative = ["refund", "reversal"].includes(action);
      if (negative) {
        if (!original || original.amount <= 0) return reject("Select the original receipt.");
        const remaining = money(
          original.amount + invoice.payments.filter((p) => p.originalId === original.id).reduce((sum, p) => sum + p.amount, 0),
        );
        if (amount > remaining || (action === "reversal" && amount !== remaining))
          return reject("Check the unrefunded receipt amount.");
        if (original.kind === "advance" && action === "reversal") advance = money(advance + amount);
        if (original.kind === "credit" && action === "refund") return reject("Reverse a credit instead.");
      } else if (amount > invoice.balance) return reject("Amount exceeds the balance.");
      const delta = negative ? -amount : amount;
      const p: DentalInvoicePayment = {
        id: randomUUID(),
        amount: delta,
        nonCash: action === "credit" || action === "apply" || (action === "reversal" && Boolean(original?.nonCash)),
        kind: action === "apply" ? "advance" : (action as DentalInvoicePayment["kind"]),
        mode: negative ? original!.mode : "other",
        date,
        ref: action + " · " + note,
        originalId: negative ? original!.id : undefined,
        recordedBy: "lab",
        recordedByName: staff.name,
        at: new Date().toISOString(),
      };
      const paid = money(invoice.paid + delta),
        balance = money(invoice.total - paid);
      await updateDentalInvoice(id, {
        paid,
        balance,
        payments: [...invoice.payments, p],
        status: balance === 0 ? "paid" : paid > 0 ? "partially_paid" : "sent",
      });
    }
    await accounts().updateOne(
      filter,
      { $set: { advance, ...(action === "limit" ? { limit: amount } : {}) }, $inc: { version: 1 } },
      { upsert: true, ...mongoOptions() },
    );
    await ledger().insertOne(
      { _id: eventId, labId, clientId, amount, kind: action, note, by: staff.name, date, invoice: invoice?.invoiceNo },
      mongoOptions(),
    );
  });
}
