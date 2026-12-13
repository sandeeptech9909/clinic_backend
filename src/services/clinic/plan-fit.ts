import type { ClinicPlan } from "../../domain.ts";
import { AppError } from "../../lib/errors.ts";
import { listDoctors } from "../../repositories/doctor.repository.ts";
import { listClinicStaff } from "../../repositories/staff.repository.ts";

/**
 * Solo is one doctor who is also the owner, with no reception: a lab cannot take it, and a clinic
 * moving down to it first keeps one doctor and removes its reception logins, so nothing breaks
 * after the switch. Moving up from Solo is always allowed.
 */
export async function assertPlanFitsClinic(clinic: { id: string; kind?: string | null }, plan: ClinicPlan) {
  if (plan !== "solo") return;
  if (clinic.kind === "lab" || clinic.kind === "dental_lab") throw new AppError(400, "Solo is for a doctor working alone. Labs choose Starter, Pro or Enterprise.");
  const doctors = (await listDoctors(clinic.id)).filter((doctor) => doctor.isActive);
  if (doctors.length > 1) throw new AppError(400, `Solo has one doctor. Keep one doctor (you have ${doctors.length}) before moving to Solo.`);
  const desk = (await listClinicStaff(clinic.id)).filter((member) => member.role !== "owner");
  if (desk.length > 0) throw new AppError(400, "Solo has one login: yours. Remove the other logins in Team before moving to Solo.");
}
