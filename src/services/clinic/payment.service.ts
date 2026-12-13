import { transaction } from "../../db/database.ts";
import { type BillingPeriodMonths, type ClinicPlan, type CreditPackId, type SeatCounts, type StaffRecord } from "../../domain.ts";
import { creditPack, planPriceWithSeats, quoteManualCredits } from "../pricing/pricing.service.ts";
import { applyExtraSeats, createExtraSeatsService, extrasForPlan } from "./extra-seats.service.ts";
import { orgPrimaryOf } from "../../lib/org-branches.ts";
import { clinicOf } from "../../lib/access.ts";
import { AppError } from "../../lib/errors.ts";
import { findClinicById, type ClinicRecord } from "../../repositories/clinic.repository.ts";
import { claimPaymentPaid, findPayment, createPaymentIntent, bindPaymentIntent, findPaymentIntent, markPaymentMismatch } from "../../repositories/payment.repository.ts";
import { addCredits } from "../../repositories/credit.repository.ts";
import { activatePaidPlan } from "./plan-activation.ts";
import { assertPlanFitsClinic } from "./plan-fit.ts";

const LINK_LIFETIME_SECONDS = 7 * 24 * 60 * 60;

export function onlinePaymentAvailable(clinic: Pick<ClinicRecord, "currency">) {
  return Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET && process.env.RAZORPAY_WEBHOOK_SECRET) && clinic.currency === "INR";
}

/** A hosted Razorpay page. It needs no login, so an owner already locked out can still renew. */
export async function createPaymentLink(
  clinic: ClinicRecord,
  plan: ClinicPlan,
  months: BillingPeriodMonths,
  customer: { name: string; email: string },
  /** Where Razorpay sends the owner back: the signup plan step, or sign-in for a renewal. */
  returnTo: "onboarding" | "login" = "login",
): Promise<string> {
  if (!onlinePaymentAvailable(clinic)) throw new AppError(400, "Online payment is not available for this clinic. Ask ClinicTurn to renew.");
  // The plan plus the extra seats the owner keeps on it (bought, or needed for people already in use).
  const primary = (await orgPrimaryOf(clinic.id)) ?? clinic;
  const seats = await extrasForPlan(primary, plan);
  const amountPaise = (await planPriceWithSeats(plan, months, clinic.kind, seats)) * 100;
  const label = clinic.kind === "dental_lab" ? "Dental Lab" : plan.charAt(0).toUpperCase() + plan.slice(1);
  if (clinic.kind === "dental_lab" && plan !== "pro") throw new AppError(400, "A dental lab has one plan.");
  const extra = seatsLabel(seats);
  return openRazorpayLink(clinic, customer, {
    amountPaise,
    description: `ClinicTurn ${label} plan, ${months === 12 ? "1 year" : "1 month"}${extra ? ` + ${extra}` : ""}`,
    callbackPath: returnTo === "onboarding" ? "/onboarding/plan?paid=1" : "/login",
    record: { kind: "plan", plan, months, seats },
  });
}

/** "2 extra doctors, 1 extra reception" */
export function seatsLabel(seats: Partial<SeatCounts> | null | undefined) {
  const words = { doctors: ["doctor", "doctors"], reception: ["reception", "reception"], collectors: ["collector", "collectors"], branches: ["branch", "branches"] } as const;
  return (Object.keys(words) as Array<keyof SeatCounts>)
    .filter((key) => (seats?.[key] ?? 0) > 0)
    .map((key) => `${seats![key]} extra ${seats![key] === 1 ? words[key][0] : words[key][1]}`)
    .join(", ");
}

/** Extra seats bought during a paid period: the days left, at the period's price. */
export async function createSeatsPaymentLink(
  clinic: ClinicRecord,
  seats: SeatCounts,
  amountInr: number,
  customer: { name: string; email: string },
): Promise<string> {
  if (!onlinePaymentAvailable(clinic)) throw new AppError(400, "Online payment is not set up yet. Ask ClinicTurn to add the seats.");
  return openRazorpayLink(clinic, customer, {
    amountPaise: amountInr * 100,
    description: `ClinicTurn extra seats for the rest of this plan period (${seatsLabel(seats) || "seats"} in all)`,
    callbackPath: "/app/settings#extra-seats",
    record: { kind: "seats", plan: clinic.plan || "starter", months: clinic.billingPeriodMonths === 12 ? 12 : 1, seats },
  });
}

