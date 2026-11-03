import { collection, mongoOptions } from "../db/database.ts";
import type { BillingPeriodMonths, ClinicPlan } from "../domain.ts";

export type PaymentRecord = {
  id: string;
  clinicId: string;
  plan: ClinicPlan;
  months: BillingPeriodMonths;
  amountPaise: number;
  status: "created" | "paid" | "mismatch";
};

type PaymentDoc = {
  _id: string;
  clinicId: string;
  plan: ClinicPlan;
  months: BillingPeriodMonths;
  amountPaise: number;
  status: PaymentRecord["status"];
  paymentId: string | null;
  createdAt: string;
  paidAt: string | null;
};

export async function insertPayment(input: {
  id: string;
  clinicId: string;
  plan: ClinicPlan;
  months: BillingPeriodMonths;
  amountPaise: number;
}) {
  await collection<PaymentDoc>("payments").insertOne(
    {
      _id: input.id,
      clinicId: input.clinicId,
      plan: input.plan,
      months: input.months,
      amountPaise: input.amountPaise,
      status: "created",
      paymentId: null,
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
    plan: row.plan,
    months: row.months,
    amountPaise: row.amountPaise,
    status: row.status,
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
