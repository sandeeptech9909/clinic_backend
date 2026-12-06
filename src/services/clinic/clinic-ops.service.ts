import { transaction } from "../../db/database.ts";
import { randomUUID } from "node:crypto";
import type { StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { addDays, getClinicToday, isValidIsoDate } from "../../lib/dates.ts";
import { AppError } from "../../lib/errors.ts";
import { cleanCareTools, effectiveCareTools, type CareTool } from "../../lib/care-tools.ts";
import {
  changeStock,
  findAttendance,
  findMembership,
  findPackage,
  findStockByName,
  findStockItem,
  insertStockMove,
  listAttendance,
  listMemberships,
  membershipSummary,
  listPackages,
  listPatientMemberships,
  listStock,
  listStockMoves,
  stockSales,
  stockTotals,
  saveAttendance,
  saveMembership,
  savePackage,
  saveStockItem,
  useMembershipVisit,
  type AttendanceDay,
  type CarePackage,
  type Membership,
  type StockItem,
  type StockMove,
} from "../../repositories/care.repository.ts";
import { findClinicById, updateClinic } from "../../repositories/clinic.repository.ts";
import { findPatient } from "../../repositories/patient.repository.ts";
import { listClinicStaff } from "../../repositories/staff.repository.ts";
import { listDoctors, listLeaves, listSchedules, setDoctorDuty } from "../../repositories/doctor.repository.ts";
import { clinicOpenWindowsForDate } from "./booking.service.ts";
import { monthReport, salaryFor, weekdayOfIso, workingDaysInMonth, type DayRecord, type Shift } from "../../lib/attendance-rules.ts";
import { renderSalarySlipPdf } from "./salary-slip-pdf.service.ts";

const PAY_MODES = ["cash", "upi", "card", "other"] as const;
type PayMode = (typeof PAY_MODES)[number];

function assertOwner(staff: StaffRecord) {
  if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can do that");
  return clinicOf(staff);
}

/** The front desk: owner and reception, and a doctor who runs the clinic alone. */
function assertDesk(staff: StaffRecord) {
  if (staff.role === "owner" || staff.role === "receptionist" || (staff.role === "doctor" && staff.soloDesk)) return clinicOf(staff);
  throw new AppError(403, "Only the front desk can do that");
}

function assertStaff(staff: StaffRecord) {
  if (staff.role === "superadmin") throw new AppError(403, "A clinic account is required");
  return clinicOf(staff);
}

async function assertTool(clinicId: string, tool: CareTool, label: string) {
  const clinic = await findClinicById(clinicId);
  if (clinic && !effectiveCareTools(clinic).includes(tool)) {
    throw new AppError(403, `${label} is switched off for this clinic. The owner can turn it on in Settings → Care tools.`);
  }
}

async function todayFor(clinicId: string) {
  const clinic = await findClinicById(clinicId);
  return getClinicToday(clinic?.timezone || "Asia/Kolkata");
}

const money = (value: number) => Math.max(0, Math.round(value));
const text = (value: string | null | undefined, max: number) => value?.replace(/\s+/g, " ").trim().slice(0, max) || null;

function membershipView(row: Membership, today: string) {
  const used = row.uses.length;
  const expired = row.endsOn < today;
  return {
    ...row,
    used,
    left: row.visitsTotal == null ? null : Math.max(0, row.visitsTotal - used),
    state: row.status === "cancelled" ? "cancelled" : expired ? "expired" : row.visitsTotal != null && used >= row.visitsTotal ? "used_up" : "active",
  } as const;
}

function stockView(item: StockItem, today: string) {
  return {
    ...item,
    low: item.stock <= item.reorderAt,
    expiring: item.expiry ? item.expiry <= addDays(today, 60) : false,
    expired: item.expiry ? item.expiry < today : false,
  };
}

/**
 * The clinic's business side beyond the visit fee: packages and memberships (a family health card),
 * the medicine stock at the clinic's own counter, and who came to work.
 */
/** "2026-11-28T03:40:00Z" → "09:10" on the clinic's clock. */
function clinicClock(iso: string | null, timeZone: string) {
  if (!iso) return null;
  return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone }).format(new Date(iso));
}

const minutesToClock = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/**
 * Everyone's (or one person's) month: doctors work their weekly hours; reception works the shift
 * and days saved on their details, or the clinic's open hours when none are saved.
 */
