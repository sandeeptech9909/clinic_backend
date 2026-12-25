/** Helpers the queue service parts share. Split out of queue.service.ts. */
import { createHash } from "node:crypto";
import { isDeskModeAllowed, type ApptStatus, type ClinicCountry, type ClinicPlan, type PaymentMode, type PaymentStatus, type StaffRecord, canRunDesk } from "../../../domain.ts";
import { clinicOf } from "../../../lib/access.ts";
import { AppError } from "../../../lib/errors.ts";
import { createTtlCache } from "../../../lib/ttl-cache.ts";
import { maskPhone } from "../../../lib/phone.ts";
import { autoClosePastAppointments, listDayAppointments } from "../../../repositories/appointment.repository.ts";
import { findClinicBySlug } from "../../../repositories/clinic.repository.ts";
import { findDoctor } from "../../../repositories/doctor.repository.ts";
import { collection, mongoOptions } from "../../../db/database.ts";
import { logicalTemplateName, templateNameFamily } from "../../../whatsapp/template-catalog.ts";
import type { AppointmentRecord } from "../../../repositories/appointment.repository.ts";
import type { ClinicRecord } from "../../../repositories/clinic.repository.ts";
import { estimateTurns, orderedActive, queueClock, slotState, type QueueClock, type SlotState, type createBookingService } from "../booking.service.ts";
import type { NotificationService } from "../../whatsapp/notification.service.ts";
export type BookingService = ReturnType<typeof createBookingService>;

export const transitions: Record<string, ApptStatus[]> = {
  booked: ["arrived", "in_consultation", "no_show", "cancelled"],
  arrived: ["in_consultation", "no_show", "cancelled"],
  in_consultation: ["done", "arrived", "no_show", "cancelled"],
  // Marked missed, then they came (same day only): back in the line with the same number and payment.
  no_show: ["arrived"],
};

/** "Missed" taken back within this time: a mistake, or the patient was just outside. They keep their place. */
export const MISSED_UNDO_MINUTES = 5;

export type PublicSnapshot = {
  base: {
    clinicName: string;
    clinicLogoUrl: string | null;
    country: string;
    currency: string;
    currencySymbol: string;
    dateFormat: string;
    timezone: string;
    doctorName: string;
    doctorSpecialty: string | null;
    doctorPhotoUrl: string | null;
    roomNumber: string | null;
    /** The doctor has stepped out (rounds, a break): nobody is called until they are back. */
    doctorAway: boolean;
    nowServing: number | null;
    nowServingPatientName: string | null;
    recentCompleted: number[];
    lastCalled: number | null;
    waitingTokens: number[];
    waitingList: Array<{
      tokenNo: number;
      patientName: string;
      gender: string | null;
      age: number | null;
      status: string;
      position: number;
      priority: string;
      isHold: boolean;
    }>;
  };
  rows: Array<{
    id: string;
    tokenNo: number;
    status: string;
    activeIndex: number;
    waitMinutes: number | null;
    timeSlot: string | null;
    slotState: SlotState;
  }>;
};

