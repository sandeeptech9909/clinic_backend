import { recordConsent, recordPatientView } from "../patient-privacy.service.ts";
import { type StaffRecord } from "../../../domain.ts";
import { clinicOf } from "../../../lib/access.ts";
import { AppError } from "../../../lib/errors.ts";
import { addMonths, ageFromBirthDate, getClinicToday } from "../../../lib/dates.ts";
import { assertRateLimit } from "../../../lib/rate-limit.ts";
import { maskPhone, toE164 } from "../../../lib/phone.ts";
import { listPatientVisits, visitSummaryFor } from "../../../repositories/appointment.repository.ts";
import { writeAudit } from "../../../repositories/audit.repository.ts";
import { findClinicById } from "../../../repositories/clinic.repository.ts";
import { findPatient, findLikelyPatientOnPhone, insertPatientOrFindExisting, findPatientByPhoneAndName, findPatientsByPhone, searchPatients, setPatientRecall, softDeletePatient, updatePatientDetails, pagePatients, type PatientGenderFilter, type PatientSort } from "../../../repositories/patient.repository.ts";
import { assertClinicStaff, assertDesk, type QueueContext } from "./shared.ts";

/** The patient list and records: search, lookup by phone, details, create, reveal, remove and recall. */
export function createPatientOps(ctx: QueueContext) {
  void ctx;
  return {
    /** A page of patients, searched, filtered, and sorted in the database. */
    async patientsPage(
      staff: StaffRecord,
      input: { q: string; gender: PatientGenderFilter; sort: PatientSort; page: number; pageSize: number },
    ) {
      assertClinicStaff(staff);
      const result = await pagePatients(clinicOf(staff), { query: input.q, gender: input.gender, sort: input.sort, page: input.page, pageSize: input.pageSize });
      const clinic = await findClinicById(clinicOf(staff));
      const summary = await visitSummaryFor(clinicOf(staff), result.rows.map((patient) => patient.id), getClinicToday(clinic?.timezone || "Asia/Kolkata"));
      return {
        items: result.rows.map((patient) => ({
          id: patient.id,
          name: patient.name,
          firstName: patient.firstName ?? null,
          lastName: patient.lastName ?? null,
          gender: patient.gender ?? null,
          age: patient.age,
          phoneMasked: maskPhone(patient.phoneE164),
          visits: summary.get(patient.id)?.visits ?? 0,
          lastVisit: summary.get(patient.id)?.lastVisit ?? null,
          nextVisit: summary.get(patient.id)?.nextVisit ?? null,
        })),
        total: result.total,
        page: input.page,
        pageSize: input.pageSize,
        counts: result.counts,
      };
    },


    async patients(staff: StaffRecord, query: string) {
      assertClinicStaff(staff);
      return (await searchPatients(clinicOf(staff), query)).map((patient) => ({
        id: patient.id,
        name: patient.name,
        firstName: patient.firstName ?? null,
        lastName: patient.lastName ?? null,
        gender: patient.gender ?? null,
        age: patient.age,
        phoneMasked: maskPhone(patient.phoneE164),
      }));
    },


    async patientsByPhone(staff: StaffRecord, rawPhone: string) {
      assertClinicStaff(staff);
      const clinic = await findClinicById(clinicOf(staff));
      const phone = toE164(rawPhone, clinic?.country || "IN");
      const patients = [...(await findPatientsByPhone(clinicOf(staff), phone))].sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
      );
      const rows = [];
      for (const patient of patients) {
        const visits = await listPatientVisits(clinicOf(staff), patient.id, patient.phoneE164);
        const ownVisits = visits.filter((visit) => visit.patientId === patient.id);
        rows.push({
          id: patient.id,
          name: patient.name,
          firstName: patient.firstName ?? null,
          lastName: patient.lastName ?? null,
          gender: patient.gender ?? null,
          age: patient.age,
          phoneMasked: maskPhone(patient.phoneE164),
          address: patient.address ?? null,
          guardianName: patient.guardianName,
          birthDate: patient.birthDate,
          visitCount: ownVisits.length,
          lastVisit: ownVisits[0]
            ? {
                visitDate: ownVisits[0].visitDate,
                tokenNo: ownVisits[0].tokenNo,
                status: ownVisits[0].status,
                doctorName: ownVisits[0].doctorName,
                source: ownVisits[0].source,
                timeSlot: ownVisits[0].timeSlot,
                consultationFee: ownVisits[0].consultationFee,
                paymentStatus: ownVisits[0].paymentStatus,
                paymentMode: ownVisits[0].paymentMode,
                patientId: ownVisits[0].patientId,
                patientName: ownVisits[0].patientName,
                rescheduledFromDate: ownVisits[0].rescheduledFromDate,
                rescheduledFromToken: ownVisits[0].rescheduledFromToken,
                rescheduledToDate: ownVisits[0].rescheduledToDate,
                rescheduledToToken: ownVisits[0].rescheduledToToken,
              }
            : null,
        });
      }
      return { matched: rows.length > 0, count: rows.length, patients: rows };
    },


    async patientDetail(staff: StaffRecord, patientId: string) {
      assertClinicStaff(staff);
      const clinic = await findClinicById(clinicOf(staff));
      const patient = await findPatient(clinicOf(staff), patientId);
      if (!patient) throw new AppError(404, "Patient not found");
      await recordPatientView(staff, patient.id);
      const visits = await listPatientVisits(clinicOf(staff), patient.id, patient.phoneE164);
      const includeBooked = clinic?.kind === "lab";
      const openDues = visits
        .filter(
          (row) =>
            row.paymentStatus === "pending" &&
            row.status !== "cancelled" &&
            row.status !== "no_show" &&
            (includeBooked || row.status !== "booked"),
        )
        .map((row) => {
          const fee = row.consultationFee ?? 0;
          const advance = row.advancePaidInr ?? 0;
          const dueInr = Math.max(0, fee - advance);
          return {
            id: row.id,
            visitDate: row.visitDate,
            tokenNo: row.tokenNo,
            doctorName: row.doctorName,
            dueInr,
            status: row.status,
          };
        })
        .filter((row) => row.dueInr > 0);
      return {
        id: patient.id,
        name: patient.name,
        firstName: patient.firstName ?? null,
        lastName: patient.lastName ?? null,
        gender: patient.gender ?? null,
        age: patient.age,
        phoneMasked: maskPhone(patient.phoneE164),
        address: patient.address ?? null,
        guardianName: patient.guardianName,
        birthDate: patient.birthDate,
        recallEveryMonths: patient.recallEveryMonths,
        nextRecallDate: patient.nextRecallDate,
        visits,
        dues: {
          totalDueInr: openDues.reduce((sum, row) => sum + row.dueInr, 0),
          openVisits: openDues.length,
          items: openDues,
        },
      };
    },


    async updateAddress(staff: StaffRecord, patientId: string, address: string | null) {
      assertClinicStaff(staff);
      const clinicId = clinicOf(staff);
      if (!(await findPatient(clinicId, patientId))) throw new AppError(404, "Patient not found");
      await updatePatientDetails(clinicId, patientId, { address });
      await writeAudit({ clinicId, actor: staff.id, action: "update_patient_address", entity: "patient", entityId: patientId });
      return { ok: true as const };
    },

    async createPatient(
      staff: StaffRecord,
      input: {
        firstName?: string;
        lastName?: string;
        name?: string;
        gender?: "male" | "female" | "other" | null;
        phone: string;
        patientId?: string | null;
        forceNewPatient?: boolean;
        age?: number | null;
        address?: string | null;
        guardianName?: string | null;
        birthDate?: string | null;
      },
    ) {
      // A doctor without reception does this for their own queue; doctorForStaff keeps them to it.
      assertClinicStaff(staff);
      const clinic = await findClinicById(clinicOf(staff));
      const phone = toE164(input.phone, clinic?.country || "IN");
      const nameParts = (input.name ?? "").trim().split(/\s+/).filter(Boolean);
      const firstName = input.firstName?.trim() || nameParts[0] || "";
      const lastName = input.lastName?.trim() || nameParts.slice(1).join(" ") || "";
      const fullName = (input.name?.trim() || `${firstName} ${lastName}`.trim()).replace(/\s+/g, " ");
      if (fullName.length < 2) throw new AppError(400, "Patient name must be at least 2 characters");
      const birthDate = input.birthDate || null;
      if (birthDate) {
        const years = ageFromBirthDate(birthDate);
        if (years === null) throw new AppError(400, "Check the date of birth");
        input = { ...input, age: years };
      }
      if (input.age != null && input.age < 18 && !input.guardianName?.trim()) {
        // Selected patient may already have a guardian on file.
        const selected = input.patientId ? await findPatient(clinicOf(staff), input.patientId) : undefined;
        if (!selected?.guardianName) {
          throw new AppError(400, "A parent or guardian name is required");
        }
      }

      // Desk picked a person from phone lookup — prefer that id over fuzzy name matching.
      let existing = input.patientId ? await findPatient(clinicOf(staff), input.patientId) : undefined;
      if (input.patientId) {
        if (!existing) throw new AppError(404, "Patient not found");
        if (existing.phoneE164 !== phone) {
          throw new AppError(400, "That patient is registered on a different phone number");
        }
      } else {
        // Exact spelling always reuses. Fuzzy merge skipped when desk chose "New person".
        existing = await findPatientByPhoneAndName(clinicOf(staff), phone, fullName);
        if (!existing && !input.forceNewPatient) {
          existing = await findLikelyPatientOnPhone(clinicOf(staff), phone, fullName);
        }
      }
      if (existing) {
        const guardian = input.guardianName?.trim() || null;
        const deskPicked = Boolean(input.patientId);
        await updatePatientDetails(clinicOf(staff), existing.id, {
          // Never rename the stored patient; only fill blanks and refresh demographics.
          firstName: existing.firstName?.trim() ? existing.firstName : firstName || null,
          lastName: existing.lastName?.trim() ? existing.lastName : lastName || null,
          // Fuzzy auto-reuse must not overwrite stored age/gender with form defaults (null / "male").
          gender: deskPicked ? (input.gender ?? existing.gender) : (existing.gender ?? input.gender ?? null),
          age: deskPicked
            ? input.age != null
              ? input.age
              : existing.age
            : (existing.age ?? input.age ?? null),
          guardianName: existing.guardianName || guardian,
          ...(deskPicked && input.address !== undefined ? { address: input.address } : {}),
          ...(birthDate && deskPicked ? { birthDate } : {}),
        });
        return { id: existing.id, name: existing.name, ok: true as const, existing: true as const };
      }

      const patientId = crypto.randomUUID();
      const now = new Date().toISOString();
      const inserted = await insertPatientOrFindExisting({
        id: patientId,
        clinicId: clinicOf(staff),
        firstName,
        lastName,
        name: fullName,
        gender: input.gender ?? null,
        phoneE164: phone,
        age: input.age ?? null,
        birthDate,
        consentAt: now,
        consentVersion: "2026-10-19",
        address: input.address,
        guardianName: input.guardianName?.trim() || null,
      });
      if (inserted.created) {
        await recordConsent({
          clinicId: clinicOf(staff),
          patientId: inserted.patient.id,
          phone,
          event: "given",
          channel: "desk",
          version: "2026-10-19",
          actor: staff.id,
        });
      }

      return {
        id: inserted.patient.id,
        name: inserted.patient.name,
        ok: true as const,
        existing: !inserted.created,
      };
    },


    async revealPhone(staff: StaffRecord, patientId: string) {
      // Desk (owner/reception) only — doctors must not unmask the whole clinic directory.
      assertDesk(staff);
      await assertRateLimit(`reveal:${staff.id}`, 60, 60 * 60_000);
      const patient = await findPatient(clinicOf(staff), patientId);
      if (!patient) throw new AppError(404, "Patient not found");
      await writeAudit({
        clinicId: clinicOf(staff),
        actor: staff.id,
        action: "reveal_phone",
        entity: "patient",
        entityId: patient.id,
      });
      return { phone: patient.phoneE164 };
    },


    async removePatient(staff: StaffRecord, patientId: string) {
      if (staff.role !== "owner") throw new AppError(403, "Only the owner can delete a patient");
      const clinicId = clinicOf(staff);
      const patient = await findPatient(clinicId, patientId);
      if (!patient) throw new AppError(404, "Patient not found");
      // Only this patient's open visits — siblings on the same number must not block delete.
      const openVisits = await listPatientVisits(clinicId, patient.id);
      const openCount = openVisits.filter(
        (row) =>
          (row.patientId === patient.id || !row.patientId) &&
          (row.status === "booked" || row.status === "arrived" || row.status === "in_consultation"),
      ).length;
      if (openCount > 0) {
        throw new AppError(
          400,
          `Finish or cancel ${openCount} open visit${openCount === 1 ? "" : "s"} for this patient before deleting.`,
        );
      }
      await softDeletePatient(clinicId, patient.id, new Date().toISOString());
      await writeAudit({
        clinicId,
        actor: staff.id,
        action: "delete_patient",
        entity: "patient",
        entityId: patient.id,
      });
      return { ok: true as const };
    },


    async setRecall(staff: StaffRecord, patientId: string, everyMonths: number | null) {
      assertDesk(staff);
      const clinicId = clinicOf(staff);
      const patient = await findPatient(clinicId, patientId);
      if (!patient) throw new AppError(404, "Patient not found");
      const clinic = await findClinicById(clinicId);
      const nextDate = everyMonths ? addMonths(getClinicToday(clinic?.timezone || "Asia/Kolkata"), everyMonths) : null;
      await setPatientRecall(clinicId, patientId, everyMonths, nextDate);
      return { ok: true as const, recallEveryMonths: everyMonths, nextRecallDate: nextDate };
    },
  };
}
