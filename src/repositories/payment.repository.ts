import { collection, mongoOptions } from "../db/database.ts";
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
  createdAt: string;
  paidAt: string | null;
};

export async function insertPayment(input: {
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
}) {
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
      createdAt: new Date().toISOString(),
      paidAt: null,
    },
    mongoOptions(),
  );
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

/** Open (unpaid) visit payment link for this appointment, preferably matching amount. */
export async function findOpenVisitPaymentLink(
  appointmentId: string,
  amountPaise?: number,
): Promise<PaymentRecord | undefined> {
  const filter: Record<string, unknown> = {
    appointmentId,
    kind: "visit",
    status: "created",
  };
  if (amountPaise != null) filter.amountPaise = amountPaise;
  const row =
    (await collection<PaymentDoc>("payments").findOne(filter as never, { sort: { createdAt: -1 }, ...mongoOptions() })) ??
    (amountPaise != null
      ? await collection<PaymentDoc>("payments").findOne(
          { appointmentId, kind: "visit", status: "created" } as never,
          { sort: { createdAt: -1 }, ...mongoOptions() },
        )
      : null);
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
/** Reopens a claim whose plan or credits could not be applied, so Razorpay's retry can finish it. */
export async function releasePaymentClaim(id: string) {
  await collection<PaymentDoc>("payments").updateOne(
    { _id: id, status: "paid" },
    { $set: { status: "created", paymentId: null, paidAt: null } },
    mongoOptions(),
  );
}

export async function claimPaymentPaid(id: string, paymentId: string | null) {
  const result = await collection<PaymentDoc>("payments").updateOne(
    { _id: id, status: "created" },
    { $set: { status: "paid", paymentId, paidAt: new Date().toISOString() } },
    mongoOptions(),
  );
  return result.modifiedCount > 0;
}
