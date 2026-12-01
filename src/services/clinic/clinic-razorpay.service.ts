import { readMerchantSecret } from "../../lib/merchant-secret.ts";
import { transaction } from "../../db/database.ts";
import { createHmac } from "node:crypto";
import { AppError } from "../../lib/errors.ts";
import { clinicOf } from "../../lib/access.ts";
import { PLAN_LIMITS, type StaffRecord, planLimitsFor } from "../../domain.ts";
import { findClinicById, updateClinic, type ClinicRecord } from "../../repositories/clinic.repository.ts";
import {
  claimPaymentPaid,
  findOpenVisitPaymentLink,
  findPayment,
  createPaymentIntent,
  bindPaymentIntent,
  findPaymentIntent,
  markPaymentMismatch,
} from "../../repositories/payment.repository.ts";
import { findAppointmentById, updatePayment } from "../../repositories/appointment.repository.ts";
import { labVisitsFor, updateLabVisit } from "../../repositories/lab.repository.ts";
import { safeEqual } from "../../lib/crypto.ts";
import { maybeNotifyOnlinePaymentReceipt } from "./payment-receipt-notify.ts";

const LINK_LIFETIME_SECONDS = 24 * 60 * 60;

export function clinicHasRazorpay(clinic: Pick<ClinicRecord, "razorpayKeyId" | "razorpayKeySecret" | "currency">) {
  return Boolean(clinic.razorpayKeyId && clinic.razorpayKeySecret) && clinic.currency === "INR";
}

export function clinicRazorpayWebhookUrl() {
  const base = (process.env.API_PUBLIC_URL || "http://localhost:4000").replace(/\/$/, "");
  return `${base}/billing/clinic-razorpay/webhook`;
}

/**
 * Owner saves/updates their own Razorpay keys so patient advances land in the clinic account.
 * When already connected, Key Secret may be omitted to only refresh the webhook secret.
 */
export async function connectClinicRazorpay(
  staff: StaffRecord,
  input: { keyId: string; keySecret?: string | null; webhookSecret?: string | null },
) {
  if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can connect Razorpay.");
  const clinic = await findClinicById(clinicOf(staff));
  if (!clinic) throw new AppError(404, "Clinic not found");
  if (!planLimitsFor(clinic).allowDeskUpi) {
    throw new AppError(403, "Online advance needs Pro or Enterprise.");
  }
  const keyId = input.keyId.trim();
  const keySecretIn = input.keySecret?.trim() || "";
  const webhookSecret =
    input.webhookSecret === undefined ? readMerchantSecret(clinic.id, "razorpayWebhookSecret", clinic.razorpayWebhookSecret) : input.webhookSecret?.trim() || null;
  if (!/^rzp_(live|test)_[A-Za-z0-9]+$/.test(keyId)) {
    throw new AppError(400, "Enter a valid Razorpay Key ID (starts with rzp_live_ or rzp_test_).");
  }
  const keepingSecret =
    Boolean(clinic.razorpayKeySecret) && clinic.razorpayKeyId === keyId && keySecretIn.length === 0;
  const keySecret = keepingSecret ? readMerchantSecret(clinic.id, "razorpayKeySecret", clinic.razorpayKeySecret)! : keySecretIn;
  if (keySecret.length < 20) throw new AppError(400, "Enter the Razorpay Key Secret from your dashboard.");
  if (!keepingSecret) await assertClinicKeysWork(keyId, keySecret);
  await updateClinic(clinic.id, {
    razorpayKeyId: keyId,
    razorpayKeySecret: keySecret,
    razorpayWebhookSecret: webhookSecret,
  });
  return razorpaySettingsView({ ...clinic, razorpayKeyId: keyId, razorpayKeySecret: keySecret, razorpayWebhookSecret: webhookSecret });
}

export async function disconnectClinicRazorpay(staff: StaffRecord) {
  if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can disconnect Razorpay.");
  const clinic = await findClinicById(clinicOf(staff));
  if (!clinic) throw new AppError(404, "Clinic not found");
  await updateClinic(clinic.id, {
    razorpayKeyId: null,
    razorpayKeySecret: null,
    razorpayWebhookSecret: null,
  });
  return razorpaySettingsView({
    ...clinic,
    razorpayKeyId: null,
    razorpayKeySecret: null,
    razorpayWebhookSecret: null,
  });
}

export function razorpaySettingsView(
  clinic: Pick<ClinicRecord, "razorpayKeyId" | "razorpayKeySecret" | "razorpayWebhookSecret" | "currency">,
) {
  const connected = clinicHasRazorpay(clinic);
  return {
    connected,
    keyId: connected ? clinic.razorpayKeyId : null,
    webhookConfigured: Boolean(clinic.razorpayWebhookSecret),
    webhookUrl: clinicRazorpayWebhookUrl(),
  };
}

