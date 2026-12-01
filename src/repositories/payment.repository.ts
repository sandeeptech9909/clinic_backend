import { randomUUID } from "node:crypto";
import { collection, mongoOptions, transaction } from "../db/database.ts";
import type { BillingPeriodMonths, ClinicPlan, SeatCounts } from "../domain.ts";

export type PaymentRecord = {
  id: string;
  clinicId: string;
  /** Platform plan/credits/extra seats, or a clinic-owned visit advance. */
  kind: "plan" | "credits" | "visit" | "seats" | "ai_credits";
  /** Plan or seats payment: the extra seats the clinic has once it is paid. */
  seats: SeatCounts | null;
  plan: ClinicPlan;
  months: BillingPeriodMonths;
  credits: number;
  /** Visit advances only. */
  appointmentId: string | null;
  amountPaise: number;
  status: "created" | "paid" | "mismatch";
  /** Razorpay payment-link short URL (visit links), for reuse on reminders. */
  shortUrl?: string | null;
};

type PaymentDoc = {
  _id: string;
  clinicId: string;
  kind?: "plan" | "credits" | "visit" | "seats" | "ai_credits";
  credits?: number;
  seats?: SeatCounts | null;
  appointmentId?: string | null;
  plan: ClinicPlan;
  months: BillingPeriodMonths;
  amountPaise: number;
  status: PaymentRecord["status"];
  paymentId: string | null;
  shortUrl?: string | null;
  expiresAt?: string;
  returnPath?: string | null;
  createdAt: string;
  paidAt: string | null;
};

type NewPayment = {
  id: string;
  clinicId: string;
  kind?: "plan" | "credits" | "visit" | "seats" | "ai_credits";
  plan: ClinicPlan;
  months: BillingPeriodMonths;
  credits?: number;
  seats?: SeatCounts | null;
  appointmentId?: string | null;
  amountPaise: number;
  shortUrl?: string | null;
  expiresAt?: string;
  returnPath?: string | null;
};

export async function insertPayment(input: NewPayment) {
  await collection<PaymentDoc>("payments").insertOne(
    {
      _id: input.id,
      clinicId: input.clinicId,
      kind: input.kind ?? "plan",
      credits: input.credits ?? 0,
      seats: input.seats ?? null,
      appointmentId: input.appointmentId ?? null,
      plan: input.plan,
      months: input.months,
      amountPaise: input.amountPaise,
      status: "created",
      paymentId: null,
      shortUrl: input.shortUrl ?? null,
      returnPath: input.returnPath ?? null,
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      createdAt: new Date().toISOString(),
      paidAt: null,
    },
    mongoOptions(),
  );
}

type PaymentIntent = { _id: string; order: Omit<NewPayment, "id">; linkId: string | null; createdAt: string };

export async function createPaymentIntent(order: PaymentIntent["order"]) {
  const reference = "ct_" + randomUUID().replaceAll("-", "");
  await collection<PaymentIntent>("payment_intents").insertOne({
    _id: reference, order, linkId: null, createdAt: new Date().toISOString(),
  }, mongoOptions());
  return reference;
}

export async function findPaymentIntent(reference?: string) {
  if (!reference || !/^ct_[a-f0-9]{32}$/.test(reference)) return null;
  return collection<PaymentIntent>("payment_intents").findOne({ _id: reference }, mongoOptions());
}

/** Both the provider response and an authenticated callback can finish the same intent. */
export async function bindPaymentIntent(reference: string, linkId: string, shortUrl?: string) {
  await transaction(async () => {
    const intent = await collection<PaymentIntent>("payment_intents").findOneAndUpdate(
      { _id: reference, linkId: { $in: [null, linkId] } },
      { $set: { linkId } }, { ...mongoOptions(), returnDocument: "after" },
    );
    if (!intent) throw new Error("Payment reference could not be matched");
    const existing = await findPayment(linkId);
    if (!existing) {
      await insertPayment({ ...intent.order, id: linkId, shortUrl });
    } else if (existing.clinicId !== intent.order.clinicId || existing.kind !== intent.order.kind || existing.amountPaise !== intent.order.amountPaise) {
      throw new Error("Payment link conflicts with its recorded order");
    } else if (shortUrl && !existing.shortUrl) {
      await collection<PaymentDoc>("payments").updateOne({ _id: linkId }, { $set: { shortUrl } }, mongoOptions());
    }
  });
}

export async function findPayment(id: string): Promise<PaymentRecord | undefined> {
  const row = await collection<PaymentDoc>("payments").findOne({ _id: id }, mongoOptions());
  if (!row) return undefined;
  return {
    id: row._id,
    clinicId: row.clinicId,
    kind: row.kind ?? "plan",
    plan: row.plan,
    months: row.months,
    credits: row.credits ?? 0,
    seats: row.seats ?? null,
    appointmentId: row.appointmentId ?? null,
    amountPaise: row.amountPaise,
    status: row.status,
    shortUrl: row.shortUrl ?? null,
  };
}

/** Reuse only a link for this fee and a known, unexpired provider lifetime. */
export async function findOpenVisitPaymentLink(appointmentId: string, amountPaise: number, returnPath: string | null = null): Promise<PaymentRecord | undefined> {
  const row = await collection<PaymentDoc>("payments").findOne(
    { appointmentId, amountPaise, returnPath, kind: "visit", status: "created", expiresAt: { $gt: new Date().toISOString() } },
    { sort: { createdAt: -1 }, ...mongoOptions() },
  );
  if (!row) return undefined;
  return {
    id: row._id,
    clinicId: row.clinicId,
    kind: row.kind ?? "plan",
    plan: row.plan,
    months: row.months,
    credits: row.credits ?? 0,
    seats: row.seats ?? null,
    appointmentId: row.appointmentId ?? null,
    amountPaise: row.amountPaise,
    status: row.status,
    shortUrl: row.shortUrl ?? null,
  };
}

export async function markPaymentMismatch(id: string) {
  await collection<PaymentDoc>("payments").updateOne(
    { _id: id, status: "created" },
    { $set: { status: "mismatch" } },
    mongoOptions(),
  );
}

/** Razorpay repeats events. Only the call that gets true may open the plan period. */
export async function claimPaymentPaid(id: string, paymentId: string | null) {
  const result = await collection<PaymentDoc>("payments").updateOne(
    { _id: id, status: "created" },
    { $set: { status: "paid", paymentId, paidAt: new Date().toISOString() } },
    mongoOptions(),
  );
  return result.modifiedCount > 0;
}
