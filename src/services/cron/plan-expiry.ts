import { PLAN_LIMITS } from "../../domain.ts";
import { daysUntilPlanEnd, daysUntilTrialEnd } from "../../lib/subscription.ts";
import { formatClinicDate, getClinicToday } from "../../lib/dates.ts";
import { listClinics, updateClinic, type ClinicRecord } from "../../repositories/clinic.repository.ts";
import { listDirectory } from "../../repositories/staff.repository.ts";
import { createPaymentLink, onlinePaymentAvailable } from "../clinic/payment.service.ts";
import { sendPlanEndingEmail, sendTrialEndingEmail } from "../email/mail.service.ts";

import { opsEmail } from "../../lib/ops-email.ts";

/** One mail each on the clinic-local day that is 2 days before the trial ends, and the day before. */
export async function sendPlanExpiryNotices(now = new Date()) {
  const clinics = await listClinics();
  await sendPaidPeriodNotices(clinics, now);
  const due = clinics.filter((clinic) => !clinic.deletedAt && noticeDay(clinic, now) !== null);
  if (due.length === 0) return;
  const directory = await listDirectory();
  for (const clinic of due) {
    const days = noticeDay(clinic, now);
    if (days === null) continue;
    try {
      await sendNotices(clinic, days, directory, now);
    } catch {
      console.error(`plan expiry notice failed for clinic ${clinic.id}`);
    }
  }
}

async function sendNotices(
  clinic: ClinicRecord,
  days: 1 | 2,
  directory: Awaited<ReturnType<typeof listDirectory>>,
  now: Date,
) {
  const owner = directory.find((row) => row.clinicId === clinic.id && row.role === "owner");
  const endsOn = clinic.trialEndsAt ? getClinicToday(clinic.timezone || "Asia/Kolkata", new Date(clinic.trialEndsAt)) : "";
  const adminUrl = `${(process.env.ADMIN_APP_URL || "http://localhost:3003").replace(/\/$/, "")}/clinics/${clinic.id}`;
  const recipients = new Set<string>([opsEmail()]);
  for (const admin of directory) {
    if (admin.role === "superadmin" && admin.email) recipients.add(admin.email.trim().toLowerCase());
  }
  await Promise.all(
    [...recipients].map((to) =>
      sendTrialEndingEmail({
        to,
        audience: "admin",
        clinicName: clinic.name,
        ownerName: owner?.name || "Clinic owner",
        ownerEmail: owner?.email || "",
        phone: clinic.phone || "",
        days,
        endsOn,
        adminUrl,
      }),
    ),
  );
  if (owner?.email) {
    await sendTrialEndingEmail({
      to: owner.email,
      audience: "owner",
      clinicName: clinic.name,
      ownerName: owner.name,
      ownerEmail: owner.email,
      phone: clinic.phone || "",
      days,
      endsOn,
      adminUrl,
    });
  }
  const previous = clinic.expiryMail;
  await updateClinic(clinic.id, {
    expiryMail: {
      d2: days === 2 ? now.toISOString() : previous?.d2 ?? null,
      d1: days === 1 ? now.toISOString() : previous?.d1 ?? null,
    },
  });
}

function noticeDay(clinic: ClinicRecord, now: Date): 1 | 2 | null {
  const days = daysUntilTrialEnd(clinic, now);
  if (days !== 1 && days !== 2) return null;
  if (days === 2 && clinic.expiryMail?.d2) return null;
  if (days === 1 && clinic.expiryMail?.d1) return null;
  return days;
}

/** Days before a paid period ends, plus one reminder the day after it lapsed. */
const PAID_NOTICE_DAYS = [7, 2, 1, 0, -1];

async function sendPaidPeriodNotices(clinics: ClinicRecord[], now: Date) {
  const due = clinics.filter((clinic) => !clinic.deletedAt && paidNoticeDay(clinic, now) !== null);
  if (due.length === 0) return;
  const directory = await listDirectory();
  for (const clinic of due) {
    const days = paidNoticeDay(clinic, now);
    const periodEnd = clinic.planExpiresAt;
    const owner = directory.find((row) => row.clinicId === clinic.id && row.role === "owner");
    if (days === null || !periodEnd || !owner?.email) continue;
    try {
      let payUrl: string | null = null;
      if (onlinePaymentAvailable(clinic)) {
        // A failed link must not cost the owner the reminder itself.
        payUrl = await createPaymentLink(clinic, clinic.plan, 1, { name: owner.name, email: owner.email }).catch(() => null);
      }
      await sendPlanEndingEmail({
        to: owner.email,
        name: owner.name,
        clinicName: clinic.name,
        planLabel: PLAN_LIMITS[clinic.plan].label,
        days,
        endsOn: formatClinicDate(getClinicToday(clinic.timezone, new Date(periodEnd)), clinic.dateFormat, { monthStyle: "short" }),
        payUrl,
      });
      const sent = clinic.planExpiryMail?.periodEnd === periodEnd ? clinic.planExpiryMail.sentDays : [];
      await updateClinic(clinic.id, { planExpiryMail: { periodEnd, sentDays: [...sent, days] } });
    } catch {
      console.error(`paid plan notice failed for clinic ${clinic.id}`);
    }
  }
}

function paidNoticeDay(clinic: ClinicRecord, now: Date): number | null {
  if (clinic.subscriptionStatus !== "active" || clinic.status !== "active") return null;
  const days = daysUntilPlanEnd(clinic, now);
  if (days === null || !PAID_NOTICE_DAYS.includes(days)) return null;
  const sent = clinic.planExpiryMail?.periodEnd === clinic.planExpiresAt ? clinic.planExpiryMail?.sentDays : undefined;
  return sent?.includes(days) ? null : days;
}
