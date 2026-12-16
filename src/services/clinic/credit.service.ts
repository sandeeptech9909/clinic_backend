import { readTogether } from "../../db/database.ts";
import { type CreditPackId, type StaffRecord } from "../../domain.ts";
import { metaFundsView } from "./meta-funds.service.ts";
import { ownLineLive } from "../../lib/whatsapp-line.ts";
import {
  creditPack,
  currentPricing,
  manualCreditRateInr,
  monthlyMessages,
  templateCreditCost,
} from "../pricing/pricing.service.ts";
import { clinicOf } from "../../lib/access.ts";
import { getClinicToday } from "../../lib/dates.ts";
import { AppError } from "../../lib/errors.ts";
import { findClinicById, type ClinicRecord } from "../../repositories/clinic.repository.ts";
import {
  addCredits,
  chargeCredit,
  claimCreditAlert,
  countSentByTemplate,
  creditsForMonth,
  listCreditLedger,
  readCredits,
  recordBlocked,
} from "../../repositories/credit.repository.ts";
import { countQueuedTemplates } from "../../repositories/message.repository.ts";
import { listClinicStaff } from "../../repositories/staff.repository.ts";
import { requireSuperadmin } from "../admin/admin-clinic.service.ts";

/** Below this share of the monthly allowance, with no bought credits, the owner hears once. */
const LOW_SHARE = 0.2;

type CreditClinic = Pick<ClinicRecord, "id" | "plan" | "timezone"> & {
  kind?: ClinicRecord["kind"];
  seatOverrides?: ClinicRecord["seatOverrides"];
  whatsappChannelType?: ClinicRecord["whatsappChannelType"];
  whatsappPhoneNumberId?: ClinicRecord["whatsappPhoneNumberId"];
  whatsappOwnLineLiveAt?: ClinicRecord["whatsappOwnLineLiveAt"];
};

/**
 * A clinic sending from its own WhatsApp number (live: Meta approved its templates): Meta bills the clinic's own business account,
 * so ClinicTurn credits are neither needed nor charged.
 */
export function sendsFromOwnNumber(clinic: CreditClinic) {
  return ownLineLive(clinic);
}

function monthOf(clinic: CreditClinic) {
  return getClinicToday(clinic.timezone || "Asia/Kolkata").slice(0, 7);
}

async function balance(clinic: CreditClinic) {
  const month = monthOf(clinic);
  // A clinic's own monthly allowance (agreed in Admin) wins over its plan's.
  const allowance = clinic.seatOverrides?.messages ?? (await monthlyMessages(clinic.plan || "starter", clinic.kind));
  const state = creditsForMonth(await readCredits(clinic.id), month);
  const planLeft = Math.max(0, allowance - state.used);
  return { month, allowance, state, planLeft, available: planLeft + state.extra };
}

/** Whether one more automatic message may go out. A blocked message is counted for the clinic. */
export async function creditGate(clinic: CreditClinic, template: string): Promise<boolean> {
  if (sendsFromOwnNumber(clinic)) return true;
  // Credits are charged only when Meta accepts a message, so messages still in the queue have
  // not been charged yet. Count them as spent, or a burst of bookings with one credit left
  // would all pass this gate and overspend.
  const [{ month, available }, pending] = await readTogether(
    () => balance(clinic),
    () => countQueuedTemplates(clinic.id),
  );
  if (available - pending >= (await templateCreditCost(template))) return true;
  await recordBlocked(clinic.id, month);
  await alertOwner(clinic, true, 0);
  return false;
}

/** Charges one credit for a message Meta accepted, and warns the owner when credits run low. */
export async function chargeSentMessage(clinic: CreditClinic, template: string) {
  const { month, allowance } = await balance(clinic);
  await chargeCredit(clinic.id, month, allowance, await templateCreditCost(template));
  const after = await balance(clinic);
  if (after.available === 0) await alertOwner(clinic, true, 0);
  else if (after.state.extra === 0 && after.planLeft <= Math.floor(allowance * LOW_SHARE)) {
    await alertOwner(clinic, false, after.available);
  }
}

