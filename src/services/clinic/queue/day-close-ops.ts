import { type StaffRecord, canRunDesk, planLimitsFor } from "../../../domain.ts";
import { clinicOf } from "../../../lib/access.ts";
import { AppError } from "../../../lib/errors.ts";
import { addDays, getClinicToday, isValidIsoDate } from "../../../lib/dates.ts";
import { findAppointment, listClinicAppointments, listClinicPendingPaymentAppointments, markRefundOutside, markOverpayCleared, setCreditNoteDocumentId } from "../../../repositories/appointment.repository.ts";
import { writeAudit } from "../../../repositories/audit.repository.ts";
import { findClinicById } from "../../../repositories/clinic.repository.ts";
import { assertDesk, doctorSettlementRows, isoDateDiffDays, issueCreditNoteForRefund, paymentReminderSent, refundMoneyOnVisit, tallyDayMoney, type QueueContext } from "./shared.ts";

/** Closing the day: the cash summary, refunds and overpays to sort out, expenses, patient dues and the settlement PDF. */
export function createDayCloseOps(ctx: QueueContext) {
  void ctx;
  return {
    /** Desk vs Online vs Due for one clinic day — evening cash tally. */
    async dayCloseSummary(staff: StaffRecord, date?: string) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      const day = date && isValidIsoDate(date) ? date : getClinicToday(clinic.timezone || "Asia/Kolkata");
      const rows = await listClinicAppointments(clinic.id, { visitDate: day });
      const moneyOpts = { includeBookedPending: clinic.kind === "lab" };
      const totals = tallyDayMoney(rows, moneyOpts);
      const { findDayClose } = await import("../../../repositories/day-close.repository.ts");
      const dayRow = await findDayClose(clinic.id, day);
      const expenses = dayRow?.expenses ?? [];
      const expensesTotalInr = dayRow?.expensesTotalInr ?? 0;
      const cashExpenses = expenses.filter((row) => row.mode === "cash").reduce((sum, row) => sum + row.amountInr, 0);
      const overpayOpen = rows
        .filter((row) => (row.overpayOpenInr ?? 0) > 0 && !row.overpayClearedAt)
        .reduce((sum, row) => sum + (row.overpayOpenInr ?? 0), 0);
      const closed = dayRow?.closedAt
        ? {
            id: dayRow.id,
            note: dayRow.note,
            cashCountedInr: dayRow.cashCountedInr,
            expectedCash: dayRow.expectedCash,
            deskTotal: dayRow.deskTotal,
            onlineTotal: dayRow.onlineTotal,
            pendingAmount: dayRow.pendingAmount,
            closedAt: dayRow.closedAt,
          }
        : null;
      return {
        date: day,
        ...totals,
        expenses,
        expensesTotalInr,
        netExpectedCash: Math.max(0, totals.expectedCash - cashExpenses),
        overpayOpen,
        closed,
      };
    },


    async closeDay(
      staff: StaffRecord,
      input: { date?: string; note?: string | null; cashCountedInr?: number | null },
    ) {
      assertDesk(staff);
      if (!canRunDesk(staff)) {
        throw new AppError(403, "Only the desk can close the day.");
      }
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      const day =
        input.date && isValidIsoDate(input.date) ? input.date : getClinicToday(clinic.timezone || "Asia/Kolkata");
      const rows = await listClinicAppointments(clinic.id, { visitDate: day });
      const totals = tallyDayMoney(rows, { includeBookedPending: clinic.kind === "lab" });
      const cashCounted =
        input.cashCountedInr == null || input.cashCountedInr === undefined
          ? null
          : Math.round(Number(input.cashCountedInr));
      if (cashCounted !== null && (!Number.isFinite(cashCounted) || cashCounted < 0 || cashCounted > 10_000_000)) {
        throw new AppError(400, "Enter the cash counted in rupees.");
      }
      const { findDayClose, upsertDayClose } = await import("../../../repositories/day-close.repository.ts");
      const prior = await findDayClose(clinic.id, day);
      const cashExpenses = (prior?.expenses ?? [])
        .filter((row) => row.mode === "cash")
        .reduce((sum, row) => sum + row.amountInr, 0);
      // Snapshot what should be in the drawer after petty-cash spends — matches the desk count field.
      const expectedCashInDrawer = Math.max(0, totals.expectedCash - cashExpenses);
      await upsertDayClose({
        clinicId: clinic.id,
        date: day,
        note: input.note?.trim().slice(0, 500) || null,
        cashCountedInr: cashCounted,
        expectedCash: expectedCashInDrawer,
        deskTotal: totals.deskTotal,
        onlineTotal: totals.onlineTotal,
        pendingAmount: totals.pending.amount,
        closedBy: staff.id,
      });
      await writeAudit({
        clinicId: clinic.id,
        actor: staff.id,
        action: "day_close",
        entity: "clinic",
        entityId: clinic.id,
      });
      return this.dayCloseSummary(staff, day);
    },


    /** Cancelled / no-show visits that still have money — for the refund tracker. */
    async refundRiskList(staff: StaffRecord, date?: string) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      const day = date && isValidIsoDate(date) ? date : getClinicToday(clinic.timezone || "Asia/Kolkata");
      const rows = await listClinicAppointments(clinic.id, { visitDate: day });
      const items = rows
        .filter((row) => row.status === "cancelled" || row.status === "no_show")
        .map((row) => {
          const money = refundMoneyOnVisit(row);
          const amount = money.online + money.desk;
          return {
            id: row.id,
            tokenNo: row.tokenNo,
            patientName: row.patientName,
            doctorName: row.doctorName,
            status: row.status as "cancelled" | "no_show",
            onlineInr: money.online,
            deskInr: money.desk,
            amountInr: amount,
            refundOutsideAt: row.refundOutsideAt ?? null,
            refundOutsideNote: row.refundOutsideNote ?? null,
            creditNoteDocumentId: row.creditNoteDocumentId ?? null,
          };
        })
        .filter((row) => row.amountInr > 0)
        .sort((a, b) => Number(Boolean(a.refundOutsideAt)) - Number(Boolean(b.refundOutsideAt)) || b.amountInr - a.amountInr);
      const open = items.filter((row) => !row.refundOutsideAt);
      return {
        date: day,
        items,
        openOnline: open.reduce((sum, row) => sum + row.onlineInr, 0),
        openDesk: open.reduce((sum, row) => sum + row.deskInr, 0),
      };
    },


    async setRefundOutside(
      staff: StaffRecord,
      appointmentId: string,
      input: { done: boolean; note?: string | null },
    ) {
      assertDesk(staff);
      if (!canRunDesk(staff)) {
        throw new AppError(403, "Only the desk can mark refunds.");
      }
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      const appointment = await findAppointment(clinic.id, appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      if (appointment.status !== "cancelled" && appointment.status !== "no_show") {
        throw new AppError(409, "Mark refunds only on cancelled or missed visits.");
      }
      const money = refundMoneyOnVisit(appointment);
      const amountInr = money.online + money.desk;
      if (amountInr <= 0) throw new AppError(409, "This visit has no money to refund.");
      const note = input.note?.trim().slice(0, 200) || null;
      await markRefundOutside(appointment.id, input.done ? { by: staff.id, note } : null);

      let creditNoteDocumentId: string | null = appointment.creditNoteDocumentId ?? null;
      let creditNoteNo: string | null = null;
      if (input.done && planLimitsFor(clinic).allowReports) {
        const issued = await issueCreditNoteForRefund(clinic, appointment, amountInr, note);
        creditNoteDocumentId = issued?.id ?? creditNoteDocumentId;
        creditNoteNo = issued?.documentNo ?? null;
        if (issued) await setCreditNoteDocumentId(appointment.id, issued.id);
      } else if (!input.done && planLimitsFor(clinic).allowReports) {
        const { voidCreditNote } = await import("../../../repositories/tax-document.repository.ts");
        await voidCreditNote(clinic.id, appointment.id);
        await setCreditNoteDocumentId(appointment.id, null);
        creditNoteDocumentId = null;
      }

      await writeAudit({
        clinicId: clinic.id,
        actor: staff.id,
        action: input.done ? "refund_outside" : "refund_outside_clear",
        entity: "appointment",
        entityId: appointment.id,
      });
      return {
        ok: true as const,
        appointmentId,
        refundOutsideAt: input.done ? new Date().toISOString() : null,
        refundOutsideNote: input.done ? note : null,
        creditNoteDocumentId,
        creditNoteNo,
      };
    },


    /** Online pay after desk already marked Paid — refund outside ClinicTurn. Pro+. */
    async overpayRiskList(staff: StaffRecord, date?: string) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (!planLimitsFor(clinic).allowDeskUpi) {
        throw new AppError(403, "Overpay tracking needs Pro or Enterprise.");
      }
      const day = date && isValidIsoDate(date) ? date : getClinicToday(clinic.timezone || "Asia/Kolkata");
      const rows = await listClinicAppointments(clinic.id, { visitDate: day });
      const items = rows
        .filter((row) => (row.overpayOpenInr ?? 0) > 0)
        .map((row) => ({
          id: row.id,
          tokenNo: row.tokenNo,
          patientName: row.patientName,
          doctorName: row.doctorName,
          amountInr: row.overpayOpenInr ?? 0,
          overpayOpenAt: row.overpayOpenAt ?? null,
          overpayClearedAt: row.overpayClearedAt ?? null,
          overpayClearedNote: row.overpayClearedNote ?? null,
        }))
        .sort(
          (a, b) =>
            Number(Boolean(a.overpayClearedAt)) - Number(Boolean(b.overpayClearedAt)) || b.amountInr - a.amountInr,
        );
      const open = items.filter((row) => !row.overpayClearedAt);
      return {
        date: day,
        openTotal: open.reduce((sum, row) => sum + row.amountInr, 0),
        items,
      };
    },


    async setOverpayCleared(
      staff: StaffRecord,
      appointmentId: string,
      input: { done: boolean; note?: string | null },
    ) {
      assertDesk(staff);
      if (!canRunDesk(staff)) {
        throw new AppError(403, "Only the desk can clear overpays.");
      }
      const clinic = await findClinicById(clinicOf(staff));
      if (clinic && !planLimitsFor(clinic).allowDeskUpi) {
        throw new AppError(403, "Overpay tracking needs Pro or Enterprise.");
      }
      const appointment = await findAppointment(clinicOf(staff), appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      if ((appointment.overpayOpenInr ?? 0) <= 0) throw new AppError(409, "This visit has no overpay to clear.");
      const note = input.note?.trim().slice(0, 200) || null;
      await markOverpayCleared(appointment.id, input.done ? { by: staff.id, note } : null);
      await writeAudit({
        clinicId: clinicOf(staff),
        actor: staff.id,
        action: input.done ? "overpay_cleared" : "overpay_clear_undo",
        entity: "appointment",
        entityId: appointment.id,
      });
      return {
        ok: true as const,
        appointmentId,
        overpayClearedAt: input.done ? new Date().toISOString() : null,
        overpayClearedNote: input.done ? note : null,
      };
    },


    async addDayExpense(
      staff: StaffRecord,
      input: {
        date?: string;
        label: string;
        amountInr: number;
        mode?: "cash" | "upi" | "other";
        note?: string | null;
      },
    ) {
      assertDesk(staff);
      if (!canRunDesk(staff)) {
        throw new AppError(403, "Only the desk can log expenses.");
      }
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (!planLimitsFor(clinic).allowReports) {
        throw new AppError(403, "Day expenses need Pro or Enterprise.");
      }
      const day =
        input.date && isValidIsoDate(input.date) ? input.date : getClinicToday(clinic.timezone || "Asia/Kolkata");
      const { addDayExpense, findDayClose } = await import("../../../repositories/day-close.repository.ts");
      const existing = await findDayClose(clinic.id, day);
      if (existing?.closedAt) throw new AppError(409, "Day is already closed. Re-open is not supported — note the spend in the handover.");
      const label = input.label.trim().slice(0, 80);
      if (label.length < 2) throw new AppError(400, "Enter what the expense was for.");
      const amount = Math.round(Number(input.amountInr));
      if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) {
        throw new AppError(400, "Enter the expense amount in rupees.");
      }
      await addDayExpense({
        clinicId: clinic.id,
        date: day,
        label,
        amountInr: amount,
        mode: input.mode,
        note: input.note,
        createdBy: staff.id,
      });
      return this.dayCloseSummary(staff, day);
    },


    async removeDayExpense(staff: StaffRecord, input: { date?: string; expenseId: string }) {
      assertDesk(staff);
      if (!canRunDesk(staff)) {
        throw new AppError(403, "Only the desk can remove expenses.");
      }
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (!planLimitsFor(clinic).allowReports) {
        throw new AppError(403, "Day expenses need Pro or Enterprise.");
      }
      const day =
        input.date && isValidIsoDate(input.date) ? input.date : getClinicToday(clinic.timezone || "Asia/Kolkata");
      const { findDayClose, removeDayExpense } = await import("../../../repositories/day-close.repository.ts");
      const existing = await findDayClose(clinic.id, day);
      if (existing?.closedAt) throw new AppError(409, "Day is already closed — expenses are locked.");
      await removeDayExpense(clinic.id, day, input.expenseId);
      return this.dayCloseSummary(staff, day);
    },


    /**
     * Pro+: patients with open dues across visits (running balance), not just one day.
     * Desk can chase from here or open the patient card.
     */
    async patientDuesList(staff: StaffRecord) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (!planLimitsFor(clinic).allowReports) {
        throw new AppError(403, "Patient dues ledger needs Pro or Enterprise.");
      }
      const today = getClinicToday(clinic.timezone || "Asia/Kolkata");
      const from = addDays(today, -365);
      const rows = await listClinicPendingPaymentAppointments(clinic.id, {
        fromDate: from,
        toDate: today,
        includeBooked: clinic.kind === "lab",
      });
      const byPatient = new Map<
        string,
        {
          patientId: string;
          patientName: string;
          dueInr: number;
          openVisits: number;
          oldestVisitDate: string;
          newestVisitDate: string;
          items: Array<{
            id: string;
            visitDate: string;
            tokenNo: number;
            doctorName: string;
            dueInr: number;
            status: string;
            reminderSent: boolean;
            canRemind: boolean;
          }>;
        }
      >();
      for (const row of rows) {
        const fee = row.consultationFee ?? 0;
        const advance = row.advancePaidInr ?? 0;
        const dueInr = Math.max(0, fee - advance);
        if (dueInr <= 0) continue;
        const entry = byPatient.get(row.patientId) ?? {
          patientId: row.patientId,
          patientName: row.patientName,
          dueInr: 0,
          openVisits: 0,
          oldestVisitDate: row.visitDate,
          newestVisitDate: row.visitDate,
          items: [],
        };
        entry.dueInr += dueInr;
        entry.openVisits += 1;
        if (row.visitDate < entry.oldestVisitDate) entry.oldestVisitDate = row.visitDate;
        if (row.visitDate > entry.newestVisitDate) entry.newestVisitDate = row.visitDate;
        entry.items.push({
          id: row.id,
          visitDate: row.visitDate,
          tokenNo: row.tokenNo,
          doctorName: row.doctorName,
          dueInr,
          status: row.status,
          reminderSent: false,
          canRemind: Boolean(row.patientPhone) && !row.noWhatsApp,
        });
        byPatient.set(row.patientId, entry);
      }
      const patients = [...byPatient.values()]
        .map((row) => ({
          ...row,
          items: row.items.sort((a, b) => a.visitDate.localeCompare(b.visitDate) || a.tokenNo - b.tokenNo),
        }))
        .sort((a, b) => b.dueInr - a.dueInr || a.oldestVisitDate.localeCompare(b.oldestVisitDate));
      const topPatients = patients.slice(0, 80);
      // Reminder flags for visits shown on the first page (avoid N queries on huge lists).
      const remindTargets = topPatients.flatMap((row) => row.items.slice(0, 4));
      await Promise.all(
        remindTargets.map(async (item) => {
          item.reminderSent = await paymentReminderSent(clinic.id, item.id);
        }),
      );
      return {
        asOf: today,
        count: patients.length,
        amountInr: patients.reduce((sum, row) => sum + row.dueInr, 0),
        patients: topPatients,
      };
    },


    /** Unpaid visits (not booked) up to today — aging buckets + remind. Pro+. */
    async dueAgingList(staff: StaffRecord) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (!planLimitsFor(clinic).allowReports) {
        throw new AppError(403, "Due aging needs Pro or Enterprise.");
      }
      const today = getClinicToday(clinic.timezone || "Asia/Kolkata");
      const from = addDays(today, -90);
      const rows = await listClinicPendingPaymentAppointments(clinic.id, {
        fromDate: from,
        toDate: today,
        includeBooked: clinic.kind === "lab",
      });
      const items = [];
      for (const row of rows) {
        const fee = row.consultationFee ?? 0;
        const advance = row.advancePaidInr ?? 0;
        const dueInr = Math.max(0, fee - advance);
        if (dueInr <= 0) continue;
        const daysPastDue = Math.max(0, isoDateDiffDays(row.visitDate, today));
        items.push({
          id: row.id,
          visitDate: row.visitDate,
          daysPastDue,
          tokenNo: row.tokenNo,
          patientName: row.patientName,
          doctorName: row.doctorName,
          status: row.status,
          dueInr,
          reminderSent: false as boolean,
          canRemind: Boolean(row.patientPhone) && !row.noWhatsApp,
        });
      }
      items.sort((a, b) => b.daysPastDue - a.daysPastDue || b.dueInr - a.dueInr);
      // Reminder flags for the first page of open dues (avoid N queries on huge lists).
      const top = items.slice(0, 80);
      await Promise.all(
        top.map(async (row) => {
          row.reminderSent = await paymentReminderSent(clinic.id, row.id);
        }),
      );
      const buckets = { d0: 0, d1to7: 0, d8to30: 0, d31plus: 0 };
      let amountInr = 0;
      for (const row of items) {
        amountInr += row.dueInr;
        if (row.daysPastDue <= 0) buckets.d0 += 1;
        else if (row.daysPastDue <= 7) buckets.d1to7 += 1;
        else if (row.daysPastDue <= 30) buckets.d8to30 += 1;
        else buckets.d31plus += 1;
      }
      return { asOf: today, count: items.length, amountInr, buckets, items: top };
    },


    /** Owner/reception evening PDF: desk vs online per doctor. */
    async settlementPdf(staff: StaffRecord, date?: string) {
      assertDesk(staff);
      if (!canRunDesk(staff)) {
        throw new AppError(403, "Only the desk can download settlement.");
      }
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      const day = date && isValidIsoDate(date) ? date : getClinicToday(clinic.timezone || "Asia/Kolkata");
      const rows = await listClinicAppointments(clinic.id, { visitDate: day });
      const moneyOpts = { includeBookedPending: clinic.kind === "lab" };
      const totals = tallyDayMoney(rows, moneyOpts);
      const doctors = doctorSettlementRows(rows, moneyOpts);
      const { findDayClose } = await import("../../../repositories/day-close.repository.ts");
      const dayRow = await findDayClose(clinic.id, day);
      const expenses = dayRow?.expenses ?? [];
      const expensesTotalInr = dayRow?.expensesTotalInr ?? 0;
      const cashExpenses = expenses.filter((row) => row.mode === "cash").reduce((sum, row) => sum + row.amountInr, 0);
      const overpayOpen = rows
        .filter((row) => (row.overpayOpenInr ?? 0) > 0 && !row.overpayClearedAt)
        .reduce((sum, row) => sum + (row.overpayOpenInr ?? 0), 0);
      const { renderSettlementPdf } = await import("../settlement-pdf.service.ts");
      const pdf = await renderSettlementPdf({
        clinic,
        date: day,
        totals: {
          ...totals,
          expensesTotalInr,
          netExpectedCash: Math.max(0, totals.expectedCash - cashExpenses),
          overpayOpen,
        },
        doctors,
      });
      return { pdf, fileName: `settlement-${day}.pdf` };
    },
  };
}
