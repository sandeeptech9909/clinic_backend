import { canRunDesk } from "../../domain.ts";
import { AppError } from "../../lib/errors.ts";
import { clinicOf } from "../../lib/access.ts";
import type { StaffRecord } from "../../domain.ts";
import { collection, mongoOptions } from "../../db/database.ts";
import { findAppointment, updateReferredBy } from "../../repositories/appointment.repository.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";

export function cleanExternalReferral(input: { name: string; phone?: string | null }) {
  const name = input.name.trim().replace(/\s+/g, " ").slice(0, 80);
  if (!name) return null;
  if (name.length < 2) throw new AppError(400, "Write the doctor's name.");
  const digits = (input.phone ?? "").replace(/\D/g, "").slice(-10);
  if (digits && !/^[6-9]\d{9}$/.test(digits)) {
    throw new AppError(400, "Enter the doctor's 10-digit mobile number, or leave it empty.");
  }
  return { name, phone: digits ? `+91${digits}` : null };
}

export function createReferralService() {
  return {
    async setReferral(staff: StaffRecord, appointmentId: string, input: { name: string; phone?: string | null }) {
      if (!canRunDesk(staff)) throw new AppError(403, "Reception or the owner can set the referring doctor.");
      const clinic = await findClinicById(clinicOf(staff));
      if (clinic?.kind === "lab") {
        throw new AppError(400, "Lab referrals are managed on the lab visit, not the OPD referral ledger.");
      }
      const appointment = await findAppointment(clinicOf(staff), appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      const referredBy = input.name.trim() ? cleanExternalReferral(input) : null;
      await updateReferredBy(appointmentId, referredBy);
      return { ok: true as const, referredBy };
    },

    /** Month ledger: who sent patients and the fees they brought. */
    async referrals(staff: StaffRecord, month: string) {
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (clinic.kind === "lab") {
        throw new AppError(400, "Use the lab referrals screen for referring doctors.");
      }
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new AppError(400, "Choose a month");
      const rows = await collection<{
        visitDate: string;
        paymentStatus?: string;
        consultationFee?: number | null;
        referredBy?: { name: string; phone: string | null } | null;
      }>("appointments")
        .find(
          {
            clinicId: clinic.id,
            deletedAt: null,
            status: { $ne: "cancelled" },
            visitDate: { $gte: `${month}-01`, $lte: `${month}-31` },
            "referredBy.name": { $exists: true, $ne: null },
          } as never,
          mongoOptions(),
        )
        .project<{
          visitDate: string;
          paymentStatus?: string;
          consultationFee?: number | null;
          referredBy?: { name: string; phone: string | null } | null;
        }>({ visitDate: 1, paymentStatus: 1, consultationFee: 1, referredBy: 1 })
        .toArray();
      const byDoctor = new Map<
        string,
        { name: string; phone: string | null; patients: number; business: number; paid: number; lastVisit: string }
      >();
      for (const row of rows) {
        const ref = row.referredBy;
        if (!ref?.name) continue;
        const key = ref.name.toLowerCase().replace(/^dr\.?\s*/, "").replace(/\s+/g, " ").trim();
        const fee = row.consultationFee ?? 0;
        const entry = byDoctor.get(key) ?? {
          name: ref.name,
          phone: ref.phone,
          patients: 0,
          business: 0,
          paid: 0,
          lastVisit: row.visitDate,
        };
        entry.patients += 1;
        entry.business += fee;
        if (row.paymentStatus === "paid") entry.paid += fee;
        if (!entry.phone && ref.phone) entry.phone = ref.phone;
        if (row.visitDate > entry.lastVisit) entry.lastVisit = row.visitDate;
        byDoctor.set(key, entry);
      }
      const doctors = [...byDoctor.values()].sort((a, b) => b.patients - a.patients || b.business - a.business);
      return {
        month,
        doctors,
        patients: rows.length,
        business: doctors.reduce((sum, row) => sum + row.business, 0),
      };
    },
  };
}
