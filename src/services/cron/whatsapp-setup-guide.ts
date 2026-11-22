import { planLimitsFor } from "../../domain.ts";
import { collection, mongoOptions } from "../../db/database.ts";
import { getClinicTimeParts } from "../../lib/dates.ts";
import { ownLineConfigured, ownLineLive } from "../../lib/whatsapp-line.ts";
import { listClinics } from "../../repositories/clinic.repository.ts";
import { listClinicStaff } from "../../repositories/staff.repository.ts";

/** Sent at or after this time on the first day it can go each month (India time). */
export const SETUP_GUIDE_SEND_MINUTES = 11 * 60;

type MarkDoc = { _id: string; at: string };

/** True only for the one caller (server, tick) that claims this mark first. */
async function claim(id: string) {
  try {
    await collection<MarkDoc>("system_marks").insertOne({ _id: id, at: new Date().toISOString() }, mongoOptions());
    return true;
  } catch {
    return false;
  }
}

async function marked(id: string) {
  return Boolean(await collection<MarkDoc>("system_marks").findOne({ _id: id }, mongoOptions()));
}

/**
 * Once a month, from 11 am India time, emails the owner of every clinic or lab that can use its own
 * WhatsApp number (Pro, Enterprise, and the Pro trial) but has not gone live on it: the setup guide
 * as a PDF, and Sandeep's number for help. Runs from the server's own scheduler, not a separate
 * cron job: each tick checks the time, and marks in the database make sure every owner gets it
 * once a month however many servers run or restart. Returns how many emails went out.
 */
export async function sendMonthlyWhatsAppSetupGuide(now = new Date(), send?: (input: Parameters<typeof import("../email/mail.service.ts").sendWhatsAppSetupGuideEmail>[0]) => Promise<boolean>) {
  const india = getClinicTimeParts("Asia/Kolkata", now);
  if (india.minutes < SETUP_GUIDE_SEND_MINUTES) return 0;
  const month = india.date.slice(0, 7);
  // Every owner done this month: nothing to look at until next month.
  if (await marked(`whatsapp-setup-guide:${month}:done`)) return 0;

  const mail = send ?? (await import("../email/mail.service.ts")).sendWhatsAppSetupGuideEmail;
  const appBase = (process.env.CLINIC_APP_URL || "http://localhost:3002").replace(/\/$/, "");
  let sent = 0;
  for (const clinic of await listClinics()) {
    if (clinic.deletedAt || clinic.status !== "active") continue;
    // Branches share the owner's number setup; the main clinic speaks for them.
    if (clinic.orgId && clinic.orgId !== clinic.id && !clinic.orgPrimary) continue;
    if (!planLimitsFor(clinic).allowOwnWhatsAppNumber) continue;
    if (clinic.subscriptionStatus !== "active" && clinic.subscriptionStatus !== "trialing") continue;
    if (ownLineLive(clinic)) continue;
    const owners = (await listClinicStaff(clinic.id)).filter((person) => person.role === "owner");
    for (const owner of owners) {
      // One email per owner per month, even for an owner of several clinics.
      if (!(await claim(`whatsapp-setup-guide:${month}:${owner.email.toLowerCase()}`))) continue;
      const ok = await mail({
        to: owner.email,
        clinicId: clinic.id,
        ownerName: owner.name,
        clinicName: clinic.name,
        settingsUrl: `${appBase}/app/settings#whatsapp`,
        started: ownLineConfigured(clinic),
      }).catch(() => false);
      if (ok) sent += 1;
    }
  }
  await claim(`whatsapp-setup-guide:${month}:done`);
  return sent;
}
