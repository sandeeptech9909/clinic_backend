import { collection, mongoOptions } from "../../db/database.ts";
import { signupStage } from "../../lib/signup-stage.ts";
import { listClinics } from "../../repositories/clinic.repository.ts";
import { listDoctors } from "../../repositories/doctor.repository.ts";
import { listClinicStaff } from "../../repositories/staff.repository.ts";
import type { sendSetupReminderEmail } from "../email/mail.service.ts";

const HOUR_MS = 60 * 60 * 1000;

/** The two reminders: 1 hour and 24 hours after signup, each sent once and only within its window. */
export const SETUP_REMINDERS = [
  { round: "first" as const, after: 1 * HOUR_MS, until: 24 * HOUR_MS },
  { round: "second" as const, after: 24 * HOUR_MS, until: 72 * HOUR_MS },
];

/** True only for the one caller (server, tick) that claims this mark first. */
async function claim(id: string) {
  try {
    await collection<{ _id: string; at: string }>("system_marks").insertOne({ _id: id, at: new Date().toISOString() }, mongoOptions());
    return true;
  } catch {
    return false;
  }
}

/**
 * Owners who verified their email but stopped before the clinic could take bookings (no plan yet,
 * or no address, hours or first doctor) get a short email of what is left: 1 hour after signup and
 * again at 24 hours. Owners who never verified are skipped: their email may be wrong, and the
 * signup is removed after 7 days. Runs from the server's own scheduler; database marks keep each
 * reminder to one email however many servers run. Returns how many emails went out.
 */
export async function sendSetupReminders(now = new Date(), send?: typeof sendSetupReminderEmail) {
  const mail = send ?? (await import("../email/mail.service.ts")).sendSetupReminderEmail;
  const loginUrl = `${(process.env.CLINIC_APP_URL || "http://localhost:3002").replace(/\/$/, "")}/login`;
  let sent = 0;
  for (const clinic of await listClinics()) {
    if (clinic.deletedAt || !clinic.createdAt || (clinic.status && clinic.status !== "active")) continue;
    // A dental lab is set up by ClinicTurn admin; it has no doctors or hours to finish.
    if (clinic.kind === "dental_lab") continue;
    const age = now.getTime() - new Date(clinic.createdAt).getTime();
    const due = SETUP_REMINDERS.find((row) => age >= row.after && age < row.until);
    if (!due) continue;
    const owners = (await listClinicStaff(clinic.id)).filter((person) => person.role === "owner");
    const owner = owners[0];
    if (!owner) continue;
    const { stage, gaps } = signupStage({
      needsPlanChoice: clinic.needsPlanChoice,
      ownerPasswordSet: owner.passwordSet,
      addressDone: Boolean(clinic.addressLine && clinic.city && clinic.state && clinic.pincode),
      hoursDone: clinic.clinicHoursConfigured || (clinic.clinicWeeklyHours ?? []).length > 0,
      doctorCount: (await listDoctors(clinic.id)).length,
    });
    // Only owners who proved their email and then stopped.
    if (stage !== "no_plan" && stage !== "setup") continue;
    if (!(await claim(`setup-reminder:${clinic.id}:${due.round}`))) continue;
    const ok = await mail({
      to: owner.email,
      clinicId: clinic.id,
      ownerName: owner.name,
      clinicName: clinic.name,
      kind: clinic.kind === "lab" ? "lab" : "clinic",
      gaps: gaps.filter((gap): gap is "plan" | "address" | "hours" | "doctor" => gap !== "verify"),
      loginUrl,
      round: due.round,
    }).catch(() => false);
    if (ok) sent += 1;
  }
  return sent;
}