/** A credit pack. Credits are added when Razorpay reports the link paid in full. */
export async function createCreditPaymentLink(
  clinic: ClinicRecord,
  packId: CreditPackId,
  customer: { name: string; email: string },
): Promise<string> {
  if (!onlinePaymentAvailable(clinic)) throw new AppError(400, "Online payment is not set up yet. Ask ClinicTurn to add credits.");
  const pack = await creditPack(packId);
  return openRazorpayLink(clinic, customer, {
    amountPaise: pack.priceInr * 100,
    description: `ClinicTurn ${pack.credits.toLocaleString("en-IN")} WhatsApp credits`,
    callbackPath: "/app/settings#whatsapp-credits",
    record: { kind: "credits", plan: clinic.plan, months: 1, credits: pack.credits },
  });
}

/** Custom credit count the clinic types in Settings — billed at the manual (higher) rate. */
export async function createManualCreditPaymentLink(
  clinic: ClinicRecord,
  credits: number,
  customer: { name: string; email: string },
): Promise<string> {
  if (!onlinePaymentAvailable(clinic)) throw new AppError(400, "Online payment is not set up yet. Ask ClinicTurn to add credits.");
  const quote = await quoteManualCredits(credits);
  return openRazorpayLink(clinic, customer, {
    amountPaise: quote.priceInr * 100,
    description: `ClinicTurn ${quote.credits.toLocaleString("en-IN")} WhatsApp credits (manual top-up)`,
    callbackPath: "/app/settings#whatsapp-credits",
    record: { kind: "credits", plan: clinic.plan, months: 1, credits: quote.credits },
  });
}

/** An AI credit pack. Credits (and a year of the add-on) are added when Razorpay reports it paid. */
export async function createAiPackPaymentLink(clinic: ClinicRecord, pack: { credits: number; priceInr: number }, customer: { name: string; email: string }): Promise<string> {
  if (!onlinePaymentAvailable(clinic)) throw new AppError(400, "Online payment is not set up yet. Ask ClinicTurn to add AI credits.");
  return openRazorpayLink(clinic, customer, {
    amountPaise: pack.priceInr * 100,
    description: `ClinicTurn ${pack.credits.toLocaleString("en-IN")} AI credits`,
    callbackPath: "/app/settings#ai",
    record: { kind: "ai_credits", plan: clinic.plan, months: 1, credits: pack.credits },
  });
}