async function attendanceReports(clinicId: string, month: string, today: string, onlyStaffId: string | null) {
  const clinic = await findClinicById(clinicId);
  if (!clinic) throw new AppError(404, "Clinic not found");
  const timeZone = clinic.timezone || "Asia/Kolkata";
  const from = `${month}-01`;
  const to = addDays(addDays(from, 32).slice(0, 7) + "-01", -1);
  const allRows = await listAttendance(clinicId, from, to);
  const people = (await listClinicStaff(clinicId)).filter(
    (person) => (person.role === "receptionist" || person.role === "doctor" || person.role === "collector") && (!onlyStaffId || person.id === onlyStaffId),
  );
  const doctors = await listDoctors(clinicId);
  const closed = (date: string) => clinicOpenWindowsForDate(clinic, date) === "closed";
  const clinicHours = (date: string): Shift => {
    const windows = clinicOpenWindowsForDate(clinic, date);
    if (windows === "closed") return null;
    if (windows === "open24") return { start: "00:00", end: "23:59" };
    if (windows.length === 0) return null;
    return { start: minutesToClock(Math.min(...windows.map((w) => w.open))), end: minutesToClock(Math.max(...windows.map((w) => w.close))) };
  };
  const reports = [];
  for (const person of people) {
    const doctor = person.role === "doctor" ? doctors.find((row) => row.staffId === person.id) : undefined;
    const schedules = doctor ? await listSchedules(doctor.id) : [];
    const profile = person.profile ?? null;
    const shiftFor = (date: string): Shift => {
      const weekday = weekdayOfIso(date);
      if (person.role === "doctor") {
        const rows = schedules.filter((row) => row.weekday === weekday);
        if (!rows.length) return null;
        return { start: rows.map((row) => row.startTime).sort()[0]!, end: rows.map((row) => row.endTime).sort().at(-1)! };
      }
      if (profile?.workDays && !profile.workDays.includes(weekday)) return null;
      if (profile?.shiftStart && profile.shiftEnd) return closed(date) ? null : { start: profile.shiftStart, end: profile.shiftEnd };
      return clinicHours(date);
    };
    const records: DayRecord[] = allRows
      .filter((row) => row.staffId === person.id)
      .map((row) => ({ date: row.date, inTime: clinicClock(row.inAt, timeZone), outTime: clinicClock(row.outAt, timeZone), mark: row.mark, note: row.note }));
    // A doctor's leave (saved on their hours) is leave here too, unless the day was marked otherwise.
    if (doctor) {
      for (const leave of await listLeaves(doctor.id)) {
        const date = leave.leaveDate.slice(0, 10);
        if (date < from || date > to || records.some((row) => row.date === date)) continue;
        records.push({ date, inTime: null, outTime: null, mark: "leave", note: leave.reason ?? "Leave" });
      }
    }
    // Without a joining date, count from the day the login was made.
    const joinedOn = profile?.joinedOn ?? person.createdAt?.slice(0, 10) ?? null;
    const { days, summary } = monthReport({ month, today, records, shiftFor, closed, joinedOn, missingIsAbsent: person.role !== "doctor" });
    const workingDays = workingDaysInMonth(month, (date) => (joinedOn && date < joinedOn ? null : shiftFor(date)), closed);
    const idLine = profile?.idProofType && profile.idProofNumber ? `${profile.idProofType === "aadhaar" ? "Aadhaar" : profile.idProofType.toUpperCase()} ${profile.idProofNumber}` : null;
    reports.push({
      staffId: person.id,
      name: person.name,
      role: person.role,
      email: person.email,
      mobile: profile?.mobile ?? null,
      joinedOn,
      idLine,
      shiftLabel: person.role === "doctor" ? "Weekly hours" : profile?.shiftStart && profile.shiftEnd ? `${profile.shiftStart}–${profile.shiftEnd}` : "Clinic hours",
      summary,
      days,
      today: days.find((day) => day.date === today) ?? null,
      pay: profile?.salary ? salaryFor(profile.salary, workingDays, summary) : null,
      // Older screens read these three.
      present: summary.present + summary.half / 2,
      leave: summary.leave,
      absent: summary.absent,
    });
  }
  return { reports, rows: allRows };
}

