import { hasPermission } from "../../lib/permissions.ts";
import type { StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { addDays, isValidIsoDate } from "../../lib/dates.ts";
import { AppError } from "../../lib/errors.ts";
import { listDoctors } from "../../repositories/doctor.repository.ts";
import { billingVisits } from "../../repositories/report.repository.ts";

const MAX_DAYS = 366;
const MODES = ["cash", "upi", "card", "other", "online"] as const;
type Mode = (typeof MODES)[number];

export type BillingFilters = {
  from: string;
  to: string;
  doctorId?: string | null;
  status?: "paid" | "pending" | "free" | null;
  mode?: Mode | null;
  source?: "whatsapp" | "walkin" | "web" | null;
  /** What happened to the visit: seen, missed, cancelled, or still booked / in the clinic. */
  visit?: "done" | "no_show" | "cancelled" | "open" | null;
};

const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/**
 * Money for a period: what was billed, collected and is still owed, day by day, per doctor (with
 * each doctor's agreed share), by payment mode and by how the patient booked, and the visits
 * behind it. The owner sees the whole clinic; a doctor sees only their own patients.
 */
export function createBillingReportService() {
  return {
    async report(staff: StaffRecord, filters: BillingFilters) {
      const clinicId = clinicOf(staff);
      // Reception sees the clinic's billing only when the owner gave it Billing.
      const receptionAllowed = staff.role === "receptionist" && hasPermission(staff, "billing");
      if (staff.role !== "owner" && staff.role !== "doctor" && !receptionAllowed) throw new AppError(403, "Billing is for the clinic owner and doctors");
      if (staff.role === "doctor" && !staff.doctorId) throw new AppError(403, "This login is not linked to a doctor");
      const { from, to } = filters;
      if (!isValidIsoDate(from) || !isValidIsoDate(to) || from > to) throw new AppError(400, "Choose a valid date range");
      if (daysBetween(from, to) > MAX_DAYS) throw new AppError(400, "Choose a range of one year or less");
      // A doctor's own billing only, whatever doctor the page asked for.
      const doctorId = staff.role === "doctor" ? staff.doctorId! : filters.doctorId || null;

      const [visits, doctors] = await Promise.all([billingVisits(clinicId, from, to), listDoctors(clinicId)]);
      const modeOf = (row: (typeof visits)[number]): Mode => (row.online ? "online" : MODES.includes(row.paymentMode as Mode) ? (row.paymentMode as Mode) : "other");
      const rows = visits.filter(
        (row) =>
          (!doctorId || row.doctorId === doctorId) &&
          (!filters.status || row.paymentStatus === filters.status) &&
          (!filters.source || row.source === filters.source) &&
          (!filters.visit || (filters.visit === "open" ? !["done", "no_show", "cancelled"].includes(row.status) : row.status === filters.visit)) &&
          (!filters.mode || (row.paymentStatus === "paid" && modeOf(row) === filters.mode)),
      );

      // A paid visit is collected money, unless it was refunded; a seen visit not yet paid is owed.
      const collectedOf = (row: (typeof rows)[number]) => (row.paymentStatus === "paid" && !row.refunded ? row.fee : 0);
      const pendingOf = (row: (typeof rows)[number]) => (row.paymentStatus === "pending" && row.status === "done" ? Math.max(0, row.fee - row.advance) : 0);
      const billedOf = (row: (typeof rows)[number]) => (row.paymentStatus === "free" || row.status === "cancelled" || row.status === "no_show" ? (row.paymentStatus === "paid" ? row.fee : 0) : row.status === "done" || row.paymentStatus === "paid" ? row.fee : 0);

      const sum = (list: typeof rows, pick: (row: (typeof rows)[number]) => number) => list.reduce((total, row) => total + pick(row), 0);
      const counted = rows.filter((row) => row.status !== "cancelled");
      const paidRows = rows.filter((row) => row.paymentStatus === "paid" && !row.refunded);
      const summary = {
        visits: counted.length,
        seen: rows.filter((row) => row.status === "done").length,
        billed: sum(rows, billedOf),
        collected: sum(rows, collectedOf),
        pending: sum(rows, pendingOf),
        pendingVisits: rows.filter((row) => pendingOf(row) > 0).length,
        free: rows.filter((row) => row.paymentStatus === "free" && row.status !== "cancelled").length,
        refunded: sum(rows.filter((row) => row.refunded && row.paymentStatus === "paid"), (row) => row.fee),
        refundedVisits: rows.filter((row) => row.refunded).length,
        averagePerPaidVisit: paidRows.length ? Math.round(sum(paidRows, (row) => row.fee) / paidRows.length) : 0,
      };

      const days: Array<{ date: string; visits: number; billed: number; collected: number; pending: number }> = [];
      for (let day = from; day <= to; day = addDays(day, 1)) {
        const list = rows.filter((row) => row.date === day);
        days.push({ date: day, visits: list.filter((row) => row.status !== "cancelled").length, billed: sum(list, billedOf), collected: sum(list, collectedOf), pending: sum(list, pendingOf) });
      }

      const byDoctor = doctors
        .filter((doctor) => !doctorId || doctor.id === doctorId)
        .map((doctor) => {
          const list = rows.filter((row) => row.doctorId === doctor.id);
          const collected = sum(list, collectedOf);
          const share = doctor.payoutSharePercent;
          return {
            doctorId: doctor.id,
            name: doctor.name,
            visits: list.filter((row) => row.status !== "cancelled").length,
            seen: list.filter((row) => row.status === "done").length,
            billed: sum(list, billedOf),
            collected,
            pending: sum(list, pendingOf),
            sharePercent: share,
            doctorShare: share != null ? Math.round((collected * share) / 100) : null,
            clinicShare: share != null ? collected - Math.round((collected * share) / 100) : null,
          };
        })
        .filter((row) => row.visits > 0 || row.billed > 0 || !doctorId)
        .sort((a, b) => b.collected - a.collected);

      const byMode = MODES.map((mode) => {
        const list = paidRows.filter((row) => modeOf(row) === mode);
        return { mode, amount: sum(list, (row) => row.fee), visits: list.length };
      });
      const bySource = (["whatsapp", "walkin", "web"] as const).map((source) => {
        const list = rows.filter((row) => row.source === source);
        return { source, visits: list.filter((row) => row.status !== "cancelled").length, collected: sum(list, collectedOf) };
      });

      return {
        from,
        to,
        scope: staff.role === "doctor" ? ("doctor" as const) : ("clinic" as const),
        doctors: staff.role === "doctor" ? [] : doctors.map((doctor) => ({ id: doctor.id, name: doctor.name })),
        summary,
        days,
        byDoctor,
        byMode,
        bySource,
        rows: [...rows]
          .reverse()
          .slice(0, 1000)
          .map((row) => ({
            id: row.id,
            date: row.date,
            token: row.token,
            patientName: row.patientName,
            phoneLast4: row.phoneLast4,
            doctorName: row.doctorName,
            status: row.status,
            source: row.source,
            fee: row.fee,
            paymentStatus: row.paymentStatus,
            mode: row.paymentStatus === "paid" ? modeOf(row) : null,
            refunded: row.refunded,
            due: pendingOf(row),
          })),
        truncated: rows.length > 1000,
      };
    },
  };
}