async function alertOwner(clinic: CreditClinic, empty: boolean, left: number) {
  const month = monthOf(clinic);
  if (!(await claimCreditAlert(clinic.id, empty ? "warnedEmpty" : "warnedLow", month))) return;
  try {
    const full = await findClinicById(clinic.id);
    if (!full) return;
    const { pushClinicInbox } = await import("../inbox.notify.ts");
    await pushClinicInbox({
      clinicId: clinic.id,
      type: "plan",
      title: empty ? "WhatsApp credits used up" : "WhatsApp credits running low",
      body: empty
        ? "Automatic patient messages are paused. Add credits in Settings."
        : `${left} credits left this month.`,
      href: "/app/settings#whatsapp-credits",
    });
    const owners = (await listClinicStaff(clinic.id)).filter((staff) => staff.role === "owner");
    const { sendCreditAlertEmail } = await import("../email/mail.service.ts");
    const appBase = (process.env.CLINIC_APP_URL || "http://localhost:3002").replace(/\/$/, "");
    for (const owner of owners) {
      await sendCreditAlertEmail({
        to: owner.email,
        clinicId: clinic.id,
        clinicName: full.name,
        empty,
        left,
        settingsUrl: `${appBase}/app/settings#whatsapp-credits`,
      });
    }
  } catch (error) {
    console.error(`credit alert failed: ${error instanceof Error ? error.message : "unknown"}`);
  }
}

/** What the clinic Settings and the admin console show. */
export async function creditSummary(clinic: CreditClinic) {
  const { month, allowance, state, planLeft, available } = await balance(clinic);
  const monthStart = new Date(`${month}-01T00:00:00+05:30`).toISOString();
  return {
    month,
    /** Own WhatsApp number: Meta bills the clinic, these credits do not apply. */
    ownNumber: sendsFromOwnNumber(clinic),
    metaFunds: metaFundsView((await findClinicById(clinic.id))?.metaFunds ?? null),
    metaAlerts: (await currentPricing()).metaAlerts!,
    allowance,
    used: state.used,
    planLeft,
    extra: state.extra,
    extraUsed: state.extraUsed,
    available,
    blocked: state.blocked,
    usage: await countSentByTemplate(clinic.id, monthStart),
    ledger: await listCreditLedger(clinic.id),
    packs: (await currentPricing()).packs,
    marketingCredits: (await currentPricing()).marketingCredits,
    manualRateInr: await manualCreditRateInr(),
  };
}

export function createCreditService(payments: {
  creditPaymentLink(clinic: ClinicRecord, packId: CreditPackId, customer: { name: string; email: string }): Promise<string>;
  manualCreditPaymentLink(
    clinic: ClinicRecord,
    credits: number,
    customer: { name: string; email: string },
  ): Promise<string>;
  onlinePaymentAvailable(clinic: ClinicRecord): boolean;
}) {
  async function ownClinic(staff: StaffRecord) {
    const clinic = await findClinicById(clinicOf(staff));
    if (!clinic) throw new AppError(404, "Clinic not found");
    return clinic;
  }

  return {
    async forClinic(staff: StaffRecord) {
      if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can see WhatsApp credits");
      const clinic = await ownClinic(staff);
      return { ...(await creditSummary(clinic)), onlinePaymentAvailable: payments.onlinePaymentAvailable(clinic) };
    },

    async buy(staff: StaffRecord, input: { packId?: CreditPackId; credits?: number }) {
      if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can buy credits");
      const clinic = await ownClinic(staff);
      const customer = { name: staff.name, email: staff.email };
      if (input.packId && input.credits == null) {
        await creditPack(input.packId);
        return { url: await payments.creditPaymentLink(clinic, input.packId, customer) };
      }
      if (input.credits != null && !input.packId) {
        return { url: await payments.manualCreditPaymentLink(clinic, input.credits, customer) };
      }
      throw new AppError(400, "Choose a credit pack or enter a custom credit amount");
    },

    async forAdmin(staff: StaffRecord, clinicId: string) {
      requireSuperadmin(staff);
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      return { ...(await creditSummary(clinic)), onlinePaymentAvailable: payments.onlinePaymentAvailable(clinic) };
    },

    /** Superadmin top-up or correction. Positive adds credits; negative takes back unused ones. */
    async grant(staff: StaffRecord, clinicId: string, input: { credits: number; note?: string | null }) {
      requireSuperadmin(staff);
      const clinic = await findClinicById(clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (!Number.isInteger(input.credits) || input.credits === 0) throw new AppError(400, "Enter a whole number of credits");
      const ok = await addCredits({
        clinicId,
        credits: input.credits,
        kind: input.credits > 0 ? "grant" : "adjust",
        note: input.note?.trim() || null,
        by: staff.email,
      });
      if (!ok) throw new AppError(400, "The clinic does not have that many bought credits to remove");
      return { ...(await creditSummary(clinic)), onlinePaymentAvailable: payments.onlinePaymentAvailable(clinic) };
    },
  };
}
