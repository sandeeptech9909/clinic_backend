import { planLimitsFor } from "../../../domain.ts";
import { AppError } from "../../../lib/errors.ts";
import { getClinicToday } from "../../../lib/dates.ts";
import { listDoctors } from "../../../repositories/doctor.repository.ts";
import { describeDay, estimateTurns, orderedActive, slotState } from "../booking.service.ts";
import { type PublicSnapshot, findClinicBySlugSafe, initialsOf, type QueueContext } from "./shared.ts";

/** Public pages with no login: the waiting-room TV and the patient's live queue. */
export function createPublicOps(ctx: QueueContext) {
  const { options, publicSnapshots } = ctx;

  async function buildPublicSnapshot(slug: string, doctorId: string | undefined): Promise<PublicSnapshot> {
    const clinic = await findClinicBySlugSafe(slug);
    let targetDoctorId = doctorId;
    if (!targetDoctorId || targetDoctorId === "default") {
      const doctors = await listDoctors(clinic.id);
      const activeDoctor = doctors.find((d) => d.isActive) ?? doctors[0];
      if (!activeDoctor) throw new AppError(404, "No active doctors found for this clinic");
      targetDoctorId = activeDoctor.id;
    }
    const today = getClinicToday(clinic.timezone);
    const day = await describeDay(clinic.id, targetDoctorId, today);
    const active = orderedActive(day.rows, day.clock);
    const turns = estimateTurns(active, day.clock, day.doctor.avgConsultMinutes || 8, day.delay);
    // Everyone still in line except the patient currently with the doctor.
    const waitingRows = active.filter((row) => row.status !== "in_consultation");
    // Recently finished visits (token order) — patients scan the QR to see who already went.
    const completedOrdered = day.rows
      .filter((row) => row.status === "done")
      .sort((a, b) => a.tokenNo - b.tokenNo);
    const recentCompleted = completedOrdered.slice(-8).map((row) => row.tokenNo);
    const lastCalled = recentCompleted.length > 0 ? recentCompleted[recentCompleted.length - 1]! : null;
    const expose = options.publicQueueExposeNames === true;
    return {
      base: {
        clinicName: clinic.name,
        clinicLogoUrl: clinic.logoUrl ?? null,
        country: clinic.country,
        currency: clinic.currency,
        currencySymbol: clinic.currencySymbol,
        dateFormat: clinic.dateFormat,
        timezone: clinic.timezone,
        doctorName: day.doctor.name,
        doctorSpecialty: day.doctor.specialty ?? null,
        doctorPhotoUrl: day.doctor.photoUrl ?? null,
        roomNumber: day.doctor.roomNumber ?? null,
        doctorAway: Boolean(day.paused),
        nowServing: day.serving?.tokenNo ?? null,
        // This endpoint has no login. Show initials only, and no age or gender, unless the
        // operator explicitly turned names on with PUBLIC_QUEUE_EXPOSE_NAMES.
        nowServingPatientName: day.serving ? (expose ? day.serving.patientName : initialsOf(day.serving.patientName)) : null,
        recentCompleted,
        lastCalled,
        waitingTokens: waitingRows.map((row) => row.tokenNo),
        waitingList: waitingRows.map((row, index) => ({
          tokenNo: row.tokenNo,
          patientName: expose ? row.patientName : initialsOf(row.patientName),
          gender: expose ? (row.patientGender ?? null) : null,
          age: expose ? (row.patientAge ?? null) : null,
          status: row.status,
          position: index + 1,
          priority: row.priority ?? "normal",
          isHold: row.isHold === true,
        })),
      },
      rows: day.rows.map((row) => ({
        id: row.id,
        tokenNo: row.tokenNo,
        status: row.status,
        activeIndex: active.findIndex((item) => item.id === row.id),
        waitMinutes: turns.get(row.id) ?? null,
        timeSlot: row.source === "walkin" ? null : (row.timeSlot ?? null),
        slotState: row.status === "booked" || row.status === "arrived" ? slotState(row, day.clock) : ("none" as const),
      })),
    };
  }

  return {
    async publicTv(slug: string, doctorId: string | undefined) {
      const clinic = await findClinicBySlugSafe(slug);
      if (!planLimitsFor(clinic).allowTvDisplay) {
        throw new AppError(403, "Waiting-room TV is included on Pro and Enterprise plans.");
      }
      return this.publicQueue(slug, doctorId, undefined);
    },


    async publicQueue(slug: string, doctorId: string | undefined, token: number | undefined) {
      const snapshot = await publicSnapshots.get(`${slug}|${doctorId ?? ""}`, () => buildPublicSnapshot(slug, doctorId));
      const yours =
        token === undefined
          ? undefined
          : (snapshot.rows.find((row) => row.tokenNo === token && row.activeIndex >= 0) ??
            snapshot.rows.find((row) => row.tokenNo === token));
      return {
        ...snapshot.base,
        yourToken: yours
          ? {
              tokenNo: yours.tokenNo,
              status: yours.status,
              position: Math.max(0, yours.activeIndex),
              estWaitMinutes: yours.activeIndex > 0 ? yours.waitMinutes : null,
              timeSlot: yours.timeSlot,
              slotState: yours.slotState,
            }
          : null,
      };
    },
  };
}
