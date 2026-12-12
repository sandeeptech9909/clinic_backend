import { randomUUID } from "node:crypto";
import type { StaffRecord } from "../../domain.ts";
import { getClinicToday, isValidIsoDate } from "../../lib/dates.ts";
import { signDentalInvoiceToken, readDentalInvoiceToken } from "../../lib/dental-invoice-link.ts";
import { AppError } from "../../lib/errors.ts";
import { assertActiveSubscription } from "../../lib/subscription.ts";
import { toE164 } from "../../lib/phone.ts";
import { ownLineLive } from "../../lib/whatsapp-line.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";
import { findClinicById, type ClinicRecord } from "../../repositories/clinic.repository.ts";
import {
  DENTAL_CASE_STATUSES,
  DEFAULT_DENTAL_MATERIALS,
  findDentalCase,
  findDentalLabProfile,
  listLabsWithAutoReminders,
  listLabsWithAutomation,
  claimDentalAutomationRun,
  findDentalClient,
  findDentalFile,
  findDentalInvoice,
  findDentalRate,
  insertDentalCase,
  insertDentalClient,
  insertDentalFile,
  insertDentalInvoice,
  insertDentalRate,
  listDentalCases,
  listDentalClients,
  listDentalInvoices,
  listDentalRates,
  nextDentalNumber,
  saveDentalLabProfile,
  setCasesInvoice,
  updateDentalCase,
  updateDentalClient,
  updateDentalInvoice,
  updateDentalRate,
  type DentalArch,
  type DentalCase,
  type DentalRemakeFault,
  type DentalRemakeType,
  type DentalLabAutomation,
  type DentalCaseStatus,
  type DentalInvoice,
  type DentalInvoiceItem,
  type DentalInvoiceStyle,
  type DentalInvoicePayment,
  type DentalLabClient,
  type DentalLabRate,
} from "../../repositories/dental-lab.repository.ts";
import { findStaffById, listClinicStaff } from "../../repositories/staff.repository.ts";
import { sendDentalLabEmail } from "../email/mail.service.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";
import { formatDentalDate, loadLabLogo, renderDentalCaseSlipPdf, renderDentalInvoicePdf, renderDentalReportPdf, renderDentalStatementPdf, type DentalStatementRow } from "./dental-invoice-pdf.service.ts";

/** Largest file a clinic or lab can attach to a case (photos, a scan, a PDF). */
export const MAX_CASE_FILE_BYTES = 8 * 1024 * 1024;
const FILE_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
  "model/stl": "stl",
  "application/sla": "stl",
  "application/octet-stream": "stl",
};

/** Days a clinic has to pay a lab invoice when the lab sets no due date. */
const INVOICE_DUE_DAYS = 15;
/** Days after the due date when an overdue invoice is reminded by itself. */
const REMINDER_DAYS = [1, 7, 15, 30];
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

const STATUS_WORDS: Record<DentalCaseStatus, string> = {
  placed: "Order placed",
  received: "Received at lab",
  in_progress: "In progress",
  trial: "Ready for trial",
  dispatched: "Dispatched",
  delivered: "Delivered",
  rework: "Sent back for rework",
  cancelled: "Cancelled",
};

/** The steps a lab may move a case to from where it is now. */
const NEXT_STEPS: Record<DentalCaseStatus, DentalCaseStatus[]> = {
  placed: ["received", "cancelled"],
  received: ["in_progress", "trial", "dispatched", "cancelled"],
  in_progress: ["trial", "dispatched", "cancelled"],
  trial: ["in_progress", "dispatched", "cancelled"],
  dispatched: ["delivered", "rework"],
  delivered: ["rework"],
  rework: ["in_progress", "trial", "dispatched"],
  cancelled: [],
};

const appUrl = () => (process.env.CLINIC_APP_URL || "http://localhost:3002").replace(/\/$/, "");

const FAULT_WORDS: Record<DentalRemakeFault, string> = { lab: "Lab", clinic: "Clinic", other: "Other" };
const TYPE_WORDS: Record<DentalRemakeType, string> = { remake: "Remake", warranty: "Warranty replacement", exchange: "Exchange" };

const round2 = (value: number) => Math.round(value * 100) / 100;
const clean = (value: string | null | undefined, max: number) => (value ?? "").trim().replace(/\s+/g, " ").slice(0, max) || null;

function isFdiTooth(value: number) {
  const quadrant = Math.floor(value / 10);
  const tooth = value % 10;
  if (quadrant >= 1 && quadrant <= 4) return tooth >= 1 && tooth <= 8;
  if (quadrant >= 5 && quadrant <= 8) return tooth >= 1 && tooth <= 5;
  return false;
}

export type CaseInput = {
  clientId?: string;
  labId?: string;
  patientName: string;
  patientAge?: number | null;
  patientGender?: "male" | "female" | "other" | null;
  doctorName?: string | null;
  rateId?: string | null;
  workName?: string | null;
  material?: string | null;
  teeth: number[];
  arch?: DentalArch | null;
  shade?: string | null;
  units?: number | null;
  dueDate?: string | null;
  urgent?: boolean;
  notes?: string | null;
};

export type InvoiceInput = {
  clientId: string;
  caseIds: string[];
  extraItems?: Array<{ service: string; details?: string | null; units: number; rate: number; deliveryDate?: string | null }>;
  invoiceDate?: string | null;
  dueDate?: string | null;
  discount?: number;
  gstRate?: number;
  gstMode?: "intra" | "inter";
  notes?: string | null;
  send?: boolean;
};

export type PaymentInput = { amount: number; date?: string | null; mode: DentalInvoicePayment["mode"]; ref?: string | null };

/** What the lab's case looks like to a clinic: the same, minus the lab's own client notes. */
/** The last day a delivered case is under warranty: delivery day plus the warranty months. */
function warrantyOf(row: DentalCase, today = getClinicToday("Asia/Kolkata")) {
  const months = row.warrantyMonths ?? null;
  if (!months || !row.deliveredAt) return { months, until: null as string | null, active: false };
  const delivered = getClinicToday("Asia/Kolkata", new Date(row.deliveredAt));
  const [y, m, d] = delivered.split("-").map(Number) as [number, number, number];
  // Same day `months` later; a 31st in a shorter month becomes that month's last day.
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  const until = new Date(Date.UTC(y, m - 1 + months, Math.min(d, last))).toISOString().slice(0, 10);
  return { months, until, active: today <= until };
}

function caseView(row: DentalCase, labName?: string) {
  return { ...row, statusLabel: STATUS_WORDS[row.status], nextSteps: NEXT_STEPS[row.status], warranty: warrantyOf(row), ...(labName ? { labName } : {}) };
}

/** The rate a clinic pays for a price-list line: its own deal, else the list's. */
function rateFor(rate: DentalLabRate, client: DentalLabClient | null) {
  const override = client?.rateOverrides?.[rate.id];
  return typeof override === "number" ? override : rate.rate;
}

function caseDetails(row: DentalCase) {
  const parts = [`Case ${row.caseNo}`, row.patientName];
  if (row.teeth.length) parts.push(`${row.teeth.length > 1 ? "Teeth" : "Tooth"} ${row.teeth.join(", ")}`);
  else if (row.arch) parts.push(row.arch === "both" ? "Both arches" : `${row.arch[0]!.toUpperCase()}${row.arch.slice(1)} arch`);
  if (row.shade) parts.push(`Shade ${row.shade}`);
  if (row.material) parts.push(row.material);
  return parts.join(" · ");
}

