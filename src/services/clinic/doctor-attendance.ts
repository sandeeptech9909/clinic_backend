import { effectiveCareTools } from "../../lib/care-tools.ts";
import { getClinicToday } from "../../lib/dates.ts";
import { findAttendance, saveAttendance } from "../../repositories/care.repository.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { listClinicStaff } from "../../repositories/staff.repository.ts";

/**
 * Going on duty is the doctor arriving: today's attendance gets its "in" time, once, when the clinic
 * keeps attendance. A later on/off in the day (a break) leaves the attendance as it is.
 */
export async function markDoctorInOnDuty(clinicId: string, staffId: string | null | undefined, now = new Date()) {
  if (!staffId) return false;
  const clinic = await findClinicById(clinicId);
  if (!clinic || !effectiveCareTools(clinic).includes("attendance")) return false;
  const today = getClinicToday(clinic.timezone || "Asia/Kolkata");
  const existing = await findAttendance(clinicId, staffId, today);
  // Already in, or the owner marked the day (leave, absent): leave it.
  if (existing?.inAt || (existing && existing.mark !== "present")) return false;
  const person = (await listClinicStaff(clinicId)).find((row) => row.id === staffId);
  if (!person) return false;
  await saveAttendance({
    clinicId,
    staffId,
    staffName: person.name,
    role: person.role,
    date: today,
    inAt: now.toISOString(),
    outAt: null,
    mark: "present",
    note: existing?.note ?? null,
  });
  return true;
}
