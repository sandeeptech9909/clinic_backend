import { daysUntilTrialEnd } from "../../lib/subscription.ts";
import { getClinicToday } from "../../lib/dates.ts";
import { listClinics, updateClinic, type ClinicRecord } from "../../repositories/clinic.repository.ts";
import { listDirectory } from "../../repositories/staff.repository.ts";
import { sendTrialEndingEmail } from "../email/mail.service.ts";

const OPS_EMAIL = "info@buildbysandeep.dev";

/** One mail each on the clinic-local day that is 2 days before the trial ends, and the day before. */
export async function sendPlanExpiryNotices(now = new Date()) {
  const clinics = await listClinics();
  const due = clinics.filter((clinic) => !clinic.deletedAt && noticeDay(clinic, now) !== null);
  if (due.length === 0) return;
  const directory = await listDirectory();
  for (const clinic of due) {
    const days = noticeDay(clinic, now);
    if (days === null) continue;
    const owner = directory.find((row) => row.clinicId === clinic.id && row.role === "owner");
    const endsOn = clinic.trialEndsAt ? getClinicToday(clinic.timezone || "Asia/Kolkata", new Date(clinic.trialEndsAt)) : "";
    const adminUrl = `${(process.env.ADMIN_APP_URL || "http://localhost:3003").replace(/\/$/, "")}/clinics/${clinic.id}`;
    const recipients = new Set<string>([OPS_EMAIL]);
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
}

function noticeDay(clinic: ClinicRecord, now: Date): 1 | 2 | null {
  const days = daysUntilTrialEnd(clinic, now);
  if (days !== 1 && days !== 2) return null;
  if (days === 2 && clinic.expiryMail?.d2) return null;
  if (days === 1 && clinic.expiryMail?.d1) return null;
  return days;
}