/** "Ravi Kumar Sharma" becomes "R. K. S." so a public screen never shows a full patient name. */
export function initialsOf(name: string) {
  const letters = name
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}.`);
  return letters.length > 0 ? letters.join(" ") : "Patient";
}

// Closing past visits writes to the database. Doing it on every 2 second poll is wasteful,
// so each clinic runs it at most once a minute per clinic day.
export const AUTO_CLOSE_INTERVAL_MS = 60_000;
export const lastAutoClose = new Map<string, number>();

/** Cached reads are dropped on every change anyway; this only bounds how long an idle copy lives. */
export const CACHE_TTL_MS = 2 * 60_000;

export async function autoCloseThrottled(clinicId: string, today: string) {
  const key = `${clinicId}:${today}`;
  const now = Date.now();
  const last = lastAutoClose.get(key);
  if (last !== undefined && now - last < AUTO_CLOSE_INTERVAL_MS) return;
  if (lastAutoClose.size > 5_000) lastAutoClose.clear();
  lastAutoClose.set(key, now);
  await autoClosePastAppointments(clinicId, today);
}

export type QueueServiceOptions = {
  /** Show full patient names, ages, and genders on the public queue page. Off by default. */
  publicQueueExposeNames?: boolean;
  /** Patient-facing link to the prescription PDF. Without it the WhatsApp summary has no link. */
  rxLink?: (appointmentId: string) => string;
  /** Patient-facing link to the payment receipt / GST invoice PDF. */
  invoiceLink?: (appointmentId: string) => string;
};

/** Only courses this long get a refill reminder. A 5-day antibiotic course simply ends. */
export const MIN_REFILL_COURSE_DAYS = 14;
export const REFILL_LEAD_DAYS = 3;

const ACTIVE_FOR_SLOT = new Set(["booked", "arrived"]);


/** One line's estimated turns, worked out once per answer rather than once per card. */
const turnsByLine = new WeakMap<object, Map<string, number>>();
function turnsFor<T extends AppointmentRecord & { avgConsultMinutes: number }>(active: T[], delay: number, clock: QueueClock) {
  let turns = turnsByLine.get(active);
  if (!turns) {
    turns = estimateTurns(active, clock, active[0]?.avgConsultMinutes || 8, delay);
    turnsByLine.set(active, turns);
  }
  return turns;
}

export function toCard<T extends AppointmentRecord & { avgConsultMinutes: number }>(row: T, active: T[], delay: number, clock?: QueueClock) {
  const position = Math.max(0, active.findIndex((item) => item.id === row.id));
  const minutes = (clock ? turnsFor(active, delay, clock).get(row.id) : undefined) ?? position * row.avgConsultMinutes + delay;
  // Booked time vs the clock: "due" goes ahead of walk-ins, "late" lost it, "early" waits for it.
  const slot = clock && ACTIVE_FOR_SLOT.has(row.status) ? slotState(row, clock) : "none";
  let waitLabel = position === 0 ? "Now" : `${Math.max(0, Math.round(minutes * 0.7))}–${Math.round(minutes * 1.3)} min`;
  if (slot === "early" && row.timeSlot) {
    waitLabel = `At ${row.timeSlot.split("-")[0]!.trim()}`;
  } else if (slot === "late" && row.status === "booked") {
    waitLabel = "Late";
  }
  if (row.isHold) {
    waitLabel = "On Hold";
  } else if (row.priority === "emergency") {
    waitLabel = "⚡ Emergency";
  }
  return {
    id: row.id,
    doctorId: row.doctorId,
    visitDate: row.visitDate,
    caseId: row.caseId,
    patientAddress: row.patientAddress,
    patientBirthDate: row.patientBirthDate,
    patientGuardian: row.patientGuardian,
    tokenNo: row.tokenNo,
    patientName: row.patientName,
    firstName: row.patientFirstName ?? null,
    lastName: row.patientLastName ?? null,
    gender: row.patientGender ?? null,
    age: row.patientAge,
    source: row.source,
    status: row.status,
    phoneMasked: maskPhone(row.patientPhone),
    patientId: row.patientId,
    position,
    waitLabel,
    followUpDate: row.followUpDate ?? null,
    followUpNotes: row.followUpNotes ?? null,
    followUpStatus: row.followUpStatus ?? null,
    timeSlot: row.timeSlot ?? null,
    slotState: slot,
    priority: row.priority ?? "normal",
    isHold: row.isHold ?? false,
    holdReason: row.holdReason ?? null,
    patientReply: row.patientReply ?? null,
    patientReplyAt: row.patientReplyAt ?? null,
    arrivedAt: row.arrivedAt ?? null,
    cameBackAt: row.cameBackAt ?? null,
    startedAt: row.startedAt ?? null,
    online: row.online === true,
    phoneVerified: row.phoneVerified ?? null,
    consultationFee: row.consultationFee ?? null,
    paymentStatus: row.paymentStatus ?? "pending",
    paymentMode: row.paymentMode ?? null,
    advancePaidInr: row.advancePaidInr ?? null,
    paymentSource: row.paymentSource ?? null,
    paidOnline: row.paymentSource === "razorpay",
    billingLines: row.billingLines ?? null,
    refundOutsideAt: row.refundOutsideAt ?? null,
    refundOutsideNote: row.refundOutsideNote ?? null,
    creditNoteDocumentId: row.creditNoteDocumentId ?? null,
    referredBy: row.referredBy ?? null,
    vitals: row.vitals ?? null,
    digitalRx: row.digitalRx ?? null,
  };
}

export async function paymentReminderSent(clinicId: string, appointmentId: string) {
  // Only Meta-accepted sends count — a stuck "queued" row must not block a desk retry.
  const row = await collection<{ _id: string }>("messages").findOne(
    {
      clinicId,
      appointmentId,
      direction: "out",
      status: { $in: ["sent", "delivered", "read"] },
      template: { $in: templateNameFamily("visit_payment_due") },
    } as never,
    mongoOptions(),
  );
  return Boolean(row);
}

export async function receiptSent(clinicId: string, appointmentId: string) {
  const row = await collection<{ _id: string }>("messages").findOne(
    {
      clinicId,
      appointmentId,
      direction: "out",
      status: { $in: ["sent", "delivered", "read"] },
      template: { $in: templateNameFamily("payment_receipt") },
    } as never,
    mongoOptions(),
  );
  return Boolean(row);
}

export async function buildInvoicePdf(
  clinic: ClinicRecord,
  appointment: AppointmentRecord,
  kind: "full" | "advance",
) {
  const { findLabVisit } = await import("../../../repositories/lab.repository.ts");
  const { renderInvoicePdf } = await import("../invoice-pdf.service.ts");
  const { fetchLogo } = await import("../rx-pdf.service.ts");
  const registrationNumber = (await findDoctor(clinic.id, appointment.doctorId))?.registrationNumber ?? null;
  if (kind === "advance") {
    const advance = appointment.advancePaidInr ?? 0;
    const pdf = await renderInvoicePdf({
      clinic,
      logo: await fetchLogo(clinic.logoUrl),
      appointment,
      lines: [{ description: "Online advance", amountInr: advance }],
      totalInr: advance,
      paymentMode: "upi",
      kind: "advance",
      registrationNumber,
    });
    const prefix = (clinic.invoicePrefix?.trim() || "INV").replace(/[^A-Za-z0-9-]/g, "").slice(0, 12) || "INV";
    return { pdf, fileName: `${prefix}-${appointment.visitDate}-${appointment.tokenNo}-advance.pdf` };
  }
  const lab = await findLabVisit(clinic.id, appointment.id);
  const billingLines = appointment.billingLines;
  const lines = lab?.tests?.length
    ? [
        ...lab.tests.map((test) => ({ description: test.name, amountInr: test.price })),
        ...(lab.homeCharge ? [{ description: "Home collection", amountInr: lab.homeCharge }] : []),
        ...(lab.discount?.amount
          ? [
              {
                description: `Discount${lab.discount.reason ? ` (${lab.discount.reason})` : ""}`,
                amountInr: -lab.discount.amount,
              },
            ]
          : []),
      ]
    : billingLines?.length
      ? billingLines.map((row) => ({ description: row.description, amountInr: row.amountInr }))
      : [{ description: "Consultation fee", amountInr: appointment.consultationFee ?? 0 }];
  const totalInr =
    lab?.total ??
    (billingLines?.length ? billingLines.reduce((sum, row) => sum + row.amountInr, 0) : null) ??
    appointment.consultationFee ??
    0;
  const {
    deriveInvoiceNo,
    ensureSaleDocument,
  } = await import("../../../repositories/tax-document.repository.ts");
  const documentNo = deriveInvoiceNo(clinic.invoicePrefix, appointment.visitDate, appointment.tokenNo);
  const docKind = clinic.gstin && clinic.gstRatePercent > 0 ? ("tax_invoice" as const) : ("receipt" as const);
  if (appointment.paymentStatus === "paid" || appointment.paymentStatus === "free") {
    await ensureSaleDocument({
      clinicId: clinic.id,
      appointmentId: appointment.id,
      documentNo,
      kind: docKind,
      visitDate: appointment.visitDate,
      patientName: appointment.patientName,
      doctorName: appointment.doctorName,
      lines,
      totalInr,
      gstRatePercent: clinic.gstRatePercent,
      gstin: clinic.gstin,
      paymentMode: appointment.paymentMode ?? null,
    });
  }
  const pdf = await renderInvoicePdf({
    clinic,
    logo: await fetchLogo(clinic.logoUrl),
    appointment,
    lines,
    totalInr,
    paymentMode: appointment.paymentMode ?? null,
    kind: "full",
    documentNo,
    registrationNumber,
  });
  return { pdf, fileName: `${documentNo}.pdf` };
}

export async function issueCreditNoteForRefund(
  clinic: ClinicRecord,
  appointment: AppointmentRecord,
  amountInr: number,
  reason: string | null,
) {
  const {
    deriveInvoiceNo,
    ensureCreditNote,
    ensureSaleDocument,
    findSaleDocument,
    formatCreditNoteNo,
    nextCreditNoteSeq,
  } = await import("../../../repositories/tax-document.repository.ts");
  let sale = await findSaleDocument(clinic.id, appointment.id);
  if (!sale) {
    const lines = appointment.billingLines?.length
      ? appointment.billingLines.map((row) => ({ description: row.description, amountInr: row.amountInr }))
      : [{ description: "Consultation fee", amountInr: amountInr }];
    sale = await ensureSaleDocument({
      clinicId: clinic.id,
      appointmentId: appointment.id,
      documentNo: deriveInvoiceNo(clinic.invoicePrefix, appointment.visitDate, appointment.tokenNo),
      kind: clinic.gstin && clinic.gstRatePercent > 0 ? "tax_invoice" : "receipt",
      visitDate: appointment.visitDate,
      patientName: appointment.patientName,
      doctorName: appointment.doctorName,
      lines,
      totalInr: amountInr,
      gstRatePercent: clinic.gstRatePercent,
      gstin: clinic.gstin,
      paymentMode: appointment.paymentMode ?? null,
    });
  }
  const year = appointment.visitDate.slice(0, 4);
  const seq = await nextCreditNoteSeq(clinic.id);
  const documentNo = formatCreditNoteNo(clinic.invoicePrefix, year, seq);
  return ensureCreditNote({
    clinicId: clinic.id,
    appointmentId: appointment.id,
    documentNo,
    relatesToDocumentNo: sale?.documentNo ?? null,
    visitDate: appointment.visitDate,
    patientName: appointment.patientName,
    doctorName: appointment.doctorName,
    lines: [{ description: "Refund / cancellation", amountInr }],
    totalInr: amountInr,
    gstRatePercent: clinic.gstRatePercent,
    gstin: clinic.gstin,
    paymentMode: appointment.paymentMode ?? null,
    reason,
  });
}

export function refundMoneyOnVisit(row: AppointmentRecord): { online: number; desk: number } {
  const fee = row.consultationFee ?? 0;
  const adv = row.advancePaidInr ?? 0;
  const onlinePaid = row.paymentSource === "razorpay";
  let online = 0;
  let desk = 0;
  if (adv > 0) {
    online += adv;
    if (row.paymentStatus === "paid" && fee > adv) desk += fee - adv;
  } else if (row.paymentStatus === "paid" && fee > 0) {
    if (onlinePaid) online += fee;
    else desk += fee;
  }
  return { online, desk };
}

/** Whole calendar days from `from` to `to` (ISO YYYY-MM-DD). */
export function isoDateDiffDays(from: string, to: string): number {
  const [y1, m1, d1] = from.split("-").map(Number);
  const [y2, m2, d2] = to.split("-").map(Number);
  const a = Date.UTC(y1 ?? 0, (m1 ?? 1) - 1, d1 ?? 1);
  const b = Date.UTC(y2 ?? 0, (m2 ?? 1) - 1, d2 ?? 1);
  return Math.round((b - a) / (1000 * 60 * 60 * 24));
}

/** Same Desk / Online / Due rules as the dashboard collection strip. */
export function tallyDayMoney(rows: AppointmentRecord[], opts?: { includeBookedPending?: boolean }) {
  const modes = { cash: 0, upi: 0, card: 0, online: 0, other: 0 };
  let collected = 0;
  let advance = 0;
  let refundOnline = 0;
  let refundDesk = 0;
  let refundOnlineOpen = 0;
  let refundDeskOpen = 0;
  const pending = { count: 0, amount: 0 };
  let visits = 0;
  const countBookedPending = opts?.includeBookedPending === true;

  for (const row of rows) {
    const fee = row.consultationFee ?? 0;
    const adv = row.advancePaidInr ?? 0;
    const onlinePaid = row.paymentSource === "razorpay";
    const deskMode =
      row.paymentMode === "cash" || row.paymentMode === "upi" || row.paymentMode === "card" ? row.paymentMode : "other";

    if (row.status === "cancelled" || row.status === "no_show") {
      const money = refundMoneyOnVisit(row);
      refundOnline += money.online;
      refundDesk += money.desk;
      if (!row.refundOutsideAt) {
        refundOnlineOpen += money.online;
        refundDeskOpen += money.desk;
      }
      continue;
    }

    visits += 1;
    if (adv > 0 && row.paymentStatus === "pending") advance += adv;

    if (row.paymentStatus === "paid" && fee > 0) {
      collected += fee;
      if (adv > 0 && onlinePaid) {
        modes.online += adv;
        const rest = Math.max(0, fee - adv);
        if (rest > 0) modes[deskMode] += rest;
      } else if (onlinePaid) {
        modes.online += fee;
      } else {
        modes[deskMode] += fee;
      }
    } else if (
      row.paymentStatus === "pending" &&
      fee > 0 &&
      (countBookedPending || row.status !== "booked")
    ) {
      pending.count += 1;
      pending.amount += Math.max(0, fee - adv);
    }
  }

  const deskTotal = modes.cash + modes.upi + modes.card + modes.other;
  return {
    collected,
    modes,
    pending,
    advance,
    refundOnline,
    refundDesk,
    refundOnlineOpen,
    refundDeskOpen,
    visits,
    deskTotal,
    onlineTotal: modes.online,
    expectedCash: modes.cash,
  };
}

export function doctorSettlementRows(rows: AppointmentRecord[], opts?: { includeBookedPending?: boolean }) {
  const byDoctor = new Map<
    string,
    {
      doctorId: string;
      doctorName: string;
      visits: number;
      collected: number;
      desk: number;
      online: number;
      pending: number;
      refundOpen: number;
    }
  >();
  const countBookedPending = opts?.includeBookedPending === true;
  for (const row of rows) {
    const key = row.doctorId;
    const entry = byDoctor.get(key) ?? {
      doctorId: row.doctorId,
      doctorName: row.doctorName,
      visits: 0,
      collected: 0,
      desk: 0,
      online: 0,
      pending: 0,
      refundOpen: 0,
    };
    if (row.status === "cancelled" || row.status === "no_show") {
      if (!row.refundOutsideAt) {
        const money = refundMoneyOnVisit(row);
        entry.refundOpen += money.online + money.desk;
      }
      byDoctor.set(key, entry);
      continue;
    }
    entry.visits += 1;
    const fee = row.consultationFee ?? 0;
    const adv = row.advancePaidInr ?? 0;
    const onlinePaid = row.paymentSource === "razorpay";
    if (row.paymentStatus === "paid" && fee > 0) {
      entry.collected += fee;
      if (adv > 0 && onlinePaid) {
        entry.online += adv;
        entry.desk += Math.max(0, fee - adv);
      } else if (onlinePaid) {
        entry.online += fee;
      } else {
        entry.desk += fee;
      }
    } else if (
      row.paymentStatus === "pending" &&
      fee > 0 &&
      (countBookedPending || row.status !== "booked")
    ) {
      entry.pending += Math.max(0, fee - adv);
    }
    byDoctor.set(key, entry);
  }
  return [...byDoctor.values()]
    .filter((row) => row.visits > 0 || row.collected > 0 || row.pending > 0 || row.refundOpen > 0)
    .sort((a, b) => b.collected - a.collected || a.doctorName.localeCompare(b.doctorName));
}

/** After deliverQueued: whether Meta accepted the pay reminder (or it is still queued / failed). */
export async function latestOutboundDelivery(
  clinicId: string,
  appointmentId: string,
  logical: string,
): Promise<{ status: "sent" | "queued" | "failed"; failReason: string | null }> {
  const row = await collection<{ status: string; error?: string | null }>("messages").findOne(
    {
      clinicId,
      appointmentId,
      direction: "out",
      template: { $in: templateNameFamily(logical) },
    } as never,
    { sort: { createdAt: -1 }, ...mongoOptions() },
  );
  if (!row) return { status: "queued", failReason: null };
  if (row.status === "failed" || row.status === "undelivered") {
    return { status: "failed", failReason: row.error?.trim() || "WhatsApp could not send this message." };
  }
  if (row.status === "sent" || row.status === "delivered" || row.status === "read") {
    return { status: "sent", failReason: null };
  }
  return { status: "queued", failReason: null };
}

export async function doctorForStaff(staff: StaffRecord, doctorId: string) {
  if (staff.role === "doctor") {
    if (!staff.doctorId || staff.doctorId !== doctorId) throw new AppError(403, "You can only open your own queue");
    return staff.doctorId;
  }
  if (!(await findDoctor(clinicOf(staff), doctorId))) throw new AppError(404, "Doctor not found");
  return doctorId;
}

export function assertDesk(staff: StaffRecord) {
  if (!canRunDesk(staff)) throw new AppError(403, "Reception or the owner can do that");
}

/** Owner, reception, and doctors may search/view the patient list (masked phones). */
export function assertClinicStaff(staff: StaffRecord) {
  if (staff.role !== "owner" && staff.role !== "receptionist" && staff.role !== "doctor") {
    throw new AppError(403, "Sign in to the clinic desk to do that");
  }
}

export function assertDeskPaymentMode(
  plan: ClinicPlan | undefined,
  country: ClinicCountry | undefined,
  paymentStatus?: PaymentStatus,
  paymentMode?: PaymentMode | null,
) {
  if (paymentStatus !== "paid") return;
  if (!paymentMode) {
    throw new AppError(400, "Choose how the fee was collected (cash, UPI, card, …).");
  }
  if (!isDeskModeAllowed(plan || "starter", country || "IN", paymentMode)) {
    throw new AppError(403, "That payment mode is not included in this clinic's plan.");
  }
}

export async function findClinicBySlugSafe(slug: string) {
  const clinic = await findClinicBySlug(slug);
  if (!clinic) throw new AppError(404, "Clinic not found");
  if (clinic.status && clinic.status !== "active") {
    // Anyone can open this page: the clinic's internal reason (billing, a dispute) stays private.
    throw new AppError(403, "The live queue for this clinic is not available right now. Please contact the clinic.");
  }
  return clinic;
}

/** A stable id for one patient's chat, so the desk can group and answer it without the phone number. */
export function chatThread(clinicId: string, phone: string) {
  return createHash("sha256").update(`${clinicId}:${phone}`).digest("hex").slice(0, 16);
}

/** The turn alert and "you are next" sent to each visit, by when they went out. */
export async function turnMessagesFor(clinicId: string, appointmentIds: string[]) {
  const out = new Map<string, { alertedAt: string | null; remindedAt: string | null }>();
  if (appointmentIds.length === 0) return out;
  const rows = await collection<{ appointmentId: string; template: string | null; createdAt: string; status: string }>("messages")
    .find({ clinicId, appointmentId: { $in: appointmentIds }, direction: "out", status: { $ne: "failed" }, template: { $ne: null } } as never, mongoOptions())
    .project<{ appointmentId: string; template: string; createdAt: string }>({ appointmentId: 1, template: 1, createdAt: 1 })
    .toArray();
  for (const row of rows) {
    const logical = logicalTemplateName(row.template);
    if (logical !== "turn_alert" && logical !== "turn_reminder") continue;
    const entry = out.get(row.appointmentId) ?? { alertedAt: null, remindedAt: null };
    if (logical === "turn_alert") entry.alertedAt = row.createdAt;
    else entry.remindedAt = row.createdAt;
    out.set(row.appointmentId, entry);
  }
  return out;
}

/** "Back in about 30 minutes", or "soon" when the doctor did not say. */
export function backInLabel(minutes: number | null) {
  if (!minutes || minutes <= 0) return "soon";
  if (minutes % 60 === 0) return `about ${minutes / 60} ${minutes === 60 ? "hour" : "hours"}`;
  return `about ${minutes} minutes`;
}

/** Waiting patients who are not at the clinic yet and can get WhatsApp. */
export function reachable(row: AppointmentRecord) {
  return row.status === "booked" && Boolean(row.patientPhone) && !row.noWhatsApp;
}

export async function tellPaused(notifications: NotificationService, clinic: ClinicRecord, doctorId: string, today: string, backInMinutes: number | null) {
  const doctor = await findDoctor(clinic.id, doctorId);
  const waiting = orderedActive(await listDayAppointments(doctorId, today), queueClock(clinic.timezone)).filter(reachable);
  let count = 0;
  for (const row of waiting) {
    const queued = await notifications.queueTemplate({
      clinicId: clinic.id,
      appointmentId: row.id,
      template: "queue_paused",
      known: { clinic, noWhatsApp: row.noWhatsApp === true },
      to: row.patientPhone,
      params: [
        row.patientName.split(" ")[0] ?? row.patientName,
        doctor?.name ?? row.doctorName,
        String(row.tokenNo),
        backInLabel(backInMinutes),
        notifications.queueLink(clinic.slug, doctorId, row.tokenNo),
      ],
    });
    if (queued.created) count += 1;
  }
  await notifications.deliverQueued(clinic.id);
  return count;
}

export async function tellResumed(notifications: NotificationService, clinic: ClinicRecord, doctorId: string, today: string, pausedSince: string) {
  const doctor = await findDoctor(clinic.id, doctorId);
  const active = orderedActive(await listDayAppointments(doctorId, today), queueClock(clinic.timezone));
  // The next few in line (as many as the turn alert covers) who heard about the pause.
  const front = active
    .filter((row) => row.status === "booked" || row.status === "arrived")
    .slice(0, Math.max(1, clinic.turnAlertAhead))
    .filter(reachable);
  if (front.length === 0) return 0;
  const told = await collection<{ appointmentId: string }>("messages")
    .find({ clinicId: clinic.id, appointmentId: { $in: front.map((row) => row.id) }, template: { $in: templateNameFamily("queue_paused") }, createdAt: { $gte: pausedSince } } as never, mongoOptions())
    .project<{ appointmentId: string }>({ appointmentId: 1 })
    .toArray();
  const toldIds = new Set(told.map((row) => row.appointmentId));
  const already = await turnMessagesFor(clinic.id, front.map((row) => row.id));
  let count = 0;
  for (const row of front) {
    if (!toldIds.has(row.id) || already.get(row.id)?.remindedAt) continue;
    try {
      const queued = await notifications.queueTemplate({
        clinicId: clinic.id,
        appointmentId: row.id,
        template: "turn_reminder",
        to: row.patientPhone,
        params: [row.patientName, doctor?.name ?? row.doctorName, String(row.tokenNo), notifications.queueLink(clinic.slug, doctorId, row.tokenNo)],
      });
      if (queued.created) count += 1;
    } catch (error) {
      if (!(error instanceof Error && /E11000|duplicate key/i.test(error.message))) throw error;
    }
  }
  await notifications.deliverQueued(clinic.id);
  return count;
}


/** What every part of the queue service shares: the booking engine, WhatsApp, options and the public cache. */
export type QueueContext = {
  booking: BookingService;
  notifications: NotificationService;
  options: QueueServiceOptions;
  publicSnapshots: ReturnType<typeof createTtlCache<PublicSnapshot>>;
};
