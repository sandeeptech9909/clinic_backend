import { mailProviderConfigured } from "../email/smtp-mail.ts";
import { collection, mongoOptions, transaction } from "../../db/database.ts";
import { deposits, checkLimit, roleOf, operations, command, type Command } from "./production.ts";

import { randomBytes, randomUUID } from "node:crypto";
import type { StaffRecord } from "../../domain.ts";
import { getClinicToday, isValidIsoDate } from "../../lib/dates.ts";
import { signDentalInvoiceToken, readDentalInvoiceToken } from "../../lib/dental-invoice-link.ts";
import { AppError } from "../../lib/errors.ts";
import { assertActiveSubscription } from "../../lib/subscription.ts";
import { clinicLocation, type ClinicLocationInput } from "../../lib/location.ts";
import { toE164 } from "../../lib/phone.ts";
import { ownLineLive } from "../../lib/whatsapp-line.ts";
import { renderDentalOrderSlipPdf, renderDentalTripChallanPdf } from "./dental-slip-pdf.service.ts";
import { writeAudit } from "../../repositories/audit.repository.ts";
import { findClinicById, type ClinicRecord } from "../../repositories/clinic.repository.ts";
import { stopWaitingMessages } from "../../repositories/stop-work.repository.ts";
import {
  DENTAL_CASE_STATUSES,
  DEFAULT_DENTAL_MATERIALS,
  findDentalCase,
  findDentalLabProfile,
  listLabsWithAutoReminders,
  listLabsWithAutomation,
  claimDentalAutomationRun,
  findDentalClient,
  findDentalClientByOrderKey,
  listDentalClaimsOf,
  ensureDentalLabCode,
  dentalOrderId,
  dentalItemId,
  listDentalOrderItems,
  listDentalCasesByDispatch,
  ensureDentalOrderKey,
  findDentalFile,
  countDentalCases,
  countDentalInvoices,
  dentalDuesByClient,
  dentalPaymentsInMonth,
  pageDentalInvoices,
  type DentalInvoiceView,
  deleteDentalClient,
  deleteDentalInvoice,
  deleteDentalRate,
  hadDentalItems,
  findDentalInvoice,
  findDentalRate,
  insertDentalCase,
  insertDentalClient,
  insertDentalFile,
  insertDentalInvoice,
  insertDentalRate,
  addReadyDentalRates,
  numberDentalRates,
  nextDentalItemNo,
  dentalRateCode,
  listDentalCases,
  listDentalClients,
  listDentalInvoices,
  listDentalRates,
  nextDentalNumber,
  queryDentalCasesForSearch,
  dentalInvoiceNosByIds,
  findDentalInvoiceIdsByNo,
  saveDentalLabProfile,
  setCasesInvoice,
  updateDentalCase,
  updateDentalClient,
  updateDentalInvoice,
  updateDentalRate,
  type DentalArch,
  type DentalCase,
  type DentalCharge,
  type DentalDispatchMode,
  type DentalRemakeFault,
  type DentalRemakeType,
  type DentalLabAutomation,
  type DentalCaseStatus,
  type DentalInvoice,
  type DentalInvoiceItem,
  type DentalInvoiceStyle,
  DEFAULT_DENTAL_INVOICE_STYLE,
  type DentalInvoicePayment,
  type DentalLabClient,
  type DentalLabRate,
} from "../../repositories/dental-lab.repository.ts";
import { findStaffById, listClinicStaff } from "../../repositories/staff.repository.ts";
import { sendDentalLabEmail } from "../email/mail.service.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";
import { luminanceOf } from "../shared/letterhead-pdf.ts";
import { teethText } from "./teeth.ts";
import { READY_DENTAL_ITEMS } from "./ready-items.ts";
import { formatDentalDate, loadLabLogo, renderDentalInvoicePdf, renderDentalReportPdf, renderDentalStatementPdf, type DentalStatementRow, type DentalWorkLine } from "./dental-invoice-pdf.service.ts";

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

/** A PDF's file name: the clinic first, so a folder of them sorts by clinic. "Bright-Teeth-Clinic-CDL-2026-005.pdf". Only plain letters, which every phone and mail app keeps. */
function paperName(clinic: string | null | undefined, paper: string) {
  let name = (clinic ?? "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");
  // A long name stops at a whole word.
  if (name.length > 50) name = name.slice(0, 51).replace(/-[^-]*$/, "").slice(0, 50);
  return `${name ? `${name}-` : ""}${paper}.pdf`;
}

/** The lab's delivery challan number: "CDL-DC-0007". */
export function challanId(labCode: string, no: number) {
  return `${labCode}-DC-${String(no).padStart(4, "0")}`;
}

const MODE_WORDS: Record<DentalDispatchMode, string> = { own: "Lab delivery", courier: "Courier", pickup: "Clinic picked up" };
/** Work waiting to go to a clinic: anything the lab holds that is not new or done. */
const TO_SEND: DentalCaseStatus[] = ["received", "in_progress", "trial", "rework"];

/** "a, b, c" cut to fit one WhatsApp value. */
function listText(values: string[], max = 120) {
  const text = [...new Set(values)].join(", ");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const OPEN_STATUSES = ["placed", "received", "in_progress", "trial", "dispatched", "rework"] as const satisfies readonly DentalCaseStatus[];
const appUrl = () => (process.env.CLINIC_APP_URL || "http://localhost:3002").replace(/\/$/, "");

const TYPE_WORDS: Record<DentalRemakeType, string> = { remake: "Remake", warranty: "Warranty replacement", exchange: "Exchange" };

const round2 = (value: number) => Math.round(value * 100) / 100;
/** The approved WhatsApp message reads "Balance due: ₹4,300, by …": without a date it says how to pay. */
const NO_DUE_DATE = "UPI, cash or bank transfer";
const clean = (value: string | null | undefined, max: number) => (value ?? "").trim().replace(/\s+/g, " ").slice(0, max) || null;
type ClientDetails = Partial<Pick<DentalLabClient, "contactPerson" | "otherPhone" | "gstin" | "paymentDays" | "notes">>;
/** A clinic's other details, only the ones that were sent. */
function detailsOf(input: ClientDetails): ClientDetails {
  const out: ClientDetails = {};
  if (input.contactPerson !== undefined) out.contactPerson = clean(input.contactPerson, 80);
  if (input.otherPhone !== undefined) {
    out.otherPhone = clean(input.otherPhone, 20);
    // A landline is fine here, so only what is plainly not a number is refused.
    if (out.otherPhone && !/^[+\d][\d\s()-]{5,19}$/.test(out.otherPhone)) throw new AppError(400, "Enter a valid other phone.");
  }
  if (input.gstin !== undefined) {
    out.gstin = clean(input.gstin, 20)?.replace(/\s/g, "").toUpperCase() ?? null;
    if (out.gstin && !/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(out.gstin)) throw new AppError(400, "Enter a valid GSTIN: 15 letters and numbers.");
  }
  if (input.paymentDays !== undefined) out.paymentDays = input.paymentDays;
  if (input.notes !== undefined) out.notes = (input.notes ?? "").trim().slice(0, 500) || null;
  return out;
}
/** A clinic's address: checked in parts when it comes in parts, or the one line as typed. */
function addressOf(input: { address?: string | null; location?: ClinicLocationInput | null }): Pick<DentalLabClient, "address" | "location"> {
  if (!input.location) return { address: clean(input.address, 200), location: null };
  const { address, ...location } = clinicLocation(input.location);
  return { address, location };
}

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
  /** Not given: the item's own from the price list. 0 or null: none. Only the lab sets it. */
  warrantyMonths?: number | null;
  dueDate?: string | null;
  urgent?: boolean;
  notes?: string | null;
  /** Items after the first, in the same order. */
  moreItems?: Array<Pick<CaseInput, "rateId" | "workName" | "material" | "teeth" | "arch" | "shade" | "units" | "warrantyMonths">>;
  /** Charged besides the items. Not given: as they were. Only the lab sets them. */
  charges?: DentalCharge[];
};

export type InvoiceInput = {
  clientId: string;
  caseIds: string[];
  /** Unit prices typed on this bill, by case id. They count only here: the price list and the order stay as they are. */
  prices?: Record<string, number>;
  extraItems?: Array<{ service: string; details?: string | null; patientRef?: string | null; units: number; rate: number; deliveryDate?: string | null }>;
  /** Charges of this bill alone; those of its orders come with the orders. */
  charges?: DentalCharge[];
  invoiceDate?: string | null;
  dueDate?: string | null;
  discount?: number;
  gstRate?: number;
  gstMode?: "intra" | "inter";
  notes?: string | null;
  send?: boolean;
  /** Paid while billing (no amount: all of it): saved with the bill in one step, so the clinic is told the right balance. */
  payment?: { amount?: number; date?: string | null; mode: DentalInvoicePayment["mode"] } | null;
};

export type PaymentInput = { key?: string; amount: number; date?: string | null; mode: DentalInvoicePayment["mode"]; ref?: string | null };

/** What the lab's case looks like to a clinic: the same, minus the lab's own client notes. */
/** The last day a delivered case is under warranty: delivery day plus the warranty months. */
function warrantyOf(row: DentalCase, today = getClinicToday("Asia/Kolkata")) {
  const months = row.warrantyMonths ?? null;
  // A warranty replacement keeps the first work's last day: no fresh warranty for a replacement.
  if (row.warrantyUntil) return { months, until: row.warrantyUntil as string | null, active: today <= row.warrantyUntil, carried: true, daysLeft: daysBetween(today, row.warrantyUntil) };
  if (!months || !row.deliveredAt) return { months, until: null as string | null, active: false, carried: false, daysLeft: null as number | null };
  const delivered = getClinicToday("Asia/Kolkata", new Date(row.firstDelivery ?? row.deliveredAt));
  const [y, m, d] = delivered.split("-").map(Number) as [number, number, number];
  // Same day `months` later; a 31st in a shorter month becomes that month's last day.
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  const until = new Date(Date.UTC(y, m - 1 + months, Math.min(d, last))).toISOString().slice(0, 10);
  return { months, until, active: today <= until, carried: false, daysLeft: daysBetween(today, until) };
}

/** "Warranty till 12 Dec 2031" for the clinic's messages and bills; null when there is none. */
function warrantyLine(row: DentalCase) {
  const warranty = warrantyOf(row);
  return warranty.until ? `Warranty till ${formatDentalDate(warranty.until)}${warranty.carried ? " (rest of the first order's warranty)" : ""}` : null;
}

function caseView(row: DentalCase, labCode: string, labName?: string) {
  return { ...row, orderId: dentalItemId(labCode, row), groupId: row.orderNo ? dentalOrderId(labCode, row.orderNo) : null, challanId: row.dispatch ? challanId(labCode, row.dispatch.no) : null, statusLabel: STATUS_WORDS[row.status], nextSteps: NEXT_STEPS[row.status], warranty: warrantyOf(row), ...(labName ? { labName } : {}) };
}

/** The rate a clinic pays for a price-list line: its own deal, else the list's. */
function rateFor(rate: DentalLabRate, client: DentalLabClient | null) {
  const override = client?.rateOverrides?.[rate.id];
  return typeof override === "number" ? override : rate.rate;
}

