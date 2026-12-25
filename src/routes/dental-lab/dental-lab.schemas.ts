import { z } from "zod/v4";

/** Request bodies and the file reply of the dental lab desk. */
export const statusEnum = z.enum(["placed", "received", "in_progress", "trial", "dispatched", "delivered", "rework", "cancelled"]);
export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const id = z.string().min(1).max(64);

/** One more item in the same order: what to make, for which teeth. */
export const itemBody = z.object({
  rateId: z.string().max(64).nullable().optional(),
  workName: z.string().max(80).nullable().optional(),
  material: z.string().max(60).nullable().optional(),
  teeth: z.array(z.number().int()).max(32).default([]),
  arch: z.enum(["upper", "lower", "both"]).nullable().optional(),
  shade: z.string().max(20).nullable().optional(),
  units: z.number().int().min(1).max(64).nullable().optional(),
});

export const caseBody = z.object({
  patientName: z.string().max(80),
  patientAge: z.number().int().min(1).max(120).nullable().optional(),
  patientGender: z.enum(["male", "female", "other"]).nullable().optional(),
  doctorName: z.string().max(80).nullable().optional(),
  rateId: z.string().max(64).nullable().optional(),
  workName: z.string().max(80).nullable().optional(),
  material: z.string().max(60).nullable().optional(),
  teeth: z.array(z.number().int()).max(32).default([]),
  arch: z.enum(["upper", "lower", "both"]).nullable().optional(),
  shade: z.string().max(20).nullable().optional(),
  units: z.number().int().min(1).max(64).nullable().optional(),
  dueDate: isoDate.nullable().optional(),
  urgent: z.boolean().optional(),
  notes: z.string().max(600).nullable().optional(),
  /** Items after the first, in one order. Up to 10 in all. */
  moreItems: z.array(itemBody).max(9).optional(),
});

export const fileBody = z.object({ fileName: z.string().max(160), data: z.string().max(12 * 1024 * 1024) });

export const paymentBody = z.object({
  key:z.string().uuid().optional(),
  amount: z.number().positive().max(10_000_000),
  date: isoDate.nullable().optional(),
  mode: z.enum(["cash", "upi", "bank", "cheque", "other"]),
  ref: z.string().max(60).nullable().optional(),
});

export const clientBody = z.object({
  name: z.string().max(120),
  doctorName: z.string().max(80).nullable().optional(),
  phone: z.string().max(20).nullable().optional(),
  email: z.string().max(160).nullable().optional(),
  address: z.string().max(200).nullable().optional(),
});

export const rateBody = z.object({
  name: z.string().max(80),
  material: z.string().max(60).nullable().optional(),
  unit: z.enum(["tooth", "arch", "set", "piece"]),
  rate: z.number().min(0).max(500000),
  active: z.boolean().optional(),
  warrantyMonths: z.number().int().min(0).max(240).nullable().optional(),
});

export const invoiceBody = z.object({
  clientId: id,
  caseIds: z.array(id).max(100).default([]),
  prices: z.record(id, z.number().min(0).max(500000)).optional(),
  extraItems: z
    .array(z.object({ service: z.string().max(80), details: z.string().max(160).nullable().optional(), units: z.number().int().min(1).max(999), rate: z.number().min(0).max(500000), deliveryDate: isoDate.nullable().optional() }))
    .max(50)
    .optional(),
  invoiceDate: isoDate.nullable().optional(),
  dueDate: isoDate.nullable().optional(),
  discount: z.number().min(0).max(10_000_000).optional(),
  gstRate: z.number().optional(),
  gstMode: z.enum(["intra", "inter"]).optional(),
  notes: z.string().max(400).nullable().optional(),
  payment: z.object({ amount: z.number().positive().max(100_000_000).optional(), mode: z.enum(["cash", "upi", "bank", "cheque", "other"]) }).nullable().optional(),
  send: z.boolean().optional(),
});

export function sendFile(reply: { type: (t: string) => { header: (k: string, v: string) => { header: (k: string, v: string) => { send: (b: Buffer) => unknown } } } }, file: { contentType: string; fileName: string; data: Buffer }, inline = true) {
  const safeName = file.fileName.replace(/["\r\n]/g, "_");
  return reply
    .type(file.contentType)
    .header("Content-Disposition", `${inline ? "inline" : "attachment"}; filename="${safeName}"`)
    .header("Cache-Control", "private, no-store")
    .send(file.data);
}

export const invoiceStyleBody = z.object({
  accent: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  layout: z.enum(["left", "center"]).optional(),
  tagline: z.string().max(80).nullable().optional(),
  bankDetails: z.string().max(300).nullable().optional(),
  terms: z.string().max(600).nullable().optional(),
  signatory: z.string().max(60).nullable().optional(),
  autoReminders: z.boolean().optional(),
});

export const materialsBody = z.object({ materials: z.array(z.string().max(60)).max(60) });
