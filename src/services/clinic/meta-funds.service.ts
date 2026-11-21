import { ownLineLive } from "../../lib/whatsapp-line.ts";
import {
  claimMetaFundsBlocked,
  claimMetaFundsWarning,
  findClinicById,
  setMetaFunds,
  spendMetaFunds,
  type ClinicRecord,
  type MetaFunds,
} from "../../repositories/clinic.repository.ts";
import { listClinicStaff } from "../../repositories/staff.repository.ts";
import { AppError } from "../../lib/errors.ts";
import { clinicOf } from "../../lib/access.ts";
import type { StaffRecord } from "../../domain.ts";
import { META_COST_INR, metaAlertLevels, templateCreditCost, currentPricing } from "../pricing/pricing.service.ts";

/** What Settings shows: the estimate of what is left in the clinic's Meta balance. */
export function metaFundsView(funds: MetaFunds | null) {
  if (!funds) return null;
  return {
    addedInr: funds.addedInr,
    spentInr: Math.round(funds.spentInr * 100) / 100,
    leftInr: Math.max(0, Math.round((funds.addedInr - funds.spentInr) * 100) / 100),
    addedAt: funds.addedAt,
    blockedAt: funds.blockedAt,
  };
}

/** The owner tells us how much they added in Meta; warnings start over from it. */
export async function recordMetaFunds(staff: StaffRecord, addedInr: number) {
  if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can note Meta payments");
  if (!Number.isFinite(addedInr) || addedInr < 1 || addedInr > 10_00_000) throw new AppError(400, "Enter the rupees you added in Meta");
  const clinic = await findClinicById(clinicOf(staff));
  if (!clinic) throw new AppError(404, "Clinic not found");
  if (!(clinic.whatsappChannelType === "dedicated" && clinic.whatsappPhoneNumberId)) {
    throw new AppError(400, "This is for clinics sending from their own WhatsApp number.");
  }
  await setMetaFunds(clinic.id, {
    addedInr: Math.round(addedInr),
    spentInr: 0,
    addedAt: new Date().toISOString(),
    warnedFirst: false,
    warnedLast: false,
    blockedAt: null,
  });
  return metaFundsView((await findClinicById(clinic.id))?.metaFunds ?? null);
}

async function alertOwner(clinic: ClinicRecord, level: "first" | "last" | "blocked", leftInr: number) {
  const appBase = (process.env.CLINIC_APP_URL || "http://localhost:3002").replace(/\/$/, "");
  const settingsUrl = `${appBase}/app/settings#whatsapp-credits`;
  try {
    const { pushClinicInbox } = await import("../inbox.notify.ts");
    await pushClinicInbox({
      clinicId: clinic.id,
      type: "plan",
      title:
        level === "blocked" ? "WhatsApp stopped: Meta payment needed" : level === "last" ? "WhatsApp balance almost empty" : "WhatsApp balance running low",
      body:
        level === "blocked"
          ? "Meta stopped sending your messages for a payment problem. Add money or fix the payment method in Meta Business Settings."
          : `About ₹${Math.round(leftInr)} left in your Meta WhatsApp balance. Add money in Meta, then note it in Settings.`,
      href: "/app/settings#whatsapp-credits",
    });
    const { sendMetaFundsAlertEmail } = await import("../email/mail.service.ts");
    for (const owner of (await listClinicStaff(clinic.id)).filter((person) => person.role === "owner")) {
      await sendMetaFundsAlertEmail({ to: owner.email, clinicId: clinic.id, clinicName: clinic.name, level, leftInr, settingsUrl });
    }
  } catch (error) {
    console.error(`meta funds alert failed: ${error instanceof Error ? error.message : "unknown"}`);
  }
}

/**
 * A message went from the clinic's own number: take its estimated Meta cost off the balance the
 * owner noted, and warn at the two levels set in Admin → Pricing (₹100, then ₹10), once each.
 */
export async function chargeOwnNumberMessage(clinic: ClinicRecord, template: string) {
  if (!ownLineLive(clinic) || !clinic.metaFunds) return;
  const pricing = await currentPricing();
  const marketing = (await templateCreditCost(template)) === pricing.marketingCredits && pricing.marketingCredits > 1;
  const funds = await spendMetaFunds(clinic.id, marketing ? META_COST_INR.marketing : META_COST_INR.utility);
  if (!funds) return;
  const left = funds.addedInr - funds.spentInr;
  const levels = await metaAlertLevels();
  if (left <= levels.lastInr) {
    if (await claimMetaFundsWarning(clinic.id, "warnedLast")) await alertOwner(clinic, "last", left);
  } else if (left <= levels.firstInr) {
    if (await claimMetaFundsWarning(clinic.id, "warnedFirst")) await alertOwner(clinic, "first", left);
  }
}

/** Meta refused a message from the clinic's own number for a payment problem (error 131042). */
export async function ownNumberPaymentBlocked(clinic: ClinicRecord) {
  if (!ownLineLive(clinic)) return;
  if (await claimMetaFundsBlocked(clinic.id)) {
    const funds = (await findClinicById(clinic.id))?.metaFunds ?? null;
    await alertOwner(clinic, "blocked", funds ? funds.addedInr - funds.spentInr : 0);
  }
}