/** The price an order is taken at; null while the item has no price, so the bill uses the one set later. */
function agreedPrice(rate: DentalLabRate, client: DentalLabClient | null) {
  return rate.needsPrice && typeof client?.rateOverrides?.[rate.id] !== "number" ? null : rateFor(rate, client);
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

function caseDetails(row: DentalCase, labCode?: string, withIds = true) {
  const parts = withIds ? [labCode ? dentalItemId(labCode, row) : `Order ${row.caseNo}`, `Ref ${row.patientName}`] : [];
  if (row.teeth.length) parts.push(`${row.teeth.length > 1 ? "Teeth" : "Tooth"} ${teethText(row.teeth)}`);
  else if (row.arch) parts.push(row.arch === "both" ? "Both arches" : `${row.arch[0]!.toUpperCase()}${row.arch.slice(1)} arch`);
  if (row.shade) parts.push(`Shade ${row.shade}`);
  if (row.material) parts.push(row.material);
  const { months, until, carried } = warrantyOf(row);
  // Not delivered yet: the bill still says how long it is, and from when.
  if (carried) parts.push(warrantyLine(row)!);
  else if (months) parts.push(`Warranty ${months % 12 ? `${months} month${months === 1 ? "" : "s"}` : `${months / 12} year${months === 12 ? "" : "s"}`}${until ? `, till ${formatDentalDate(until)}` : " from delivery"}`);
  return parts.join(" · ");
}

function cleanCharges(charges: DentalCharge[] = []): DentalCharge[] {
  return charges.map(({ label, amount }) => {
    const name = clean(label, 80);
    if (!name) throw new AppError(400, "Write what the extra charge is for.");
    if (!Number.isFinite(amount) || round2(amount) <= 0 || amount > 500000) throw new AppError(400, `Enter the amount of ${name} in rupees.`);
    return { label: name, amount: round2(amount) };
  });
}

/** What a clinic sends for itself: warranty and charges are the lab's to give. */
const asClinicSent = (input: CaseInput): CaseInput => ({ ...input, charges: undefined, warrantyMonths: undefined, moreItems: input.moreItems?.map((item) => ({ ...item, warrantyMonths: undefined })) });

async function unchanged(row: DentalCase) {
  const fresh = await findDentalCase(row.id);
  if (!fresh || fresh.status !== row.status || fresh.updatedAt !== row.updatedAt || fresh.invoiceId !== row.invoiceId || fresh.dispatch?.id !== row.dispatch?.id)
    throw new AppError(409, "This item just changed. Refresh the order before continuing.");
}

/** One page out of a list, with what the page bar shows. */
function onePage<T>(rows: T[], { page = 1, pageSize = 20 }: { page?: number; pageSize?: number }) {
  const start = (page - 1) * pageSize;
  return { rows: rows.slice(start, start + pageSize), total: rows.length, page, pageSize };
}

export function createDentalLabService(notifications: NotificationService, secret: string, apiPublicUrl: string) {
  /** The lab's own price list. A lab with none yet gets the ready items; every item has its number. */
  async function priceList(labId: string) {
    let rows = await listDentalRates(labId);
    if (rows.length === 0 && !(await hadDentalItems(labId))) {
      await addReadyDentalRates(labId, READY_DENTAL_ITEMS);
      rows = await listDentalRates(labId);
    }
    if (rows.some((row) => !row.itemNo)) {
      await numberDentalRates(labId, rows);
      rows = await listDentalRates(labId);
    }
    return rows;
  }

  async function rateView(lab: ClinicRecord, row: DentalLabRate) {
    return { ...row, needsPrice: row.needsPrice === true, itemCode: row.itemNo ? dentalRateCode(await codeOf(lab), row.itemNo) : null };
  }

  /** What a lab's bill numbers start with: its own prefix, or the code made from its name ("CDL-2026-001"). */
  async function billPrefix(lab: ClinicRecord) {
    const own = lab.invoicePrefix?.replace(/[^A-Za-z0-9-]/g, "").slice(0, 12);
    // "LAB" was the old settings page's own filling, saved for labs that never chose it.
    return own && own.toUpperCase() !== "LAB" ? own : await codeOf(lab);
  }

  const missingReadyItems = (rows: DentalLabRate[]) => READY_DENTAL_ITEMS.filter((item) => !rows.some((row) => row.id.endsWith(`-${item.key}`) || sameName(row.name, item.name)));

  /** The lab's order-id code ("CDL"), made once and then remembered. */
  const codes = new Map<string, string>();
  async function codeOf(lab: ClinicRecord) {
    const known = codes.get(lab.id);
    if (known) return known;
    const code = await ensureDentalLabCode(lab.id, lab.name);
    codes.set(lab.id, code);
    return code;
  }

  /** The dental lab this login works in. Lab staff (reception logins) may work cases; the owner does everything. */
  async function labFor(staff: StaffRecord, ownerOnly = false): Promise<ClinicRecord> {
    if (!staff.clinicId || staff.role === "superadmin") throw new AppError(403, "A dental lab login is required");
    const lab = await findClinicById(staff.clinicId);
    if (!lab || lab.kind !== "dental_lab") throw new AppError(403, "This is for dental lab accounts.");
    if (staff.role !== "owner" && staff.role !== "receptionist") throw new AppError(403, "This login cannot open the lab desk.");
    if (ownerOnly && staff.role !== "owner") throw new AppError(403, "Only the lab owner can do this.");
    // Free / trial labs may sign in, but every desk API stays locked until ClinicTurn admin approves.
    assertActiveSubscription(lab);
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
  /** The lab and clinic an order link belongs to, if the link still works. */
  async function orderTarget(key: string) {
    if (!/^[\w-]{16,64}$/.test(key)) return null;
    const client = await findDentalClientByOrderKey(key);
    if (!client || !client.active) return null;
    const lab = await findClinicById(client.labId);
    if (!lab || lab.kind !== "dental_lab" || lab.deletedAt || (lab.status && lab.status !== "active")) return null;
    // A lab whose plan has ended cannot open its desk, so it takes no orders it would never see.
    try {
      assertActiveSubscription(lab);
    } catch {
      return null;
    }
    return { lab, client };
  }

  /** One message for a whole trip: every order and item in it, how it went, and (on delivery) each item's warranty. */
  async function tellClinicOfTrip(lab: ClinicRecord, client: DentalLabClient, rows: DentalCase[], status: "dispatched" | "delivered", trip: { challan: string | null; how: string | null; note: string | null }) {
    const code = await codeOf(lab);
    const orders = rows.map((row) => (row.orderNo ? dentalOrderId(code, row.orderNo) : dentalItemId(code, row)));
    const orderText = listText(orders);
    const count = rows.length > 1 ? ` (${rows.length} items)` : "";
    return tellClinic(lab, client, {
      template: "dental_lab_case_update",
      params: [client.name, orderText + count, listText(rows.map((row) => row.patientName)), listText(rows.map((row) => row.workName)), STATUS_WORDS[status], listText([lab.name, trip.how ?? "", trip.note ?? ""].filter(Boolean), 200)],
      subject: `${STATUS_WORDS[status]}: ${orderText}${count}`,
      lines: [
        `${STATUS_WORDS[status]}${trip.how ? ` (${trip.how})` : ""}${trip.challan ? `, challan ${trip.challan}` : ""}:`,
        ...rows.map((row) => {
          const line = `${dentalItemId(code, row)} · ${row.workName}${row.material ? ` (${row.material})` : ""} · ref ${row.patientName}${row.teeth.length ? ` · teeth ${teethText(row.teeth)}` : ""}`;
          const warranty = status === "delivered" ? warrantyLine(row) : null;
          return warranty ? `${line} · ${warranty}` : line;
        }),
        ...(trip.note ? [`Note from the lab: ${trip.note}`] : []),
        ...(status === "delivered" ? ["Quote the item id (like CDL-0042-1) for any warranty claim."] : []),
      ],
    });
  }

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
      if (sent || !mailProviderConfigured()) channel = "email";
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
    const block = (value: string | null | undefined, fallback: string | null, max: number) =>
      value === undefined ? fallback : (value ?? "").replace(/\r/g, "").split("\n").map((line) => line.trim()).join("\n").trim().slice(0, max) || null;
    const color = input.color === undefined ? current.color : input.color?.trim().toLowerCase() || null;
    if (color && !/^#[0-9a-f]{6}$/.test(color)) throw new AppError(400, "Choose a colour.");
    // White words sit on this colour: 0.18 is the lightest they can still be read on.
    if (color && luminanceOf(color) > 0.18) throw new AppError(400, "Choose a darker colour, so the white words on it can be read.");
    return {
      color,
      accent: color ?? DEFAULT_DENTAL_INVOICE_STYLE.accent,
      layout: current.layout,
      tagline: input.tagline === undefined ? current.tagline : clean(input.tagline, 80),
      bankDetails: block(input.bankDetails, current.bankDetails, 300),
      terms: block(input.terms, current.terms, 600),
      signatory: input.signatory === undefined ? current.signatory : clean(input.signatory, 60),
      details:
        input.details === undefined
          ? current.details
          : input.details.map((row) => ({ label: clean(row.label, 30) ?? "", value: clean(row.value, 120) ?? "" })).filter((row) => row.value).slice(0, 8),
      autoReminders: input.autoReminders === undefined ? current.autoReminders : input.autoReminders === true,
    };
  }

  function cleanCase(input: CaseInput, rate: DentalLabRate | null) {
    const patientName = clean(input.patientName, 80);
    if (!patientName || patientName.length < 2) throw new AppError(400, "Enter the patient ref: the name the clinic uses for this order.");
    const teeth = [...new Set((input.teeth ?? []).map(Number))].sort((a, b) => a - b);
    if (teeth.length > 32 || teeth.some((tooth) => !Number.isInteger(tooth) || !isFdiTooth(tooth))) {
      throw new AppError(400, "A tooth on this order is not on the chart. Pick the teeth again.");
    }
    const arch = input.arch === "upper" || input.arch === "lower" || input.arch === "both" ? input.arch : null;
    const workName = rate?.name ?? clean(input.workName, 80);
    if (!workName) throw new AppError(400, "Choose the item, like Zirconia crown or Denture.");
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

  /**
   * One order from a clinic: its first item and any more items (zirconia crown + PFM bridge…).
   * Each item is a row of its own, with its own warranty, status, remake and invoice line; a bigger
   * order's items share orderNo (the first item's number) and are ids "CDL-0042-1", "-2"…
   * Every item is checked before any is saved, so an order is never half made.
   */
  async function createOrder(lab: ClinicRecord, client: DentalLabClient, input: CaseInput, by: Pick<StaffRecord, "id" | "name">, placed: { status: DentalCaseStatus; note: string | null } = { status: "received", note: null }) {
    if (!client.active) throw new AppError(409, "This clinic is not active with the lab.");
    const { moreItems = [], charges, ...first } = input;
    const extra = cleanCharges(charges);
    // Patient ref, doctor, date, urgency and notes are the order's; each item has its own work, teeth, shade, units.
    const inputs: CaseInput[] = [first, ...moreItems.map((item) => ({ ...first, material: null, arch: null, shade: first.shade, units: null, warrantyMonths: undefined, ...item }))];
    const checked: {rate:DentalLabRate|null|undefined;fields:ReturnType<typeof cleanCase>;warrantyMonths:number|null}[] = [];
    for (const [index, item] of inputs.entries()) {
      // Typed in full instead of picked, a name on the price list is that item, with its price and warranty.
      const named = item.rateId || !item.workName ? [] : (await listDentalRates(lab.id)).filter((row) => row.active && sameName(row.name, item.workName!));
      const rate = item.rateId ? await findDentalRate(lab.id, item.rateId) : named.length === 1 ? named[0]! : null;
      if (item.rateId && (!rate || !rate.active)) throw new AppError(400, `Item ${index + 1}: that item is not on the lab's price list any more.`);
      try {
        checked.push({ rate, fields: cleanCase(item, rate), warrantyMonths: item.warrantyMonths === undefined ? (rate?.warrantyMonths ?? null) : item.warrantyMonths || null });
      } catch (error) {
        if (inputs.length > 1 && error instanceof AppError) throw new AppError(error.statusCode, `Item ${index + 1}: ${error.message}`);
        throw error;
      }
    }
    return transaction(async () => {
    const rows: DentalCase[] = [];
    let orderNo: number | null = null;
    for (const [index, { rate, fields, warrantyMonths }] of checked.entries()) {
      const caseNo = await nextDentalNumber(`${lab.id}:case`);
      if (inputs.length > 1 && orderNo === null) orderNo = caseNo;
      rows.push(await createCase(lab, client, caseNo, fields, rate ?? null, by, placed, inputs.length > 1 ? { orderNo: orderNo!, itemNo: index + 1 } : null, warrantyMonths, index === 0 ? extra : []));
    }
    return rows;
    });
  }

  async function createCase(
    lab: ClinicRecord,
    client: DentalLabClient,
    caseNo: number,
    fields: ReturnType<typeof cleanCase>,
    rate: DentalLabRate | null,
    by: Pick<StaffRecord, "id" | "name">,
    placed: { status: DentalCaseStatus; note: string | null },
    group: { orderNo: number; itemNo: number } | null,
    warrantyMonths: number | null,
    charges: DentalCharge[],
  ) {
    const now = new Date().toISOString();
    // The lab enters a case when the work reaches it; a clinic's own order waits as "placed" until the lab accepts it.
    const status: DentalCaseStatus = placed.status;
    const row: DentalCase = {
      id: randomUUID(),
      labId: lab.id,
      clientId: client.id,
      caseNo,
      orderNo: group?.orderNo ?? null,
      itemNo: group?.itemNo ?? null,
      ...fields,
      agreedRate: rate ? agreedPrice(rate, client) : null,
      doctorName: fields.doctorName ?? client.doctorName,
      warrantyMonths,
      ...(charges.length ? { charges } : {}),
      status,
      timeline: [{ status, at: now, by: by.id, byName: by.name, note: placed.note }],
      files: [],
      invoiceId: null,
      deliveredAt: null,
      createdAt: now,
      updatedAt: now,
    };
    await insertDentalCase(row);
    return row;
  }

  async function addFile(caseRow: DentalCase, staff: Pick<StaffRecord, "id">, input: { fileName: string; data: string }) {
    if (caseRow.files.length >= 10) throw new AppError(409, "An order holds up to 10 files.");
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

  const chargeLine = ({ label, amount }: DentalCharge): DentalInvoiceItem => ({ kind: "charge", caseId: null, caseNo: null, service: label, details: null, deliveryDate: null, units: 1, rate: amount, amount });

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
    const due = invoice.dueShown === false ? NO_DUE_DATE : formatDentalDate(invoice.dueDate);
    return tellClinic(lab, client, {
      template: "dental_lab_invoice",
      params: [client.name, lab.name, invoice.invoiceNo, totalText, balanceText, due, url],
      subject: `Invoice ${invoice.invoiceNo} from ${lab.name}`,
      lines: [`${lab.name} has sent invoice ${invoice.invoiceNo} for ${totalText}.`, `Balance due: ${balanceText}${invoice.dueShown === false ? "" : `, by ${due}`}.`],
      link: { label: "Open the invoice", url },
      attachment: { filename: paperName(client.name, invoice.invoiceNo), content: pdf },
    });
  }

  /** A payment reminder for an overdue (or unpaid) invoice, from the lab's own WhatsApp or by email. */
  async function sendReminder(lab: ClinicRecord, invoice: DentalInvoice, today: string) {
    const client = await findDentalClient(lab.id, invoice.clientId);
    if (!client) throw new AppError(404, "Clinic not found");
    const pdf = await invoicePdf(invoice);
    const url = invoiceUrl(invoice.id);
    const balanceText = `₹${invoice.balance.toLocaleString("en-IN")}`;
    const due = invoice.dueShown === false ? NO_DUE_DATE : formatDentalDate(invoice.dueDate);
    const late = invoice.dueDate ? daysBetween(invoice.dueDate, today) : 0;
    const lateText = invoice.dueShown === false ? `of ${formatDentalDate(invoice.invoiceDate)} and is not paid in full yet` : late > 0 ? `${late} day${late === 1 ? "" : "s"} past its due date (${due})` : `due on ${due}`;
    return tellClinic(lab, client, {
      // The approved invoice template: it carries the balance, due date and link.
      template: "dental_lab_invoice",
      params: [client.name, lab.name, invoice.invoiceNo, `₹${invoice.total.toLocaleString("en-IN")}`, balanceText, due, url],
      subject: `Payment reminder: invoice ${invoice.invoiceNo} from ${lab.name}`,
      lines: [`A friendly reminder: invoice ${invoice.invoiceNo} from ${lab.name} is ${lateText}.`, `Balance due: ${balanceText}.`, "If you have already paid, please ignore this message."],
      link: { label: "Open the invoice", url },
      attachment: { filename: paperName(client.name, invoice.invoiceNo), content: pdf },
    });
  }

  const money = (value: number) => `₹${Math.round(value).toLocaleString("en-IN")}`;

  /** What every clinic owes the lab today, oldest first, as a PDF and in numbers. */
  async function buildDuesReport(lab: ClinicRecord) {
    const timezone = lab.timezone || "Asia/Kolkata";
    const today = getClinicToday(timezone);
    const [invoices, clients, profile, logo, email] = await Promise.all([listDentalInvoices({ labId: lab.id }), listDentalClients(lab.id), findDentalLabProfile(lab.id), loadLabLogo(lab), ownerEmail(lab.id)]);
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
      period: `As on ${formatDentalDate(today)}`,
      note: `${unpaid.length} unpaid invoice${unpaid.length === 1 ? "" : "s"} from ${clinics.length} clinic${clinics.length === 1 ? "" : "s"}.`,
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

  /** A bill or reminder still waiting to go out on WhatsApp does not go once its bill is gone. */
  const stopBillMessages = (labId: string, invoiceNo: string, reason: string) =>
    stopWaitingMessages({ clinicId: labId, template: { $regex: "^dental_lab_invoice" }, $or: [{ templateFullParams: invoiceNo }, { templateParams: invoiceNo }] }, reason);

  /** Everything the home of a lab that only makes bills shows: money to collect, who owes, months, last payments. */
  function billsHome(
    lab: ClinicRecord,
    from: { invoices: DentalInvoice[]; clients: DentalLabClient[]; cashEvents: Awaited<ReturnType<typeof deposits>>; today: string; month: string },
  ) {
    const { invoices, clients, cashEvents, today, month } = from;
    const clientOf = new Map(clients.map((row) => [row.id, row]));
    const live = invoices.filter((row) => row.status !== "draft" && row.status !== "cancelled");
    const drafts = invoices.filter((row) => row.status === "draft");
    const unpaid = live.filter(remindable);
    const late = (row: DentalInvoice) => (row.dueDate && row.dueDate < today ? daysBetween(row.dueDate, today) : 0);
    const sum = (rows: DentalInvoice[]) => round2(rows.reduce((total, row) => total + row.balance, 0));
    const weekEnd = new Date(Date.parse(`${today}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10);
    const dueWeek = unpaid.filter((row) => row.dueDate && row.dueDate >= today && row.dueDate <= weekEnd);

    const payments = invoices
      .filter((row) => row.status !== "cancelled")
      .flatMap((row) => row.payments.filter((payment) => !payment.nonCash).map((payment) => ({ invoiceId: row.id, invoiceNo: row.invoiceNo, clientName: clientOf.get(row.clientId)?.name ?? "-", date: payment.date, amount: payment.amount, mode: payment.mode, at: payment.at })));
    const collectedIn = (prefix: string) =>
      round2(payments.filter((row) => row.date.startsWith(prefix)).reduce((total, row) => total + row.amount, 0) + cashEvents.filter((row) => row.date.startsWith(prefix)).reduce((total, row) => total + row.delta, 0));
    // An opening balance is old money owed, not a bill of that month.
    const billed = live.filter((row) => !row.invoiceNo.startsWith("OPEN-"));

    const [year, monthNo] = month.split("-").map(Number) as [number, number];
    const months = Array.from({ length: 6 }, (_, index) => {
      const key = new Date(Date.UTC(year, monthNo - 6 + index, 1)).toISOString().slice(0, 7);
      return { month: key, billed: round2(billed.filter((row) => row.invoiceDate.startsWith(key)).reduce((total, row) => total + row.total, 0)), collected: collectedIn(key) };
    });

    const owes = new Map<string, DentalInvoice[]>();
    for (const row of unpaid) owes.set(row.clientId, [...(owes.get(row.clientId) ?? []), row]);

    // Billed in the two months before, but not yet this month: easy to forget at month end.
    const before = [months[3]!.month, months[4]!.month];
    const billedNow = new Set(invoices.filter((row) => row.status !== "cancelled" && row.invoiceDate.startsWith(month)).map((row) => row.clientId));
    const toBill = clients
      .filter((client) => client.active && !billedNow.has(client.id))
      .map((client) => ({ clientId: client.id, name: client.name, lastBill: billed.filter((row) => row.clientId === client.id).map((row) => row.invoiceDate).sort().at(-1) ?? null }))
      .filter((row) => row.lastBill && before.includes(row.lastBill.slice(0, 7)))
      .sort((a, b) => a.lastBill!.localeCompare(b.lastBill!));

    return {
      total: billed.length,
      unpaid: { count: unpaid.length, amount: sum(unpaid) },
      dueWeek: { count: dueWeek.length, amount: sum(dueWeek) },
      drafts: { count: drafts.length, amount: round2(drafts.reduce((total, row) => total + row.total, 0)) },
      collectedToday: collectedIn(today),
      /** Late ones first (the latest of all on top), then the oldest bill. */
      collect: [...unpaid]
        .sort((a, b) => late(b) - late(a) || a.invoiceDate.localeCompare(b.invoiceDate))
        .slice(0, 6)
        .map((row) => {
          const client = clientOf.get(row.clientId);
          return {
            id: row.id,
            invoiceNo: row.invoiceNo,
            clientName: client?.name ?? "-",
            invoiceDate: row.invoiceDate,
            total: row.total,
            balance: row.balance,
            lateDays: late(row),
            lastRemindedAt: row.lastRemindedAt ?? null,
            /** How a reminder reaches this clinic from here; null when the lab saved no way to. */
            remindBy: ownLineLive(lab) && client?.phone ? ("whatsapp" as const) : client?.email ? ("email" as const) : null,
            phone: client?.phone ?? null,
            url: invoiceUrl(row.id),
          };
        }),
      owes: [...owes]
        .map(([clientId, rows]) => ({ clientId, name: clientOf.get(clientId)?.name ?? "-", bills: rows.length, amount: sum(rows), overdue: sum(rows.filter((row) => late(row) > 0)) }))
        .sort((a, b) => b.amount - a.amount)
        .slice(0, 5),
      months,
      payments: payments.sort((a, b) => b.date.localeCompare(a.date) || b.at.localeCompare(a.at)).slice(0, 6).map(({ at: _at, ...row }) => row),
      toBill: { count: toBill.length, clinics: toBill.slice(0, 5) },
    };
  }

  const remindable = (row: DentalInvoice) => (row.status === "sent" || row.status === "partially_paid") && row.balance > 0;

  async function finance(staff:StaffRecord) {
    const lab=await labFor(staff);
    if(!["accounts","owner"].includes(await roleOf(staff)))throw new AppError(403,"Accounts access required.");
    return lab;
  }
  /** Who may see what clinics owe: the owner and accounts. */
  const seesMoney = async (staff: StaffRecord) => ["accounts", "owner"].includes(await roleOf(staff));
  /**
   * One clinic between two days: every item made (with the bill it is on), every bill and payment
   * with the balance after it, and what was owed before and after. The page and the PDF both read this.
   */
  const accountOf = async (lab: ClinicRecord, clientId: string, range: { from?: string; to?: string }) => {
    const client = await findDentalClient(lab.id, clientId);
    if (!client) throw new AppError(404, "Clinic not found");
    const timezone = lab.timezone || "Asia/Kolkata";
    const today = getClinicToday(timezone);
    const to = range.to && isValidIsoDate(range.to) ? range.to : today;
    const from = range.from && isValidIsoDate(range.from) ? range.from : `${to.slice(0, 7)}-01`;
    if (from > to) throw new AppError(400, "The start date is after the end date.");
    const inRange = (date: string) => date >= from && date <= to;
    const day = (iso: string) => getClinicToday(timezone, new Date(iso));
    const [allInvoices, allCases, prices, code, cash] = await Promise.all([listDentalInvoices({ labId: lab.id, clientId }), listDentalCases({ labId: lab.id, clientId }), priceList(lab.id), codeOf(lab), deposits(lab.id, clientId)]);
    const invoices = allInvoices.filter((row) => row.status !== "draft" && row.status !== "cancelled");

    // The work: each order on the day it was delivered (else entered), and bill lines that had no order.
    const rates = new Map(prices.map((rate) => [rate.id, rate]));
    const billed = new Map(invoices.flatMap((invoice) => invoice.items.flatMap((item) => (item.caseId ? [[item.caseId, { invoice, item }] as const] : []))));
    const work: DentalWorkLine[] = [];
    for (const row of allCases) {
      if (row.status === "placed" || row.status === "cancelled") continue;
      const date = day(row.status === "delivered" && row.deliveredAt ? row.deliveredAt : row.createdAt);
      if (!inRange(date)) continue;
      const on = billed.get(row.id);
      const rate = row.rateId ? rates.get(row.rateId) : undefined;
      const free = Boolean(row.remakeOf && !row.remakeOf.chargeable);
      // Not billed yet: what it will come to, or nothing when the lab has not set its price.
      const unitRate = free ? 0 : row.agreedRate ?? (rate ? agreedPrice(rate, client) : null);
      work.push({
        date,
        caseId: row.id,
        orderId: dentalItemId(code, row),
        patientRef: row.patientName,
        service: on?.item.service ?? row.workName,
        details: on ? on.item.details : [row.remakeOf ? `${TYPE_WORDS[row.remakeOf.type ?? "remake"]} of ${row.remakeOf.orderLabel ?? dentalOrderId(code, row.remakeOf.caseNo)}${free ? " (no charge)" : ""}` : null, caseDetails(row, code, false) || null].filter(Boolean).join(" · ") || null,
        units: on?.item.units ?? row.units,
        amount: on ? on.item.amount : unitRate === null ? null : round2(unitRate * row.units),
        invoiceId: on?.invoice.id ?? null,
        invoiceNo: on?.invoice.invoiceNo ?? null,
        delivered: row.status === "delivered",
      });
      // Billed ones are lines of their bill, below.
      if (!on) for (const charge of row.charges ?? []) work.push({ date, charge: true, caseId: row.id, orderId: dentalItemId(code, row), patientRef: row.patientName, service: charge.label, details: null, units: 0, amount: charge.amount, invoiceId: null, invoiceNo: null, delivered: row.status === "delivered" });
    }
    for (const invoice of invoices) {
      for (const item of invoice.items) {
        const date = item.deliveryDate ?? invoice.invoiceDate;
        if (item.caseId || !inRange(date)) continue;
        work.push({ date, ...(item.kind ? { charge: true } : {}), caseId: null, orderId: null, patientRef: item.patientRef ?? null, service: item.service, details: item.details, units: item.kind ? 0 : item.units, amount: item.amount, invoiceId: invoice.id, invoiceNo: invoice.invoiceNo, delivered: true });
      }
    }
    work.sort((a, b) => a.date.localeCompare(b.date) || (a.orderId ?? "").localeCompare(b.orderId ?? "", "en", { numeric: true }));

    // The account.
    let opening = 0;
    const rows: DentalStatementRow[] = [];
    const modes: Record<DentalInvoicePayment["mode"], string> = { cash: "Cash", upi: "UPI", bank: "Bank transfer", cheque: "Cheque", other: "Other" };
    const kinds = { payment: "Payment", refund: "Refund", reversal: "Payment reversed", advance: "From advance", credit: "Credit" } as const;
    for (const invoice of invoices) {
      if (invoice.invoiceDate < from) opening += invoice.total;
      else if (invoice.invoiceDate <= to) rows.push({ date: invoice.invoiceDate, kind: "invoice", invoiceId: invoice.id, invoiceNo: invoice.invoiceNo, particulars: `Invoice ${invoice.invoiceNo}`, debit: invoice.total, credit: 0, balance: 0 });
      for (const payment of invoice.payments) {
        if (payment.date < from) opening -= payment.amount;
        else if (payment.date <= to) {
          rows.push({ date: payment.date, kind: "payment", invoiceId: invoice.id, invoiceNo: invoice.invoiceNo, particulars: [kinds[payment.kind ?? "payment"], modes[payment.mode], payment.ref].filter(Boolean).join(" · "), debit: Math.max(0, -payment.amount), credit: Math.max(0, payment.amount), balance: 0 });
        }
      }
    }
    // Invoices before payments on the same day.
    rows.sort((a, b) => a.date.localeCompare(b.date) || b.debit - a.debit);
    opening = round2(opening);
    let balance = opening;
    for (const row of rows) row.balance = balance = round2(balance + row.debit - row.credit);
    const sum = (list: number[]) => round2(list.reduce((total, value) => total + value, 0));
    // Money the clinic left with the lab that is not used on a bill yet. It is not in the balance.
    const paidIn = allInvoices.flatMap((row) => row.payments).filter((row) => row.date <= to);
    const fromAdvance = new Set(paidIn.filter((row) => row.kind === "advance").map((row) => row.id));
    const used = sum(paidIn.filter((row) => fromAdvance.has(row.id) || (row.kind === "reversal" && row.originalId && fromAdvance.has(row.originalId))).map((row) => row.amount));
    const advance = Math.max(0, round2(sum(cash.filter((row) => row.date <= to).map((row) => row.delta)) - used));
    return {
      client,
      from,
      to,
      work,
      rows,
      opening,
      invoiced: sum(rows.filter((row) => row.kind === "invoice").map((row) => row.debit)),
      received: sum(rows.filter((row) => row.kind === "payment").map((row) => row.credit - row.debit)),
      balance,
      owedNow: sum(invoices.map((row) => row.balance)),
      advance,
      overdue: sum(invoices.filter((row) => row.balance > 0 && row.dueDate && row.dueDate < today).map((row) => row.balance)),
    };
  };
  const cashPaid=(i:DentalInvoice)=>i.payments.reduce((sum,p)=>sum+(p.nonCash?0:p.amount),0);
  const api = {
    async workBoard(staff:StaffRecord) {
      const lab=await labFor(staff);
      return operations(staff,await codeOf(lab),lab.timezone||"Asia/Kolkata");
    },
    async workCommand(staff:StaffRecord,input:Command) {
      const lab=await labFor(staff);
      return command(staff,input,lab.timezone||"Asia/Kolkata");
    },
    async handover(staff:StaffRecord,input:{id:string;receivedBy:string;proof?:{fileName:string;data:string}}) {
      const lab=await labFor(staff);
      const row=await findDentalCase(input.id);
      const role=await roleOf(staff);
      if(!row || row.labId!==lab.id || !(role==="owner"||role==="manager"||role==="delivery"&&row.work?.driver===staff.id)) throw new AppError(403,"This delivery is not assigned to you.");
      if(row.status!=="dispatched")throw new AppError(409,"Trip not in transit.");
      if(input.proof && !/^data:image\/(jpeg|png);base64,/.test(input.proof.data)) throw new AppError(400,"Use a JPG or PNG for delivery proof.");
      return this.deliverItems(staff,{caseIds:[input.id],receivedBy:input.receivedBy,proof:input.proof});
    },

    // ——— Lab desk ———

    async labOverview(staff: StaffRecord) {
      const lab = await labFor(staff);
      // Enough rows for a busy lab's whole open bench and its year, not just the newest page.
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
    /**
     * The lab's home: what needs doing now (new orders, due and late work, bills to make, money
     * overdue), the bench by stage, this month against last, the last 8 weeks, the clinics that
     * matter most, what is due next and what just happened. Money only for the owner.
     */
    async dashboard(staff: StaffRecord) {
      const lab = await labFor(staff);
      const owner = staff.role === "owner";
      const timezone = lab.timezone || "Asia/Kolkata";
      const [cases, invoices, clients] = await Promise.all([listDentalCases({ labId: lab.id }), owner ? listDentalInvoices({ labId: lab.id }) : Promise.resolve([] as DentalInvoice[]), listDentalClients(lab.id)]);
      const names = new Map(clients.map((row) => [row.id, row.name]));
      const dayOf = (iso: string) => getClinicToday(timezone, new Date(iso));
      const today = getClinicToday(timezone);
      const month = today.slice(0, 7);
      const [year, monthNo] = month.split("-").map(Number) as [number, number];
      const lastMonth = new Date(Date.UTC(year, monthNo - 2, 1)).toISOString().slice(0, 7);
      const addDays = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
      const live = cases.filter((row) => row.status !== "cancelled");
      const open = live.filter((row) => row.status !== "delivered");
      const late = open.filter((row) => row.dueDate && row.dueDate < today);
      const dueToday = open.filter((row) => row.dueDate === today);
      const placed = open.filter((row) => row.status === "placed");
      const deliveredIn = (prefix: string) => live.filter((row) => row.deliveredAt && dayOf(row.deliveredAt).startsWith(prefix));
      const enteredIn = (prefix: string) => live.filter((row) => dayOf(row.createdAt).startsWith(prefix));
      const remakesIn = (prefix: string) => enteredIn(prefix).filter((row) => row.remakeOf).length;
      const sentInvoices = invoices.filter((row) => row.status !== "draft" && row.status !== "cancelled");
      const billedIn = (prefix: string) => round2(sentInvoices.filter((row) => !row.invoiceNo.startsWith("OPEN-") && row.invoiceDate.startsWith(prefix)).reduce((sum, row) => sum + row.total, 0));
      const cashEvents=owner?await deposits(lab.id):[];
      const collectedIn = (prefix: string) =>
        round2(cashEvents.filter(e=>e.date.startsWith(prefix)).reduce((n,e)=>n+e.delta,0)+invoices.filter((row) => row.status !== "cancelled").reduce((sum, row) => sum + row.payments.filter((payment) => !payment.nonCash && payment.date.startsWith(prefix)).reduce((part, payment) => part + payment.amount, 0), 0));
      const overdueRows = sentInvoices.filter((row) => row.balance > 0 && row.dueDate && row.dueDate < today);
      const toBill = live.filter((row) => row.status === "delivered" && !row.invoiceId);

      // The last 8 weeks, Monday to Sunday: cases in and cases delivered.
      const weekday = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7;
      const thisMonday = addDays(today, -weekday);
      const weeks = Array.from({ length: 8 }, (_, index) => {
        const start = addDays(thisMonday, (index - 7) * 7);
        const end = addDays(start, 6);
        const within = (iso: string | null) => Boolean(iso) && dayOf(iso!) >= start && dayOf(iso!) <= end;
        return { start, received: live.filter((row) => within(row.createdAt)).length, delivered: live.filter((row) => within(row.deliveredAt)).length };
      });

      const byClinic = new Map<string, { clientId: string; name: string; cases: number; billed: number; owes: number }>();
      for (const row of enteredIn(month)) {
        const entry = byClinic.get(row.clientId) ?? { clientId: row.clientId, name: names.get(row.clientId) ?? "-", cases: 0, billed: 0, owes: 0 };
        entry.cases += 1;
        byClinic.set(row.clientId, entry);
      }
      for (const row of sentInvoices) {
        const entry = byClinic.get(row.clientId) ?? { clientId: row.clientId, name: names.get(row.clientId) ?? "-", cases: 0, billed: 0, owes: 0 };
        if (row.invoiceDate.startsWith(month)) entry.billed = round2(entry.billed + row.total);
        entry.owes = round2(entry.owes + row.balance);
        byClinic.set(row.clientId, entry);
      }

      const code = await codeOf(lab);
      const brief = (row: DentalCase) => ({
        id: row.id,
        caseNo: row.caseNo,
        orderId: dentalItemId(code, row),
        clientName: names.get(row.clientId) ?? "-",
        patientName: row.patientName,
        workName: row.workName,
        units: row.units,
        status: row.status,
        dueDate: row.dueDate,
        urgent: row.urgent,
      });
      const byDue = (a: DentalCase, b: DentalCase) => (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999") || Number(b.urgent) - Number(a.urgent);
      const activity = cases
        .flatMap((row) => row.timeline.map((event) => ({ caseId: row.id, caseNo: row.caseNo, orderId: dentalItemId(code, row), patientName: row.patientName, clientName: names.get(row.clientId) ?? "-", status: event.status, at: event.at, byName: event.byName, note: event.note })))
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, 10);

      const { trackOrders } = await findDentalLabProfile(lab.id);
      return {
        today,
        // The home of a lab that only makes bills: who to ask for money, and what to bill next.
        bills: owner ? billsHome(lab, { invoices, clients, cashEvents, today, month }) : null,
        labName: lab.name,
        whatsappLive: ownLineLive(lab),
        owner,
        // A new lab's first steps, until each is done. The owner's only.
        setup: owner
          ? [
              { key: "clinics", label: "Add the clinics you work for", done: clients.some((row) => row.active), href: "/dental-lab/clinics" },
              { key: "letterhead", label: "Logo, GSTIN and UPI on your invoices", done: Boolean(lab.logoUrl && (lab.gstin || lab.deskUpiVpa)), href: "/dental-lab/settings" },
              ...(trackOrders ? [{ key: "qr", label: "Give a clinic its order QR", done: clients.some((row) => row.orderKey), href: "/dental-lab/clinics" }] : []),
            ]
          : [],
        now: {
          // Orders, not items: a 3-item order from a clinic is one order to accept.
          qc:open.filter(r=>r.work?.stage==="qc").length,
          trial:open.filter(r=>r.work?.stage.startsWith("trial")).length,
          pickups:open.filter(r=>r.work?.stage==="pickup").length,
          unassigned:open.filter(r=>!r.work?.technician&&r.status!=="dispatched").length,
          held:open.filter(r=>r.work?.paused).length,
          expected:owner?round2(sentInvoices.filter(i=>i.dueDate===today).reduce((n,i)=>n+i.balance,0)):null,
          newOrders: new Set(placed.map((row) => row.orderNo ?? row.caseNo)).size,
          dueToday: dueToday.length,
          late: late.length,
          urgent: open.filter((row) => row.urgent).length,
          readyToBill: owner ? toBill.length : 0,
          overdueAmount: owner ? round2(overdueRows.reduce((sum, row) => sum + row.balance, 0)) : 0,
          overdueInvoices: owner ? overdueRows.length : 0,
        },
        bench: (["placed", "received", "in_progress", "trial", "rework", "dispatched"] as const).map((status) => ({ status, label: STATUS_WORDS[status], count: open.filter((row) => row.status === status).length })),
        month: {
          received: enteredIn(month).length,
          receivedLast: enteredIn(lastMonth).length,
          delivered: deliveredIn(month).length,
          deliveredLast: deliveredIn(lastMonth).length,
          remakes: remakesIn(month),
          billed: owner ? billedIn(month) : null,
          billedLast: owner ? billedIn(lastMonth) : null,
          collected: owner ? collectedIn(month) : null,
          collectedLast: owner ? collectedIn(lastMonth) : null,
          outstanding: owner ? round2(sentInvoices.reduce((sum, row) => sum + row.balance, 0)) : null,
          onTime: (() => {
            const done = deliveredIn(month).filter((row) => row.dueDate);
            return done.length ? Math.round((done.filter((row) => dayOf(row.deliveredAt!) <= row.dueDate!).length / done.length) * 100) : null;
          })(),
        },
        weeks,
        clinics: [...byClinic.values()]
          .filter((row) => row.cases || row.billed || row.owes)
          .sort((a, b) => b.cases - a.cases || b.billed - a.billed)
          .slice(0, 6)
          .map((row) => (owner ? row : { ...row, billed: 0, owes: 0 })),
        dueSoon: open.filter((row) => row.status !== "placed" && row.dueDate && row.dueDate <= addDays(today, 7)).sort(byDue).slice(0, 8).map(brief),
        newOrders: placed.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 5).map(brief),
        activity,
      };
    },

    async revenue(staff: StaffRecord, months = 12) {
      const lab = await finance(staff);
      const timezone = lab.timezone || "Asia/Kolkata";
      const today = getClinicToday(timezone);
      const span = Math.min(24, Math.max(3, Math.round(months)));
      const [cases, invoices, clients] = await Promise.all([listDentalCases({ labId: lab.id }), listDentalInvoices({ labId: lab.id }), listDentalClients(lab.id)]);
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
        if (bucket && !row.invoiceNo.startsWith("OPEN-")) {
          bucket.billed += row.total;
          bucket.gst += row.cgst + row.sgst + row.igst;
          bucket.invoices += 1;
        }
        for (const payment of row.payments) {
          const paid = monthly.get(payment.date.slice(0, 7));
          if (paid && !payment.nonCash) paid.collected += payment.amount;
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
        if(!row.invoiceNo.startsWith("OPEN-"))entry.billed += row.total;
        entry.paid += cashPaid(row);
        entry.outstanding += row.balance;
        if (row.balance > 0 && row.dueDate && row.dueDate < today) entry.overdue += row.balance;
        entry.invoices += 1;
        byClient.set(row.clientId, entry);
      }
      const advances=await deposits(lab.id);
      for(const e of advances){
        const bucket=monthly.get(e.date.slice(0,7));
        if(bucket)bucket.collected+=e.delta;
        const entry=byClient.get(e.clientId)??{clientId:e.clientId,name:names.get(e.clientId)??"-",billed:0,paid:0,outstanding:0,overdue:0,invoices:0};
        entry.paid+=e.delta;byClient.set(e.clientId,entry);
      }
      const byWork = new Map<string, { work: string; units: number; amount: number }>();
      for (const row of live) {
        for (const item of row.items) {
          const entry = byWork.get(item.service) ?? { work: item.service, units: 0, amount: 0 };
          entry.units += item.kind ? 0 : item.units;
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
      const rateList = new Map((await priceList(lab.id)).map((rate) => [rate.id, rate]));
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
          return sum + ((row.agreedRate ?? (rate ? rateFor(rate, clientById.get(row.clientId) ?? null) : 0)) * row.units);
        }, 0);
      const originals = inSpan.length - remakes.length;
      return {
        today,
        totals: {
          billed: round2(live.filter(row=>!row.invoiceNo.startsWith("OPEN-")).reduce((sum, row) => sum + row.total, 0)),
          collected: round2(live.reduce((sum, row) => sum + cashPaid(row), 0)+advances.reduce((n,e)=>n+e.delta,0)),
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
            .map((row) => ({ id: row.id, caseNo: row.caseNo, of: row.remakeOf!.caseNo, clinic: names.get(row.clientId) ?? "-", patient: row.patientName, work: row.workName, material: row.material ?? null, reason: row.remakeOf!.reason, fault: row.remakeOf!.fault, chargeable: row.remakeOf!.chargeable, date: getClinicToday(timezone, new Date(row.createdAt)) })),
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
    async duesReport(staff: StaffRecord) {
      const report = await buildDuesReport(await finance(staff));
      return { pdf: report.pdf, fileName: report.fileName };
    },

    /** The revenue report as a PDF: month by month, clinics, best work, delivery and remakes. Owner only. */
    async revenueReport(staff: StaffRecord, months = 12) {
      const lab = await finance(staff);
      const data = await this.revenue(staff, months);
      const [profile, logo, email] = await Promise.all([findDentalLabProfile(lab.id), loadLabLogo(lab), ownerEmail(lab.id)]);
      const label = (key: string) => new Date(`${key}-01T00:00:00Z`).toLocaleDateString("en-IN", { month: "short", year: "numeric", timeZone: "UTC" });
      const sum = (pick: (row: (typeof data.monthly)[number]) => number) => data.monthly.reduce((total, row) => total + pick(row), 0);
      const first = data.monthly[0]!.month;
      const last = data.monthly.at(-1)!.month;
      const pdf = await renderDentalReportPdf({
        lab,
        title: "Revenue report",
        period: first === last ? label(first) : `${label(first)} to ${label(last)}`,
        note: `${data.monthly.length} month${data.monthly.length === 1 ? "" : "s"} · Printed on ${formatDentalDate(data.today)}`,
        summary: [
          ["Billed", money(sum((row) => row.billed))],
          ["Collected", money(sum((row) => row.collected))],
          ["Outstanding now", money(data.totals.outstanding)],
          ["Orders delivered", String(sum((row) => row.cases))],
        ],
        sections: [
          {
            title: "Month by month",
            columns: [{ label: "Month", width: 90 }, { label: "Invoices", width: 60, align: "right" }, { label: "Orders", width: 55, align: "right" }, { label: "Billed", width: 95, align: "right" }, { label: "GST", width: 80, align: "right" }, { label: "Collected", width: 95, align: "right" }],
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
            title: "Top items (all time)",
            columns: [{ label: "Item", width: 260 }, { label: "Units", width: 80, align: "right" }, { label: "Amount", width: 120, align: "right" }],
            rows: data.works.map((row) => [row.work, row.units ? String(row.units) : "-", money(row.amount)]),
            empty: "Nothing billed yet.",
          },
          {
            title: "Delivery and remakes",
            columns: [{ label: "Measure", width: 260 }, { label: "Value", width: 160, align: "right" }],
            rows: [
              ["Orders delivered (all time)", String(data.delivery.delivered)],
              ["Average days to deliver", data.delivery.averageDays === null ? "-" : String(data.delivery.averageDays)],
              ["Delivered on time", data.delivery.onTimePercent === null ? "-" : `${data.delivery.onTimePercent}%`],
              ["Remakes in the period", String(data.remakes.total)],
              ["Remake rate", data.remakes.percent === null ? "-" : `${data.remakes.percent}%`],
              ["Remakes: lab / clinic / other fault", `${data.remakes.byFault.lab} / ${data.remakes.byFault.clinic} / ${data.remakes.byFault.other}`],
              ["Free remakes given", money(data.remakes.freeValue)],
            ],
          },
        ],
        ownerEmail: email,
        style: profile.invoice,
        logo,
      });
      return { pdf, fileName: `revenue-${first}-to-${last}.pdf` };
    },

    async clients(staff: StaffRecord, filter: { page?: number; pageSize?: number; q?: string; view?: "active" | "all" | "inactive" | "owing"; special?: boolean; noContact?: boolean } = {}) {
      const lab = await labFor(staff);
      if (filter.page) {
        const money = await seesMoney(staff);
        const [all, dues] = await Promise.all([listDentalClients(lab.id), money ? dentalDuesByClient(lab.id, getClinicToday(lab.timezone || "Asia/Kolkata")) : null]);
        const owes = (id: string) => (dues ? round2(dues.get(id)?.owes ?? 0) : null);
        const q = filter.q?.trim().toLowerCase();
        const found = all
          .filter((row) => (filter.view === "active" ? row.active : filter.view === "inactive" ? !row.active : filter.view === "owing" ? (owes(row.id) ?? 0) > 0 : true))
          .filter((row) => !filter.special || Object.keys(row.rateOverrides ?? {}).length > 0)
          .filter((row) => !filter.noContact || (!row.phone && !row.email))
          .filter((row) => !q || [row.name, row.doctorName, row.phone, row.email].some((value) => value?.toLowerCase().includes(q)));
        const { rows, ...at } = onePage(found, filter);
        return { clients: rows.map(({ orderKey, ...row }) => ({ ...row, hasOrderLink: Boolean(orderKey), owes: owes(row.id) })), ...at, all: all.length };
      }
      // The order key stays out of lists: it is shown only with the QR code, on purpose.
      return { clients: (await listDentalClients(lab.id)).map(({ orderKey, ...row }) => ({ ...row, hasOrderLink: Boolean(orderKey) })) };
    },

    /** One clinic with its numbers. The money is only for those who may see bills. */
    async client(staff: StaffRecord, clientId: string) {
      const lab = await labFor(staff);
      const found = await findDentalClient(lab.id, clientId);
      if (!found) throw new AppError(404, "Clinic not found");
      const { orderKey, ...client } = found;
      const [orders, openOrders, dues] = await Promise.all([
        countDentalCases(lab.id, { clientId }),
        countDentalCases(lab.id, { clientId, status: { $in: OPEN_STATUSES } }),
        (await seesMoney(staff)) ? dentalDuesByClient(lab.id, getClinicToday(lab.timezone || "Asia/Kolkata"), clientId) : null,
      ]);
      const sum = dues?.get(clientId);
      return {
        client: { ...client, hasOrderLink: Boolean(orderKey) },
        orders,
        openOrders,
        money: dues ? { bills: sum?.bills ?? 0, billed: round2(sum?.billed ?? 0), owes: round2(sum?.owes ?? 0), overdue: round2(sum?.overdue ?? 0) } : null,
      };
    },

    /**
     * The link (and QR code) a clinic uses to send the lab an order without a login. It is made the
     * first time it is asked for; "new link" (owner only) makes the old link and QR stop working.
     */
    async orderLink(staff: StaffRecord, clientId: string, renew = false) {
      const lab = await labFor(staff, renew);
      const client = await findDentalClient(lab.id, clientId);
      if (!client) throw new AppError(404, "Clinic not found");
      let key = client.orderKey ?? null;
      if (!key || renew) {
        key = renew ? randomBytes(18).toString("base64url") : await ensureDentalOrderKey(client);
        if (renew) await updateDentalClient(lab.id, client.id, { orderKey: key });
        await writeAudit({ clinicId: lab.id, actor: staff.id, action: renew ? "dental_lab.order_link_renewed" : "dental_lab.order_link_created", entity: "dental_lab_client", entityId: client.id, detail: client.name }).catch(() => undefined);
      }
      return { url: `${appUrl()}/order/${key}`, clinicName: client.name, labName: lab.name, needsPhone: Boolean(client.phone) };
    },

    /** A clinic the lab works for and bills: its own record in the lab, nothing shared with a clinic account. */
    async addClient(staff: StaffRecord, input: ClientDetails & { name: string; doctorName?: string | null; phone?: string | null; email?: string | null; address?: string | null; location?: ClinicLocationInput | null }) {
      const lab = await labFor(staff);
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
        ...addressOf(input),
        ...detailsOf(input),
        rateOverrides: {},
        active: true,
        createdAt: new Date().toISOString(),
        createdBy: staff.id,
      };
      await insertDentalClient(row);
      return row;
    },

    /** For a clinic added by mistake. One with orders, bills or money on its account is kept, so nothing loses its clinic. */
    async removeClient(staff: StaffRecord, clientId: string) {
      const lab = await labFor(staff, true);
      return transaction(async () => {
        const client = await findDentalClient(lab.id, clientId);
        if (!client) throw new AppError(404, "Clinic not found");
        // One after another: a transaction runs one query at a time.
        const orders = await countDentalCases(lab.id, { clientId });
        const bills = await listDentalInvoices({ labId: lab.id, clientId });
        const money = await deposits(lab.id, clientId);
        if (orders || bills.length || money.length) {
          const has = [orders ? `${orders} order item${orders === 1 ? "" : "s"}` : null, bills.length ? `${bills.length} bill${bills.length === 1 ? "" : "s"}` : null, money.length ? "money on its account" : null].filter(Boolean).join(" and ");
          throw new AppError(409, `${client.name} has ${has}, so it cannot be deleted. Make it inactive instead: its records stay.`, "CLINIC_IN_USE");
        }
        await deleteDentalClient(lab.id, client.id);
        await writeAudit({ clinicId: lab.id, actor: staff.id, action: "dental_lab.client_deleted", entity: "dental_lab_client", entityId: client.id, detail: client.name });
        return { deleted: true };
      });
    },

    async updateClient(
      staff: StaffRecord,
      clientId: string,
      input: ClientDetails & { name?: string; doctorName?: string | null; phone?: string | null; email?: string | null; address?: string | null; location?: ClinicLocationInput | null; active?: boolean; rateOverrides?: Record<string, number> },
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
      if (input.address !== undefined || input.location !== undefined) Object.assign(patch, addressOf(input));
      Object.assign(patch, detailsOf(input));
      if (input.active !== undefined) patch.active = input.active;
      if (input.rateOverrides) {
        const rates = new Set((await priceList(lab.id)).map((rate) => rate.id));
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
      const labCode = await codeOf(lab);
      const profile = await findDentalLabProfile(lab.id);
      return { labCode, materials: profile.materials, invoice: profile.invoice, automation: profile.automation, trackOrders: profile.trackOrders, logoUrl: lab.logoUrl ?? null, suggestedMaterials: DEFAULT_DENTAL_MATERIALS };
    },

    /** Orders with their work and deliveries, or only bills. Orders already there are kept, and come back when it is on again. */
    async saveTrackOrders(staff: StaffRecord, on: boolean) {
      const lab = await labFor(staff, true);
      await saveDentalLabProfile(lab.id, { trackOrders: on });
      await writeAudit({ clinicId: lab.id, actor: staff.id, action: "dental_lab.track_orders", entity: "dental_lab", entityId: lab.id, detail: on ? "on" : "off" });
      return this.profile(staff);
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
        const { automation, trackOrders } = await findDentalLabProfile(lab.id);
        const mail = (subject: string, lines: string[], attachment?: { filename: string; content: Buffer }) =>
          sendDentalLabEmail({ to: owner.email!, clinicId: lab.id, subject, greeting: `Good morning ${owner.name},`, lines, link: { label: "Open your lab desk", url: `${appUrl()}/dental-lab/cases` }, signOff: "ClinicTurn for dental labs", attachment: attachment ?? null }).catch(() => false);

        if (automation.monthlyDrafts && (await claimDentalAutomationRun(lab.id, "monthlyDrafts", today.slice(0, 7)))) {
          const monthStart = `${today.slice(0, 7)}-01`;
          const waiting = (await listDentalCases({ labId: lab.id, status: ["delivered"], uninvoiced: true })).filter((row) => row.deliveredAt && getClinicToday(timeZone, new Date(row.deliveredAt)) < monthStart);
          const byClient = new Map<string, string[]>();
          // Work whose item still has no price waits for the lab; the clinic's other orders are billed.
          const rates = new Map((await priceList(lab.id)).map((rate) => [rate.id, rate]));
          const deals = new Map((await listDentalClients(lab.id)).map((client) => [client.id, client]));
          const unpriced = (row: DentalCase) => {
            const rate = row.rateId ? rates.get(row.rateId) : undefined;
            return Boolean(rate) && row.agreedRate == null && !(row.remakeOf && !row.remakeOf.chargeable) && agreedPrice(rate!, deals.get(row.clientId) ?? null) === null;
          };
          const noPrice = waiting.filter(unpriced).length;
          for (const row of waiting.filter((item) => !unpriced(item))) byClient.set(row.clientId, [...(byClient.get(row.clientId) ?? []), row.id]);
          const made: string[] = [];
          for (const [clientId, caseIds] of byClient) {
            for (let index = 0; index < caseIds.length; index += 100) {
              try {
                const draft = await api.createInvoice(owner, { clientId, caseIds: caseIds.slice(index, index + 100) });
                made.push(`${draft.invoiceNo}: ${draft.clientName ?? "clinic"}, ${draft.items.filter((item) => item.caseId).length} order${draft.items.filter((item) => item.caseId).length === 1 ? "" : "s"}, ${money(draft.total)}`);
              } catch {
                // A clinic that is no longer active, say: its cases wait for the lab.
              }
            }
          }
          if (made.length) {
            done.drafts += made.length;
            await mail(`${made.length} draft invoice${made.length === 1 ? "" : "s"} ready to check and send`, ["Last month's delivered orders are billed as drafts, one per clinic:", ...made, ...(noPrice ? [`Not billed: ${noPrice} order${noPrice === 1 ? "" : "s"} whose item has no price yet. Set it in the Price list.`] : []), "Check them on the Invoices page and send them to the clinics."]);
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

        if (automation.dailyDigest && !trackOrders && (await claimDentalAutomationRun(lab.id, "dailyDigest", today))) {
          // A lab that only makes bills: money, nothing about work.
          const [invoices, clients, cashEvents] = await Promise.all([listDentalInvoices({ labId: lab.id }), listDentalClients(lab.id), deposits(lab.id)]);
          const home = billsHome(lab, { invoices, clients, cashEvents, today, month: today.slice(0, 7) });
          const lateRows = invoices.filter((row) => remindable(row) && row.dueDate && row.dueDate < today);
          const lateMoney = lateRows.reduce((sum, row) => sum + row.balance, 0);
          const lines = [
            ...(lateRows.length ? [`${lateRows.length} bill${lateRows.length === 1 ? " is" : "s are"} overdue: ${money(lateMoney)}.`, ...home.collect.filter((row) => row.lateDays > 0).map((row) => `${row.clientName}, ${row.invoiceNo}: ${money(row.balance)}, ${row.lateDays} day${row.lateDays === 1 ? "" : "s"} late`)] : []),
            ...(home.dueWeek.count ? [`Due in the next 7 days: ${money(home.dueWeek.amount)} on ${home.dueWeek.count} bill${home.dueWeek.count === 1 ? "" : "s"}.`] : []),
            ...(home.drafts.count ? [`${home.drafts.count} draft bill${home.drafts.count === 1 ? " is" : "s are"} not sent yet.`] : []),
          ];
          if (lines.length) {
            done.digests++;
            await mail(`Today at ${lab.name}: ${money(home.unpaid.amount)} to collect`, lines);
          }
        } else if (automation.dailyDigest && (await claimDentalAutomationRun(lab.id, "dailyDigest", today))) {
          const open = await listDentalCases({ labId: lab.id, status: ["received", "in_progress", "trial", "rework"] });
          const dueToday = open.filter((row) => row.dueDate === today);
          const late = open.filter((row) => row.dueDate && row.dueDate < today);
          const toBill = (await listDentalCases({ labId: lab.id, status: ["delivered"], uninvoiced: true })).length;
          const overdue = (await listDentalInvoices({ labId: lab.id })).filter((row) => remindable(row) && row.dueDate && row.dueDate < today);
          const overdueMoney = overdue.reduce((sum, row) => sum + row.balance, 0);
          const clinicOf = new Map((await listDentalClients(lab.id)).map((client) => [client.id, client.name]));
          const code = await codeOf(lab);
          const lines = [
            "Production · "+open.filter(r=>r.work?.stage==="qc").length+" awaiting QC · "+open.filter(r=>r.work?.paused).length+" held · "+open.filter(r=>r.work?.stage?.startsWith("trial")).length+" in trial · "+open.filter(r=>!r.work?.technician).length+" unassigned.",
            ...(dueToday.length ? [`Due today (${dueToday.length}): ${dueToday.slice(0, 8).map((row) => `${dentalItemId(code, row)} ${clinicOf.get(row.clientId) ?? "-"}, ${row.workName} (ref ${row.patientName})`).join("; ")}`] : []),
            ...(late.length ? [`Late (${late.length}): ${late.slice(0, 8).map((row) => `${dentalItemId(code, row)} ${clinicOf.get(row.clientId) ?? "-"} (ref ${row.patientName}, due ${formatDentalDate(row.dueDate)})`).join("; ")}`] : []),
            ...(toBill ? [`${toBill} delivered order${toBill === 1 ? " is" : "s are"} not billed yet.`] : []),
            ...(overdue.length ? [`${overdue.length} invoice${overdue.length === 1 ? " is" : "s are"} overdue: ${money(overdueMoney)}.`] : []),
          ];
          // Nothing to say, nothing sent.
          if (lines.length) {
            done.digests++;
            await mail(`Today at ${lab.name}: ${dueToday.length} due, ${late.length} late`, [`On the bench: ${open.length} open order${open.length === 1 ? "" : "s"}.`, ...lines]);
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
    async invoicePreview(staff: StaffRecord, draft?: Partial<DentalInvoiceStyle> & { lab?: Partial<Pick<ClinicRecord, "name" | "legalName" | "phone" | "address" | "gstin" | "deskUpiVpa">> }) {
      const lab = { ...(await labFor(staff, true)), ...draft?.lab };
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
      const items = [sample("Zirconia crown", "CDL-0101 · Ref R. Shah · Teeth UR1, UL1 · Shade A2 · Warranty 5 years from delivery", 2, 1800, 101), sample("PFM bridge unit", "CDL-0102 · Ref A. Mehta · Teeth LR7, LR6, LR5 · Shade A3", 3, 900, 102)];
      const subtotal = items.reduce((sum, item) => sum + item.amount, 0);
      const gstRate = lab.gstin ? 5 : 0;
      const gst = round2((subtotal * gstRate) / 100);
      const invoice = {
        id: "preview",
        labId: lab.id,
        clientId: "preview",
        invoiceNo: `${await billPrefix(lab)}-${today.slice(0, 4)}-001`,
        invoiceDate: today,
        dueDate: today,
        dueShown: false,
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
        notes: "This is a sample. Your real invoices use your orders and clinics.",
        status: "sent",
      } as unknown as DentalInvoice;
      const client = { id: "preview", labId: lab.id, name: "Sample Dental Clinic", doctorName: "Dr. Sample", address: "Clinic address prints here", phone: null, email: null, rateOverrides: {}, active: true, createdAt: today, createdBy: staff.id } as DentalLabClient;
      const [logo, email] = await Promise.all([loadLabLogo(lab), ownerEmail(lab.id)]);
      return { pdf: await renderDentalInvoicePdf({ lab, client, invoice, ownerEmail: email, style, logo }), fileName: "invoice-sample.pdf" };
    },

    /** One clinic's month (or any dates) on the page: the work made, the bills and payments, the balance. Owner only. */
    async clientAccount(staff: StaffRecord, clientId: string, range: { from?: string; to?: string }) {
      const lab = await finance(staff);
      const { client: _client, ...account } = await accountOf(lab, clientId, range);
      return account;
    },

    /** The same as a PDF, to send to the clinic. Owner only. */
    async clientStatement(staff: StaffRecord, clientId: string, range: { from?: string; to?: string }) {
      const lab = await finance(staff);
      const [{ client, ...account }, profile, logo, email] = await Promise.all([accountOf(lab, clientId, range), findDentalLabProfile(lab.id), loadLabLogo(lab), ownerEmail(lab.id)]);
      const pdf = await renderDentalStatementPdf({ lab, client, ...account, ownerEmail: email, style: profile.invoice, logo });
      return { pdf, fileName: paperName(client.name, `statement-${account.from}-to-${account.to}`) };
    },

    async rates(staff: StaffRecord, filter: { page?: number; pageSize?: number; q?: string; view?: "active" | "unpriced" | "all" | "hidden"; ids?: string[] } = {}) {
      const lab = await labFor(staff);
      const rows = await priceList(lab.id);
      if (filter.ids) return { rates: await Promise.all(rows.filter((row) => filter.ids!.includes(row.id)).map((row) => rateView(lab, row))), readyItemsLeft: 0 };
      if (filter.page) {
        const code = await codeOf(lab);
        const words = (filter.q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
        const found = rows
          .filter((row) => (filter.view === "hidden" ? !row.active : filter.view === "all" ? true : row.active && (filter.view !== "unpriced" || row.needsPrice)))
          .filter((row) => {
            const text = `${row.name} ${row.material ?? ""} ${row.unit} ${row.itemNo ? dentalRateCode(code, row.itemNo) : ""}`.toLowerCase();
            return words.every((word) => text.includes(word));
          })
          .sort((a, b) => (a.itemNo ?? 0) - (b.itemNo ?? 0));
        const { rows: shown, ...at } = onePage(found, filter);
        // The one item with exactly this name, wherever it is in the list: typed in full, it is that item.
        const same = filter.q ? found.filter((row) => sameName(row.name, filter.q!)) : [];
        const materialUse: Record<string, number> = {};
        for (const row of rows) if (row.material) materialUse[row.material] = (materialUse[row.material] ?? 0) + 1;
        return {
          rates: await Promise.all(shown.map((row) => rateView(lab, row))),
          exact: same.length === 1 ? await rateView(lab, same[0]!) : null,
          ...at,
          all: rows.length,
          materialUse,
          readyItemsLeft: missingReadyItems(rows).length,
        };
      }
      return { rates: await Promise.all(rows.map((row) => rateView(lab, row))), readyItemsLeft: missingReadyItems(rows).length };
    },

    /** Adds the ready items this lab does not have yet; its own items stay as they are. */
    async addReadyItems(staff: StaffRecord) {
      const lab = await labFor(staff, true);
      await addReadyDentalRates(lab.id, missingReadyItems(await priceList(lab.id)));
      return this.rates(staff);
    },

    async saveRate(staff: StaffRecord, rateId: string | null, input: { name: string; material?: string | null; unit: DentalLabRate["unit"]; rate: number; active?: boolean; warrantyMonths?: number | null }) {
      const lab = await labFor(staff, true);
      const name = clean(input.name, 80);
      if (!name || name.length < 2) throw new AppError(400, "Enter the item, like Zirconia crown.");
      if (!Number.isFinite(input.rate) || input.rate < 0 || input.rate > 500000) throw new AppError(400, "Enter the rate in rupees.");
      if (!["tooth", "arch", "set", "piece"].includes(input.unit)) throw new AppError(400, "Choose what one unit is.");
      const warranty = input.warrantyMonths ?? null;
      if (warranty !== null && (!Number.isInteger(warranty) || warranty < 0 || warranty > 240)) throw new AppError(400, "Warranty is 0 to 240 months.");
      const fields = { name, material: clean(input.material, 60), unit: input.unit, rate: round2(input.rate), active: input.active !== false, warrantyMonths: warranty || null };
      if (rateId) {
        const current = await findDentalRate(lab.id, rateId);
        if (!current) throw new AppError(404, "Rate not found");
        // A ready item is priced once the lab gives it a price.
        await updateDentalRate(lab.id, rateId, { ...fields, needsPrice: current.needsPrice === true && fields.rate === 0 });
        return rateView(lab, (await findDentalRate(lab.id, rateId))!);
      }
      // Typed by hand though it waits in the list without a price: that item gets the price, not a second one.
      const waiting = (await priceList(lab.id)).find((row) => row.needsPrice && sameName(row.name, name));
      if (waiting) {
        await updateDentalRate(lab.id, waiting.id, { ...fields, needsPrice: false });
        return rateView(lab, (await findDentalRate(lab.id, waiting.id))!);
      }
      const row: DentalLabRate = { id: randomUUID(), labId: lab.id, ...fields, itemNo: await nextDentalItemNo(lab.id), createdAt: new Date().toISOString() };
      await insertDentalRate(row);
      return rateView(lab, row);
    },

    /** For an item the lab does not make. One used on an order is kept: the order and its warranty point to it. */
    async removeRate(staff: StaffRecord, rateId: string) {
      const lab = await labFor(staff, true);
      return transaction(async () => {
        const rate = await findDentalRate(lab.id, rateId);
        if (!rate) throw new AppError(404, "Item not found");
        const used = await countDentalCases(lab.id, { rateId });
        if (used) throw new AppError(409, `${rate.name} is on ${used} order item${used === 1 ? "" : "s"}, so it cannot be deleted. Hide it instead: old orders keep it.`, "ITEM_IN_USE");
        await deleteDentalRate(lab.id, rate.id);
        await writeAudit({ clinicId: lab.id, actor: staff.id, action: "dental_lab.item_deleted", entity: "dental_lab_rate", entityId: rate.id, detail: rate.name });
        return { deleted: true };
      });
    },

    async labCases(staff: StaffRecord, filter: { status?: DentalCaseStatus; clientId?: string; uninvoiced?: boolean; /** With uninvoiced: this draft's orders too, to edit it. */ draftId?: string }) {
      const lab = await labFor(staff);
      const [recent, open, clients] = await Promise.all([
        listDentalCases({ labId: lab.id, clientId: filter.clientId, status: filter.status ? [filter.status] : undefined, uninvoiced: filter.uninvoiced, draftId: filter.draftId }),
        // Every open case, however old, so nothing on the bench drops off the list.
        filter.status || filter.uninvoiced ? Promise.resolve([] as DentalCase[]) : listDentalCases({ labId: lab.id, clientId: filter.clientId, status: [...OPEN_STATUSES] }),
        listDentalClients(lab.id),
      ]);
      const seen = new Set(recent.map((row) => row.id));
      const rows = [...recent, ...open.filter((row) => !seen.has(row.id))];
      const names = new Map(clients.map((client) => [client.id, client.name]));
      const code = await codeOf(lab);
      return { cases: rows.map((row) => ({ ...caseView(row, code), clientName: names.get(row.clientId) ?? "-" })) };
    },

    /**
     * Find any work the lab has made: by patient, doctor, work, material, shade, case or invoice
     * number, clinic, tooth, and the day it was entered or delivered; with its warranty.
     */
    async searchCases(
      staff: StaffRecord,
      filter: {
        q?: string;
        clientId?: string;
        tooth?: number;
        material?: string;
        from?: string;
        to?: string;
        on?: "entered" | "delivered";
        warranty?: "active" | "ended";
        claims?: boolean;
        /** The Orders tabs: to accept, on the bench, due or late, delivered, or everything. */
        view?: "new" | "open" | "late" | "delivered" | "all";
        page?: number;
        pageSize?: number;
      },
    ) {
      const lab = await labFor(staff);
      const bench: DentalCaseStatus[] = ["placed", "received", "in_progress", "trial", "dispatched", "rework"];
      const statuses: DentalCaseStatus[] | undefined =
        filter.view === "new" ? ["placed"] : filter.view === "open" || filter.view === "late" ? bench : filter.view === "delivered" ? ["delivered"] : undefined;
      const timezone = lab.timezone || "Asia/Kolkata";
      const today = getClinicToday(timezone);
      const pageSize = Math.min(50, Math.max(10, filter.pageSize ?? 20));
      const page = Math.max(1, filter.page ?? 1);
      const code = await codeOf(lab);
      const qRaw = (filter.q ?? "").trim();
      const words = qRaw.toLowerCase().replace(/^#/, "").split(/\s+/).filter(Boolean);
      // "CDL-42", "cdl-0042": the whole order (every item), with or without its zeros; "CDL-0042-2": its 2nd item.
      const orderNo = /^([a-z0-9]+)-0*(\d+)(?:-(\d+))?$/.exec(qRaw.toLowerCase());
      const orderCaseNo = orderNo && orderNo[1] === code.toLowerCase() ? Number(orderNo[2]) : undefined;
      const orderItemNo = orderCaseNo != null && orderNo![3] ? Number(orderNo![3]) : undefined;
      const material = filter.material?.trim().toLowerCase() || undefined;

      const clients = await listDentalClients(lab.id);
      const names = new Map(clients.map((client) => [client.id, client.name]));
      const textWords = orderCaseNo != null ? [] : words;
      const clientIdsByWord = textWords.map((word) => clients.filter((client) => client.name.toLowerCase().includes(word)).map((client) => client.id));
      const invoiceIdsByWord = textWords.length
        ? await Promise.all(textWords.map((word) => findDentalInvoiceIdsByNo(lab.id, word)))
        : [];

      // Narrow in Mongo first (lab, clinic, tooth, remake, order no, material, text) — no full invoice dump.
      // Only these need each order's own day worked out here; everything else is counted and cut to a page in Mongo.
      const byDay = Boolean(filter.from || filter.to || filter.warranty);
      const { rows, total: count } = await queryDentalCasesForSearch(
        {
          labId: lab.id,
          clientId: filter.clientId,
          tooth: filter.tooth,
          material,
          claims: filter.claims,
          statuses,
          dueBy: filter.view === "late" ? today : undefined,
          orderNo: orderCaseNo,
          itemNo: orderItemNo,
          textWords,
          clientIdsByWord,
          invoiceIdsByWord,
        },
        byDay ? 5000 : pageSize,
        byDay ? 0 : (page - 1) * pageSize,
      );

      // Date + warranty need clinic-day math; text/clinic/tooth/material already narrowed in Mongo.
      const matched = [];
      for (const row of rows) {
        const entered = getClinicToday(timezone, new Date(row.createdAt));
        const delivered = row.deliveredAt ? getClinicToday(timezone, new Date(row.deliveredAt)) : null;
        const date = filter.on === "delivered" ? delivered : entered;
        if ((filter.from || filter.to) && !date) continue;
        if (filter.from && date! < filter.from) continue;
        if (filter.to && date! > filter.to) continue;
        const warranty = warrantyOf(row, today);
        if (filter.warranty === "active" && !warranty.active) continue;
        if (filter.warranty === "ended" && (warranty.active || !warranty.until)) continue;
        matched.push({ row, entered, delivered, warranty });
      }

      const total = byDay ? matched.length : count;
      const pageRows = byDay ? matched.slice((page - 1) * pageSize, page * pageSize) : matched;
      const invoiceNos = await dentalInvoiceNosByIds(pageRows.map(({ row }) => row.invoiceId).filter(Boolean) as string[]);
      const cases = pageRows.map(({ row, entered, delivered, warranty }) => ({
        ...caseView(row, code),
        clientName: names.get(row.clientId) ?? "-",
        invoiceNo: row.invoiceId ? (invoiceNos.get(row.invoiceId) || null) : null,
        enteredOn: entered,
        deliveredOn: delivered,
        warranty,
      }));
      return { cases, total, page, pageSize, capped: byDay && rows.length >= 5000 };
    },

    async labCase(staff: StaffRecord, caseId: string) {
      const lab = await labFor(staff);
      const row = await findDentalCase(caseId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Order not found");
      const [client, invoice, claimRows, itemRows] = await Promise.all([
        findDentalClient(lab.id, row.clientId),
        row.invoiceId ? findDentalInvoice(row.invoiceId) : null,
        listDentalClaimsOf(lab.id, row.id),
        row.orderNo ? listDentalOrderItems(lab.id, row.orderNo) : Promise.resolve([] as DentalCase[]),
      ]);
      const code = await codeOf(lab);
      // The whole story of this work: the case it replaced, and every remake, warranty or exchange made for it.
      const claims = claimRows.map((claim) => ({
        id: claim.id,
        orderId: dentalItemId(code, claim),
        type: claim.remakeOf?.type ?? "remake",
        reason: claim.remakeOf?.reason ?? "",
        fault: claim.remakeOf?.fault ?? "lab",
        chargeable: claim.remakeOf?.chargeable ?? true,
        status: claim.status,
        statusLabel: STATUS_WORDS[claim.status],
        createdAt: claim.createdAt,
      }));
      const firstOrderId = row.remakeOf ? (row.remakeOf.orderLabel ?? dentalOrderId(code, row.remakeOf.caseNo)) : null;
      // Every item of the same order, this one included, so the order reads as one.
      const items = itemRows.map((item) => ({
        id: item.id,
        orderId: dentalItemId(code, item),
        itemNo: item.itemNo ?? 1,
        workName: item.workName,
        material: item.material ?? null,
        teeth: item.teeth,
        units: item.units,
        status: item.status,
        statusLabel: STATUS_WORDS[item.status],
        warranty: warrantyOf(item),
      }));
      return { ...caseView(row, code), clientName: client?.name ?? "-", invoiceNo: invoice?.invoiceNo ?? null, claims, firstOrderId, items };
    },

    async labAddCase(staff: StaffRecord, input: CaseInput & { clientId: string }) {
      const lab = await labFor(staff);
      const client = await findDentalClient(lab.id, input.clientId);
      if (!client) throw new AppError(404, "Choose the clinic.");
      const rows = await createOrder(lab, client, input, staff);
      const code = await codeOf(lab);
      return { ...caseView(rows[0]!, code), clientName: client.name, items: rows.map((row) => ({ id: row.id, orderId: dentalItemId(code, row), workName: row.workName })) };
    },

    /**
     * Fix a case's details (patient, work, teeth, shade, units, date, notes) until it is billed:
     * a typo, or what a clinic's own order got wrong. The timeline says what changed and who changed it.
     */
    async editCase(staff: StaffRecord, caseId: string, input: CaseInput) {
      const lab = await labFor(staff);
      const row = await findDentalCase(caseId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Order not found");
      if (row.status === "cancelled") throw new AppError(409, "A cancelled order cannot be changed.");
      if (row.invoiceId) throw new AppError(409, "This order is on an invoice. Cancel the invoice to change the order.");
      const rate = input.rateId ? await findDentalRate(lab.id, input.rateId) : null;
      if (input.rateId && (!rate || (!rate.active && rate.id !== row.rateId))) throw new AppError(400, "That item is not on the price list any more.");
      const client = await findDentalClient(lab.id, row.clientId);
      const cleaned = cleanCase(input, rate);
      // As when the case was entered: no doctor typed means the clinic's own doctor.
      const fields = {
        ...cleaned,
        doctorName: cleaned.doctorName ?? client?.doctorName ?? null,
        // A replacement keeps the first work's last day, so its months are not changed here.
        ...(input.warrantyMonths !== undefined && !row.warrantyUntil ? { warrantyMonths: input.warrantyMonths || null } : {}),
        ...(input.charges && (input.charges.length || row.charges?.length) ? { charges: cleanCharges(input.charges) } : {}),
      };
      const labels: Array<[keyof typeof fields, string]> = [
        ["patientName", "patient"],
        ["patientAge", "age"],
        ["patientGender", "gender"],
        ["doctorName", "doctor"],
        ["rateId", "price list item"], ["arch", "arch"], ["material", "material"],
        ["workName", "work"],
        ["teeth", "teeth"],
        ["shade", "shade"],
        ["units", "units"],
        ...("warrantyMonths" in fields ? ([["warrantyMonths", "warranty"]] as Array<[keyof typeof fields, string]>) : []),
        ...("charges" in fields ? ([["charges", "extra charges"]] as Array<[keyof typeof fields, string]>) : []),
        ["dueDate", "needed by"],
        ["urgent", "urgent"],
        ["notes", "notes"],
      ];
      const changed = labels.filter(([key]) => JSON.stringify(fields[key] ?? null) !== JSON.stringify((row as Record<string, unknown>)[key] ?? null)).map(([, word]) => word);
      if (changed.length === 0) return { ...caseView(row, await codeOf(lab)), clientName: client?.name ?? "-" };
      const now = new Date().toISOString();
      await transaction(async () => {
        await unchanged(row);
        const shared = {patientName:fields.patientName,patientAge:fields.patientAge,patientGender:fields.patientGender,doctorName:fields.doctorName};
        const identity = Object.entries(shared).some(([k,v]) => row[k as keyof DentalCase] !== v);
        const siblings = identity && row.orderNo ? await listDentalOrderItems(lab.id,row.orderNo) : [row];
        for (const item of siblings) {
          if (item.invoiceId) throw new AppError(409,"A billed item shares these patient details. Resolve the invoice first.");
          const pricing = fields.rateId !== row.rateId ? {agreedRate:rate ? agreedPrice(rate,client) : null,warrantyMonths:rate?.warrantyMonths ?? null} : {};
          const edited = item.id === row.id;
          await updateDentalCase(item.id, edited ? {...pricing,...fields,...(item.work?.stage === "ready" ? {work:{...item.work,approved:"",stage:"qc" as const}} : {})} : shared,
            {timeline:{status:item.status,at:now,by:staff.id,byName:staff.name,note:edited ? "Changed: "+changed.join(", ") : "Shared patient details corrected"}});
        }
      });
      const updated = (await findDentalCase(row.id))!;
      return { ...caseView(updated, await codeOf(lab)), clientName: client?.name ?? "-" };
    },

    async setCaseStatus(staff: StaffRecord, caseId: string, input: { status: DentalCaseStatus; note?: string | null }) {
      const lab = await labFor(staff);
      const row = await findDentalCase(caseId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Order not found");
      if (!DENTAL_CASE_STATUSES.includes(input.status)) throw new AppError(400, "Choose the next step.");
      if (row.work && ["trial","in_progress"].includes(input.status)) throw new AppError(409,"Use the production board for this item.");
      if (!NEXT_STEPS[row.status].includes(input.status)) {
        throw new AppError(409, `An order that is "${STATUS_WORDS[row.status]}" cannot move to "${STATUS_WORDS[input.status]}".`);
      }
      if (input.status === "cancelled" && row.invoiceId) throw new AppError(409, "This order is on an invoice. Cancel the invoice first.");
      const now = new Date().toISOString();
      const note = clean(input.note, 300);
      if (input.status === "dispatched" || input.status === "delivered") {
        const result = input.status === "dispatched"
          ? await this.dispatchItems(staff,{caseIds:[caseId],mode:"own",note})
          : await this.deliverItems(staff,{caseIds:[caseId],receivedBy:note || "Confirmed by "+staff.name});
        return {...caseView((await findDentalCase(caseId))!,await codeOf(lab)),clientName:(await findDentalClient(lab.id,row.clientId))?.name ?? "-",notified:result.notified};
      }
      const together = await transaction(async () => {
        await unchanged(row);
        const siblings = row.status === "placed" && row.orderNo ? (await listDentalOrderItems(lab.id,row.orderNo)).filter(r=>r.id!==row.id && r.status==="placed") : [];
        for(const item of [row,...siblings]){
          const reset = item.work && input.status === "rework" ? {work:{...item.work,stage:"correction" as const,paused:false}} : {};
          await updateDentalCase(item.id,{status:input.status,...reset},{timeline:{status:input.status,at:now,by:staff.id,byName:staff.name,note}});
        }
        // The order's extra charges stay with it: another item of it carries them on.
        if (input.status === "cancelled" && row.charges?.length && row.orderNo && !siblings.length) {
          const next = (await listDentalOrderItems(lab.id, row.orderNo)).find((item) => item.id !== row.id && item.status !== "cancelled" && !item.invoiceId);
          if (next) {
            await updateDentalCase(next.id, { charges: [...(next.charges ?? []), ...row.charges] });
            await updateDentalCase(row.id, { charges: [] });
          }
        }
        return siblings;
      });
      const client = await findDentalClient(lab.id, row.clientId);
      let notified: "whatsapp" | "email" | "none" = "none";
      // The clinic hears of the steps that matter to it: received, trial, dispatched, delivered, cancelled.
      if (client && input.status !== "in_progress") {
        // The clinic quotes the order id ("CDL-0042"), the same on its slip, WhatsApp and this message.
        // A whole order accepted or rejected together is one message, under the order's id.
        const orderId = together.length && row.orderNo ? dentalOrderId(await codeOf(lab), row.orderNo) : dentalItemId(await codeOf(lab), row);
        notified = await tellClinic(lab, client, {
          template: "dental_lab_case_update",
          params: [client.name, orderId, row.patientName, row.workName, STATUS_WORDS[input.status], note ? `${lab.name}: ${note}` : lab.name],
          subject: `Order ${orderId} (${row.patientName}): ${STATUS_WORDS[input.status]}`,
          lines: [
            `Order ${orderId} for ${row.patientName} (${row.workName}) is now: ${STATUS_WORDS[input.status]}.`,
            ...(note ? [`Note from the lab: ${note}`] : []),
          ],
        });
      }
      const updated = (await findDentalCase(row.id))!;
      return { ...caseView(updated, await codeOf(lab)), clientName: client?.name ?? "-", notified };
    },

    /**
     * One trip to one clinic: every picked item (of one order or many) goes out together, on one
     * challan, with how it went (lab delivery, courier with tracking, or the clinic picking it up).
     * The clinic hears once for the trip, not once per item. A pickup is delivered on the spot.
     */
    async dispatchItems(
      staff: StaffRecord,
      input: { caseIds: string[]; mode: DentalDispatchMode; carrier?: string | null; trackingNo?: string | null; handedTo?: string | null; note?: string | null },
    ) {
      const lab = await labFor(staff);
      const ids = [...new Set(input.caseIds)];
      if (!ids.length) throw new AppError(400, "Pick the items to send.");
      if (ids.length > 100) throw new AppError(400, "One trip holds up to 100 items.");
      if (!(input.mode in MODE_WORDS)) throw new AppError(400, "Choose how it goes: lab delivery, courier or clinic pickup.");
      const code = await codeOf(lab);
      const rows = (await Promise.all(ids.map((caseId) => findDentalCase(caseId)))).map((row) => {
        if (!row || row.labId !== lab.id) throw new AppError(404, "Order not found");
        return row;
      });
      const clientIds = new Set(rows.map((row) => row.clientId));
      if (clientIds.size > 1) throw new AppError(400, "One trip goes to one clinic. Send the other clinic's items in their own trip.");
      for (const row of rows) {
        if (!NEXT_STEPS[row.status].includes("dispatched")) {
          throw new AppError(409, `${dentalItemId(code, row)} is "${STATUS_WORDS[row.status]}" and cannot be sent.`);
        }
      }
      const carrier = clean(input.carrier, 60);
      const trackingNo = clean(input.trackingNo, 60);
      if (input.mode === "courier" && !carrier) throw new AppError(400, "Write the courier's name, like DTDC.");
      const handedTo = clean(input.handedTo, 60);
      const note = clean(input.note, 300);
      const now = new Date().toISOString();
      const dispatch = { id: randomUUID(), no: await nextDentalNumber(`${lab.id}:dispatch`), mode: input.mode, carrier, trackingNo, handedTo, at: now, by: staff.id, byName: staff.name };
      const challan = challanId(code, dispatch.no);
      const how = [MODE_WORDS[input.mode], carrier, trackingNo ? `tracking ${trackingNo}` : null, handedTo ? `with ${handedTo}` : null].filter(Boolean).join(" · ");
      const pickup = input.mode === "pickup";
      // Items in order, so the challan and the message read CDL-0003-1, CDL-0003-2, CDL-0005…
      rows.sort((a, b) => (a.orderNo ?? a.caseNo) - (b.orderNo ?? b.caseNo) || (a.itemNo ?? 0) - (b.itemNo ?? 0));
      if (pickup && !handedTo) throw new AppError(400,"Enter the name of the person collecting the work.");
      await transaction(async () => {
        const snapshot: DentalCase[] = [];
        for (const row of rows) {
          await unchanged(row);
          if (row.work && (row.work.stage !== "ready" || row.work.paused)) throw new AppError(409,"Complete production and quality approval first.");
          const trips = [...(row.trips ?? []),{id:dispatch.id,no:dispatch.no}];
          const patch = {dispatch,trips,...(row.work?{work:{...row.work,retry:"",reason:""}}:{}),deliveredAt:null,receivedBy:null,firstDelivery:row.firstDelivery ?? row.deliveredAt ?? null};
          await updateDentalCase(row.id, {...patch,status:"dispatched"}, {timeline:{status:"dispatched",at:now,by:staff.id,byName:staff.name,note:[`Challan ${challan} · ${how}`,row.work?.approved?"QC "+row.work.approved:"Dispatch approved by "+staff.name,note].filter(Boolean).join(" · ")}});
          snapshot.push({...row,...patch,status:"dispatched",timeline:[],files:[]});
          if(pickup) await updateDentalCase(row.id,{status:"delivered",deliveredAt:now,receivedBy:handedTo},{timeline:{status:"delivered",at:now,by:staff.id,byName:staff.name,note:"Collected by "+handedTo}});
        }
        await collection<{_id:string;labId:string;rows:DentalCase[]}>("dental_trips").insertOne({_id:dispatch.id,labId:lab.id,rows:snapshot},mongoOptions());
        await writeAudit({clinicId:lab.id,actor:staff.id,action:"dental_case.dispatch",entity:"dental_case",entityId:dispatch.id,detail:challan+" · "+rows.length+" items"});
      });
      const client = await findDentalClient(lab.id, rows[0]!.clientId);
      const status = pickup ? "delivered" : "dispatched";
      const notified = client ? await tellClinicOfTrip(lab, client, rows.map((row) => ({ ...row, deliveredAt: pickup ? now : row.deliveredAt })), status, { challan, how, note }) : "none";
      return { challanId: challan, dispatchId: dispatch.id, count: rows.length, status, notified };
    },

    /** The trip reached the clinic: its items (all, or the ones picked) are delivered, with who took them. One message, each item's warranty in it. */
    async deliverItems(staff: StaffRecord, input: { caseIds: string[]; receivedBy?: string | null; note?: string | null; proof?: {fileName:string;data:string} }) {
      const lab = await labFor(staff);
      const ids = [...new Set(input.caseIds)];
      if (!ids.length) throw new AppError(400, "Pick the items that reached the clinic.");
      if (ids.length > 100) throw new AppError(400, "Up to 100 items at a time.");
      const code = await codeOf(lab);
      const rows = (await Promise.all(ids.map((caseId) => findDentalCase(caseId)))).map((row) => {
        if (!row || row.labId !== lab.id) throw new AppError(404, "Order not found");
        if (row.status !== "dispatched") throw new AppError(409, `${dentalItemId(code, row)} is "${STATUS_WORDS[row.status]}", not on the way.`);
        return row;
      });
      if (new Set(rows.map((row) => row.clientId)).size > 1) throw new AppError(400, "Mark one clinic's items at a time.");
      const receivedBy = clean(input.receivedBy, 60);
      const note = clean(input.note, 300);
      const now = new Date().toISOString();
      rows.sort((a, b) => (a.orderNo ?? a.caseNo) - (b.orderNo ?? b.caseNo) || (a.itemNo ?? 0) - (b.itemNo ?? 0));
      if (!receivedBy?.trim()) throw new AppError(400,"Enter the receiver’s name.");
      await transaction(async () => {
      for (const row of rows) {
        await unchanged(row);
        if(await roleOf(staff)==="delivery" && row.work?.driver!==staff.id) throw new AppError(403,"This trip was reassigned.");
        if(input.proof) await addFile(row,staff,input.proof);
        await updateDentalCase(row.id, { status: "delivered", deliveredAt: now, receivedBy }, { timeline: { status: "delivered", at: now, by: staff.id, byName: staff.name, note: [receivedBy ? `Received by ${receivedBy}` : null, note].filter(Boolean).join(" · ") || null } });
      }
      });
      const client = await findDentalClient(lab.id, rows[0]!.clientId);
      const challans = [...new Set(rows.map((row) => (row.dispatch ? challanId(code, row.dispatch.no) : null)).filter(Boolean))] as string[];
      const notified = client
        ? await tellClinicOfTrip(lab, client, rows.map((row) => ({ ...row, deliveredAt: now })), "delivered", { challan: challans.join(", ") || null, how: receivedBy ? `received by ${receivedBy}` : null, note })
        : "none";
      return { count: rows.length, notified };
    },

    /**
     * The delivery desk: what is on the way (by trip), and what the lab still holds for each clinic,
     * most urgent first, so one trip can take everything ready for a clinic.
     */
    async deliveries(staff: StaffRecord, filter: { page?: number; pageSize?: number; q?: string; view?: "send" | "way" } = {}) {
      const lab = await labFor(staff);
      const code = await codeOf(lab);
      const [open, clientList] = await Promise.all([listDentalCases({ labId: lab.id, status: [...TO_SEND, "dispatched"] }), listDentalClients(lab.id)]);
      const names = new Map(clientList.map((client) => [client.id, client.name]));
      const today = getClinicToday(lab.timezone || "Asia/Kolkata");
      const item = (row: DentalCase) => ({
        id: row.id,
        orderId: dentalItemId(code, row),
        groupId: row.orderNo ? dentalOrderId(code, row.orderNo) : dentalItemId(code, row),
        patientName: row.patientName,
        workName: row.workName,
        material: row.material,
        teeth: row.teeth,
        units: row.units,
        status: row.status,
        statusLabel: STATUS_WORDS[row.status],
        dueDate: row.dueDate,
        overdue: Boolean(row.dueDate && row.dueDate < today),
        urgent: row.urgent,
      });
      const byOrder = (a: DentalCase, b: DentalCase) => (a.orderNo ?? a.caseNo) - (b.orderNo ?? b.caseNo) || (a.itemNo ?? 0) - (b.itemNo ?? 0);
      // Still at the lab, per clinic: the clinic with the most pressing item first.
      const holding = new Map<string, DentalCase[]>();
      for (const row of open.filter((row) => TO_SEND.includes(row.status)&&(!row.work||row.work.stage==="ready"&&!row.work.paused))) holding.set(row.clientId, [...(holding.get(row.clientId) ?? []), row]);
      const firstDue = (rows: DentalCase[]) => rows.map((row) => (row.urgent ? "0" : "1") + (row.dueDate ?? "9999")).sort()[0]!;
      const toSend = [...holding.entries()]
        .map(([clientId, rows]) => ({ clientId, clientName: names.get(clientId) ?? "-", items: rows.sort(byOrder).map(item), key: firstDue(rows) }))
        .sort((a, b) => a.key.localeCompare(b.key))
        .map(({ key: _key, ...group }) => group);
      // On the way, per trip; work sent before trips existed has a trip of its own.
      const trips = new Map<string, DentalCase[]>();
      for (const row of open.filter((row) => row.status === "dispatched")) {
        const key = row.dispatch?.id ?? `single:${row.id}`;
        trips.set(key, [...(trips.get(key) ?? []), row]);
      }
      const onTheWay = [...trips.values()]
        .map((rows) => {
          const trip = rows[0]!.dispatch ?? null;
          return {
            dispatchId: trip?.id ?? null,
            challanId: trip ? challanId(code, trip.no) : null,
            mode: trip?.mode ?? null,
            modeLabel: trip ? MODE_WORDS[trip.mode] : "Sent",
            carrier: trip?.carrier ?? null,
            trackingNo: trip?.trackingNo ?? null,
            handedTo: trip?.handedTo ?? null,
            at: trip?.at ?? rows[0]!.updatedAt,
            clientId: rows[0]!.clientId,
            clientName: names.get(rows[0]!.clientId) ?? "-",
            items: rows.sort(byOrder).map(item),
          };
        })
        .sort((a, b) => a.at.localeCompare(b.at));
      if (!filter.page) return { toSend, onTheWay };
      // One page of the tab that is open; both tabs show how much waits in them.
      const q = filter.q?.trim().toLowerCase() ?? "";
      const has = (...values: (string | null)[]) => !q || values.some((value) => value?.toLowerCase().includes(q));
      const counts = { toSendCount: toSend.reduce((sum, group) => sum + group.items.length, 0), onWayCount: onTheWay.length };
      if (filter.view === "way") {
        const { rows, ...at } = onePage(onTheWay.filter((trip) => has(trip.clientName, trip.challanId, trip.carrier, trip.trackingNo, trip.handedTo, ...trip.items.flatMap((row) => [row.orderId, row.patientName, row.workName]))), filter);
        return { toSend: [], onTheWay: rows, ...counts, ...at };
      }
      const { rows, ...at } = onePage(toSend.filter((group) => has(group.clientName, ...group.items.flatMap((row) => [row.orderId, row.groupId, row.patientName, row.workName]))), filter);
      return { toSend: rows, onTheWay: [], ...counts, ...at };
    },

    /** The delivery challan for one trip: what went, to whom, how, with lines to sign. No prices. */
    async dispatchChallan(staff: StaffRecord, dispatchId: string) {
      const lab = await labFor(staff);
      const rows = await listDentalCasesByDispatch(lab.id, dispatchId);
      if (!rows.length || !rows[0]!.dispatch) throw new AppError(404, "Challan not found");
      const code = await codeOf(lab);
      const trip = rows[0]!.dispatch;
      const [client, profile, logo, email] = await Promise.all([findDentalClient(lab.id, rows[0]!.clientId), findDentalLabProfile(lab.id), loadLabLogo(lab), ownerEmail(lab.id)]);
      rows.sort((a, b) => (a.orderNo ?? a.caseNo) - (b.orderNo ?? b.caseNo) || (a.itemNo ?? 0) - (b.itemNo ?? 0));
      const id = challanId(code, trip.no);
      const pdf = await renderDentalTripChallanPdf({
        lab,
        ownerEmail: email,
        style: profile.invoice,
        logo,
        challanId: id,
        clientName: client?.name ?? "-",
        clientAddress: client?.address ?? null,
        date: getClinicToday(lab.timezone || "Asia/Kolkata", new Date(trip.at)),
        how: [MODE_WORDS[trip.mode], trip.carrier, trip.trackingNo ? `Tracking ${trip.trackingNo}` : null].filter(Boolean).join(" · "),
        handedTo: trip.handedTo,
        items: rows.map((row) => ({
          orderId: dentalItemId(code, row),
          groupId: row.orderNo ? dentalOrderId(code, row.orderNo) : dentalItemId(code, row),
          patientRef: row.patientName,
          workName: row.workName,
          material: row.material,
          teeth: row.teeth,
          shade: row.shade,
          units: row.units,
          warranty: warrantyLine({ ...row, deliveredAt: row.deliveredAt ?? trip.at }),
        })),
      });
      return { pdf, fileName: paperName(client?.name, `challan-${id}`) };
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
      if (!row || row.labId !== lab.id) throw new AppError(404, "Order not found");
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
        if (!warranty.months) throw new AppError(409, "This item has no warranty. Use Remake instead.");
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
        if (!rate || !rate.active) throw new AppError(400, "That item is not on the price list any more.");
        swap = { agreedRate: agreedPrice(rate, client), rateId: rate.id, workName: rate.name, material: rate.material, warrantyMonths: rate.warrantyMonths ?? null };
      }
      const now = new Date().toISOString();
      // A warranty claim is free; an exchange (the clinic asked for other work) is charged unless the lab says not.
      const chargeable = type === "warranty" ? false : (input.chargeable ?? (type === "exchange" ? true : fault !== "lab"));
      // Warranty replacement: covered only till the first work's warranty ends. Remake / exchange: a warranty of its own from its delivery.
      const carriedUntil = type === "warranty" ? warrantyOf(row, getClinicToday(lab.timezone || "Asia/Kolkata")).until : null;
      const remake: DentalCase = {
        ...row,
        ...swap,
        trips: [], firstDelivery: null, work: undefined, charges: undefined,
        warrantyUntil: carriedUntil,
        id: randomUUID(),
        caseNo: await nextDentalNumber(`${lab.id}:case`),
        dueDate: input.dueDate || null,
        urgent: input.urgent ?? true,
        notes: clean(input.notes, 600) ?? row.notes,
        status: "received",
        timeline: [{ status: "received", at: now, by: staff.id, byName: staff.name, note: `${TYPE_WORDS[type]} of ${dentalItemId(await codeOf(lab), row)}: ${reason}` }],
        files: [],
        invoiceId: null,
        deliveredAt: null,
        dispatch: null,
        receivedBy: null,
        remakeOf: { type, caseId: row.id, caseNo: row.caseNo, orderLabel: dentalItemId(await codeOf(lab), row), reason, fault, chargeable },
        // A remake is an order of its own, not one more item of the first order.
        orderNo: null,
        itemNo: null,
        remadeAs: [],
        createdAt: now,
        updatedAt: now,
      };
      await insertDentalCase(remake);
      await updateDentalCase(row.id, { remadeAs: [...(row.remadeAs ?? []), remake.caseNo] }, { timeline: { status: row.status, at: now, by: staff.id, byName: staff.name, note: `${type === "warranty" ? "Returned under warranty, replaced" : type === "exchange" ? "Returned and exchanged" : "Remade"} as ${dentalItemId(await codeOf(lab), remake)}: ${reason}` } });
      await writeAudit({ clinicId: lab.id, actor: staff.id, action: "dental_case.remake", entity: "dental_case", entityId: remake.id, detail: `${type} ${row.caseNo} → ${remake.caseNo} (${fault})` });
      const code = await codeOf(lab);
      const newId = dentalItemId(code, remake);
      const oldId = dentalItemId(code, row);
      const notified = await tellClinic(lab, client, {
        template: "dental_lab_case_update",
        params: [client.name, newId, remake.patientName, remake.workName, `${TYPE_WORDS[type]} started`, `${lab.name}: ${TYPE_WORDS[type].toLowerCase()} of ${oldId} (${reason})`],
        subject: `Order ${newId} (${remake.patientName}): ${TYPE_WORDS[type].toLowerCase()} of ${oldId}`,
        lines: [
          type === "exchange"
            ? `${lab.name} has taken back ${oldId} for ${remake.patientName} and is making ${remake.workName} in its place, as ${newId}.`
            : `${lab.name} is making ${oldId} for ${remake.patientName} (${remake.workName}) again${type === "warranty" ? " under warranty" : ""}, as ${newId}.`,
          `Reason: ${reason}.`,
          chargeable ? "This work is charged." : "This work is free of charge.",
          ...(carriedUntil ? [`Warranty: the replacement is covered till ${formatDentalDate(carriedUntil)}, when the first order's warranty ends.`] : []),
        ],
      });
      return { ...caseView(remake, code), clientName: client.name, notified };
    },

    /** A printable slip for the case: goes with the work through the lab. */
    async caseSlip(staff: StaffRecord, caseId: string) {
      const lab = await labFor(staff);
      const row = await findDentalCase(caseId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Order not found");
      const [client, profile, logo, email] = await Promise.all([findDentalClient(lab.id, row.clientId), findDentalLabProfile(lab.id), loadLabLogo(lab), ownerEmail(lab.id)]);
      const code = await codeOf(lab);
      const orderId = dentalItemId(code, row);
      const siblings = row.orderNo ? await listDentalOrderItems(lab.id, row.orderNo) : [];
      const orderItems = siblings.map((item) => ({
        id: item.id,
        orderId: dentalItemId(code, item),
        workName: item.workName,
        material: item.material ?? null,
        teeth: item.teeth,
        shade: item.shade ?? null,
        units: item.units,
        statusLabel: STATUS_WORDS[item.status],
      }));
      const groupId = row.orderNo ? dentalOrderId(code, row.orderNo) : null;
      const rate = row.rateId ? await findDentalRate(lab.id, row.rateId) : null;
      const pdf = await renderDentalOrderSlipPdf({ itemCode: rate?.itemNo ? dentalRateCode(code, rate.itemNo) : null, lab, caseRow: row, orderId, clientName: client?.name ?? "-", statusLabel: STATUS_WORDS[row.status], ownerEmail: email, style: profile.invoice, logo, groupId, orderItems });
      return { pdf, fileName: paperName(client?.name, `order-${orderId}`) };
    },

    async labAddFile(staff: StaffRecord, caseId: string, input: { fileName: string; data: string }) {
      const lab = await labFor(staff);
      const row = await findDentalCase(caseId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Order not found");
      return addFile(row, staff, input);
    },

    async labFile(staff: StaffRecord, caseId: string, fileId: string) {
      const lab = await labFor(staff);
      const row = await findDentalCase(caseId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Order not found");
      if(await roleOf(staff)==="technician"&&(row.work?.technician!==staff.id||!row.files.some(f=>f.id===fileId&&!/^(signature-|delivery-)/.test(f.fileName))))throw new AppError(403,"File not assigned to you.");
      const file = await findDentalFile(caseId, fileId);
      if (!file) throw new AppError(404, "File not found");
      return file;
    },

    async labInvoices(staff: StaffRecord, filter: { clientId?: string; page?: number; pageSize?: number; q?: string; view?: DentalInvoiceView }) {
      const lab = await finance(staff);
      if (filter.page) {
        const clients = await listDentalClients(lab.id);
        const names = new Map(clients.map((client) => [client.id, client.name]));
        const q = filter.q?.trim();
        const pageSize = filter.pageSize ?? 20;
        const { rows, total } = await pageDentalInvoices(
          {
            labId: lab.id,
            clientId: filter.clientId,
            view: filter.view,
            today: getClinicToday(lab.timezone || "Asia/Kolkata"),
            q,
            clientIdsByName: q ? clients.filter((client) => client.name.toLowerCase().includes(q.toLowerCase())).map((client) => client.id) : [],
          },
          (filter.page - 1) * pageSize,
          pageSize,
        );
        return { invoices: rows.map((row) => ({ ...row, clientName: names.get(row.clientId) ?? "-" })), total, page: filter.page, pageSize };
      }
      const [rows, clients] = await Promise.all([listDentalInvoices({ labId: lab.id, clientId: filter.clientId }), listDentalClients(lab.id)]);
      const names = new Map(clients.map((client) => [client.id, client.name]));
      return { deposits:await deposits(lab.id,filter.clientId), invoices: rows.map((row) => ({ ...row, clientName: names.get(row.clientId) ?? "-" })) };
    },

    /** The figures above the bill list: what clinics owe, what is late, and what came in this month. */
    async invoiceSummary(staff: StaffRecord) {
      const lab = await finance(staff);
      const today = getClinicToday(lab.timezone || "Asia/Kolkata");
      const month = today.slice(0, 7);
      const [dues, paid, cash, bills] = await Promise.all([dentalDuesByClient(lab.id, today), dentalPaymentsInMonth(lab.id, month), deposits(lab.id), countDentalInvoices(lab.id)]);
      const add = (key: "owes" | "unpaid" | "overdue" | "overdueBills") => round2([...dues.values()].reduce((sum, row) => sum + row[key], 0));
      const advances = cash.filter((row) => row.date.startsWith(month)).reduce((sum, row) => sum + row.delta, 0);
      return { bills, owes: add("owes"), unpaid: add("unpaid"), overdue: add("overdue"), overdueBills: add("overdueBills"), collected: round2(paid + advances) };
    },

    async labInvoice(staff: StaffRecord, invoiceId: string) {
      const lab = await finance(staff);
      const row = await findDentalInvoice(invoiceId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Invoice not found");
      const client = await findDentalClient(lab.id, row.clientId);
      return { ...row, clientName: client?.name ?? "-" };
    },

    /** A bill for a clinic: its cases at the agreed rates, plus any extra lines, with optional GST. */
    /** Makes a bill, or (with a draft's id) saves that draft again, keeping its number. */
    async createInvoice(staff: StaffRecord, input: InvoiceInput, draftId?: string) {
      const lab = await finance(staff);
      const draft = draftId ? await findDentalInvoice(draftId) : null;
      if (draftId && draft?.labId !== lab.id) throw new AppError(404, "Invoice not found");
      if (draft && draft.status !== "draft") throw new AppError(409, "This bill was already sent, so it cannot be changed. Cancel it and make a new one.");
      const client = await findDentalClient(lab.id, input.clientId);
      if (!client) throw new AppError(404, "Choose the clinic.");
      const today = getClinicToday(lab.timezone || "Asia/Kolkata");
      const caseIds = [...new Set(input.caseIds)];
      const extras = input.extraItems ?? [];
      const charges = cleanCharges(input.charges);
      if (caseIds.length === 0 && extras.length === 0 && charges.length === 0) throw new AppError(400, "Pick the orders to bill, or add a line.");
      if (caseIds.length + extras.length > 100) throw new AppError(400, "An invoice holds up to 100 lines.");
      const rates = new Map((await priceList(lab.id)).map((rate) => [rate.id, rate]));
      const items: DentalInvoiceItem[] = [];
      const code = await codeOf(lab);
      const picked = await Promise.all(caseIds.map((caseId) => findDentalCase(caseId)));
      // Items of one order sit together, in item order, oldest order first.
      const ordered = picked.map((row, index) => ({ row, index })).sort((a, b) => {
        if (!a.row || !b.row) return a.index - b.index;
        return (a.row.orderNo ?? a.row.caseNo) - (b.row.orderNo ?? b.row.caseNo) || (a.row.itemNo ?? 0) - (b.row.itemNo ?? 0);
      });
      const orderCharges: DentalInvoiceItem[] = [];
      for (const [index, { row }] of ordered.entries()) {
        if (!row || row.labId !== lab.id || row.clientId !== client.id) throw new AppError(400, "An order is not this clinic's.");
        if (row.invoiceId && row.invoiceId !== draft?.id) throw new AppError(409, `Order ${dentalItemId(await codeOf(lab), row)} is already on an invoice.`);
        if (row.status === "placed") throw new AppError(409, "Accept the order before billing.");
        if (row.status === "cancelled") throw new AppError(409, `Order ${dentalItemId(await codeOf(lab), row)} was cancelled.`);
        const rate = row.rateId ? rates.get(row.rateId) : undefined;
        // A remake the lab made for its own mistake is not charged.
        const free = Boolean(row.remakeOf && !row.remakeOf.chargeable);
        const typed = input.prices?.[row.id];
        if (!free && typed === undefined && row.agreedRate == null && rate && agreedPrice(rate, client) === null) {
          throw new AppError(409, `Enter the price of ${rate.name} on this bill, or set it in Items & materials.`, "ITEM_NEEDS_PRICE");
        }
        const unitRate = free ? 0 : typed !== undefined ? round2(typed) : row.agreedRate ?? (rate ? rateFor(rate, client) : 0);
        const itemDetails = caseDetails(row, code, false);
        items.push({
          caseId: row.id,
          caseNo: row.caseNo,
          orderId: dentalItemId(code, row),
          groupId: row.orderNo ? dentalOrderId(code, row.orderNo) : dentalItemId(code, row),
          patientRef: row.patientName,
          doctorName: row.doctorName,
          orderDate: getClinicToday(lab.timezone || "Asia/Kolkata", new Date(row.createdAt)),
          service: row.workName,
          details: [
            row.remakeOf ? `${TYPE_WORDS[row.remakeOf.type ?? "remake"]} of ${row.remakeOf.orderLabel ?? dentalOrderId(code, row.remakeOf.caseNo)}${free ? " (no charge)" : ""}` : null,
            itemDetails || null,
          ]
            .filter(Boolean)
            .join(" · ") || null,
          // The lab's own calendar day: a case delivered at 00:10 IST is that day, not the UTC day before.
          deliveryDate: row.status === "delivered" && row.deliveredAt ? getClinicToday(lab.timezone || "Asia/Kolkata", new Date(row.deliveredAt)) : null,
          units: row.units,
          rate: unitRate,
          amount: round2(unitRate * row.units),
        });
        const { groupId, patientRef, doctorName, orderDate } = items.at(-1)!;
        orderCharges.push(...(row.charges ?? []).map((charge) => ({ ...chargeLine(charge), chargeOf: row.id, groupId, patientRef, doctorName, orderDate })));
        // An order's charges come after its last item.
        const next = ordered[index + 1]?.row;
        if (!row.orderNo || next?.orderNo !== row.orderNo) items.push(...orderCharges.splice(0));
      }
      for (const extra of extras) {
        const service = clean(extra.service, 80);
        if (!service) throw new AppError(400, "Each line needs a name.");
        if (!Number.isInteger(extra.units) || extra.units < 1 || extra.units > 999) throw new AppError(400, "Units are 1 to 999.");
        if (!Number.isFinite(extra.rate) || extra.rate < 0 || extra.rate > 500000) throw new AppError(400, "Enter the rate in rupees.");
        if (extra.deliveryDate && !isValidIsoDate(extra.deliveryDate)) throw new AppError(400, "Pick a valid delivery date.");
        if (extra.deliveryDate && extra.deliveryDate > today) throw new AppError(400, `The delivery date of ${service} is after today.`);
        items.push({ caseId: null, caseNo: null, service, patientRef: clean(extra.patientRef, 80), details: clean(extra.details, 240), deliveryDate: extra.deliveryDate || null, units: extra.units, rate: round2(extra.rate), amount: round2(extra.rate * extra.units) });
      }
      items.push(...charges.map(chargeLine));
      const invoiceDate = input.invoiceDate && isValidIsoDate(input.invoiceDate) ? input.invoiceDate : today;
      if (input.dueDate && !isValidIsoDate(input.dueDate)) throw new AppError(400, "Pick a valid due date.");
      if (input.dueDate && input.dueDate < invoiceDate) throw new AppError(400, "The due date is before the invoice date.");
      // No date given: the clinic's own days to pay, or 15, so an unpaid bill shows as overdue after that.
      // Counted from the day it gets the bill: one made today for an earlier day is not late at once.
      const dueDate = input.dueDate || new Date(Date.parse(`${invoiceDate > today ? invoiceDate : today}T00:00:00Z`) + (client.paymentDays ?? INVOICE_DUE_DAYS) * 86_400_000).toISOString().slice(0, 10);
      const discount = round2(Math.max(0, input.discount ?? 0));
      const gstRate = input.gstRate ?? 0;
      if (![0, 5, 12, 18].includes(gstRate)) throw new AppError(400, "GST is 0, 5, 12 or 18%.");
      if (gstRate > 0 && !lab.gstin) throw new AppError(400, "Add the lab's GSTIN in Settings before charging GST.");
      const gstMode = input.gstMode === "inter" ? "inter" : "intra";
      const totals = invoiceTotals(items, discount, gstRate, gstMode, 0);
      if (discount > totals.subtotal) throw new AppError(400, "The discount is more than the bill.");
      const paidNow = input.payment ? round2(input.payment.amount ?? totals.total) : 0;
      if (input.payment) {
        if (!input.send) throw new AppError(400, "A draft cannot take a payment.");
        if (!(paidNow > 0)) throw new AppError(400, "Enter the amount paid.");
        const paidOn = input.payment.date;
        if (paidOn && (!isValidIsoDate(paidOn) || paidOn > today)) throw new AppError(400, "The money cannot be received after today.");
        if (paidNow > totals.total) throw new AppError(400, `The bill is only ₹${totals.total.toLocaleString("en-IN")}.`);
      }
      const prefix = await billPrefix(lab);
      const year = invoiceDate.slice(0, 4);
      // A draft keeps its number, unless its date moved to another year.
      const kept = draft?.invoiceNo.includes(`-${year}-`) ? draft.invoiceNo : null;
      const seq = kept ? 0 : await nextDentalNumber(`${lab.id}:invoice:${year}`);
      const now = new Date().toISOString();
      const invoice: DentalInvoice = {
        id: draft?.id ?? randomUUID(),
        labId: lab.id,
        clientId: client.id,
        invoiceNo: kept ?? `${prefix}-${year}-${String(seq).padStart(3, "0")}`,
        invoiceDate,
        dueDate,
        // On the bill only when someone chose it: here, or as the clinic's own days to pay.
        dueShown: Boolean(input.dueDate) || client.paymentDays != null,
        items,
        discount,
        gstRate,
        gstMode,
        ...totals,
        payments: [],
        status: "draft",
        notes: clean(input.notes, 400),
        sentAt: null,
        createdAt: draft?.createdAt ?? now,
        updatedAt: now,
      };
      if (input.payment) {
        const payment: DentalInvoicePayment = { kind: "payment", id: randomUUID(), date: input.payment.date || today, amount: paidNow, mode: input.payment.mode, ref: null, recordedBy: "lab", recordedByName: staff.name, at: now };
        Object.assign(invoice, invoiceTotals(items, discount, gstRate, gstMode, paidNow), { payments: [payment] });
      }
      const issued = statusAfterPayment({ status: "sent" }, invoice);
      await transaction(async () => {
        for(const row of picked) if(row) await unchanged(row);
        if(input.send && invoice.balance > 0) await checkLimit(lab.id,client.id,invoice.balance);
        if (draft) {
          const current = await findDentalInvoice(draft.id);
          if (!current || current.status !== "draft" || current.updatedAt !== draft.updatedAt) throw new AppError(409, "This draft just changed. Refresh and try again.");
          // Orders taken off the draft can be billed again.
          await setCasesInvoice(lab.id, draft.items.flatMap((item) => (item.caseId ? [item.caseId] : [])), null, draft.id);
        }
        const taken = await setCasesInvoice(lab.id,caseIds,invoice.id);
        if(taken!==caseIds.length) throw new AppError(409,"An item was already invoiced. Refresh and retry.");
        const { id: billId, labId: _lab, createdAt: _made, ...fields } = { ...invoice, ...(input.send ? { status: issued, sentAt: now, issuedBy: staff.id } : {}) };
        if (draft) await updateDentalInvoice(billId, fields);
        else await insertDentalInvoice({ ...fields, id: billId, labId: lab.id, createdAt: now });
        await writeAudit({ clinicId: lab.id, actor: staff.id, action: draft ? "dental_invoice.edit" : "dental_invoice.create", entity: "dental_invoice", entityId: invoice.id, detail: invoice.invoiceNo });
      });
      let notified: "whatsapp" | "email" | "none" | null = null;
      if (input.send) {

        notified = await sendInvoice(lab, { ...invoice, status: issued, sentAt: now });
        await updateDentalInvoice(invoice.id,{channel:notified});
      }
      return { ...(await findDentalInvoice(invoice.id))!, clientName: client.name, notified };
    },

    async sendInvoice(staff: StaffRecord, invoiceId: string) {
      const lab = await finance(staff);
      const row = await findDentalInvoice(invoiceId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Invoice not found");
      if (row.status === "cancelled") throw new AppError(409, "This invoice was cancelled.");
      const now = new Date().toISOString();
      const status = row.status === "draft" ? "sent" : row.status;
      await transaction(async () => {
        const current = await findDentalInvoice(row.id);
        if(!current || current.status !== row.status || current.sentAt !== row.sentAt) throw new AppError(409,"Invoice changed. Refresh first.");
        if(row.status === "draft") await checkLimit(lab.id,row.clientId,row.total);
        await updateDentalInvoice(row.id,{status,sentAt:now,issuedBy:staff.id});
      });
      const notified = await sendInvoice(lab, { ...row, status, sentAt: now });
      await updateDentalInvoice(row.id,{channel:notified});
      return { ...(await findDentalInvoice(row.id))!, notified };
    },

    /** The lab reminds a clinic of an unpaid invoice now. */
    async remindInvoice(staff: StaffRecord, invoiceId: string) {
      const lab = await finance(staff);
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
        for (const row of await listDentalInvoices({ labId })) {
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
      const lab = await finance(staff);
      return transaction(async () => {
        const row = await findDentalInvoice(invoiceId);
        if (!row || row.labId !== lab.id) throw new AppError(404,"Invoice not found");
        if(input.key){
          const previous = row.payments.find(p=>p.key===input.key);
          if(previous){
            if(previous.amount!==round2(input.amount)||previous.mode!==input.mode) throw new AppError(409,"Receipt already recorded.");
            return row;
          }
        }
        return this.recordPayment(row,staff,input,"lab",lab.timezone);
      });
    },

    async recordPayment(row: DentalInvoice, staff: StaffRecord, input: PaymentInput, by: "lab", timezone: string | null | undefined) {
      if (row.status === "cancelled" || row.status === "draft") throw new AppError(409, "Payments go on a sent invoice.");
      const amount = round2(input.amount);
      if (!Number.isFinite(amount) || amount <= 0) throw new AppError(400, "Enter the amount paid.");
      if (amount > row.balance + 0.001) throw new AppError(400, `The balance is only ₹${row.balance.toLocaleString("en-IN")}.`);
      const date = input.date && isValidIsoDate(input.date) ? input.date : getClinicToday(timezone || "Asia/Kolkata");
      if (date > getClinicToday(timezone || "Asia/Kolkata")) throw new AppError(400,"A receipt cannot be in the future.");
      const payment: DentalInvoicePayment = {
        key:input.key,kind:"payment",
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
      const lab = await finance(staff);
      const cancelled = await transaction(async () => {
      const row = await findDentalInvoice(invoiceId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Invoice not found");
      if (row.status === "cancelled") return row;
      if (row.paid > 0) throw new AppError(409, "This invoice has payments on it. Reverse receipts or record the refund first.");
      await updateDentalInvoice(row.id, { status: "cancelled" });
      // Its cases can go on a new invoice.
      await setCasesInvoice(lab.id, row.items.flatMap((item) => (item.caseId ? [item.caseId] : [])), null, row.id);
      await writeAudit({ clinicId: lab.id, actor: staff.id, action: "dental_invoice.cancel", entity: "dental_invoice", entityId: row.id, detail: row.invoiceNo });
      return (await findDentalInvoice(row.id))!;
      });
      await stopBillMessages(lab.id, cancelled.invoiceNo, "the bill was cancelled");
      return cancelled;
    },

    /** Deletes a bill for good; only the owner. One with money on it goes only when the owner says its payments go too. */
    async removeInvoice(staff: StaffRecord, invoiceId: string, withPayments = false) {
      const lab = await labFor(staff, true);
      const bill = await findDentalInvoice(invoiceId);
      const removed = await transaction(async () => {
        const row = await findDentalInvoice(invoiceId);
        if (!row || row.labId !== lab.id) throw new AppError(404, "Invoice not found");
        if (row.payments.length && !withPayments) throw new AppError(409, "This bill has payments on it. Confirm that they are deleted with it.");
        await setCasesInvoice(lab.id, row.items.flatMap((item) => (item.caseId ? [item.caseId] : [])), null, row.id);
        await deleteDentalInvoice(row.id);
        await writeAudit({ clinicId: lab.id, actor: staff.id, action: "dental_invoice.delete", entity: "dental_invoice", entityId: row.id, detail: `${row.invoiceNo} · ${row.total}${row.paid ? ` · ${row.paid} received` : ""}` });
        return { deleted: true };
      });
      if (bill) await stopBillMessages(lab.id, bill.invoiceNo, "the bill was deleted");
      return removed;
    },

    async labInvoicePdf(staff: StaffRecord, invoiceId: string) {
      const lab = await finance(staff);
      const row = await findDentalInvoice(invoiceId);
      if (!row || row.labId !== lab.id) throw new AppError(404, "Invoice not found");
      return { pdf: await invoicePdf(row), fileName: paperName((await findDentalClient(row.labId, row.clientId))?.name, row.invoiceNo) };
    },

    // ——— Public ———

    /** What a clinic sees after scanning its QR code: the lab, itself, and the work it can order. No prices are taken, no payment asked. */
    async publicOrderForm(key: string) {
      const found = await orderTarget(key);
      if (!found) return null;
      const { lab, client } = found;
      const [rateRows, profile] = await Promise.all([priceList(lab.id), findDentalLabProfile(lab.id)]);
      if (!profile.trackOrders) throw new AppError(409, `${lab.name} is not taking orders here. Please call the lab.`, "ORDERS_OFF");
      return {
        lab: { name: lab.name, phone: lab.phone ?? null, address: lab.address ?? null, logoUrl: lab.logoUrl ?? null },
        clinic: { name: client.name, doctorName: client.doctorName, phoneHint: client.phone ? client.phone.slice(-3) : null },
        needsPhone: Boolean(client.phone),
        works: rateRows.filter((rate) => rate.active).map((rate) => ({ id: rate.id, name: rate.name, material: rate.material, unit: rate.unit, warrantyMonths: rate.warrantyMonths ?? null })),
        materials: profile.materials,
      };
    },

    /**
     * A clinic sends an order from its QR link. It proves it is that clinic with the mobile number the
     * lab saved for it; the order then waits as "Order placed" until the lab checks and accepts it.
     */
    async publicPlaceOrder(key: string, input: CaseInput & { phone?: string | null; orderedBy?: string | null }) {
      const found = await orderTarget(key);
      if (!found) throw new AppError(404, "This order link is not valid any more. Ask the lab for a new QR code.");
      const { lab, client } = found;
      if (!(await findDentalLabProfile(lab.id)).trackOrders) throw new AppError(409, `${lab.name} is not taking orders here. Please call the lab.`, "ORDERS_OFF");
      if (client.phone) {
        const typed = (input.phone ?? "").replace(/\D/g, "").slice(-10);
        if (typed.length < 10 || typed !== client.phone.replace(/\D/g, "").slice(-10)) {
          throw new AppError(403, "That mobile number is not the one the lab has for your clinic.", "ORDER_PHONE_MISMATCH");
        }
      }
      const orderedBy = clean(input.orderedBy, 80);
      const by = { id: `clinic:${client.id}`, name: orderedBy ? `${orderedBy} (${client.name})` : client.name };
      const rows = await createOrder(lab, client, asClinicSent(input), by, { status: "placed", note: "Sent by the clinic from its QR order link" });
      const row = rows[0]!;
      const code = await codeOf(lab);
      const orderId = row.orderNo ? dentalOrderId(code, row.orderNo) : dentalItemId(code, row);
      const owner = (await listClinicStaff(lab.id)).find((staffRow) => staffRow.role === "owner");
      if (owner?.email) {
        await sendDentalLabEmail({
          to: owner.email,
          clinicId: lab.id,
          subject: `New order ${orderId} from ${client.name}`,
          greeting: `Hello ${owner.name},`,
          lines: [
            `${client.name} sent an order from its QR link (ref ${row.patientName}), ${rows.length} item${rows.length === 1 ? "" : "s"}:`,
            ...rows.map((item) => `${dentalItemId(code, item)}: ${item.workName}${item.units > 1 ? ` × ${item.units}` : ""}${item.teeth.length ? ` · Teeth ${teethText(item.teeth)}` : ""}${item.shade ? ` · Shade ${item.shade}` : ""}`),
            ...(row.dueDate ? [`Needed by ${formatDentalDate(row.dueDate)}${row.urgent ? " (urgent)" : ""}.`] : []),
            "Check it and accept it when the work reaches the lab.",
          ],
          link: { label: "Open the order", url: `${appUrl()}/dental-lab/cases/${row.id}` },
          signOff: "ClinicTurn for dental labs",
          attachment: null,
        }).catch(() => false);
      }
      return {
        caseId: row.id,
        caseNo: row.caseNo,
        orderId,
        labName: lab.name,
        workName: rows.map((item) => item.workName).join(" + "),
        patientName: row.patientName,
        // Files go on the order's first item; every item is listed for the clinic.
        items: rows.map((item) => ({ id: item.id, orderId: dentalItemId(code, item), workName: item.workName })),
      };
    },

    /** A photo, PDF or scan for an order the clinic just sent, while the lab has not accepted it yet. */
    async publicOrderFile(key: string, caseId: string, input: { fileName: string; data: string }) {
      const found = await orderTarget(key);
      if (!found) throw new AppError(404, "This order link is not valid any more.");
      const row = await findDentalCase(caseId);
      if (!row || row.labId !== found.lab.id || row.clientId !== found.client.id || row.status !== "placed") throw new AppError(404, "Order not found");
      if (row.files.length >= 5) throw new AppError(409, "An order can carry up to 5 files.");
      const file = await addFile(row, { id: `clinic:${found.client.id}` }, input);
      return { id: file.id, fileName: file.fileName };
    },

    async publicInvoicePdf(token: string) {
      const id = readDentalInvoiceToken(token, secret);
      if (!id) return null;
      const row = await findDentalInvoice(id);
      if (!row || row.status === "draft") return null;
      // A closed lab's links stop with it.
      const lab = await findClinicById(row.labId);
      if (!lab || lab.deletedAt) return null;
      return { pdf: await invoicePdf(row), fileName: paperName((await findDentalClient(row.labId, row.clientId))?.name, row.invoiceNo) };
    },
  };
  return api;
}

export type DentalLabService = ReturnType<typeof createDentalLabService>;
