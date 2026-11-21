import { PLAN_LIMITS, type ClinicPlan, planLimitsFor } from "../domain.ts";
import { findClinicById, updateClinic } from "../repositories/clinic.repository.ts";
import {
  clearDoctorWhatsappPhones,
  enforceDoctorActiveSeats,
  listDoctors,
} from "../repositories/doctor.repository.ts";

export type PlanComplianceResult = {
  plan: ClinicPlan;
  whatsappChannelType: "shared" | "dedicated";
  clearedDedicatedWhatsApp: boolean;
  clearedGoogleReview: boolean;
  clearedDoctorLines: number;
  activeDoctors: number;
  maxDoctors: number;
  seatsExceeded: boolean;
};

/**
 * Force clinic + doctor settings to match the current plan.
 * Used on admin plan change and after owner seat selection.
 */
export async function applyPlanCompliance(clinicId: string): Promise<PlanComplianceResult> {
  const clinic = await findClinicById(clinicId);
  if (!clinic) {
    return {
      plan: "starter",
      whatsappChannelType: "shared",
      clearedDedicatedWhatsApp: false,
      clearedGoogleReview: false,
      clearedDoctorLines: 0,
      activeDoctors: 0,
      maxDoctors: 1,
      seatsExceeded: false,
    };
  }

  const plan = (clinic.plan || "starter") as ClinicPlan;
  const limits = planLimitsFor(clinic);
  // A lab's collection counters are not doctor seats: they never count and are never switched off.
  let doctors = (await listDoctors(clinicId)).filter((d) => !d.labCounter);
  let activeDoctors = doctors.filter((d) => d.isActive).length;

  let clearedDedicatedWhatsApp = false;
  let clearedGoogleReview = false;
  let clearedDoctorLines = 0;
  let channel: "shared" | "dedicated" = clinic.whatsappChannelType === "dedicated" ? "dedicated" : "shared";

  const clinicPatch: Parameters<typeof updateClinic>[1] = {};

  if (!limits.allowDedicatedWhatsApp) {
    if (channel !== "shared") {
      channel = "shared";
      clearedDedicatedWhatsApp = true;
    }
    clinicPatch.whatsappChannelType = "shared";
    if (clinic.whatsappPhoneNumberId || clinic.whatsappBusinessAccountId || clinic.whatsappDisplayPhone) {
      clinicPatch.whatsappPhoneNumberId = null;
      clinicPatch.whatsappBusinessAccountId = null;
      clinicPatch.whatsappDisplayPhone = null;
      clearedDedicatedWhatsApp = true;
    }
    clearedDoctorLines = await clearDoctorWhatsappPhones(clinicId);
  }

  if (!limits.allowGoogleReview && clinic.googleReviewUrl) {
    clinicPatch.googleReviewUrl = null;
    clearedGoogleReview = true;
  }

  if (!limits.allowDeskUpi && clinic.deskUpiVpa) {
    clinicPatch.deskUpiVpa = null;
  }
  if (!limits.allowDeskUpi) {
    if (clinic.webBookingHoldEnabled) clinicPatch.webBookingHoldEnabled = false;
    if (clinic.razorpayKeyId || clinic.razorpayKeySecret || clinic.razorpayWebhookSecret) {
      clinicPatch.razorpayKeyId = null;
      clinicPatch.razorpayKeySecret = null;
      clinicPatch.razorpayWebhookSecret = null;
    }
  }

  // Downgrade: keep the first N active seats (by name), deactivate the rest so booking limits apply.
  // Seats are shared by all branches, so what the other branches use is not free here.
  const { orgSeatUse } = await import("./seat-use.ts");
  const use = await orgSeatUse(clinic);
  // A branch always keeps at least one doctor, so it can still see its patients.
  const seatsHere = Math.max(1, limits.maxDoctors - (use.doctors - (use.byClinic.get(clinicId)?.doctors ?? activeDoctors)));
  if (activeDoctors > seatsHere) {
    const keepActiveIds = doctors
      .filter((d) => d.isActive)
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, seatsHere)
      .map((d) => d.id);
    const counters = (await listDoctors(clinicId)).filter((d) => d.labCounter && d.isActive).map((d) => d.id);
    await enforceDoctorActiveSeats(clinicId, [...keepActiveIds, ...counters]);
    doctors = (await listDoctors(clinicId)).filter((d) => !d.labCounter);
    activeDoctors = doctors.filter((d) => d.isActive).length;
  }

  if (Object.keys(clinicPatch).length > 0) {
    await updateClinic(clinicId, clinicPatch);
  }

  // Same-owner branches: always pull plan FROM primary onto siblings, then freeze extras over maxBranches.
  try {
    const { syncOrgPlanFromPrimary, enforceOrgBranchCap } = await import("./org-branches.ts");
    await syncOrgPlanFromPrimary(clinicId);
    await enforceOrgBranchCap(clinicId);
  } catch {
    // Branch sync must not undo doctor/WhatsApp compliance already applied.
  }

  return {
    plan,
    whatsappChannelType: channel,
    clearedDedicatedWhatsApp,
    clearedGoogleReview,
    clearedDoctorLines,
    activeDoctors,
    maxDoctors: seatsHere,
    seatsExceeded: activeDoctors > seatsHere,
  };
}