export function createClinicOpsService() {
  return {
    /** The owner picks the specialty tools; null goes back to what the specialties suggest. */
    async setCareTools(staff: StaffRecord, careTools: string[] | null) {
      const clinicId = assertOwner(staff);
      await updateClinic(clinicId, { careTools: cleanCareTools(careTools) });
      const clinic = await findClinicById(clinicId);
      return { careTools: clinic ? effectiveCareTools(clinic) : [], custom: Array.isArray(clinic?.careTools) };
    },

    // --- Packages and memberships ------------------------------------------------------------

    async packages(staff: StaffRecord) {
      const clinicId = assertStaff(staff);
      const timezone = (await findClinicById(clinicId))?.timezone || "Asia/Kolkata";
      const today = getClinicToday(timezone);
      const [packages, memberships, summary] = await Promise.all([
        listPackages(clinicId), listMemberships(clinicId), membershipSummary(clinicId, today, addDays(today, 30), timezone),
      ]);
      return { packages, memberships: memberships.map((row) => membershipView(row, today)), summary };
    },

    async savePackage(
      staff: StaffRecord,
      id: string | null,
      input: { name: string; price: number; visits: number | null; validityDays: number; members: number; discountPercent: number; description?: string | null; active: boolean },
    ) {
      const clinicId = assertOwner(staff);
      await assertTool(clinicId, "packages", "Packages and memberships");
      const existing = id ? await findPackage(clinicId, id) : undefined;
      if (id && !existing) throw new AppError(404, "Package not found");
      const name = text(input.name, 60);
      if (!name) throw new AppError(400, "Give the package a name");
      const row: CarePackage = {
        id: existing?.id ?? randomUUID(),
        clinicId,
        name,
        price: money(input.price),
        visits: input.visits == null ? null : Math.max(1, Math.min(500, Math.round(input.visits))),
        validityDays: Math.max(1, Math.min(1830, Math.round(input.validityDays))),
        members: Math.max(1, Math.min(10, Math.round(input.members))),
        discountPercent: Math.max(0, Math.min(100, Math.round(input.discountPercent))),
        description: text(input.description, 300),
        active: input.active,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      };
      await savePackage(row);
      return row;
    },

    async sellMembership(staff: StaffRecord, input: { packageId: string; patientId: string; memberNames: string[]; startsOn?: string | null; paidMode: PayMode }) {
      const clinicId = assertDesk(staff);
      await assertTool(clinicId, "packages", "Packages and memberships");
      const pkg = await findPackage(clinicId, input.packageId);
      if (!pkg || !pkg.active) throw new AppError(404, "Package not found");
      const patient = await findPatient(clinicId, input.patientId);
      if (!patient) throw new AppError(404, "Patient not found");
      if (!PAY_MODES.includes(input.paidMode)) throw new AppError(400, "Pick how they paid");
      const today = await todayFor(clinicId);
      const startsOn = input.startsOn && isValidIsoDate(input.startsOn) ? input.startsOn : today;
      const names = [patient.name, ...input.memberNames.map((name) => text(name, 60)).filter((name): name is string => Boolean(name))];
      const memberNames = [...new Set(names)].slice(0, pkg.members);
      const row: Membership = {
        id: randomUUID(),
        clinicId,
        packageId: pkg.id,
        packageName: pkg.name,
        holderPatientId: patient.id,
        holderName: patient.name,
        phoneLast4: patient.phoneE164.slice(-4),
        memberNames,
        startsOn,
        endsOn: addDays(startsOn, pkg.validityDays - 1),
        visitsTotal: pkg.visits,
        uses: [],
        discountPercent: pkg.discountPercent,
        price: pkg.price,
        paidMode: input.paidMode,
        status: "active",
        createdAt: new Date().toISOString(),
        createdBy: staff.name,
      };
      await saveMembership(row);
      return membershipView(row, today);
    },

    async useVisit(staff: StaffRecord, membershipId: string, input: { memberName: string; note?: string | null }) {
      const clinicId = assertDesk(staff);
      const row = await findMembership(clinicId, membershipId);
      if (!row) throw new AppError(404, "Membership not found");
      const today = await todayFor(clinicId);
      const view = membershipView(row, today);
      if (view.state !== "active") throw new AppError(400, view.state === "expired" ? "This membership has expired" : view.state === "used_up" ? "All visits on this card are used" : "This membership is cancelled");
      if (today < row.startsOn) throw new AppError(400, "This membership has not started yet");
      const member = row.memberNames.find((name) => name.toLowerCase() === input.memberName.trim().toLowerCase());
      if (!member) throw new AppError(400, "That person is not on this card");
      const use = { id: randomUUID(), date: today, memberName: member, note: text(input.note, 120), by: staff.name };
      if (!(await useMembershipVisit(clinicId, row.id, use, row.visitsTotal))) throw new AppError(409, "All visits on this card are used");
      return membershipView({ ...row, uses: [...row.uses, use] }, today);
    },

    async cancelMembership(staff: StaffRecord, membershipId: string) {
      const clinicId = assertOwner(staff);
      const row = await findMembership(clinicId, membershipId);
      if (!row) throw new AppError(404, "Membership not found");
      row.status = "cancelled";
      await saveMembership(row);
      return membershipView(row, await todayFor(clinicId));
    },

    async patientMemberships(staff: StaffRecord, patientId: string) {
      const clinicId = assertStaff(staff);
      const today = await todayFor(clinicId);
      return { memberships: (await listPatientMemberships(clinicId, patientId)).map((row) => membershipView(row, today)) };
    },

    // --- Pharmacy stock -----------------------------------------------------------------------

    async stock(staff: StaffRecord) {
      const clinicId = assertStaff(staff);
      const timezone = (await findClinicById(clinicId))?.timezone || "Asia/Kolkata";
      const today = getClinicToday(timezone);
      const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
      const [items, moves, sales, totals] = await Promise.all([
        listStock(clinicId), listStockMoves(clinicId, since), stockSales(clinicId, since, addDays(today, -1), timezone),
        stockTotals(clinicId, addDays(today, 60)),
      ]);
      const views = items.map((item) => stockView(item, today));
      return {
        items: views,
        moves: moves.slice(0, 100),
        summary: {
          ...totals,
          ...sales,
        },
      };
    },

    async saveStockItem(
      staff: StaffRecord,
      id: string | null,
      input: { name: string; unit: string; reorderAt: number; price: number; batch?: string | null; expiry?: string | null; openingStock?: number },
    ) {
      const clinicId = assertDesk(staff);
      await assertTool(clinicId, "pharmacy", "Pharmacy stock");
      const name = text(input.name, 80);
      if (!name) throw new AppError(400, "Enter the medicine name");
      if (input.expiry && !isValidIsoDate(input.expiry)) throw new AppError(400, "Expiry is not a valid date");
      const nameKey = name.toLowerCase();
      const existing = id ? await findStockItem(clinicId, id) : await findStockByName(clinicId, nameKey);
      if (id && !existing) throw new AppError(404, "Medicine not found");
      if (!id && existing) throw new AppError(409, `${existing.name} is already in stock. Add a purchase to it instead.`);
      const item: StockItem = {
        id: existing?.id ?? randomUUID(),
        clinicId,
        name,
        nameKey,
        unit: text(input.unit, 20) ?? "strip",
        stock: existing?.stock ?? 0,
        reorderAt: Math.max(0, Math.round(input.reorderAt)),
        price: Math.max(0, Math.round(input.price * 100) / 100),
        batch: text(input.batch, 40),
        expiry: input.expiry || null,
        active: true,
        updatedAt: new Date().toISOString(),
      };
      await saveStockItem(item);
      if (!existing && input.openingStock && input.openingStock > 0) {
        return this.moveStock(staff, item.id, { qty: input.openingStock, reason: "purchase", note: "Opening stock" });
      }
      return stockView(item, await todayFor(clinicId));
    },

    async removeStockItem(staff: StaffRecord, id: string) {
      const clinicId = assertOwner(staff);
      const item = await findStockItem(clinicId, id);
      if (!item) throw new AppError(404, "Medicine not found");
      await saveStockItem({ ...item, active: false, updatedAt: new Date().toISOString() });
      return { ok: true as const };
    },

    /** Purchase adds; sale and expired take away (never below zero); adjust sets the count right. */
    async moveStock(
      staff: StaffRecord,
      id: string,
      input: { qty: number; reason: StockMove["reason"]; note?: string | null; patientName?: string | null; batch?: string | null; expiry?: string | null },
    ) {
      const clinicId = assertDesk(staff);
      const item = await findStockItem(clinicId, id);
      if (!item || !item.active) throw new AppError(404, "Medicine not found");
      const qty = Math.round(input.qty);
      if (!Number.isFinite(qty) || qty === 0 || Math.abs(qty) > 100_000) throw new AppError(400, "Enter a quantity");
      if (input.reason !== "adjust" && qty < 0) throw new AppError(400, "Enter a quantity above zero");
      const delta = input.reason === "purchase" ? qty : input.reason === "adjust" ? qty : -qty;
      if (input.reason === "purchase" && input.expiry && !isValidIsoDate(input.expiry)) {
        throw new AppError(400, "Expiry is not a valid date");
      }
      await transaction(async () => {
        const updated = await changeStock(clinicId, id, delta);
        if (!updated) throw new AppError(409, `Only ${item.stock} ${item.unit} of ${item.name} left`);
        if (input.reason === "purchase" && (input.batch || input.expiry)) {
          await saveStockItem({ ...updated, batch: text(input.batch, 40) ?? updated.batch, expiry: input.expiry || updated.expiry });
        }
        await insertStockMove({
          id: randomUUID(),
          clinicId,
          itemId: id,
          itemName: updated.name,
          qty: delta,
          reason: input.reason,
          amount: input.reason === "sale" ? Math.round(qty * updated.price * 100) / 100 : 0,
          note: text(input.note, 120),
          patientName: text(input.patientName, 60),
          at: new Date().toISOString(),
          byName: staff.name,
        });
      });
      const fresh = (await findStockItem(clinicId, id))!;
      return stockView(fresh, await todayFor(clinicId));
    },

    // --- Attendance ---------------------------------------------------------------------------

    /**
     * The month's attendance against each person's shift: late, early, half days, leave and
     * days missed, hours, and (owner only) the month's pay. Everyone else sees only their own.
     */
    async attendance(staff: StaffRecord, month?: string) {
      const clinicId = assertStaff(staff);
      const today = await todayFor(clinicId);
      const monthKey = month && /^\d{4}-\d{2}$/.test(month) ? month : today.slice(0, 7);
      const { reports, rows } = await attendanceReports(clinicId, monthKey, today, staff.role === "owner" ? null : staff.id);
      const mine = rows.find((row) => row.staffId === staff.id && row.date === today) ?? null;
      if (staff.role !== "owner") {
        const own = reports[0] ?? null;
        return { today, month: monthKey, me: mine, people: [], days: rows, report: own ? { ...own, pay: null } : null };
      }
      return { today, month: monthKey, me: mine, people: reports, days: rows, report: null };
    },

    /** Owner only: one person's salary slip for a month, as a PDF. */
    async salarySlip(staff: StaffRecord, staffId: string, month: string) {
      const clinicId = assertOwner(staff);
      if (!/^\d{4}-\d{2}$/.test(month)) throw new AppError(400, "Choose a month");
      const today = await todayFor(clinicId);
      const { reports } = await attendanceReports(clinicId, month, today, staffId);
      const report = reports[0];
      if (!report) throw new AppError(404, "Staff member not found");
      if (!report.pay) throw new AppError(400, "Add their monthly salary in Reception → Edit first.");
      const clinic = (await findClinicById(clinicId))!;
      const bytes = await renderSalarySlipPdf({
        clinic,
        person: { name: report.name, role: report.role, email: report.email, mobile: report.mobile, joinedOn: report.joinedOn, idLine: report.idLine },
        month,
        summary: report.summary,
        pay: report.pay,
        generatedOn: new Date(`${today}T00:00:00Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }),
      });
      return { bytes, fileName: `salary-slip-${report.name.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-${month}.pdf` };
    },

    /** Everyone taps In when they arrive and Out when they leave; the time is the server's. */
    async punch(staff: StaffRecord, action: "in" | "out") {
      const clinicId = assertStaff(staff);
      await assertTool(clinicId, "attendance", "Staff attendance");
      const today = await todayFor(clinicId);
      const now = new Date().toISOString();
      const day = (await findAttendance(clinicId, staff.id, today)) ?? {
        clinicId,
        staffId: staff.id,
        staffName: staff.name,
        role: staff.role,
        date: today,
        inAt: null,
        outAt: null,
        mark: "present" as const,
        note: null,
      };
      if (action === "in") {
        if (day.inAt) throw new AppError(409, "Already marked in today");
        day.inAt = now;
        day.mark = "present";
      } else {
        if (!day.inAt) throw new AppError(400, "Mark in first");
        day.outAt = now;
      }
      await saveAttendance(day);
      // A doctor's Mark in puts them on duty, and Mark out takes them off: one tap, not two.
      if (staff.role === "doctor" && staff.doctorId) await setDoctorDuty(clinicId, staff.doctorId, action === "in");
      return day;
    },

    /** The owner marks a day for someone: leave, absent, half day, or present. */
    async markDay(staff: StaffRecord, input: { staffId: string; date: string; mark: AttendanceDay["mark"]; note?: string | null }) {
      const clinicId = assertOwner(staff);
      if (!isValidIsoDate(input.date)) throw new AppError(400, "Pick a date");
      const person = (await listClinicStaff(clinicId)).find((row) => row.id === input.staffId);
      if (!person) throw new AppError(404, "Staff member not found");
      const day = (await findAttendance(clinicId, person.id, input.date)) ?? {
        clinicId,
        staffId: person.id,
        staffName: person.name,
        role: person.role,
        date: input.date,
        inAt: null,
        outAt: null,
        mark: "present" as const,
        note: null,
      };
      day.mark = input.mark;
      day.note = text(input.note, 120);
      await saveAttendance(day);
      return day;
    },
  };
}
