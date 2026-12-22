import { cachedRead } from "../../../lib/sync-cache.ts";
import { readTogether, transaction } from "../../../db/database.ts";
import { type ApptPriority, type ApptStatus, type PatientVitals, type StaffRecord, doctorNameWithoutTitle } from "../../../domain.ts";
import { clinicOf } from "../../../lib/access.ts";
import { runsDeskAlone } from "../auth.service.ts";
import { AppError } from "../../../lib/errors.ts";
import { assertActiveSubscription } from "../../../lib/subscription.ts";
import { addDays, formatClinicDate, getClinicToday, isValidIsoDate, timeToMinutes, weekdayOf } from "../../../lib/dates.ts";
import { outreachFlagOn, visitTimeLabel } from "../../../whatsapp/template-catalog.ts";
import { countActive, countCompletedByDoctorIds, findActiveForPatient, findAppointment, insertAppointment, markFollowUpBooked, markSlotKept, listDayAppointments, nextToken, recordFollowUp, returnMissedToLine, updateHold, updatePayment, updatePriority, updateStatus, updateVitals } from "../../../repositories/appointment.repository.ts";
import { findClinicById } from "../../../repositories/clinic.repository.ts";
import { findDoctor, findLeave, getDelay, getPause, listDoctors, listSchedules, setDelay, setPause } from "../../../repositories/doctor.repository.ts";
import { hasMessagingOptOut } from "../../../repositories/patient.repository.ts";
import { callableNow, describeDay, doctorClock, keepBookedTimes, keepTimeIfDoctorBehind, orderedActive, parseSlotRange, queueClock, queueTurnAlerts, readDoctorClock, secondsToNextChange, slotState, walkInWait } from "../booking.service.ts";
import { CACHE_TTL_MS, MISSED_UNDO_MINUTES, assertClinicStaff, autoCloseThrottled, doctorForStaff, reachable, tellPaused, tellResumed, toCard, transitions, turnMessagesFor, type QueueContext } from "./shared.ts";

/** Off duty: the doctor finishes the patient in the room, but nobody new is called in. */
const OFF_DUTY_CALL = "The doctor is off duty. Go on duty to call the next patient.";

/** Booked times start and end by the clock, so today's cached answer lives no longer than its minute. */
const minuteKey = (date: string, today: string, timeZone?: string) => (date === today ? `:${queueClock(timeZone).minutes}` : "");