export function createDentalLabService(notifications: NotificationService, secret: string, apiPublicUrl: string) {
  /** The dental lab this login works in. Lab staff (reception logins) may work cases; the owner does everything. */
  async function labFor(staff: StaffRecord, ownerOnly = false): Promise<ClinicRecord> {
    if (!staff.clinicId || staff.role === "superadmin") throw new AppError(403, "A dental lab login is required");
    const lab = await findClinicById(staff.clinicId);
    if (!lab || lab.kind !== "dental_lab") throw new AppError(403, "This is for dental lab accounts.");
    if (staff.role !== "owner" && staff.role !== "receptionist") throw new AppError(403, "This login cannot open the lab desk.");
    if (ownerOnly && staff.role !== "owner") throw new AppError(403, "Only the lab owner can do this.");
    return lab;
  }

  async function ownerEmail(clinicId: string) {
    const owner = (await listClinicStaff(clinicId)).find((row) => row.role === "owner");
    return owner?.email ?? null;
  }

  /** Where the lab's news reaches a clinic: the phone and email the lab saved for it. */
  function clientContacts(client: DentalLabClient) {
    return { phone: client.phone, email: client.email };
  }

  /**
   * Tells a clinic about its case or invoice. The lab's own WhatsApp number when it is live,
   * otherwise email. Never the shared ClinicTurn number: the lab speaks in its own name.
   */
  async function tellClinic(
    lab: ClinicRecord,
    client: DentalLabClient,
    message: { template: string; params: string[]; subject: string; lines: string[]; link?: { label: string; url: string } | null; attachment?: { filename: string; content: Buffer } | null },
  ) {
    const { phone, email } = clientContacts(client);
    let channel: "whatsapp" | "email" | "none" = "none";
    if (ownLineLive(lab) && phone) {
      try {
        // Built first: the template and its values are checked against the catalog where the message is made.
        const send = { clinicId: lab.id, appointmentId: null, template: message.template, params: message.params, to: phone };
        const queued = await notifications.queueTemplate(send);
        if (queued.id) channel = "whatsapp";
      } catch {
        channel = "none";
      }
    }
    if (channel === "none" && email) {
      const sent = await sendDentalLabEmail({
        to: email,
        clinicId: lab.id,
        subject: message.subject,
        greeting: `Hello ${client.name},`,
        lines: message.lines,
        link: message.link ?? null,
        signOff: `${lab.name}${lab.phone ? ` · ${lab.phone}` : ""} · sent with ClinicTurn`,
        attachment: message.attachment ?? null,
      }).catch(() => false);
      // Without a mail provider (local), the outbox stands in for the inbox.
      if (sent || !process.env.RESEND_API_KEY) channel = "email";
    }
    return channel;
  }

  function invoiceUrl(invoiceId: string) {
    return `${apiPublicUrl.replace(/\/$/, "")}/public/dental-invoice?t=${encodeURIComponent(signDentalInvoiceToken(invoiceId, secret))}`;
  }

  async function invoicePdf(invoice: DentalInvoice) {
    const lab = await findClinicById(invoice.labId);
    const client = await findDentalClient(invoice.labId, invoice.clientId);
    if (!lab || !client) throw new AppError(404, "Invoice not found");
    const [profile, logo, email] = await Promise.all([findDentalLabProfile(lab.id), loadLabLogo(lab), ownerEmail(lab.id)]);
    return renderDentalInvoicePdf({ lab, client, invoice, ownerEmail: email, style: profile.invoice, logo });
  }

  function cleanStyle(input: Partial<DentalInvoiceStyle>, current: DentalInvoiceStyle): DentalInvoiceStyle {
    const accent = input.accent ?? current.accent;
    if (!/^#[0-9a-fA-F]{6}$/.test(accent)) throw new AppError(400, "Pick a colour like #1d4d3f.");
    const block = (value: string | null | undefined, fallback: string | null, max: number) =>
      value === undefined ? fallback : (value ?? "").replace(/\r/g, "").split("\n").map((line) => line.trim()).join("\n").trim().slice(0, max) || null;
    return {
      accent: accent.toLowerCase(),
      layout: input.layout === "center" || input.layout === "left" ? input.layout : current.layout,
      tagline: input.tagline === undefined ? current.tagline : clean(input.tagline, 80),
      bankDetails: block(input.bankDetails, current.bankDetails, 300),
      terms: block(input.terms, current.terms, 600),
      signatory: input.signatory === undefined ? current.signatory : clean(input.signatory, 60),
      autoReminders: input.autoReminders === undefined ? current.autoReminders : input.autoReminders === true,
    };
  }

  function cleanCase(input: CaseInput, rate: DentalLabRate | null) {
    const patientName = clean(input.patientName, 80);
    if (!patientName || patientName.length < 2) throw new AppError(400, "Enter the patient's name.");
    const teeth = [...new Set((input.teeth ?? []).map(Number))].sort((a, b) => a - b);
    if (teeth.length > 32 || teeth.some((tooth) => !Number.isInteger(tooth) || !isFdiTooth(tooth))) {
      throw new AppError(400, "Tooth numbers use the FDI chart, like 11, 26 or 47.");
    }
    const arch = input.arch === "upper" || input.arch === "lower" || input.arch === "both" ? input.arch : null;
    const workName = rate?.name ?? clean(input.workName, 80);
    if (!workName) throw new AppError(400, "Choose the work, like Zirconia crown or Denture.");
    const units = input.units ?? (teeth.length || 1);
    if (!Number.isInteger(units) || units < 1 || units > 64) throw new AppError(400, "Units are 1 to 64.");
    if (input.dueDate && !isValidIsoDate(input.dueDate)) throw new AppError(400, "Pick a valid due date.");
    const age = input.patientAge ?? null;
    if (age !== null && (!Number.isInteger(age) || age < 1 || age > 120)) throw new AppError(400, "Age is 1 to 120.");
    return {
      patientName,
      patientAge: age,
      patientGender: input.patientGender ?? null,
      doctorName: clean(input.doctorName, 80),
      rateId: rate?.id ?? null,
      workName,
      material: rate?.material ?? clean(input.material, 60),
      teeth,
      arch,
      shade: clean(input.shade, 20),
      units,
      dueDate: input.dueDate || null,
      urgent: input.urgent === true,
      notes: clean(input.notes, 600),
    };
  }

  async function createCase(lab: ClinicRecord, client: DentalLabClient, input: CaseInput, by: StaffRecord) {
    if (!client.active) throw new AppError(409, "This clinic is not active with the lab.");
    const rate = input.rateId ? await findDentalRate(lab.id, input.rateId) : null;
    if (input.rateId && (!rate || !rate.active)) throw new AppError(400, "That work is not on the lab's price list any more.");
    const fields = cleanCase(input, rate);
    const now = new Date().toISOString();
    // The lab enters a case when the work reaches it.
    const status: DentalCaseStatus = "received";
    const row: DentalCase = {
      id: randomUUID(),
      labId: lab.id,
      clientId: client.id,
      caseNo: await nextDentalNumber(`${lab.id}:case`),
      ...fields,
      doctorName: fields.doctorName ?? client.doctorName,
      warrantyMonths: rate?.warrantyMonths ?? null,
      status,
      timeline: [{ status, at: now, by: by.id, byName: by.name, note: null }],
      files: [],
      invoiceId: null,
      deliveredAt: null,
      createdAt: now,
      updatedAt: now,
    };
    await insertDentalCase(row);
    return row;
  }

  async function addFile(caseRow: DentalCase, staff: StaffRecord, input: { fileName: string; data: string }) {
    if (caseRow.files.length >= 10) throw new AppError(409, "A case holds up to 10 files.");
    const match = /^data:([a-z]+\/[a-z0-9.+-]+);base64,/i.exec(input.data);
    const contentType = (match?.[1] ?? "").toLowerCase();
    if (!FILE_TYPES[contentType]) throw new AppError(400, "Attach a photo (JPG, PNG), a PDF or an STL scan.");
    const buffer = Buffer.from(input.data.slice(match![0].length), "base64");
    if (buffer.length === 0) throw new AppError(400, "The file is empty.");
    if (buffer.length > MAX_CASE_FILE_BYTES) throw new AppError(413, "Files can be up to 8 MB.");
    const fileName = (clean(input.fileName, 120) ?? `file.${FILE_TYPES[contentType]}`).replace(/[^\w .()-]/g, "_");
    const file = await insertDentalFile({ id: randomUUID(), labId: caseRow.labId, caseId: caseRow.id, fileName, contentType, data: buffer, uploadedBy: staff.id });
    await updateDentalCase(caseRow.id, {}, { files: file });
    return file;
  }

  function invoiceTotals(items: DentalInvoiceItem[], discount: number, gstRate: number, gstMode: "intra" | "inter", paid: number) {
    const subtotal = round2(items.reduce((sum, item) => sum + item.amount, 0));
    const taxable = round2(Math.max(0, subtotal - discount));
    const gst = round2((taxable * gstRate) / 100);
    const cgst = gstMode === "intra" ? round2(gst / 2) : 0;
    const sgst = gstMode === "intra" ? round2(gst - cgst) : 0;
    const igst = gstMode === "inter" ? gst : 0;
    const total = round2(taxable + gst);
    return { subtotal, cgst, sgst, igst, total, paid: round2(paid), balance: round2(Math.max(0, total - paid)) };
  }

  function statusAfterPayment(invoice: Pick<DentalInvoice, "status">, totals: { paid: number; balance: number }): DentalInvoice["status"] {
    if (invoice.status === "cancelled") return "cancelled";
    if (totals.balance <= 0) return "paid";
    if (totals.paid > 0) return "partially_paid";
    return invoice.status === "draft" ? "draft" : "sent";
  }

  async function sendInvoice(lab: ClinicRecord, invoice: DentalInvoice) {
    const client = await findDentalClient(lab.id, invoice.clientId);
    if (!client) throw new AppError(404, "Clinic not found");
    const pdf = await invoicePdf(invoice);
    const url = invoiceUrl(invoice.id);
    const totalText = `₹${invoice.total.toLocaleString("en-IN")}`;
    const balanceText = `₹${invoice.balance.toLocaleString("en-IN")}`;
    const due = formatDentalDate(invoice.dueDate);
    return tellClinic(lab, client, {
      template: "dental_lab_invoice",
      params: [client.name, lab.name, invoice.invoiceNo, totalText, balanceText, due, url],
      subject: `Invoice ${invoice.invoiceNo} from ${lab.name}`,
      lines: [`${lab.name} has sent invoice ${invoice.invoiceNo} for ${totalText}.`, `Balance due: ${balanceText}, by ${due}.`],
      link: { label: "Open the invoice", url },
      attachment: { filename: `${invoice.invoiceNo}.pdf`, content: pdf },
    });
  }

  /** A payment reminder for an overdue (or unpaid) invoice, from the lab's own WhatsApp or by email. */
  async function sendReminder(lab: ClinicRecord, invoice: DentalInvoice, today: string) {
    const client = await findDentalClient(lab.id, invoice.clientId);
    if (!client) throw new AppError(404, "Clinic not found");
    const pdf = await invoicePdf(invoice);
    const url = invoiceUrl(invoice.id);
    const balanceText = `₹${invoice.balance.toLocaleString("en-IN")}`;
    const due = formatDentalDate(invoice.dueDate);
    const late = invoice.dueDate ? daysBetween(invoice.dueDate, today) : 0;
    const lateText = late > 0 ? `${late} day${late === 1 ? "" : "s"} past its due date (${due})` : `due on ${due}`;
    return tellClinic(lab, client, {
      // The approved invoice template: it carries the balance, due date and link.
      template: "dental_lab_invoice",
      params: [client.name, lab.name, invoice.invoiceNo, `₹${invoice.total.toLocaleString("en-IN")}`, balanceText, due, url],
      subject: `Payment reminder: invoice ${invoice.invoiceNo} from ${lab.name}`,
      lines: [`A friendly reminder: invoice ${invoice.invoiceNo} from ${lab.name} is ${lateText}.`, `Balance due: ${balanceText}.`, "If you have already paid, please ignore this message."],
      link: { label: "Open the invoice", url },
      attachment: { filename: `${invoice.invoiceNo}.pdf`, content: pdf },
    });
  }

  const money = (value: number) => `₹${Math.round(value).toLocaleString("en-IN")}`;

  /** What every clinic owes the lab today, oldest first, as a PDF and in numbers. */
  async function buildDuesReport(lab: ClinicRecord) {
    const timezone = lab.timezone || "Asia/Kolkata";
    const today = getClinicToday(timezone);
    const [invoices, clients, profile, logo, email] = await Promise.all([listDentalInvoices({ labId: lab.id }, 5000), listDentalClients(lab.id), findDentalLabProfile(lab.id), loadLabLogo(lab), ownerEmail(lab.id)]);
    const names = new Map(clients.map((row) => [row.id, row.name]));
    const unpaid = invoices
      .filter((row) => (row.status === "sent" || row.status === "partially_paid") && row.balance > 0)
      .map((row) => ({ row, late: row.dueDate ? daysBetween(row.dueDate, today) : 0 }))
      .sort((a, b) => b.late - a.late);
    const ageing = { current: 0, d30: 0, d60: 0, over: 0 };
    const byClinic = new Map<string, { name: string; count: number; outstanding: number; overdue: number; oldest: number }>();
    for (const { row, late } of unpaid) {
      if (late <= 0) ageing.current += row.balance;
      else if (late <= 30) ageing.d30 += row.balance;
      else if (late <= 60) ageing.d60 += row.balance;
      else ageing.over += row.balance;
      const entry = byClinic.get(row.clientId) ?? { name: names.get(row.clientId) ?? "-", count: 0, outstanding: 0, overdue: 0, oldest: 0 };
      entry.count += 1;
      entry.outstanding += row.balance;
      if (late > 0) entry.overdue += row.balance;
      entry.oldest = Math.max(entry.oldest, late);
      byClinic.set(row.clientId, entry);
    }
    const outstanding = round2(unpaid.reduce((sum, { row }) => sum + row.balance, 0));
    const overdue = round2(ageing.d30 + ageing.d60 + ageing.over);
    const clinics = [...byClinic.values()].sort((a, b) => b.outstanding - a.outstanding);
    const pdf = await renderDentalReportPdf({
      lab,
      title: "Dues report",
      subtitle: `What clinics owe as on ${formatDentalDate(today)}: ${unpaid.length} unpaid invoice${unpaid.length === 1 ? "" : "s"} from ${clinics.length} clinic${clinics.length === 1 ? "" : "s"}.`,
      summary: [
        ["Outstanding", money(outstanding)],
        ["Overdue", money(overdue)],
        ["Not yet due", money(ageing.current)],
        ["Over 60 days late", money(ageing.over)],
      ],
      sections: [
        {
          title: "By clinic",
          columns: [{ label: "Clinic", width: 190 }, { label: "Invoices", width: 60, align: "right" }, { label: "Outstanding", width: 90, align: "right" }, { label: "Overdue", width: 90, align: "right" }, { label: "Oldest", width: 70, align: "right" }],
          rows: clinics.map((row) => [row.name, String(row.count), money(row.outstanding), money(row.overdue), row.oldest > 0 ? `${row.oldest} days late` : "Not due"]),
          totals: clinics.length ? ["Total", String(unpaid.length), money(outstanding), money(overdue), ""] : undefined,
          empty: "No clinic owes you anything.",
        },
        {
          title: "Ageing",
          columns: [{ label: "Days past due", width: 250 }, { label: "Amount", width: 120, align: "right" }],
          rows: [
            ["Not yet due", money(ageing.current)],
            ["1–30 days", money(ageing.d30)],
            ["31–60 days", money(ageing.d60)],
            ["Over 60 days", money(ageing.over)],
          ],
        },
        {
          title: "Unpaid invoices, most late first",
          columns: [{ label: "Invoice", width: 90 }, { label: "Clinic", width: 150 }, { label: "Date", width: 75 }, { label: "Due", width: 75 }, { label: "Balance", width: 80, align: "right" }, { label: "Late", width: 60, align: "right" }],
          rows: unpaid.map(({ row, late }) => [row.invoiceNo, names.get(row.clientId) ?? "-", formatDentalDate(row.invoiceDate), formatDentalDate(row.dueDate), money(row.balance), late > 0 ? `${late} d` : "-"]),
          empty: "No unpaid invoices.",
        },
      ],
      ownerEmail: email,
      style: profile.invoice,
      logo,
    });
    return { pdf, fileName: `dues-${today}.pdf`, outstanding, overdue, unpaid: unpaid.length, clinics, ownerEmail: email };
  }

  const remindable = (row: DentalInvoice) => (row.status === "sent" || row.status === "partially_paid") && row.balance > 0;

  const api = {
    // ——— Lab desk ———

    async labOverview(staff: StaffRecord) {
      const lab = await labFor(staff);
      const [cases, invoices, clients] = await Promise.all([listDentalCases({ labId: lab.id }), listDentalInvoices({ labId: lab.id }), listDentalClients(lab.id)]);
      const today = getClinicToday(lab.timezone || "Asia/Kolkata");
      const open = cases.filter((row) => !["delivered", "cancelled"].includes(row.status));
      return {
        lab: { id: lab.id, name: lab.name, whatsappLive: ownLineLive(lab), gstin: lab.gstin, upi: lab.deskUpiVpa },
        deliveredThisMonth: cases.filter((row) => row.deliveredAt && getClinicToday(lab.timezone || "Asia/Kolkata", new Date(row.deliveredAt)).slice(0, 7) === today.slice(0, 7)).length,
        openCases: open.length,
        dueToday: open.filter((row) => row.dueDate && row.dueDate <= today).length,
        readyToBill: staff.role === "owner" ? cases.filter((row) => row.status === "delivered" && !row.invoiceId).length : 0,
        outstanding: staff.role === "owner" ? round2(invoices.filter((row) => row.status !== "cancelled" && row.status !== "draft").reduce((sum, row) => sum + row.balance, 0)) : 0,
        clients: clients.filter((row) => row.active).length,
      };
    },

    /**
     * The owner's money view: what was billed and collected each month, what clinics owe (and how
     * late), the best clinics and kinds of work, and how fast work goes out.
     */
    async revenue(staff: StaffRecord, months = 12) {
      const lab = await labFor(staff, true);
      const timezone = lab.timezone || "Asia/Kolkata";
      const today = getClinicToday(timezone);
      const span = Math.min(24, Math.max(3, Math.round(months)));
      const [cases, invoices, clients] = await Promise.all([listDentalCases({ labId: lab.id }, 5000), listDentalInvoices({ labId: lab.id }, 5000), listDentalClients(lab.id)]);
      const live = invoices.filter((row) => row.status !== "draft" && row.status !== "cancelled");
      // The last `span` months, oldest first, as YYYY-MM.
      const keys: string[] = [];
      const [year, month] = today.split("-").map(Number) as [number, number];
      for (let back = span - 1; back >= 0; back -= 1) {
        const at = new Date(Date.UTC(year, month - 1 - back, 1));
        keys.push(at.toISOString().slice(0, 7));
      }
      const monthly = new Map(keys.map((key) => [key, { month: key, billed: 0, gst: 0, collected: 0, invoices: 0, cases: 0 }]));
      for (const row of live) {
        const bucket = monthly.get(row.invoiceDate.slice(0, 7));
        if (bucket) {
          bucket.billed += row.total;
          bucket.gst += row.cgst + row.sgst + row.igst;
          bucket.invoices += 1;
        }
        for (const payment of row.payments) {
          const paid = monthly.get(payment.date.slice(0, 7));
          if (paid) paid.collected += payment.amount;
        }
      }
      for (const row of cases) {
        if (!row.deliveredAt) continue;
        const bucket = monthly.get(getClinicToday(timezone, new Date(row.deliveredAt)).slice(0, 7));
        if (bucket) bucket.cases += 1;
      }
      const names = new Map(clients.map((row) => [row.id, row.name]));
      const byClient = new Map<string, { clientId: string; name: string; billed: number; paid: number; outstanding: number; overdue: number; invoices: number }>();
      for (const row of live) {
        const entry = byClient.get(row.clientId) ?? { clientId: row.clientId, name: names.get(row.clientId) ?? "-", billed: 0, paid: 0, outstanding: 0, overdue: 0, invoices: 0 };
        entry.billed += row.total;
        entry.paid += row.paid;
        entry.outstanding += row.balance;
        if (row.balance > 0 && row.dueDate && row.dueDate < today) entry.overdue += row.balance;
        entry.invoices += 1;
        byClient.set(row.clientId, entry);
      }
      const byWork = new Map<string, { work: string; units: number; amount: number }>();
      for (const row of live) {
        for (const item of row.items) {
          const entry = byWork.get(item.service) ?? { work: item.service, units: 0, amount: 0 };
          entry.units += item.units;
          entry.amount += item.amount;
          byWork.set(item.service, entry);
        }
      }
      // Ageing of what clinics owe, by days past the due date.
      const ageing = { current: 0, days1to30: 0, days31to60: 0, over60: 0 };
      const dayMs = 86_400_000;
      for (const row of live) {
        if (row.balance <= 0) continue;
        const late = row.dueDate ? Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${row.dueDate}T00:00:00Z`)) / dayMs) : 0;
        if (late <= 0) ageing.current += row.balance;
        else if (late <= 30) ageing.days1to30 += row.balance;
        else if (late <= 60) ageing.days31to60 += row.balance;
        else ageing.over60 += row.balance;
      }
      const delivered = cases.filter((row) => row.deliveredAt);
      const turnaround = delivered.map((row) => (Date.parse(row.deliveredAt!) - Date.parse(row.createdAt)) / dayMs);
      const lateCases = delivered.filter((row) => row.dueDate && getClinicToday(timezone, new Date(row.deliveredAt!)) > row.dueDate!).length;
      const thisMonth = monthly.get(today.slice(0, 7))!;
      const lastMonth = monthly.get(keys[keys.length - 2]!) ?? null;

      // Remakes in the period: how often, why, whose fault, and what the free ones cost the lab.
      const inSpan = cases.filter((row) => row.status !== "cancelled" && getClinicToday(timezone, new Date(row.createdAt)).slice(0, 7) >= keys[0]!);
      const remakes = inSpan.filter((row) => row.remakeOf);
      const rateList = new Map((await listDentalRates(lab.id)).map((rate) => [rate.id, rate]));
      const clientById = new Map(clients.map((row) => [row.id, row]));
      const count = <K extends string>(rows: DentalCase[], key: (row: DentalCase) => K) => {
        const map = new Map<K, number>();
        for (const row of rows) map.set(key(row), (map.get(key(row)) ?? 0) + 1);
        return [...map.entries()].map(([name, n]) => ({ name, count: n })).sort((a, b) => b.count - a.count);
      };
      const freeValue = remakes
        .filter((row) => !row.remakeOf!.chargeable)
        .reduce((sum, row) => {
          const rate = row.rateId ? rateList.get(row.rateId) : undefined;
          return sum + (rate ? rateFor(rate, clientById.get(row.clientId) ?? null) * row.units : 0);
        }, 0);
      const originals = inSpan.length - remakes.length;
      return {
        today,
        totals: {
          billed: round2(live.reduce((sum, row) => sum + row.total, 0)),
          collected: round2(live.reduce((sum, row) => sum + row.paid, 0)),
          outstanding: round2(live.reduce((sum, row) => sum + row.balance, 0)),
          gst: round2(live.reduce((sum, row) => sum + row.cgst + row.sgst + row.igst, 0)),
          thisMonthBilled: round2(thisMonth.billed),
          thisMonthCollected: round2(thisMonth.collected),
          lastMonthBilled: lastMonth ? round2(lastMonth.billed) : 0,
          unbilledCases: cases.filter((row) => row.status === "delivered" && !row.invoiceId).length,
        },
        monthly: [...monthly.values()].map((row) => ({ ...row, billed: round2(row.billed), gst: round2(row.gst), collected: round2(row.collected) })),
        ageing: { current: round2(ageing.current), days1to30: round2(ageing.days1to30), days31to60: round2(ageing.days31to60), over60: round2(ageing.over60) },
        clients: [...byClient.values()].map((row) => ({ ...row, billed: round2(row.billed), paid: round2(row.paid), outstanding: round2(row.outstanding), overdue: round2(row.overdue) })).sort((a, b) => b.billed - a.billed),
        works: [...byWork.values()].map((row) => ({ ...row, amount: round2(row.amount) })).sort((a, b) => b.amount - a.amount).slice(0, 10),
        remakes: {
          total: remakes.length,
          percent: originals > 0 ? Math.round((remakes.length / originals) * 1000) / 10 : null,
          byFault: { lab: remakes.filter((row) => row.remakeOf!.fault === "lab").length, clinic: remakes.filter((row) => row.remakeOf!.fault === "clinic").length, other: remakes.filter((row) => row.remakeOf!.fault === "other").length },
          freeValue: round2(freeValue),
          reasons: count(remakes, (row) => row.remakeOf!.reason).slice(0, 6),
          works: count(remakes, (row) => row.workName).slice(0, 6),
          clinics: count(remakes, (row) => names.get(row.clientId) ?? "-").slice(0, 6),
          recent: remakes
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
            .slice(0, 8)
            .map((row) => ({ id: row.id, caseNo: row.caseNo, of: row.remakeOf!.caseNo, clinic: names.get(row.clientId) ?? "-", patient: row.patientName, work: row.workName, reason: row.remakeOf!.reason, fault: row.remakeOf!.fault, chargeable: row.remakeOf!.chargeable, date: getClinicToday(timezone, new Date(row.createdAt)) })),
        },
        delivery: {
          delivered: delivered.length,
          averageDays: turnaround.length ? Math.round((turnaround.reduce((sum, value) => sum + value, 0) / turnaround.length) * 10) / 10 : null,
          late: lateCases,
          onTimePercent: delivered.filter((row) => row.dueDate).length ? Math.round((1 - lateCases / delivered.filter((row) => row.dueDate).length) * 100) : null,
        },
      };
    },

    /** The dues report as a PDF. Owner only. */
    /**
     * Everything with one clinic in a period, as a PDF: cases, what was billed and paid, remakes and
     * warranty claims, and what it owes now. Owner only.
     */
    async clientReport(staff: StaffRecord, clientId: string, range: { from?: string; to?: string }) {
      const lab = await labFor(staff, true);
      const client = await findDentalClient(lab.id, clientId);
      if (!client) throw new AppError(404, "Clinic not found");
      const timezone = lab.timezone || "Asia/Kolkata";
      const today = getClinicToday(timezone);
      const to = range.to && isValidIsoDate(range.to) ? range.to : today;
      const from = range.from && isValidIsoDate(range.from) ? range.from : `${to.slice(0, 7)}-01`;
      if (from > to) throw new AppError(400, "The start date is after the end date.");
      const day = (iso: string) => getClinicToday(timezone, new Date(iso));
      const inRange = (date: string) => date >= from && date <= to;
      const [allCases, allInvoices, profile, logo, email] = await Promise.all([
        listDentalCases({ labId: lab.id, clientId }, 5000),
        listDentalInvoices({ labId: lab.id, clientId }, 5000),
        findDentalLabProfile(lab.id),
        loadLabLogo(lab),
        ownerEmail(lab.id),
      ]);
      const cases = allCases.filter((row) => inRange(day(row.createdAt))).sort((a, b) => a.caseNo - b.caseNo);
      const invoices = allInvoices.filter((row) => row.status !== "draft" && row.status !== "cancelled");
      const billed = invoices.filter((row) => inRange(row.invoiceDate));
      const payments = invoices.flatMap((row) => row.payments.filter((payment) => inRange(payment.date)).map((payment) => ({ payment, invoiceNo: row.invoiceNo })));
      const claims = cases.filter((row) => row.remakeOf);
      const invoiceNo = new Map(allInvoices.map((row) => [row.id, row.invoiceNo]));
      const outstanding = round2(invoices.reduce((sum, row) => sum + row.balance, 0));
      const overdue = round2(invoices.filter((row) => row.balance > 0 && row.dueDate && row.dueDate < today).reduce((sum, row) => sum + row.balance, 0));
      const kind = (row: DentalCase) => (row.remakeOf?.type === "warranty" ? "Warranty" : row.remakeOf?.type === "exchange" ? "Exchange" : "Remake");
      const modes: Record<DentalInvoicePayment["mode"], string> = { cash: "Cash", upi: "UPI", bank: "Bank", cheque: "Cheque", other: "Other" };
      const pdf = await renderDentalReportPdf({
        lab,
        title: `Clinic report · ${client.name}`,
        subtitle: `${formatDentalDate(from)} to ${formatDentalDate(to)}${client.doctorName ? ` · ${client.doctorName}` : ""}${client.phone ? ` · ${client.phone}` : ""}`,
        summary: [
          ["Cases", String(cases.length)],
          ["Delivered", String(cases.filter((row) => row.deliveredAt).length)],
          ["Billed", money(billed.reduce((sum, row) => sum + row.total, 0))],
          ["Received", money(payments.reduce((sum, row) => sum + row.payment.amount, 0))],
          ["Owes now", money(outstanding)],
          ["Overdue", money(overdue)],
          ["Remakes / warranty", `${claims.filter((row) => row.remakeOf!.type !== "warranty").length} / ${claims.filter((row) => row.remakeOf!.type === "warranty").length}`],
          ["Units made", String(cases.reduce((sum, row) => sum + row.units, 0))],
        ],
        sections: [
          {
            title: "Cases",
            columns: [{ label: "Case", width: 42 }, { label: "Date", width: 68 }, { label: "Patient", width: 95 }, { label: "Work", width: 110 }, { label: "Teeth", width: 70 }, { label: "Status", width: 75 }, { label: "Delivered", width: 68 }, { label: "Invoice", width: 75 }],
            rows: cases.map((row) => [
              `#${row.caseNo}`,
              formatDentalDate(day(row.createdAt)),
              row.patientName,
              `${row.workName}${row.remakeOf ? ` (${kind(row).toLowerCase()})` : ""}`,
              row.teeth.join(", ") || row.arch || "-",
              STATUS_WORDS[row.status],
              row.deliveredAt ? formatDentalDate(day(row.deliveredAt)) : "-",
              row.invoiceId ? (invoiceNo.get(row.invoiceId) ?? "-") : "Not billed",
            ]),
            empty: "No cases in this period.",
          },
          {
            title: "Invoices",
            columns: [{ label: "Invoice", width: 100 }, { label: "Date", width: 80 }, { label: "Due", width: 80 }, { label: "Total", width: 85, align: "right" }, { label: "Paid", width: 85, align: "right" }, { label: "Balance", width: 85, align: "right" }],
            rows: billed.map((row) => [row.invoiceNo, formatDentalDate(row.invoiceDate), formatDentalDate(row.dueDate), money(row.total), money(row.paid), money(row.balance)]),
            totals: billed.length ? ["Total", "", "", money(billed.reduce((s, r) => s + r.total, 0)), money(billed.reduce((s, r) => s + r.paid, 0)), money(billed.reduce((s, r) => s + r.balance, 0))] : undefined,
            empty: "No invoices in this period.",
          },
          {
            title: "Payments received",
            columns: [{ label: "Date", width: 90 }, { label: "Invoice", width: 110 }, { label: "Mode", width: 90 }, { label: "Reference", width: 130 }, { label: "Amount", width: 95, align: "right" }],
            rows: payments.map(({ payment, invoiceNo: no }) => [formatDentalDate(payment.date), no, modes[payment.mode], payment.ref ?? "-", money(payment.amount)]),
            empty: "No payments in this period.",
          },
          {
            title: "Remakes, warranty and exchanges",
            columns: [{ label: "Case", width: 50 }, { label: "Of case", width: 55 }, { label: "Type", width: 70 }, { label: "Patient", width: 100 }, { label: "Reason", width: 140 }, { label: "Fault", width: 55 }, { label: "Charge", width: 60 }],
            rows: claims.map((row) => [`#${row.caseNo}`, `#${row.remakeOf!.caseNo}`, kind(row), row.patientName, row.remakeOf!.reason, FAULT_WORDS[row.remakeOf!.fault], row.remakeOf!.chargeable ? "Charged" : "Free"]),
            empty: "None in this period.",
          },
        ],
        ownerEmail: email,
        style: profile.invoice,
        logo,
      });
      const safe = client.name.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "clinic";
      return { pdf, fileName: `report-${safe}-${from}-to-${to}.pdf` };
    },

    async duesReport(staff: StaffRecord) {
      const report = await buildDuesReport(await labFor(staff, true));
      return { pdf: report.pdf, fileName: report.fileName };
    },

    /** The revenue report as a PDF: month by month, clinics, best work, delivery and remakes. Owner only. */
    async revenueReport(staff: StaffRecord, months = 12) {
      const lab = await labFor(staff, true);
      const data = await this.revenue(staff, months);
      const [profile, logo, email] = await Promise.all([findDentalLabProfile(lab.id), loadLabLogo(lab), ownerEmail(lab.id)]);
      const label = (key: string) => new Date(`${key}-01T00:00:00Z`).toLocaleDateString("en-IN", { month: "short", year: "numeric", timeZone: "UTC" });
      const sum = (pick: (row: (typeof data.monthly)[number]) => number) => data.monthly.reduce((total, row) => total + pick(row), 0);
      const first = data.monthly[0]!.month;
      const last = data.monthly.at(-1)!.month;
      const pdf = await renderDentalReportPdf({
        lab,
        title: "Revenue report",
        subtitle: `${label(first)} to ${label(last)} (${data.monthly.length} months)`,
        summary: [
          ["Billed", money(sum((row) => row.billed))],
          ["Collected", money(sum((row) => row.collected))],
          ["Outstanding now", money(data.totals.outstanding)],
          ["Cases delivered", String(sum((row) => row.cases))],
        ],
        sections: [
          {
            title: "Month by month",
            columns: [{ label: "Month", width: 90 }, { label: "Invoices", width: 60, align: "right" }, { label: "Cases", width: 55, align: "right" }, { label: "Billed", width: 95, align: "right" }, { label: "GST", width: 80, align: "right" }, { label: "Collected", width: 95, align: "right" }],
            rows: data.monthly.map((row) => [label(row.month), String(row.invoices), String(row.cases), money(row.billed), money(row.gst), money(row.collected)]),
            totals: ["Total", String(sum((row) => row.invoices)), String(sum((row) => row.cases)), money(sum((row) => row.billed)), money(sum((row) => row.gst)), money(sum((row) => row.collected))],
          },
          {
            title: "Clinics (all time)",
            columns: [{ label: "Clinic", width: 200 }, { label: "Invoices", width: 60, align: "right" }, { label: "Billed", width: 90, align: "right" }, { label: "Paid", width: 90, align: "right" }, { label: "Owes", width: 90, align: "right" }],
            rows: data.clients.map((row) => [row.name, String(row.invoices), money(row.billed), money(row.paid), money(row.outstanding)]),
            empty: "No invoices yet.",
          },
          {
            title: "Top work (all time)",
            columns: [{ label: "Work", width: 260 }, { label: "Units", width: 80, align: "right" }, { label: "Amount", width: 120, align: "right" }],
            rows: data.works.map((row) => [row.work, String(row.units), money(row.amount)]),
            empty: "Nothing billed yet.",
          },
          {
            title: "Delivery and remakes",
            columns: [{ label: "Measure", width: 260 }, { label: "Value", width: 160, align: "right" }],
            rows: [
              ["Cases delivered (all time)", String(data.delivery.delivered)],
              ["Average days to deliver", data.delivery.averageDays === null ? "-" : String(data.delivery.averageDays)],
              ["Delivered on time", data.delivery.onTimePercent === null ? "-" : `${data.delivery.onTimePercent}%`],
              ["Remakes in the period", String(data.remakes.total)],
              ["Remake rate", data.remakes.percent === null ? "-" : `${data.remakes.percent}%`],
              ["Remakes: lab / clinic / other fault", `${data.remakes.byFault.lab} / ${data.remakes.byFault.clinic} / ${data.remakes.byFault.other}`],
              ["Free remake work given", money(data.remakes.freeValue)],
            ],
          },
        ],
        ownerEmail: email,
        style: profile.invoice,
        logo,
      });
      return { pdf, fileName: `revenue-${first}-to-${last}.pdf` };
    },

    async clients(staff: StaffRecord) {
      const lab = await labFor(staff);
      return { clients: await listDentalClients(lab.id) };
    },

    /** A clinic the lab works for and bills: its own record in the lab, nothing shared with a clinic account. */
    async addClient(staff: StaffRecord, input: { name: string; doctorName?: string | null; phone?: string | null; email?: string | null; address?: string | null }) {
      const lab = await labFor(staff, true);
      const name = clean(input.name, 120);
      if (!name || name.length < 2) throw new AppError(400, "Enter the clinic's name.");
      const email = clean(input.email, 160)?.toLowerCase() ?? null;
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new AppError(400, "Enter a valid email.");
      const row: DentalLabClient = {
        id: randomUUID(),
        labId: lab.id,
        name,
        doctorName: clean(input.doctorName, 80),
        phone: input.phone?.trim() ? toE164(input.phone) : null,
        email,
        address: clean(input.address, 200),
        rateOverrides: {},
        active: true,
        createdAt: new Date().toISOString(),
        createdBy: staff.id,
      };
      await insertDentalClient(row);
      return row;
    },

    async updateClient(
      staff: StaffRecord,
      clientId: string,
      input: { name?: string; doctorName?: string | null; phone?: string | null; email?: string | null; address?: string | null; active?: boolean; rateOverrides?: Record<string, number> },
    ) {
      const lab = await labFor(staff, true);
      const client = await findDentalClient(lab.id, clientId);
      if (!client) throw new AppError(404, "Clinic not found");
      const patch: Partial<DentalLabClient> = {};
      if (input.name !== undefined) {
        const name = clean(input.name, 120);
        if (!name || name.length < 2) throw new AppError(400, "Enter the clinic's name.");
        patch.name = name;
      }
      if (input.doctorName !== undefined) patch.doctorName = clean(input.doctorName, 80);
      if (input.phone !== undefined) patch.phone = input.phone?.trim() ? toE164(input.phone) : null;
      if (input.email !== undefined) {
        const email = clean(input.email, 160)?.toLowerCase() ?? null;
        if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new AppError(400, "Enter a valid email.");
        patch.email = email;
      }
      if (input.address !== undefined) patch.address = clean(input.address, 200);
      if (input.active !== undefined) patch.active = input.active;
      if (input.rateOverrides) {
        const rates = new Set((await listDentalRates(lab.id)).map((rate) => rate.id));
        const overrides: Record<string, number> = {};
        for (const [rateId, value] of Object.entries(input.rateOverrides)) {
          if (!rates.has(rateId)) continue;
          if (!Number.isFinite(value) || value < 0 || value > 500000) throw new AppError(400, "Rates are 0 to ₹5,00,000.");
          overrides[rateId] = round2(value);
        }
        patch.rateOverrides = overrides;
      }
      await updateDentalClient(lab.id, clientId, patch);
      return (await findDentalClient(lab.id, clientId))!;
    },

    // ——— The lab's setup: materials and invoice style ———

    async profile(staff: StaffRecord) {
      const lab = await labFor(staff);
      const profile = await findDentalLabProfile(lab.id);
      return { materials: profile.materials, invoice: profile.invoice, automation: profile.automation, logoUrl: lab.logoUrl ?? null, suggestedMaterials: DEFAULT_DENTAL_MATERIALS };
    },

    /** Turn the desk's automations on or off. Owner only. */
    async saveAutomation(staff: StaffRecord, input: Partial<DentalLabAutomation>) {
      const lab = await labFor(staff, true);
      const current = (await findDentalLabProfile(lab.id)).automation;
      const next: DentalLabAutomation = {
        dailyDigest: input.dailyDigest ?? current.dailyDigest,
        weeklyDues: input.weeklyDues ?? current.weeklyDues,
        monthlyDrafts: input.monthlyDrafts ?? current.monthlyDrafts,
      };
      await saveDentalLabProfile(lab.id, { automation: next });
      await writeAudit({ clinicId: lab.id, actor: staff.id, action: "dental_lab.automation", entity: "dental_lab", entityId: lab.id, detail: JSON.stringify(next) });
      return next;
    },

    /**
     * Cron: each lab's automations, from 9 am its time, once per day / week / month: the morning
     * digest and Monday dues report to the owner, and last month's draft invoices on the 1st.
     */
    async runLabAutomations(now = new Date()) {
      const done = { digests: 0, duesReports: 0, drafts: 0 };
      for (const labId of await listLabsWithAutomation()) {
        const lab = await findClinicById(labId);
        if (!lab || lab.kind !== "dental_lab" || lab.deletedAt || (lab.status && lab.status !== "active")) continue;
        try {
          assertActiveSubscription(lab);
        } catch {
          continue;
        }
        const timeZone = lab.timezone || "Asia/Kolkata";
        const hour = Number(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hour12: false, timeZone }).format(now));
        if (hour < 9 || hour >= 20) continue;
        const today = getClinicToday(timeZone, now);
        const ownerRow = (await listClinicStaff(lab.id)).find((row) => row.role === "owner");
        const owner = ownerRow ? await findStaffById(ownerRow.id) : undefined;
        if (!owner?.email || owner.deletedAt) continue;
        const { automation } = await findDentalLabProfile(lab.id);
        const mail = (subject: string, lines: string[], attachment?: { filename: string; content: Buffer }) =>
          sendDentalLabEmail({ to: owner.email!, clinicId: lab.id, subject, greeting: `Good morning ${owner.name},`, lines, link: { label: "Open your lab desk", url: `${appUrl()}/dental-lab/cases` }, signOff: "ClinicTurn for dental labs", attachment: attachment ?? null }).catch(() => false);

        if (automation.monthlyDrafts && (await claimDentalAutomationRun(lab.id, "monthlyDrafts", today.slice(0, 7)))) {
          const monthStart = `${today.slice(0, 7)}-01`;
          const waiting = (await listDentalCases({ labId: lab.id, status: ["delivered"], uninvoiced: true }, 5000)).filter((row) => row.deliveredAt && getClinicToday(timeZone, new Date(row.deliveredAt)) < monthStart);
          const byClient = new Map<string, string[]>();
          for (const row of waiting) byClient.set(row.clientId, [...(byClient.get(row.clientId) ?? []), row.id]);
          const made: string[] = [];
          for (const [clientId, caseIds] of byClient) {
            for (let index = 0; index < caseIds.length; index += 100) {
              try {
                const draft = await api.createInvoice(owner, { clientId, caseIds: caseIds.slice(index, index + 100) });
                made.push(`${draft.invoiceNo}: ${draft.clientName ?? "clinic"}, ${draft.items.length} case${draft.items.length === 1 ? "" : "s"}, ${money(draft.total)}`);
              } catch {
                // A clinic that is no longer active, say: its cases wait for the lab.
              }
            }
          }
          if (made.length) {
            done.drafts += made.length;
            await mail(`${made.length} draft invoice${made.length === 1 ? "" : "s"} ready to check and send`, ["Last month's delivered cases are billed as drafts, one per clinic:", ...made, "Check them on the Invoices page and send them to the clinics."]);
          }
        }

        const monday = (() => {
          const date = new Date(`${today}T00:00:00Z`);
          date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
          return date.toISOString().slice(0, 10);
        })();
        if (automation.weeklyDues && today === monday && (await claimDentalAutomationRun(lab.id, "weeklyDues", monday))) {
          const report = await buildDuesReport(lab);
          if (report.outstanding > 0) {
            done.duesReports++;
            const top = report.clinics.slice(0, 5).map((row) => `${row.name}: ${money(row.outstanding)}${row.overdue > 0 ? ` (${money(row.overdue)} overdue)` : ""}`);
            await mail(`Dues this week: ${money(report.outstanding)} outstanding, ${money(report.overdue)} overdue`, [`${report.unpaid} unpaid invoices. Clinics that owe the most:`, ...top, "The full dues report is attached."], { filename: report.fileName, content: report.pdf });
          }
        }

        if (automation.dailyDigest && (await claimDentalAutomationRun(lab.id, "dailyDigest", today))) {
          const open = await listDentalCases({ labId: lab.id, status: ["received", "in_progress", "trial", "rework"] }, 5000);
          const dueToday = open.filter((row) => row.dueDate === today);
          const late = open.filter((row) => row.dueDate && row.dueDate < today);
          const toBill = (await listDentalCases({ labId: lab.id, status: ["delivered"], uninvoiced: true }, 5000)).length;
          const overdue = (await listDentalInvoices({ labId: lab.id }, 5000)).filter((row) => remindable(row) && row.dueDate && row.dueDate < today);
          const overdueMoney = overdue.reduce((sum, row) => sum + row.balance, 0);
          const lines = [
            ...(dueToday.length ? [`Due today (${dueToday.length}): ${dueToday.slice(0, 8).map((row) => `#${row.caseNo} ${row.patientName}, ${row.workName}`).join("; ")}`] : []),
            ...(late.length ? [`Late (${late.length}): ${late.slice(0, 8).map((row) => `#${row.caseNo} ${row.patientName} (due ${formatDentalDate(row.dueDate)})`).join("; ")}`] : []),
            ...(toBill ? [`${toBill} delivered case${toBill === 1 ? " is" : "s are"} not billed yet.`] : []),
            ...(overdue.length ? [`${overdue.length} invoice${overdue.length === 1 ? " is" : "s are"} overdue: ${money(overdueMoney)}.`] : []),
          ];
          // Nothing to say, nothing sent.
          if (lines.length) {
            done.digests++;
            await mail(`Today at ${lab.name}: ${dueToday.length} due, ${late.length} late`, [`On the bench: ${open.length} open case${open.length === 1 ? "" : "s"}.`, ...lines]);
          }
        }
      }
      return done;
    },

    async saveMaterials(staff: StaffRecord, materials: string[]) {
      const lab = await labFor(staff, true);
      const seen = new Set<string>();
      const list: string[] = [];
      for (const raw of materials) {
        const name = clean(raw, 60);
        if (!name || seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        list.push(name);
      }
      if (list.length > 60) throw new AppError(400, "Keep up to 60 materials.");
      await saveDentalLabProfile(lab.id, { materials: list });
      return this.profile(staff);
    },

    async saveInvoiceStyle(staff: StaffRecord, input: Partial<DentalInvoiceStyle>) {
      const lab = await labFor(staff, true);
      const current = await findDentalLabProfile(lab.id);
      await saveDentalLabProfile(lab.id, { invoice: cleanStyle(input, current.invoice) });
      await writeAudit({ clinicId: lab.id, actor: staff.id, action: "dental_lab.invoice_style", entity: "clinic", entityId: lab.id, detail: null });
      return this.profile(staff);
    },

    /** A sample invoice in the lab's style (or a style being tried out), to check the look before sending. */
    async invoicePreview(staff: StaffRecord, draft?: Partial<DentalInvoiceStyle>) {
      const lab = await labFor(staff, true);
      const profile = await findDentalLabProfile(lab.id);
      const style = draft ? cleanStyle(draft, profile.invoice) : profile.invoice;
      const today = getClinicToday(lab.timezone || "Asia/Kolkata");
      const sample = (service: string, details: string, units: number, rate: number, caseNo: number): DentalInvoiceItem => ({
        caseId: null,
        caseNo,
        service,
        details,
        deliveryDate: today,
        units,
        rate,
        amount: units * rate,
      });
      const items = [sample("Zirconia crown", "Case #101 · Patient: R. Shah · Teeth 11, 21 · Shade A2", 2, 1800, 101), sample("PFM bridge unit", "Case #102 · Patient: A. Mehta · Teeth 45–47 · Shade A3", 3, 900, 102)];
      const subtotal = items.reduce((sum, item) => sum + item.amount, 0);
      const gstRate = lab.gstin ? 5 : 0;
      const gst = round2((subtotal * gstRate) / 100);
      const invoice = {
        id: "preview",
        labId: lab.id,
        clientId: "preview",
        invoiceNo: `${(lab.invoicePrefix?.trim() || "LAB").slice(0, 12)}-SAMPLE`,
        invoiceDate: today,
        dueDate: today,
        items,
        subtotal,
        discount: 0,
        gstRate,
        gstMode: "intra",
        cgst: round2(gst / 2),
        sgst: round2(gst / 2),
        igst: 0,
        total: subtotal + gst,
        paid: 0,
        balance: subtotal + gst,
        payments: [],
        notes: "This is a sample. Your real invoices use your cases and clinics.",
        status: "sent",
      } as unknown as DentalInvoice;
      const client = { id: "preview", labId: lab.id, name: "Sample Dental Clinic", doctorName: "Dr. Sample", address: "Clinic address prints here", phone: null, email: null, rateOverrides: {}, active: true, createdAt: today, createdBy: staff.id } as DentalLabClient;
      const [logo, email] = await Promise.all([loadLabLogo(lab), ownerEmail(lab.id)]);
      return { pdf: await renderDentalInvoicePdf({ lab, client, invoice, ownerEmail: email, style, logo }), fileName: "invoice-sample.pdf" };
    },

    /** A clinic's account statement for a period: brought forward, invoices, payments, balance. Owner only. */
    async clientStatement(staff: StaffRecord, clientId: string, range: { from?: string; to?: string }) {
      const lab = await labFor(staff, true);
      const client = await findDentalClient(lab.id, clientId);
      if (!client) throw new AppError(404, "Clinic not found");
      const today = getClinicToday(lab.timezone || "Asia/Kolkata");
      const to = range.to && isValidIsoDate(range.to) ? range.to : today;
      const from = range.from && isValidIsoDate(range.from) ? range.from : `${to.slice(0, 7)}-01`;
      if (from > to) throw new AppError(400, "The start date is after the end date.");
      const invoices = (await listDentalInvoices({ labId: lab.id, clientId }, 5000)).filter((row) => row.status !== "draft" && row.status !== "cancelled");
      let opening = 0;
      const rows: DentalStatementRow[] = [];
      const modes: Record<DentalInvoicePayment["mode"], string> = { cash: "Cash", upi: "UPI", bank: "Bank", cheque: "Cheque", other: "Other" };
      for (const invoice of invoices) {
        if (invoice.invoiceDate < from) opening += invoice.total;
        else if (invoice.invoiceDate <= to) {
          const cases = invoice.items.length;
          rows.push({ date: invoice.invoiceDate, particulars: `Invoice ${invoice.invoiceNo} · ${cases} item${cases === 1 ? "" : "s"}`, debit: invoice.total, credit: 0 });
        }
        for (const payment of invoice.payments) {
          if (payment.date < from) opening -= payment.amount;
          else if (payment.date <= to) rows.push({ date: payment.date, particulars: `Payment · ${modes[payment.mode]}${payment.ref ? ` · ${payment.ref}` : ""} (${invoice.invoiceNo})`, debit: 0, credit: payment.amount });
        }
      }
      // Invoices before payments on the same day.
      rows.sort((a, b) => a.date.localeCompare(b.date) || b.debit - a.debit);
      const overdue = round2(invoices.filter((row) => row.balance > 0 && row.dueDate && row.dueDate < today).reduce((sum, row) => sum + row.balance, 0));
      const [profile, logo, email] = await Promise.all([findDentalLabProfile(lab.id), loadLabLogo(lab), ownerEmail(lab.id)]);
      const pdf = await renderDentalStatementPdf({ lab, client, from, to, opening: round2(opening), rows, overdue, ownerEmail: email, style: profile.invoice, logo });
      const safe = client.name.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "clinic";
      return { pdf, fileName: `statement-${safe}-${from}-to-${to}.pdf` };
    },

    async rates(staff: StaffRecord) {
      const lab = await labFor(staff);
      return { rates: await listDentalRates(lab.id) };
    },

    async saveRate(staff: StaffRecord, rateId: string | null, input: { name: string; material?: string | null; unit: DentalLabRate["unit"]; rate: number; active?: boolean; warrantyMonths?: number | null }) {
      const lab = await labFor(staff, true);
      const name = clean(input.name, 80);
      if (!name || name.length < 2) throw new AppError(400, "Enter the work, like Zirconia crown.");
      if (!Number.isFinite(input.rate) || input.rate < 0 || input.rate > 500000) throw new AppError(400, "Enter the rate in rupees.");
      if (!["tooth", "arch", "set", "piece"].includes(input.unit)) throw new AppError(400, "Choose what one unit is.");
      const warranty = input.warrantyMonths ?? null;
      if (warranty !== null && (!Number.isInteger(warranty) || warranty < 0 || warranty > 240)) throw new AppError(400, "Warranty is 0 to 240 months.");
      const fields = { name, material: clean(input.material, 60), unit: input.unit, rate: round2(input.rate), active: input.active !== false, warrantyMonths: warranty || null };
      if (rateId) {
        if (!(await findDentalRate(lab.id, rateId))) throw new AppError(404, "Rate not found");
        await updateDentalRate(lab.id, rateId, fields);
        return (await findDentalRate(lab.id, rateId))!;
      }
      const row: DentalLabRate = { id: randomUUID(), labId: lab.id, ...fields, createdAt: new Date().toISOString() };
      await insertDentalRate(row);
      return row;
    },

    async labCases(staff: StaffRecord, filter: { status?: DentalCaseStatus; clientId?: string; uninvoiced?: boolean }) {
      const lab = await labFor(staff);
      const [rows, clients] = await Promise.all([
        listDentalCases({ labId: lab.id, clientId: filter.clientId, status: filter.status ? [filter.status] : undefined, uninvoiced: filter.uninvoiced }),
        listDentalClients(lab.id),
      ]);
      const names = new Map(clients.map((client) => [client.id, client.name]));
      return { cases: rows.map((row) => ({ ...caseView(row), clientName: names.get(row.clientId) ?? "-" })) };
    },

    /**
     * Find any work the lab has made: by patient, doctor, work, material, shade, case or invoice
     * number, clinic, tooth, and the day it was entered or delivered; with its warranty.
     */
    async searchCases(
      staff: StaffRecord,
      filter: { q?: string; clientId?: string; tooth?: number; material?: string; from?: string; to?: string; on?: "entered" | "delivered"; warranty?: "active" | "ended"; claims?: boolean },
    ) {
      const lab = await labFor(staff);
      const timezone = lab.timezone || "Asia/Kolkata";
      const today = getClinicToday(timezone);
      const [rows, clients, invoices] = await Promise.all([listDentalCases({ labId: lab.id, clientId: filter.clientId }, 10000), listDentalClients(lab.id), listDentalInvoices({ labId: lab.id }, 10000)]);
      const names = new Map(clients.map((client) => [client.id, client.name]));
      const invoiceNo = new Map(invoices.map((row) => [row.id, row.invoiceNo]));
      const words = (filter.q ?? "").toLowerCase().replace(/^#/, "").split(/\s+/).filter(Boolean);
      const material = filter.material?.trim().toLowerCase();
      const results = [];
      for (const row of rows) {
        if (filter.tooth && !row.teeth.includes(filter.tooth)) continue;
        if (material && !`${row.material ?? ""} ${row.workName}`.toLowerCase().includes(material)) continue;
        if (filter.claims && !row.remakeOf) continue;
        const entered = getClinicToday(timezone, new Date(row.createdAt));
        const delivered = row.deliveredAt ? getClinicToday(timezone, new Date(row.deliveredAt)) : null;
        const date = filter.on === "delivered" ? delivered : entered;
        if ((filter.from || filter.to) && !date) continue;
        if (filter.from && date! < filter.from) continue;
        if (filter.to && date! > filter.to) continue;
        const warranty = warrantyOf(row, today);
        if (filter.warranty === "active" && !warranty.active) continue;
        if (filter.warranty === "ended" && (warranty.active || !warranty.until)) continue;
        const clientName = names.get(row.clientId) ?? "-";
        const no = row.invoiceId ? (invoiceNo.get(row.invoiceId) ?? null) : null;
        if (words.length) {
          const hay = [String(row.caseNo), row.patientName, row.doctorName ?? "", row.workName, row.material ?? "", row.shade ?? "", row.notes ?? "", clientName, no ?? "", row.remakeOf?.reason ?? ""].join(" ").toLowerCase();
          if (!words.every((word) => hay.includes(word))) continue;
        }
        results.push({ ...caseView(row), clientName, invoiceNo: no, enteredOn: entered, deliveredOn: delivered, warranty });
        if (results.length >= 300) break;
      }
      return { cases: results, total: results.length, capped: results.length >= 300 };
    },

    async labCase(staff: StaffRecord, caseId: string) {
      const lab = await labFor(staff);
      const row = await findDentalCase(caseId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Case not found");
      const [client, invoice] = await Promise.all([findDentalClient(lab.id, row.clientId), row.invoiceId ? findDentalInvoice(row.invoiceId) : null]);
      return { ...caseView(row), clientName: client?.name ?? "-", invoiceNo: invoice?.invoiceNo ?? null };
    },

    async labAddCase(staff: StaffRecord, input: CaseInput & { clientId: string }) {
      const lab = await labFor(staff);
      const client = await findDentalClient(lab.id, input.clientId);
      if (!client) throw new AppError(404, "Choose the clinic.");
      const row = await createCase(lab, client, input, staff);
      return { ...caseView(row), clientName: client.name };
    },

    async setCaseStatus(staff: StaffRecord, caseId: string, input: { status: DentalCaseStatus; note?: string | null }) {
      const lab = await labFor(staff);
      const row = await findDentalCase(caseId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Case not found");
      if (!DENTAL_CASE_STATUSES.includes(input.status)) throw new AppError(400, "Choose the next step.");
      if (!NEXT_STEPS[row.status].includes(input.status)) {
        throw new AppError(409, `A case that is "${STATUS_WORDS[row.status]}" cannot move to "${STATUS_WORDS[input.status]}".`);
      }
      if (input.status === "cancelled" && row.invoiceId) throw new AppError(409, "This case is on an invoice. Cancel the invoice first.");
      const now = new Date().toISOString();
      const note = clean(input.note, 300);
      await updateDentalCase(
        row.id,
        { status: input.status, ...(input.status === "delivered" ? { deliveredAt: now } : {}) },
        { timeline: { status: input.status, at: now, by: staff.id, byName: staff.name, note } },
      );
      const client = await findDentalClient(lab.id, row.clientId);
      let notified: "whatsapp" | "email" | "none" = "none";
      // The clinic hears of the steps that matter to it: received, trial, dispatched, delivered, cancelled.
      if (client && input.status !== "in_progress") {
        notified = await tellClinic(lab, client, {
          template: "dental_lab_case_update",
          params: [client.name, String(row.caseNo), row.patientName, row.workName, STATUS_WORDS[input.status], note ? `${lab.name}: ${note}` : lab.name],
          subject: `Case ${row.caseNo} (${row.patientName}): ${STATUS_WORDS[input.status]}`,
          lines: [`Case ${row.caseNo} for ${row.patientName} (${row.workName}) is now: ${STATUS_WORDS[input.status]}.`, ...(note ? [`Note from the lab: ${note}`] : [])],
        });
      }
      const updated = (await findDentalCase(row.id))!;
      return { ...caseView(updated), clientName: client?.name ?? "-", notified };
    },

    /**
     * The work came back and must be made again: a new case for the same patient and work, linked
     * to the first, with the reason and whose fault it was. The lab's own mistakes are not charged
     * (unless the lab says otherwise); the clinic is told the remake has started.
     */
    async remakeCase(
      staff: StaffRecord,
      caseId: string,
      input: {
        type?: DentalRemakeType;
        reason: string;
        fault?: DentalRemakeFault;
        chargeable?: boolean;
        /** For an exchange: the different work from the price list. */
        rateId?: string | null;
        dueDate?: string | null;
        urgent?: boolean;
        notes?: string | null;
      },
    ) {
      const lab = await labFor(staff);
      const type: DentalRemakeType = input.type === "warranty" || input.type === "exchange" ? input.type : "remake";
      const row = await findDentalCase(caseId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Case not found");
      if (!["trial", "dispatched", "delivered", "rework"].includes(row.status)) {
        throw new AppError(409, "Only work that went to the clinic (trial, dispatched or delivered) can be remade.");
      }
      const reason = clean(input.reason, 120);
      if (!reason) throw new AppError(400, "Say why it is being remade, like Shade mismatch or Loose fit.");
      // A warranty claim is the lab's to stand behind: free, and only while the warranty runs.
      const fault: DentalRemakeFault = type === "warranty" ? "lab" : (input.fault ?? "lab");
      if (!["lab", "clinic", "other"].includes(fault)) throw new AppError(400, "Choose whose fault it was.");
      if (type === "warranty") {
        const warranty = warrantyOf(row, getClinicToday(lab.timezone || "Asia/Kolkata"));
        if (!warranty.months) throw new AppError(409, "This work has no warranty. Use Remake instead.");
        if (!row.deliveredAt) throw new AppError(409, "The warranty starts when the work is delivered.");
        if (!warranty.active) throw new AppError(409, `The warranty ended on ${formatDentalDate(warranty.until)}. Use Remake and charge it if you like.`);
      }
      if (input.dueDate && !isValidIsoDate(input.dueDate)) throw new AppError(400, "Pick a valid due date.");
      const client = await findDentalClient(lab.id, row.clientId);
      if (!client) throw new AppError(404, "Clinic not found");
      // An exchange may be for different work: its name, material, rate and warranty come from the price list.
      let swap: Partial<DentalCase> = {};
      if (type === "exchange" && input.rateId && input.rateId !== row.rateId) {
        const rate = await findDentalRate(lab.id, input.rateId);
        if (!rate || !rate.active) throw new AppError(400, "That work is not on the price list any more.");
        swap = { rateId: rate.id, workName: rate.name, material: rate.material, warrantyMonths: rate.warrantyMonths ?? null };
      }
      const now = new Date().toISOString();
      // A warranty claim is free; an exchange (the clinic asked for other work) is charged unless the lab says not.
      const chargeable = type === "warranty" ? false : (input.chargeable ?? (type === "exchange" ? true : fault !== "lab"));
      const remake: DentalCase = {
        ...row,
        ...swap,
        id: randomUUID(),
        caseNo: await nextDentalNumber(`${lab.id}:case`),
        dueDate: input.dueDate || null,
        urgent: input.urgent ?? true,
        notes: clean(input.notes, 600) ?? row.notes,
        status: "received",
        timeline: [{ status: "received", at: now, by: staff.id, byName: staff.name, note: `${TYPE_WORDS[type]} of case ${row.caseNo}: ${reason}` }],
        files: [],
        invoiceId: null,
        deliveredAt: null,
        remakeOf: { type, caseId: row.id, caseNo: row.caseNo, reason, fault, chargeable },
        remadeAs: [],
        createdAt: now,
        updatedAt: now,
      };
      await insertDentalCase(remake);
      await updateDentalCase(row.id, { remadeAs: [...(row.remadeAs ?? []), remake.caseNo] }, { timeline: { status: row.status, at: now, by: staff.id, byName: staff.name, note: `${type === "warranty" ? "Returned under warranty, replaced" : type === "exchange" ? "Returned and exchanged" : "Remade"} as case ${remake.caseNo}: ${reason}` } });
      await writeAudit({ clinicId: lab.id, actor: staff.id, action: "dental_case.remake", entity: "dental_case", entityId: remake.id, detail: `${type} ${row.caseNo} → ${remake.caseNo} (${fault})` });
      const notified = await tellClinic(lab, client, {
        template: "dental_lab_case_update",
        params: [client.name, String(remake.caseNo), remake.patientName, remake.workName, `${TYPE_WORDS[type]} started`, `${lab.name}: ${TYPE_WORDS[type].toLowerCase()} of case ${row.caseNo} (${reason})`],
        subject: `Case ${remake.caseNo} (${remake.patientName}): ${TYPE_WORDS[type].toLowerCase()} of case ${row.caseNo}`,
        lines: [
          type === "exchange"
            ? `${lab.name} has taken back case ${row.caseNo} for ${remake.patientName} and is making ${remake.workName} in its place, as case ${remake.caseNo}.`
            : `${lab.name} is making case ${row.caseNo} for ${remake.patientName} (${remake.workName}) again${type === "warranty" ? " under warranty" : ""}, as case ${remake.caseNo}.`,
          `Reason: ${reason}.`,
          chargeable ? "This work is charged." : "This work is free of charge.",
        ],
      });
      return { ...caseView(remake), clientName: client.name, notified };
    },

    /** A printable slip for the case: goes with the work through the lab. */
    async caseSlip(staff: StaffRecord, caseId: string) {
      const lab = await labFor(staff);
      const row = await findDentalCase(caseId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Case not found");
      const [client, profile, logo, email] = await Promise.all([findDentalClient(lab.id, row.clientId), findDentalLabProfile(lab.id), loadLabLogo(lab), ownerEmail(lab.id)]);
      const pdf = await renderDentalCaseSlipPdf({ lab, caseRow: row, clientName: client?.name ?? "-", statusLabel: STATUS_WORDS[row.status], ownerEmail: email, style: profile.invoice, logo });
      return { pdf, fileName: `case-${row.caseNo}.pdf` };
    },

    async labAddFile(staff: StaffRecord, caseId: string, input: { fileName: string; data: string }) {
      const lab = await labFor(staff);
      const row = await findDentalCase(caseId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Case not found");
      return addFile(row, staff, input);
    },

    async labFile(staff: StaffRecord, caseId: string, fileId: string) {
      const lab = await labFor(staff);
      const row = await findDentalCase(caseId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Case not found");
      const file = await findDentalFile(caseId, fileId);
      if (!file) throw new AppError(404, "File not found");
      return file;
    },

    async labInvoices(staff: StaffRecord, filter: { clientId?: string }) {
      const lab = await labFor(staff, true);
      const [rows, clients] = await Promise.all([listDentalInvoices({ labId: lab.id, clientId: filter.clientId }), listDentalClients(lab.id)]);
      const names = new Map(clients.map((client) => [client.id, client.name]));
      return { invoices: rows.map((row) => ({ ...row, clientName: names.get(row.clientId) ?? "-" })) };
    },

    async labInvoice(staff: StaffRecord, invoiceId: string) {
      const lab = await labFor(staff, true);
      const row = await findDentalInvoice(invoiceId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Invoice not found");
      const client = await findDentalClient(lab.id, row.clientId);
      return { ...row, clientName: client?.name ?? "-" };
    },

    /** A bill for a clinic: its cases at the agreed rates, plus any extra lines, with optional GST. */
    async createInvoice(staff: StaffRecord, input: InvoiceInput) {
      const lab = await labFor(staff, true);
      const client = await findDentalClient(lab.id, input.clientId);
      if (!client) throw new AppError(404, "Choose the clinic.");
      const caseIds = [...new Set(input.caseIds)];
      const extras = input.extraItems ?? [];
      if (caseIds.length === 0 && extras.length === 0) throw new AppError(400, "Pick the cases to bill, or add a line.");
      if (caseIds.length + extras.length > 100) throw new AppError(400, "An invoice holds up to 100 lines.");
      const rates = new Map((await listDentalRates(lab.id)).map((rate) => [rate.id, rate]));
      const items: DentalInvoiceItem[] = [];
      for (const caseId of caseIds) {
        const row = await findDentalCase(caseId);
        if (!row || row.labId !== lab.id || row.clientId !== client.id) throw new AppError(400, "A case is not this clinic's.");
        if (row.invoiceId) throw new AppError(409, `Case ${row.caseNo} is already on an invoice.`);
        if (row.status === "cancelled") throw new AppError(409, `Case ${row.caseNo} was cancelled.`);
        const rate = row.rateId ? rates.get(row.rateId) : undefined;
        // A remake the lab made for its own mistake is not charged.
        const free = Boolean(row.remakeOf && !row.remakeOf.chargeable);
        const unitRate = rate && !free ? rateFor(rate, client) : 0;
        items.push({
          caseId: row.id,
          caseNo: row.caseNo,
          service: row.workName,
          details: row.remakeOf ? `${TYPE_WORDS[row.remakeOf.type ?? "remake"]} of case ${row.remakeOf.caseNo}${free ? " (no charge)" : ""} · ${caseDetails(row)}` : caseDetails(row),
          // The lab's own calendar day: a case delivered at 00:10 IST is that day, not the UTC day before.
          deliveryDate: getClinicToday(lab.timezone || "Asia/Kolkata", new Date(row.deliveredAt ?? row.updatedAt)),
          units: row.units,
          rate: unitRate,
          amount: round2(unitRate * row.units),
        });
      }
      for (const extra of extras) {
        const service = clean(extra.service, 80);
        if (!service) throw new AppError(400, "Each line needs a name.");
        if (!Number.isInteger(extra.units) || extra.units < 1 || extra.units > 999) throw new AppError(400, "Units are 1 to 999.");
        if (!Number.isFinite(extra.rate) || extra.rate < 0 || extra.rate > 500000) throw new AppError(400, "Enter the rate in rupees.");
        if (extra.deliveryDate && !isValidIsoDate(extra.deliveryDate)) throw new AppError(400, "Pick a valid delivery date.");
        items.push({ caseId: null, caseNo: null, service, details: clean(extra.details, 160), deliveryDate: extra.deliveryDate || null, units: extra.units, rate: round2(extra.rate), amount: round2(extra.rate * extra.units) });
      }
      const today = getClinicToday(lab.timezone || "Asia/Kolkata");
      const invoiceDate = input.invoiceDate && isValidIsoDate(input.invoiceDate) ? input.invoiceDate : today;
      if (input.dueDate && !isValidIsoDate(input.dueDate)) throw new AppError(400, "Pick a valid due date.");
      if (input.dueDate && input.dueDate < invoiceDate) throw new AppError(400, "The due date is before the invoice date.");
      // No date given: 15 days to pay, so an unpaid bill shows as overdue after that.
      const dueDate = input.dueDate || new Date(Date.parse(`${invoiceDate}T00:00:00Z`) + INVOICE_DUE_DAYS * 86_400_000).toISOString().slice(0, 10);
      const discount = round2(Math.max(0, input.discount ?? 0));
      const gstRate = input.gstRate ?? 0;
      if (![0, 5, 12, 18].includes(gstRate)) throw new AppError(400, "GST is 0, 5, 12 or 18%.");
      if (gstRate > 0 && !lab.gstin) throw new AppError(400, "Add the lab's GSTIN in Settings before charging GST.");
      const gstMode = input.gstMode === "inter" ? "inter" : "intra";
      const totals = invoiceTotals(items, discount, gstRate, gstMode, 0);
      if (discount > totals.subtotal) throw new AppError(400, "The discount is more than the bill.");
      const prefix = (lab.invoicePrefix?.trim() || "LAB").replace(/[^A-Za-z0-9-]/g, "").slice(0, 12) || "LAB";
      const year = invoiceDate.slice(0, 4);
      const seq = await nextDentalNumber(`${lab.id}:invoice:${year}`);
      const now = new Date().toISOString();
      const invoice: DentalInvoice = {
        id: randomUUID(),
        labId: lab.id,
        clientId: client.id,
        invoiceNo: `${prefix}-${year}-${String(seq).padStart(3, "0")}`,
        invoiceDate,
        dueDate,
        items,
        discount,
        gstRate,
        gstMode,
        ...totals,
        payments: [],
        status: "draft",
        notes: clean(input.notes, 400),
        sentAt: null,
        createdAt: now,
        updatedAt: now,
      };
      const taken = await setCasesInvoice(lab.id, caseIds, invoice.id);
      if (taken !== caseIds.length) {
        await setCasesInvoice(lab.id, caseIds, null, invoice.id);
        throw new AppError(409, "A case was just billed on another invoice. Reload and try again.");
      }
      await insertDentalInvoice(invoice);
      await writeAudit({ clinicId: lab.id, actor: staff.id, action: "dental_invoice.create", entity: "dental_invoice", entityId: invoice.id, detail: `${invoice.invoiceNo} · ₹${invoice.total}` });
      let notified: "whatsapp" | "email" | "none" | null = null;
      if (input.send) {
        await updateDentalInvoice(invoice.id, { status: "sent", sentAt: now });
        notified = await sendInvoice(lab, { ...invoice, status: "sent", sentAt: now });
      }
      return { ...(await findDentalInvoice(invoice.id))!, clientName: client.name, notified };
    },

    async sendInvoice(staff: StaffRecord, invoiceId: string) {
      const lab = await labFor(staff, true);
      const row = await findDentalInvoice(invoiceId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Invoice not found");
      if (row.status === "cancelled") throw new AppError(409, "This invoice was cancelled.");
      const now = new Date().toISOString();
      const status = row.status === "draft" ? "sent" : row.status;
      await updateDentalInvoice(row.id, { status, sentAt: now });
      const notified = await sendInvoice(lab, { ...row, status, sentAt: now });
      return { ...(await findDentalInvoice(row.id))!, notified };
    },

    /** The lab reminds a clinic of an unpaid invoice now. */
    async remindInvoice(staff: StaffRecord, invoiceId: string) {
      const lab = await labFor(staff, true);
      const row = await findDentalInvoice(invoiceId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Invoice not found");
      if (!remindable(row)) throw new AppError(400, "Only a sent invoice with a balance can be reminded.");
      const today = getClinicToday(lab.timezone || "Asia/Kolkata");
      const notified = await sendReminder(lab, row, today);
      if (notified === "none") throw new AppError(400, "This clinic has no phone or email to remind. Add one on the Clinics page.");
      await updateDentalInvoice(row.id, { lastRemindedAt: new Date().toISOString() });
      await writeAudit({ clinicId: lab.id, actor: staff.id, action: "dental_invoice.remind", entity: "dental_invoice", entityId: row.id, detail: row.invoiceNo });
      return { ...(await findDentalInvoice(row.id))!, notified };
    },

    /**
     * Cron: overdue invoices of labs that turned auto reminders on get a reminder 1, 7, 15 and 30
     * days after the due date, between 10 am and 7 pm the lab's time, never twice in a day.
     */
    async sendOverdueReminders(now = new Date()) {
      let sent = 0;
      for (const labId of await listLabsWithAutoReminders()) {
        const lab = await findClinicById(labId);
        if (!lab || lab.kind !== "dental_lab" || lab.deletedAt || (lab.status && lab.status !== "active")) continue;
        try {
          assertActiveSubscription(lab);
        } catch {
          continue; // A lab whose plan ended sends nothing.
        }
        const timeZone = lab.timezone || "Asia/Kolkata";
        const hour = Number(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hour12: false, timeZone }).format(now));
        if (hour < 10 || hour >= 19) continue;
        const today = getClinicToday(timeZone, now);
        for (const row of await listDentalInvoices({ labId }, 1000)) {
          if (!remindable(row) || !row.dueDate || row.dueDate >= today) continue;
          const count = row.reminderCount ?? 0;
          const step = REMINDER_DAYS[count];
          if (step === undefined || daysBetween(row.dueDate, today) < step) continue;
          if (row.lastRemindedAt && getClinicToday(timeZone, new Date(row.lastRemindedAt)) === today) continue;
          // Marked first: a slow send never sends the same step twice on the next run.
          await updateDentalInvoice(row.id, { reminderCount: count + 1, lastRemindedAt: now.toISOString() });
          const channel = await sendReminder(lab, row, today).catch(() => "none" as const);
          if (channel !== "none") sent++;
        }
      }
      return { sent };
    },

    async labRecordPayment(staff: StaffRecord, invoiceId: string, input: PaymentInput) {
      const lab = await labFor(staff, true);
      const row = await findDentalInvoice(invoiceId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Invoice not found");
      return this.recordPayment(row, staff, input, "lab", lab.timezone);
    },

    async recordPayment(row: DentalInvoice, staff: StaffRecord, input: PaymentInput, by: "lab", timezone: string | null | undefined) {
      if (row.status === "cancelled" || row.status === "draft") throw new AppError(409, "Payments go on a sent invoice.");
      const amount = round2(input.amount);
      if (!Number.isFinite(amount) || amount <= 0) throw new AppError(400, "Enter the amount paid.");
      if (amount > row.balance + 0.001) throw new AppError(400, `The balance is only ₹${row.balance.toLocaleString("en-IN")}.`);
      const date = input.date && isValidIsoDate(input.date) ? input.date : getClinicToday(timezone || "Asia/Kolkata");
      const payment: DentalInvoicePayment = {
        id: randomUUID(),
        date,
        amount,
        mode: input.mode,
        ref: clean(input.ref, 60),
        recordedBy: by,
        recordedByName: staff.name,
        at: new Date().toISOString(),
      };
      const payments = [...row.payments, payment];
      const totals = invoiceTotals(row.items, row.discount, row.gstRate, row.gstMode, payments.reduce((sum, item) => sum + item.amount, 0));
      await updateDentalInvoice(row.id, { payments, paid: totals.paid, balance: totals.balance, status: statusAfterPayment(row, totals) });
      return (await findDentalInvoice(row.id))!;
    },

    async cancelInvoice(staff: StaffRecord, invoiceId: string) {
      const lab = await labFor(staff, true);
      const row = await findDentalInvoice(invoiceId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Invoice not found");
      if (row.status === "cancelled") return row;
      if (row.paid > 0) throw new AppError(409, "This invoice has payments on it. Record a refund outside ClinicTurn first.");
      await updateDentalInvoice(row.id, { status: "cancelled" });
      // Its cases can go on a new invoice.
      await setCasesInvoice(lab.id, row.items.flatMap((item) => (item.caseId ? [item.caseId] : [])), null, row.id);
      await writeAudit({ clinicId: lab.id, actor: staff.id, action: "dental_invoice.cancel", entity: "dental_invoice", entityId: row.id, detail: row.invoiceNo });
      return (await findDentalInvoice(row.id))!;
    },

    async labInvoicePdf(staff: StaffRecord, invoiceId: string) {
      const lab = await labFor(staff, true);
      const row = await findDentalInvoice(invoiceId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Invoice not found");
      return { pdf: await invoicePdf(row), fileName: `${row.invoiceNo}.pdf` };
    },

    // ——— Public ———

    async publicInvoicePdf(token: string) {
      const id = readDentalInvoiceToken(token, secret);
      if (!id) return null;
      const row = await findDentalInvoice(id);
      if (!row || row.status === "draft") return null;
      return { pdf: await invoicePdf(row), fileName: `${row.invoiceNo}.pdf` };
    },
  };
  return api;
}

export type DentalLabService = ReturnType<typeof createDentalLabService>;