async function openRazorpayLink(
  clinic: ClinicRecord,
  customer: { name: string; email: string },
  input: {
    amountPaise: number;
    description: string;
    callbackPath: string;
    record: { kind: "plan" | "credits" | "seats" | "ai_credits"; plan: ClinicPlan; months: BillingPeriodMonths; credits?: number; seats?: SeatCounts };
  },
): Promise<string> {
  const amountPaise = input.amountPaise;
  const appBase = (process.env.CLINIC_APP_URL || "http://localhost:3002").replace(/\/$/, "");
  const credentials = Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString("base64");
  const reference = await createPaymentIntent({ clinicId: clinic.id, amountPaise, ...input.record });
  const response = await fetch("https://api.razorpay.com/v1/payment_links", {
    method: "POST",
    headers: { Authorization: `Basic ${credentials}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      amount: amountPaise,
      currency: "INR",
      accept_partial: false,
      expire_by: Math.floor(Date.now() / 1000) + LINK_LIFETIME_SECONDS,
      reference_id: reference,
      description: input.description,
      customer: { name: customer.name, email: customer.email },
      notify: { sms: false, email: false },
      reminder_enable: false,
      callback_url: `${appBase}${input.callbackPath}`,
      callback_method: "get",
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    console.error(`Razorpay payment link failed: status ${response.status}`);
    throw new AppError(502, "The payment page could not be opened. Please try again.");
  }
  const link = (await response.json()) as { id?: string; short_url?: string };
  if (!link.id || !link.short_url) throw new AppError(502, "The payment page could not be opened. Please try again.");
  await bindPaymentIntent(reference, link.id);
  return link.short_url;
}

export function createPaymentService() {
  const seats = createExtraSeatsService({ seatsPaymentLink: createSeatsPaymentLink });
  return {
    /** Settings → Plan → Extra seats: what the owner has, uses and would pay. */
    seatSummary: (staff: StaffRecord) => seats.summary(staff),
    /** Fewer seats apply at once; more open a payment for the days left in the period. */
    changeSeats: (staff: StaffRecord, wanted: Partial<SeatCounts>) => seats.change(staff, wanted),

    async paymentLink(staff: StaffRecord, plan: ClinicPlan, months: BillingPeriodMonths, returnTo: "onboarding" | "login" = "login") {
      if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can pay for a plan");
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      // The same rules as asking for a plan: Solo only for one doctor alone, never for a lab.
      await assertPlanFitsClinic(clinic, plan);
      return { url: await createPaymentLink(clinic, plan, months, { name: staff.name, email: staff.email }, returnTo) };
    },

    /** Handles a signature-checked Razorpay event. The plan comes from our own row, never the event. */
    async handleWebhook(event: unknown) {
      const parsed = event as {
        event?: string;
        payload?: {
          payment_link?: { entity?: { id?: string; reference_id?: string; amount_paid?: number } };
          payment?: { entity?: { id?: string } };
        };
      };
      if (parsed.event !== "payment_link.paid") return { ok: true as const };
      const link = parsed.payload?.payment_link?.entity;
      if (!link?.id) return { ok: true as const };
      let row = await findPayment(link.id);
      if (!row && link.reference_id?.startsWith("ct_")) {
        const intent = await findPaymentIntent(link.reference_id);
        if (!intent) throw new AppError(503, "Payment reference is pending reconciliation");
        if (intent.order.kind === "visit") return { ok: true as const };
        await bindPaymentIntent(intent._id, link.id);
        row = await findPayment(link.id);
      }
      if (!row) {
        console.error("Razorpay event for an unknown payment link");
        return { ok: true as const };
      }
      // Visit advances use the clinic's own Razorpay account + /billing/clinic-razorpay/webhook.
      if (row.kind === "visit") return { ok: true as const };
      const { pushAdminInbox } = await import("../inbox.notify.ts");
      if (link.amount_paid !== row.amountPaise) {
        await markPaymentMismatch(row.id);
        await pushAdminInbox({
          clinicId: row.clinicId,
          type: "plan",
          title: "Payment amount did not match",
          body: "A Razorpay payment link was paid with a different amount. The plan was not changed.",
          href: `/clinics/${row.clinicId}`,
          emailAdmins: true,
        });
        return { ok: true as const };
      }
      const paymentId = parsed.payload?.payment?.entity?.id ?? null;
      const notify = await transaction(async () => {
        if (!(await claimPaymentPaid(row.id, paymentId))) return;
        if (row.kind === "credits") {
          const granted = await addCredits({
            clinicId: row.clinicId,
            credits: row.credits,
            kind: "purchase",
            amountInr: row.amountPaise / 100,
            note: paymentId ? `Razorpay ${paymentId}` : "Razorpay",
            by: "razorpay",
          });
          if (!granted) throw new AppError(404, "Clinic not found for payment");
          return;
        }
        if (row.kind === "ai_credits") {
          const { changeAiBalance } = await import("../../repositories/ai-credit.repository.ts");
          const { AI_PACK_VALID_DAYS } = await import("../../lib/ai/packs.ts");
          const granted = await changeAiBalance({
            clinicId: row.clinicId,
            kind: "purchase",
            credits: row.credits,
            validDays: AI_PACK_VALID_DAYS,
            enable: true,
            amountInr: row.amountPaise / 100,
            note: paymentId ? `Razorpay ${paymentId}` : "Razorpay",
            by: "razorpay",
          });
          if (!granted) throw new AppError(404, "Clinic not found for payment");
          return;
        }
        if (row.kind === "seats") {
          const primary = (await orgPrimaryOf(row.clinicId)) ?? (await findClinicById(row.clinicId));
          if (!primary || !row.seats) throw new AppError(409, "Seat payment cannot be applied");
          await applyExtraSeats(primary.id, row.seats);
          return;
        }
        return activatePaidPlan(row.clinicId, row.plan, row.months, "Paid online", {
          amount: row.amountPaise / 100,
          ref: paymentId ?? row.id,
        }, row.seats);
      });
      if (notify) await notify();
      return { ok: true as const };
    },
  };
}