async function assertClinicKeysWork(keyId: string, keySecret: string) {
  const credentials = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
  const response = await fetch("https://api.razorpay.com/v1/payments?count=1", {
    headers: { Authorization: `Basic ${credentials}` },
    signal: AbortSignal.timeout(12_000),
  });
  if (response.status === 401 || response.status === 403) {
    throw new AppError(400, "Razorpay rejected these keys. Check Key ID and Key Secret.");
  }
  if (!response.ok) {
    console.error(`Clinic Razorpay key check failed: status ${response.status}`);
    throw new AppError(502, "Could not verify Razorpay keys right now. Try again in a minute.");
  }
}

/** Payment link on the clinic's Razorpay account — money goes to the clinic, not ClinicTurn. */
export async function createVisitPaymentLink(input: {
  clinic: ClinicRecord;
  appointmentId: string;
  amountInr: number;
  patientName: string;
  patientPhone?: string | null;
  description: string;
  /**
   * After pay, redirect here instead of the booking page.
   * Only same-API relative paths under `/public/` (e.g. lab report link).
   */
  returnPath?: string | null;
}): Promise<string | null> {
  if (!clinicHasRazorpay(input.clinic)) return null;
  const amountPaise = Math.round(input.amountInr * 100);
  if (amountPaise < 100) return null;
  const secret = readMerchantSecret(input.clinic.id, "razorpayKeySecret", input.clinic.razorpayKeySecret);
  const credentials = Buffer.from(`${input.clinic.razorpayKeyId}:${secret}`).toString("base64");
  const apiBase = (process.env.API_PUBLIC_URL || "http://localhost:4000").replace(/\/$/, "");
  const returnParams = new URLSearchParams({ slug: input.clinic.slug });
  const safeReturn =
    input.returnPath &&
    input.returnPath.startsWith("/public/") &&
    !input.returnPath.includes("://") &&
    input.returnPath.length < 800
      ? input.returnPath
      : null;
  if (safeReturn) returnParams.set("next", safeReturn);
  const existing = await findOpenVisitPaymentLink(input.appointmentId, amountPaise, safeReturn);
  if (existing?.shortUrl) return existing.shortUrl;
  const expiresAtSeconds = Math.floor(Date.now() / 1000) + LINK_LIFETIME_SECONDS;
  const reference = await createPaymentIntent({
    clinicId: input.clinic.id,
    kind: "visit",
    appointmentId: input.appointmentId,
    amountPaise,
    plan: input.clinic.plan || "starter",
    months: 1,
    returnPath: safeReturn,
    expiresAt: new Date(expiresAtSeconds * 1000).toISOString(),
  });
  const response = await fetch("https://api.razorpay.com/v1/payment_links", {
    method: "POST",
    headers: { Authorization: `Basic ${credentials}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      amount: amountPaise,
      currency: "INR",
      accept_partial: false,
      expire_by: expiresAtSeconds,
      reference_id: reference,
      description: input.description.slice(0, 200),
      customer: {
        name: input.patientName.slice(0, 100),
        ...(input.patientPhone ? { contact: input.patientPhone.replace(/\D/g, "").slice(-10) } : {}),
      },
      notify: { sms: false, email: false },
      reminder_enable: false,
      notes: {
        clinicId: input.clinic.id,
        appointmentId: input.appointmentId,
        kind: "visit",
      },
      // API verifies the signature, marks Paid, then sends the patient back (booking page or `next`).
      callback_url: `${apiBase}/public/razorpay/visit-return?${returnParams.toString()}`,
      callback_method: "get",
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    console.error(`Clinic visit Razorpay link failed: status ${response.status} ${detail.slice(0, 300)}`);
    return null;
  }
  const link = (await response.json()) as { id?: string; short_url?: string };
  if (!link.id || !link.short_url) return null;
  await bindPaymentIntent(reference, link.id, link.short_url);
  return link.short_url;
}
/** Razorpay redirects here with signed query params after the patient pays the visit link. */
export async function confirmVisitPaymentFromCallback(query: Record<string, string | undefined>) {
  const linkId = query.razorpay_payment_link_id?.trim();
  const paymentId = query.razorpay_payment_id?.trim();
  const referenceId = query.razorpay_payment_link_reference_id?.trim();
  const status = query.razorpay_payment_link_status?.trim();
  const signature = query.razorpay_signature?.trim();
  if (!linkId || !paymentId || !referenceId || !status || !signature) {
    throw new AppError(400, "Payment confirmation is incomplete.");
  }
  if (status !== "paid") throw new AppError(400, "Payment is not completed yet.");
  const existing = await findPayment(linkId);
  const intent = existing ? null : await findPaymentIntent(referenceId);
  const row = existing ?? intent?.order;
  if (!row || row.kind !== "visit" || !row.appointmentId) {
    throw new AppError(404, "Payment link not found.");
  }
  const clinic = await findClinicById(row.clinicId);
  if (!clinic?.razorpayKeySecret) throw new AppError(404, "Clinic payment is not configured.");
  const payload = `${linkId}|${referenceId}|${status}|${paymentId}`;
  const expected = createHmac("sha256", readMerchantSecret(clinic.id, "razorpayKeySecret", clinic.razorpayKeySecret)!).update(payload).digest("hex");
  if (!safeEqual(signature, expected)) throw new AppError(401, "Invalid payment signature.");
  if (intent) await bindPaymentIntent(intent._id, linkId);
  const marked = await markVisitPaymentPaid(linkId, row.appointmentId, row.amountPaise, paymentId, null);
  return { ok: true as const, appointmentId: row.appointmentId, ...marked };
}

/** Webhook for clinic-owned Razorpay accounts (each clinic points their dashboard here). */
export async function handleClinicVisitWebhook(rawBody: Buffer, signatureHeader: string | undefined, event: unknown) {
  const parsed = event as {
    event?: string;
    payload?: {
      payment_link?: { entity?: { id?: string; reference_id?: string; amount_paid?: number } };
      payment?: { entity?: { id?: string; method?: string } };
    };
  };
  if (parsed.event !== "payment_link.paid") return { ok: true as const };
  const link = parsed.payload?.payment_link?.entity;
  if (!link?.id) return { ok: true as const };
  const existing = await findPayment(link.id);
  const intent = existing ? null : await findPaymentIntent(link.reference_id);
  const row = existing ?? intent?.order;
  if (!row || row.kind !== "visit" || !row.appointmentId) {
    // Not our visit link (or SaaS link hit the wrong URL) — ignore quietly.
    return { ok: true as const };
  }
  const clinic = await findClinicById(row.clinicId);
  if (!clinic?.razorpayWebhookSecret) {
    // Ack so Razorpay stops retrying; the payment-link callback still marks Paid.
    console.error(`Clinic visit webhook ignored (no webhook secret): clinic ${row.clinicId}`);
    return { ok: true as const };
  }
  const expected = createHmac("sha256", readMerchantSecret(clinic.id, "razorpayWebhookSecret", clinic.razorpayWebhookSecret)!).update(rawBody).digest("hex");
  if (!signatureHeader || !safeEqual(signatureHeader, expected)) {
    throw new AppError(401, "Invalid signature");
  }
  if (intent) await bindPaymentIntent(intent._id, link.id);
  const amountPaid = Number(link.amount_paid);
  if (!Number.isFinite(amountPaid) || amountPaid !== row.amountPaise) {
    await markPaymentMismatch(link.id);
    return { ok: true as const };
  }
  const paymentId = parsed.payload?.payment?.entity?.id ?? null;
  const method = parsed.payload?.payment?.entity?.method;
  await markVisitPaymentPaid(link.id, row.appointmentId, row.amountPaise, paymentId, method);
  return { ok: true as const };
}

async function markVisitPaymentPaid(
  paymentRowId: string,
  appointmentId: string,
  amountPaise: number,
  paymentId: string | null,
  method?: string | null,
): Promise<{ tokenNo: number; doctorName: string; fullPaid: boolean; queuePath: string }> {
  const result = await transaction(async () => {
    const empty = { tokenNo: 0, doctorName: "", fullPaid: false, queuePath: "" };
    if (!(await claimPaymentPaid(paymentRowId, paymentId))) {
      const existing = await findAppointmentById(appointmentId);
      if (!existing) return { ...empty, receipt: undefined };
      return {
        tokenNo: existing.tokenNo,
        doctorName: existing.doctorName,
        fullPaid: existing.paymentStatus === "paid",
        receipt: undefined,
        queuePath: `/q/${(await findClinicById(existing.clinicId))?.slug ?? "clinic"}/${existing.doctorId}?token=${existing.tokenNo}`,
      };
    }
    const appointment = await findAppointmentById(appointmentId);
    if (!appointment) {
      throw new AppError(404, "Visit not found for this payment");
    }
    const clinic = await findClinicById(appointment.clinicId);
    const queuePath = `/q/${clinic?.slug ?? "clinic"}/${appointment.doctorId}?token=${appointment.tokenNo}`;
    if (appointment.paymentStatus === "paid") {
      // Desk already took the fee — this online pay is an overpay to refund outside ClinicTurn.
      const { recordOverpay } = await import("../../repositories/appointment.repository.ts");
      await recordOverpay(appointmentId, amountPaise / 100);
      return { tokenNo: appointment.tokenNo, doctorName: appointment.doctorName, fullPaid: true, queuePath, receipt: undefined };
    }
    const mode = method === "card" || method === "emi" ? "card" : method === "upi" || method === "wallet" ? "upi" : "other";
    const labMap = await labVisitsFor(appointment.clinicId, [appointmentId]);
    const labVisit = labMap.get(appointmentId);
    const paidInr = amountPaise / 100;
    // Lab bill may be larger than the online advance — only mark Paid when the full bill is covered.
    const billTotal = labVisit?.total && labVisit.total > 0 ? labVisit.total : (appointment.consultationFee ?? paidInr);
    const alreadyAdvance = appointment.advancePaidInr ?? 0;
    const covered = alreadyAdvance + paidInr;
    // Partial: online amount (or advance + this pay) still under the bill.
    if (billTotal > 0 && covered + 0.001 < billTotal) {
      const advanceTotal = Math.round(covered);
      await updatePayment(appointmentId, {
        ...(labVisit ? { consultationFee: labVisit.total } : {}),
        paymentStatus: "pending",
        paymentMode: mode,
        advancePaidInr: advanceTotal,
        paymentSource: "razorpay",
      });
      if (labVisit) {
        await updateLabVisit(appointmentId, {
          paidTo: { staffId: "razorpay", name: `Advance ₹${advanceTotal} (Razorpay)` },
        });
      }
      return { tokenNo: appointment.tokenNo, doctorName: appointment.doctorName, fullPaid: false, queuePath, receipt: { appointmentId, amountInr: paidInr, kind: "advance" as const } };
    }
    // Full settlement: keep the real bill on the visit (never shrink fee to the last link amount).
    await updatePayment(appointmentId, {
      consultationFee: billTotal,
      paymentStatus: "paid",
      paymentMode: mode,
      advancePaidInr: null,
      paymentSource: "razorpay",
    });
    if (labVisit) {
      await updateLabVisit(appointmentId, {
        paidTo: { staffId: "razorpay", name: "Online (Razorpay)" },
      });
    }
    // Snapshot for GST register (same as desk Paid) — online pays must not wait for PDF open.
    if (clinic) {
      try {
        const {
          deriveInvoiceNo,
          ensureSaleDocument,
        } = await import("../../repositories/tax-document.repository.ts");
        const lines = labVisit?.tests?.length
          ? [
              ...labVisit.tests.map((test) => ({ description: test.name, amountInr: test.price })),
              ...(labVisit.homeCharge ? [{ description: "Home collection", amountInr: labVisit.homeCharge }] : []),
              ...(labVisit.discount?.amount
                ? [
                    {
                      description: `Discount${labVisit.discount.reason ? ` (${labVisit.discount.reason})` : ""}`,
                      amountInr: -labVisit.discount.amount,
                    },
                  ]
                : []),
            ]
          : appointment.billingLines?.length
            ? appointment.billingLines.map((row) => ({ description: row.description, amountInr: row.amountInr }))
            : [{ description: "Consultation fee", amountInr: billTotal }];
        await ensureSaleDocument({
          clinicId: clinic.id,
          appointmentId,
          documentNo: deriveInvoiceNo(clinic.invoicePrefix, appointment.visitDate, appointment.tokenNo),
          kind: clinic.gstin && clinic.gstRatePercent > 0 ? "tax_invoice" : "receipt",
          visitDate: appointment.visitDate,
          patientName: appointment.patientName,
          doctorName: appointment.doctorName,
          lines,
          totalInr: billTotal,
          gstRatePercent: clinic.gstRatePercent,
          gstin: clinic.gstin,
          paymentMode: mode,
        });
      } catch {
        // Payment is saved; register snapshot must not undo it.
      }
    }
    return { tokenNo: appointment.tokenNo, doctorName: appointment.doctorName, fullPaid: true, queuePath, receipt: { appointmentId, amountInr: billTotal, kind: "full" as const } };
  });
  if (result.receipt) void maybeNotifyOnlinePaymentReceipt(result.receipt);
  const { tokenNo, doctorName, fullPaid, queuePath } = result;
  return { tokenNo, doctorName, fullPaid, queuePath };
}