/** The live queue: the doctor's day, statuses, calling next, pauses, delays, vitals, handoffs and reminders. */
export function createQueueOps(ctx: QueueContext) {
  const { booking, notifications, publicSnapshots } = ctx;
  return {
    async queue(staff: StaffRecord, doctorId: string, visitDate: string) {
      const clinicId = clinicOf(staff);
      const clinic = await findClinicById(clinicId);
      const today = getClinicToday(clinic?.timezone || "Asia/Kolkata");
      if (visitDate >= today) {
        await autoCloseThrottled(clinicId, today);
      }
      const scopedDoctor = await doctorForStaff(staff, doctorId);
      // Same answer for every desk role; served from cache until this clinic's queue changes.
      return cachedRead(clinicId, ["queue", "doctors"], `queue:${scopedDoctor}:${visitDate}${minuteKey(visitDate, today, clinic?.timezone)}`, CACHE_TTL_MS, async () => {
      const day = await describeDay(clinicId, scopedDoctor, visitDate);
      const active = orderedActive(day.rows, day.clock);
      const waitingRows = active.filter((row) => row.status === "booked" || row.status === "arrived");
      // When each waiting patient was told their turn is close, and asked to come in now.
      const alerts = await turnMessagesFor(clinicId, waitingRows.map((row) => row.id));
      return {
        doctor: { id: day.doctor.id, name: day.doctor.name },
        delayMinutes: day.delay,
        paused: day.paused,
        walkInWaitMinutes: walkInWait(active, day.clock, day.doctor.avgConsultMinutes || 8, day.delay),
        refreshInSeconds: secondsToNextChange(day.rows, day.clock),
        nowServing: day.serving ? toCard(day.serving, active, day.delay, day.clock) : null,
        waiting: waitingRows.map((row) => ({
          ...toCard(row, active, day.delay, day.clock),
          hasWhatsApp: Boolean(row.patientPhone) && !row.noWhatsApp,
          alertedAt: alerts.get(row.id)?.alertedAt ?? null,
          remindedAt: alerts.get(row.id)?.remindedAt ?? null,
        })),
        done: day.rows
          .filter((row) => row.status === "done" || row.status === "no_show" || row.status === "cancelled")
          .map((row) => toCard(row, active, day.delay, day.clock)),
      };
      });
    },


    async dashboardOverview(staff: StaffRecord, targetDate?: string) {
      const clinicId = clinicOf(staff);
      const clinic = await findClinicById(clinicId);
      const today = getClinicToday(clinic?.timezone || "Asia/Kolkata");
      await autoCloseThrottled(clinicId, today);
      const date = targetDate || today;
      // A doctor sees only their own lane, so their copy is cached apart from the desk's.
      const scope = staff.role === "doctor" && staff.doctorId ? staff.doctorId : "desk";
      return cachedRead(clinicId, ["queue", "doctors"], `dashboard:${date}:${scope}${minuteKey(date, today, clinic?.timezone)}`, CACHE_TTL_MS, async () => {
      const allDoctors = await listDoctors(clinicId);
      const scopedDoctors = allDoctors.filter(
        (doc) => doc.isActive && (staff.role !== "doctor" || !staff.doctorId || doc.id === staff.doctorId),
      );

      const lanes = [];
      const servingList = [];
      const waitingCards = [];
      let doneCount = 0;
      let delayedCount = 0;
      let totalConsultMinutes = 0;

      const days = await Promise.all(scopedDoctors.map((doctor) => describeDay(clinicId, doctor.id, date)));
      const completedTotals = await countCompletedByDoctorIds(scopedDoctors.map((doctor) => doctor.id));
      let patientsCheckedTotal = 0;
      for (const [index, doctor] of scopedDoctors.entries()) {
        const day = days[index];
        if (!day) continue;
        const active = orderedActive(day.rows, day.clock);
        const nowServingCard = day.serving ? toCard(day.serving, active, day.delay, day.clock) : null;
        const waiting = active
          .filter((row) => row.status === "booked" || row.status === "arrived")
          .map((row) => toCard(row, active, day.delay, day.clock));
        // Closed visits stay on the board (cancelled / no-show included); "checked/done" KPIs count only status=done.
        const done = day.rows
          .filter((row) => row.status === "done" || row.status === "no_show" || row.status === "cancelled")
          .map((row) => toCard(row, active, day.delay, day.clock));
        const checkedToday = day.rows.filter((row) => row.status === "done").length;
        const patientsChecked = completedTotals.get(doctor.id) ?? 0;
        patientsCheckedTotal += patientsChecked;

        const docSummary = {
          id: doctor.id,
          name: doctor.name,
          specialty: doctor.specialty ?? null,
          avgConsultMinutes: doctor.avgConsultMinutes || 8,
          roomNumber: doctor.roomNumber ?? null,
          qualification: doctor.qualification ?? null,
          experienceYears: doctor.experienceYears ?? null,
          photoUrl: doctor.photoUrl ?? null,
        };

        if (day.delay > 0) delayedCount++;
        doneCount += checkedToday;
        totalConsultMinutes += doctor.avgConsultMinutes || 8;

        if (nowServingCard) {
          servingList.push({ doctor: docSummary, card: nowServingCard });
        }

        for (const card of waiting) {
          waitingCards.push({ doctor: docSummary, card });
        }

        lanes.push({
          doctor: docSummary,
          delayMinutes: day.delay,
          paused: day.paused,
          nowServing: nowServingCard,
          waiting,
          done,
          patientsCheckedTotal: patientsChecked,
        });
      }

      const waitingCount = waitingCards.length;
      const servingCount = servingList.length;
      const totalToday = waitingCount + servingCount + doneCount;
      const completionRate = totalToday > 0 ? Math.round((doneCount / totalToday) * 100) : 0;
      const whatsappWaiting = waitingCards.filter((c) => c.card.source === "whatsapp").length;
      const walkinWaiting = waitingCards.filter((c) => c.card.source === "walkin").length;
      const webWaiting = waitingCards.filter((c) => c.card.source === "web").length;
      const avgConsultMinutes =
        scopedDoctors.length > 0 ? Math.round(totalConsultMinutes / scopedDoctors.length) : 8;

      const nextUp = waitingCards.slice(0, 6);

      const changes = days.map((day) => (day ? secondsToNextChange(day.rows, day.clock) : null)).filter((value) => value !== null);
      return {
        date,
        refreshInSeconds: changes.length > 0 ? Math.min(...changes) : null,
        summary: {
          waiting: waitingCount,
          serving: servingCount,
          done: doneCount,
          delayedLanes: delayedCount,
          whatsappWaiting,
          walkinWaiting,
          webWaiting,
          totalToday,
          completionRate,
          avgConsultMinutes,
          patientsCheckedTotal,
        },
        serving: servingList,
        nextUp,
        lanes,
      };
      });
    },


    async availableDoctorDays(staff: StaffRecord, doctorId: string) {
      // A doctor without reception does this for their own queue; doctorForStaff keeps them to it.
      assertClinicStaff(staff);
      const scopedDoctor = await doctorForStaff(staff, doctorId);
      return booking.getAvailableDays(clinicOf(staff), scopedDoctor);
    },


    /** The doctor's times on a day, taken ones marked, for booking or moving a visit at the desk. */
    async doctorSlots(staff: StaffRecord, doctorId: string, date: string) {
      assertClinicStaff(staff);
      return booking.freeSlots(clinicOf(staff), await doctorForStaff(staff, doctorId), date);
    },


    /**
     * "You are next": the doctor or desk asks a waiting patient to come in now. Once per visit; a
     * patient already at the clinic, or one with no WhatsApp number, is not messaged.
     */
    async remindNext(staff: StaffRecord, appointmentId: string) {
      const clinic = await findClinicById(clinicOf(staff));
      if (clinic) assertActiveSubscription(clinic);
      const appointment = await findAppointment(clinicOf(staff), appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);
      if (appointment.status === "arrived") throw new AppError(409, "This patient is already at the clinic.");
      if (appointment.status !== "booked") throw new AppError(409, "Only a patient still waiting can be reminded.");
      if (appointment.visitDate !== getClinicToday(clinic?.timezone || "Asia/Kolkata")) throw new AppError(409, "This visit is not today.");
      if (!appointment.patientPhone) throw new AppError(400, "This patient has no WhatsApp number. Please call them.");
      if (appointment.noWhatsApp) throw new AppError(400, "This patient asked for no WhatsApp messages. Please call them.");
      // Queued or sent already (a quick second tap): once is enough.
      if ((await turnMessagesFor(clinicOf(staff), [appointment.id])).get(appointment.id)?.remindedAt) return { ok: true as const, alreadySent: true };
      const doctor = await findDoctor(clinicOf(staff), appointment.doctorId);
      let queued: Awaited<ReturnType<typeof notifications.queueTemplate>>;
      try {
        queued = await notifications.queueTemplate({
        clinicId: clinicOf(staff),
        appointmentId: appointment.id,
        template: "turn_reminder",
        to: appointment.patientPhone,
        params: [
          appointment.patientName,
          doctor?.name ?? appointment.doctorName,
          String(appointment.tokenNo),
          notifications.queueLink(clinic?.slug ?? "", appointment.doctorId, appointment.tokenNo),
        ],
        });
      } catch (error) {
        // Two taps at once: the other one already queued it.
        if (error instanceof Error && /E11000|duplicate key/i.test(error.message)) return { ok: true as const, alreadySent: true };
        throw error;
      }
      if (queued.skipped === "off") throw new AppError(409, "Turn messages are switched off in Settings → Messages.");
      if (queued.skipped === "credits") throw new AppError(409, "No WhatsApp credits left this month. Add credits in Settings.");
      await notifications.deliverQueued(clinicOf(staff));
      return { ok: true as const, alreadySent: false };
    },


    async setStatus(staff: StaffRecord, appointmentId: string, status: ApptStatus, expectedStatus?: "booked") {
      const [clinic, appointment] = await readTogether(
        () => findClinicById(clinicOf(staff)),
        () => findAppointment(clinicOf(staff), appointmentId),
      );
      if (clinic) assertActiveSubscription(clinic);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);
      if (expectedStatus && appointment.status !== expectedStatus) {
        throw new AppError(409, "This token has already moved. Check the queue before continuing.");
      }
      const allowed = transitions[appointment.status] ?? [];
      if (!allowed.includes(status)) throw new AppError(400, "That status change is not allowed");
      if (
        (status === "arrived" || status === "in_consultation") &&
        appointment.visitDate > getClinicToday(clinic?.timezone || "Asia/Kolkata")
      ) {
        throw new AppError(400, "This visit is booked for a later date. Reschedule it to today first.");
      }
      if (status === "in_consultation") {
        // Off duty means not seeing new patients: the one in the room can be finished, nobody new is called in.
        const [doctor, dayRows] = await readTogether(
          () => findDoctor(clinicOf(staff), appointment.doctorId),
          () => listDayAppointments(appointment.doctorId, appointment.visitDate),
        );
        if (doctor?.onDuty === false) throw new AppError(409, OFF_DUTY_CALL);
        const serving = dayRows.find((row) => row.status === "in_consultation");
        if (serving) throw new AppError(409, "Finish the current consultation first");
      }
      const now = new Date().toISOString();
      const returning = appointment.status === "no_show";
      if (returning) {
        if (appointment.visitDate !== getClinicToday(clinic?.timezone || "Asia/Kolkata")) {
          throw new AppError(409, "This visit was missed on another day. Give it a new date.");
        }
        if (appointment.rescheduledToDate) throw new AppError(409, "This visit was already moved to a new date.");
        if (appointment.refundOutsideAt) {
          throw new AppError(409, "The fee for this visit was refunded. Add the patient as a new walk-in and take the fee again.");
        }
      }
      // Taken back within minutes, they keep the place they had. Later, they join from now.
      const justMissed = returning && Date.parse(now) - (Date.parse(appointment.completedAt ?? "") || 0) <= MISSED_UNDO_MINUTES * 60_000;
      await transaction(async () => {
        if (returning && (await findActiveForPatient(appointment.doctorId, appointment.visitDate, appointment.patientId))) {
          throw new AppError(409, "This patient already has another open visit with this doctor today.");
        }
        // Only change the row if nobody else moved it since we read it.
        const changed = returning
          ? await returnMissedToLine(appointment.id, justMissed ? (appointment.arrivedAt ?? now) : now, justMissed ? (appointment.cameBackAt ?? null) : now)
          : await updateStatus(
          appointment.id,
          status,
          {
            // Called in without checking in first: they arrive as they walk in.
            // Sent back to the waiting room, they keep the time they really came.
            arrivedAt: (status === "arrived" || status === "in_consultation") && !appointment.arrivedAt ? now : null,
            startedAt: status === "in_consultation" ? now : null,
            completedAt: status === "done" || status === "no_show" || status === "cancelled" ? now : null,
          },
          appointment.status,
        );
        if (!changed) throw new AppError(409, "This visit was just updated by someone else. Refresh and try again.");
        if (status === "arrived") {
          await keepTimeIfDoctorBehind(appointment, clinic?.timezone);
          const { pushClinicInbox, pushDoctorWaiting } = await import("../../inbox.notify.ts");
          await pushClinicInbox({
            clinicId: clinicOf(staff),
            type: "arrival",
            title: "Patient arrived",
            body: `Queue no. ${appointment.tokenNo} · ${appointment.patientName}`,
            href: "/app/queue",
          });
          await pushDoctorWaiting({
            clinicId: clinicOf(staff),
            doctorId: appointment.doctorId,
            appointmentId: appointment.id,
            tokenNo: appointment.tokenNo,
            patientName: appointment.patientName,
          });
        }
        // A patient waiting outside or in the car hears it is their turn. Sent once per visit. One
        // already in the waiting room (checked in) is called in person, so gets no message.
        if (status === "in_consultation" && appointment.patientPhone && appointment.status === "booked") {
          const doctor = await findDoctor(clinicOf(staff), appointment.doctorId);
          await notifications.queueTemplate({
            clinicId: clinicOf(staff),
            appointmentId: appointment.id,
            template: "your_turn",
            to: appointment.patientPhone,
            params: [appointment.patientName, doctor?.name ?? appointment.doctorName, String(appointment.tokenNo)],
          });
        }
        // Starting a visit moves the line forward just as finishing one does.
        if (status === "in_consultation" || status === "done" || status === "no_show" || status === "cancelled") {
          await queueTurnAlerts(notifications, clinicOf(staff), appointment.doctorId, appointment.visitDate);
        }
        // "How was your visit?" is not sent here: the cron sends it about 2 hours after the visit
        // (sendFeedbackRequests), not in the same minute as the prescription and the bill.
        // Desk marked missed → rebook WhatsApp now (cron still catches auto-closed no-shows).
        // Not to a patient who tapped "Stop reminders": the cron's rebook offer skips them too.
        if (status === "no_show" && appointment.patientPhone && !(await hasMessagingOptOut(clinicOf(staff), appointment.patientPhone))) {
          const clinicRow = clinic ?? (await findClinicById(clinicOf(staff)));
          if (clinicRow?.automation?.noShowRebook && (outreachFlagOn() || !process.env.WHATSAPP_TOKEN)) {
            const day = formatClinicDate(appointment.visitDate, clinicRow.dateFormat, { monthStyle: "short" });
            await notifications.queueTemplate({
              clinicId: clinicOf(staff),
              appointmentId: appointment.id,
              template: clinicRow.kind === "lab" ? "lab_missed" : "no_show_rebook",
              to: appointment.patientPhone,
              params:
                clinicRow.kind === "lab"
                  ? [appointment.patientName.split(" ")[0] ?? appointment.patientName, clinicRow.name, day, "your tests"]
                  : [appointment.patientName, doctorNameWithoutTitle(appointment.doctorName), day],
            });
          }
        }
      });
      await notifications.deliverQueued(clinicOf(staff));
      // Lobby TV / public queue poll from a short TTL cache — drop it when the desk moves a visit.
      publicSnapshots.clear();
      return { ok: true as const };
    },


    async finishWithFollowUp(
      staff: StaffRecord,
      appointmentId: string,
      followUp: { followUpDays?: number; followUpDate?: string; notes?: string },
    ) {
      const appointment = await findAppointment(clinicOf(staff), appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);

      const clinicNow = await findClinicById(clinicOf(staff));
      const today = getClinicToday(clinicNow?.timezone || "Asia/Kolkata");
      let computedDate: string | null = null;
      if (followUp.followUpDate) {
        if (!isValidIsoDate(followUp.followUpDate)) throw new AppError(400, "Enter a valid follow-up date");
        if (followUp.followUpDate < today) throw new AppError(400, "Follow-up date cannot be in the past");
        computedDate = followUp.followUpDate;
      } else if (followUp.followUpDays && followUp.followUpDays > 0) {
        computedDate = addDays(today, followUp.followUpDays);
      }

      await this.setStatus(staff, appointmentId, "done");
      if (computedDate || followUp.notes) {
        await recordFollowUp(appointmentId, computedDate, followUp.notes ?? null);
      }

      // When a recall date is set, also book the next visit (completed visit stays on record).
      let nextAppointmentId: string | null = null;
      let nextTokenNo: number | null = null;
      let nextBooked = false;
      if (computedDate) {
        try {
          const next = await booking.bookAndNotify({
            clinicId: clinicOf(staff),
            doctorId: appointment.doctorId,
            visitDate: computedDate,
            name: appointment.patientName,
            firstName: appointment.patientFirstName,
            lastName: appointment.patientLastName,
            gender: appointment.patientGender,
            phone: appointment.patientPhone,
            age: appointment.patientAge,
            source: "web",
            consent: true,
            timeSlot: null,
          });
          nextAppointmentId = next.id;
          nextTokenNo = next.tokenNo;
          nextBooked = true;
          // The next visit exists, so the recall message asking them to book must not go out.
          await markFollowUpBooked(appointmentId);
        } catch {
          // Leave / full day / schedule gaps must not undo discharge — desk can book next from Appointments.
          nextBooked = false;
        }
      }

      return {
        ok: true as const,
        appointmentId,
        followUpDate: computedDate,
        nextAppointmentId,
        nextTokenNo,
        nextBooked,
      };
    },


    async handoff(
      staff: StaffRecord,
      appointmentId: string,
      input: { targetDoctorId: string; notes?: string },
    ) {
      const clinic = await findClinicById(clinicOf(staff));
      if (clinic) assertActiveSubscription(clinic);
      const sourceAppt = await findAppointment(clinicOf(staff), appointmentId);
      if (!sourceAppt) throw new AppError(404, "Source visit not found");
      await doctorForStaff(staff, sourceAppt.doctorId);
      if (!["booked", "arrived", "in_consultation"].includes(sourceAppt.status)) {
        throw new AppError(400, "Only a visit that is still open can be handed off");
      }
      if (sourceAppt.visitDate !== getClinicToday(clinic?.timezone || "Asia/Kolkata")) {
        throw new AppError(400, "Only today's visits can be handed off. Reschedule other days instead.");
      }

      const targetDoctor = await findDoctor(clinicOf(staff), input.targetDoctorId);
      if (!targetDoctor) throw new AppError(404, "Destination doctor not found");
      if (!targetDoctor.isActive) throw new AppError(400, "Destination doctor is not active");
      if (targetDoctor.id === sourceAppt.doctorId) throw new AppError(400, "Choose a different doctor");

      const today = getClinicToday(clinic?.timezone || "Asia/Kolkata");
      const daySchedules = (await listSchedules(targetDoctor.id)).filter((row) => row.weekday === weekdayOf(today));
      if (daySchedules.length === 0) throw new AppError(400, "The destination doctor does not work today");
      if (await findLeave(targetDoctor.id, today)) throw new AppError(400, "The destination doctor is on leave today");
      const totalMaxTokens = daySchedules.reduce((sum, s) => sum + s.maxTokens, 0);
      if ((await countActive(targetDoctor.id, today)) >= totalMaxTokens) {
        throw new AppError(409, "The destination doctor's day is full");
      }

      // Already at the clinic: they stay checked in, and go ahead at the new doctor. Still on the way:
      // they keep their booked time and place, never ahead of the people sitting there.
      const here = sourceAppt.status !== "booked";
      const range = sourceAppt.timeSlot ? parseSlotRange(sourceAppt.timeSlot) : null;
      // The patient was told this time, so it stays even beside another booking; only the hours must fit.
      const keepsTime =
        range !== null && daySchedules.some((row) => range[0] >= timeToMinutes(row.startTime) && range[1] <= timeToMinutes(row.endTime));

      const newId = crypto.randomUUID();
      const now = new Date().toISOString();
      let token = 0;

      await transaction(async () => {
        // Close as cancelled so handoff does not inflate "done" consult stats.
        const closed = await updateStatus(sourceAppt.id, "cancelled", { completedAt: now }, sourceAppt.status);
        if (!closed) throw new AppError(409, "This visit was just updated by someone else. Refresh and try again.");
        token = await nextToken(targetDoctor.id, today);
        await insertAppointment({
          id: newId,
          clinicId: clinicOf(staff),
          doctorId: targetDoctor.id,
          patientId: sourceAppt.patientId,
          visitDate: today,
          tokenNo: token,
          priority: sourceAppt.priority === "emergency" ? "emergency" : here ? "high" : sourceAppt.priority,
          source: sourceAppt.source,
          createdAt: now,
          timeSlot: keepsTime ? sourceAppt.timeSlot : null,
          online: sourceAppt.online === true,
          phoneVerified: sourceAppt.phoneVerified ?? null,
          email: sourceAppt.email ?? null,
          referredBy: sourceAppt.referredBy ?? null,
          noWhatsApp: sourceAppt.noWhatsApp === true,
          consultationFee: sourceAppt.consultationFee ?? null,
          paymentStatus: sourceAppt.paymentStatus ?? "pending",
          paymentMode: sourceAppt.paymentMode ?? null,
          vitals: sourceAppt.vitals ?? null,
          followUpNotes: input.notes ? `Referred from Dr. ${doctorNameWithoutTitle(sourceAppt.doctorName)}: ${input.notes}` : null,
        });
        if (here) {
          await updateStatus(newId, "arrived", { arrivedAt: sourceAppt.arrivedAt ?? now }, "booked");
          if (sourceAppt.slotKept) await markSlotKept([newId]);
        }
        // Move money with the patient — otherwise the cancelled source looks like a refund owed.
        await updatePayment(newId, {
          consultationFee: sourceAppt.consultationFee ?? null,
          paymentStatus: sourceAppt.paymentStatus ?? "pending",
          paymentMode: sourceAppt.paymentMode ?? null,
          advancePaidInr: sourceAppt.advancePaidInr ?? null,
          paymentSource: sourceAppt.paymentSource ?? null,
        });
        await updatePayment(sourceAppt.id, {
          consultationFee: null,
          paymentStatus: "pending",
          paymentMode: null,
          advancePaidInr: null,
          paymentSource: null,
        });
        if ((await countActive(targetDoctor.id, today)) > totalMaxTokens) {
          throw new AppError(409, "The destination doctor's day is full");
        }

        // "Go to the consultation room now" is only for someone in the building. The others get the
        // booking again, with the new doctor, their time and number.
        await notifications.queueTemplate({
          clinicId: clinicOf(staff),
          appointmentId: newId,
          to: sourceAppt.patientPhone,
          ...(here
            ? {
                template: "chamber_handoff_v2",
                params: [sourceAppt.patientName, doctorNameWithoutTitle(sourceAppt.doctorName), targetDoctor.name, String(token)],
              }
            : {
                template: "visit_booked",
                params: [
                  sourceAppt.patientName,
                  targetDoctor.name,
                  formatClinicDate(today, clinic?.dateFormat, { monthStyle: "short" }),
                  visitTimeLabel(keepsTime ? sourceAppt.timeSlot : null),
                  String(token),
                ],
              }),
        });
      });

      await notifications.deliverQueued(clinicOf(staff));
      publicSnapshots.clear();
      return { ok: true as const, targetDoctorName: targetDoctor.name, tokenNo: token, appointmentId: newId };
    },

    /**
     * Every open visit of one doctor today goes to another doctor (the doctor had to leave). Each is a
     * normal hand-off, so the patient gets the new token on WhatsApp. Ones that cannot move (the other
     * day is full) stay where they are and come back in `left`.
     */
    async handoffDay(staff: StaffRecord, doctorId: string, targetDoctorId: string) {
      await doctorForStaff(staff, doctorId);
      const clinic = await findClinicById(clinicOf(staff));
      const today = getClinicToday(clinic?.timezone || "Asia/Kolkata");
      const open = (await listDayAppointments(doctorId, today)).filter((row) =>
        ["booked", "arrived", "in_consultation"].includes(row.status),
      );
      // The ones already in the building go first, in token order.
      open.sort((a, b) => Number(a.status === "booked") - Number(b.status === "booked") || a.tokenNo - b.tokenNo);
      let moved = 0;
      let targetDoctorName = "";
      const left: Array<{ tokenNo: number; patientName: string; reason: string }> = [];
      for (const visit of open) {
        try {
          const done = await this.handoff(staff, visit.id, { targetDoctorId });
          targetDoctorName = done.targetDoctorName;
          moved += 1;
        } catch (error) {
          left.push({ tokenNo: visit.tokenNo, patientName: visit.patientName, reason: error instanceof AppError ? error.message : "Could not move" });
        }
      }
      if (moved === 0 && left.length > 0) throw new AppError(400, left[0]!.reason);
      return { ok: true as const, moved, targetDoctorName, left };
    },


    async nextPatient(staff: StaffRecord, doctorId: string) {
      const [clinic, scoped] = await Promise.all([findClinicById(clinicOf(staff)), doctorForStaff(staff, doctorId)]);
      if (clinic) assertActiveSubscription(clinic);
      const today = getClinicToday(clinic?.timezone || "Asia/Kolkata");
      const [pause, delay, doctor, dayRows, solo] = await Promise.all([
        getPause(scoped, today),
        getDelay(scoped, today),
        findDoctor(clinicOf(staff), scoped),
        listDayAppointments(scoped, today),
        // A doctor working alone has nobody to fetch a patient from outside (used below).
        clinic ? runsDeskAlone(clinic.id) : false,
      ]);
      if (pause) {
        throw new AppError(409, "The queue is paused. Resume it to call the next patient.");
      }
      // Checked before the visit in the room is closed, so a refused call changes nothing.
      if (doctor?.onDuty === false) throw new AppError(409, OFF_DUTY_CALL);
      const clock = doctorClock(clinic?.timezone, delay, null);
      const rows = orderedActive(dayRows, clock);
      const current = rows.find((row) => row.status === "in_consultation");
      if (current) await this.setStatus(staff, current.id, "done");
      // Next is the first patient who can be seen now: checked in, or due. A timed appointment later
      // in the day is not called early just because the room is free.
      const line = current ? orderedActive(await listDayAppointments(scoped, today), clock) : rows;
      const callable = line.filter((row) => callableNow(row, clock));
      // Working alone: someone already in the waiting room goes first, and a booked patient not here
      // yet keeps their place for later.
      const next = (solo ? callable.find((row) => row.status === "arrived") : undefined) ?? callable[0];
      if (!next) {
        // Nobody can be seen now. Say when the next booked patient is due, so the doctor knows why.
        const upcoming = line.find((row) => row.status === "booked" && !row.isHold && slotState(row, clock) === "early");
        return { ok: true as const, appointmentId: null, called: null, nextAt: upcoming?.timeSlot ?? null };
      }
      // Straight into the room: a booked patient who has not checked in is likely outside, so the
      // "your turn" message goes to them (going through "arrived" first would skip it, and would
      // tell the desk they had arrived).
      await this.setStatus(staff, next.id, "in_consultation");
      return { ok: true as const, appointmentId: next.id, called: { tokenNo: next.tokenNo, patientName: next.patientName }, nextAt: null };
    },


    /**
     * Stops calling patients for today (rounds, a break) until the doctor resumes. Pausing can close
     * the visit in the room first, so the room is empty while the doctor is away. Waiting patients
     * keep their places; nobody is messaged, and no one is called in until resume.
     */
    async pauseQueue(
      staff: StaffRecord,
      doctorId: string,
      input: { paused: boolean; finishCurrent?: boolean; note?: string | null; backInMinutes?: number | null },
    ) {
      const scoped = await doctorForStaff(staff, doctorId);
      const clinic = await findClinicById(clinicOf(staff));
      const today = getClinicToday(clinic?.timezone || "Asia/Kolkata");
      const existing = await getPause(scoped, today);
      let told = 0;
      if (input.paused) {
        if (input.finishCurrent) {
          const current = orderedActive(await listDayAppointments(scoped, today), queueClock(clinic?.timezone)).find((row) => row.status === "in_consultation");
          if (current) await this.setStatus(staff, current.id, "done");
        }
        const since = existing?.since ?? new Date().toISOString();
        await setPause(scoped, today, { since, note: input.note?.trim().slice(0, 80) || null });
        // A new pause: everyone still waiting away from the clinic hears that the doctor stepped out.
        if (!existing && clinic) told = await tellPaused(notifications, clinic, scoped, today, input.backInMinutes ?? null);
      } else {
        const delay = await getDelay(scoped, today);
        await setPause(scoped, today, null);
        await keepBookedTimes(scoped, today, doctorClock(clinic?.timezone, delay, existing), doctorClock(clinic?.timezone, delay, null));
        // Back: the patients near the front who were told about the pause are asked to come in now.
        if (existing && clinic) told = await tellResumed(notifications, clinic, scoped, today, existing.since);
      }
      publicSnapshots.clear();
      return { ok: true as const, paused: input.paused, told };
    },


    async setPriority(staff: StaffRecord, appointmentId: string, priority: ApptPriority) {
      const appointment = await findAppointment(clinicOf(staff), appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);
      await updatePriority(appointment.id, priority);
      publicSnapshots.clear();
      return { ok: true as const, appointmentId, priority };
    },


    async setHold(staff: StaffRecord, appointmentId: string, isHold: boolean, holdReason?: string | null) {
      const appointment = await findAppointment(clinicOf(staff), appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);
      await updateHold(appointment.id, isHold, holdReason);
      publicSnapshots.clear();
      return { ok: true as const, appointmentId, isHold, holdReason: holdReason ?? null };
    },


    async setVitals(staff: StaffRecord, appointmentId: string, vitals: PatientVitals) {
      const appointment = await findAppointment(clinicOf(staff), appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);
      await updateVitals(appointment.id, vitals);
      return { ok: true as const, appointmentId, vitals };
    },


    async delay(staff: StaffRecord, doctorId: string, minutes: number) {
      const scoped = await doctorForStaff(staff, doctorId);
      // 0 means back on time. It only corrects wait estimates, so nobody is messaged about it.
      if (minutes !== 0 && (minutes < 5 || minutes > 180)) throw new AppError(400, "Delay must be between 5 and 180 minutes");
      const clinic = await findClinicById(clinicOf(staff));
      const today = getClinicToday(clinic?.timezone || "Asia/Kolkata");
      const before = await readDoctorClock(clinic?.timezone, scoped, today);
      if (minutes === 0) {
        await setDelay(scoped, today, 0);
        await keepBookedTimes(scoped, today, before, await readDoctorClock(clinic?.timezone, scoped, today));
        publicSnapshots.clear();
        return { sent: 0 };
      }
      const doctor = await findDoctor(clinicOf(staff), scoped);
      if (!doctor) throw new AppError(404, "Doctor not found");
      // Only those not at the clinic yet: the waiting room can see the doctor is late.
      const active = orderedActive(await listDayAppointments(scoped, today), queueClock(clinic?.timezone)).filter(reachable);
      await transaction(async () => {
        await setDelay(scoped, today, minutes);
        await keepBookedTimes(scoped, today, before, await readDoctorClock(clinic?.timezone, scoped, today));
        for (const appointment of active) {
          await notifications.queueTemplate({
            clinicId: clinicOf(staff),
            appointmentId: appointment.id,
            template: "delay_notice_v2",
            ...(clinic ? { known: { clinic, noWhatsApp: appointment.noWhatsApp === true } } : {}),
            to: appointment.patientPhone,
            params: [doctor.name, String(minutes), String(appointment.tokenNo)],
          });
        }
      });
      await notifications.deliverQueued(clinicOf(staff));
      return { sent: active.length };
    },
  };
}
