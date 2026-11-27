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
  listPackages,
  listPatientMemberships,
  listStock,
  listStockMoves,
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
      const today = await todayFor(clinicId);
      const [packages, memberships] = await Promise.all([listPackages(clinicId), listMemberships(clinicId)]);
      const views = memberships.map((row) => membershipView(row, today));
      const active = views.filter((row) => row.state === "active");
      return {
        packages,
        memberships: views,
        summary: {
          active: active.length,
          expiringSoon: active.filter((row) => row.endsOn <= addDays(today, 30)).length,
          soldThisMonth: views.filter((row) => row.createdAt.slice(0, 7) === today.slice(0, 7) && row.status !== "cancelled").reduce((sum, row) => sum + row.price, 0),
        },
      };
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
      const today = await todayFor(clinicId);
      const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
      const [items, moves] = await Promise.all([listStock(clinicId), listStockMoves(clinicId, since)]);
      const views = items.map((item) => stockView(item, today));
      const todaySales = moves.filter((move) => move.reason === "sale" && move.at.slice(0, 10) >= addDays(today, -1));
      return {
        items: views,
        moves: moves.slice(0, 100),
        summary: {
          items: views.length,
          low: views.filter((item) => item.low).length,
          expiring: views.filter((item) => item.expiring).length,
          stockValue: views.reduce((sum, item) => sum + item.stock * item.price, 0),
          salesThisMonth: moves.filter((move) => move.reason === "sale").reduce((sum, move) => sum + move.amount, 0),
          salesRecent: todaySales.reduce((sum, move) => sum + move.amount, 0),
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
      const updated = await changeStock(clinicId, id, delta);
      if (!updated) throw new AppError(409, `Only ${item.stock} ${item.unit} of ${item.name} left`);
      if (input.reason === "purchase" && (input.batch || input.expiry)) {
        if (input.expiry && !isValidIsoDate(input.expiry)) throw new AppError(400, "Expiry is not a valid date");
        await saveStockItem({ ...updated, batch: text(input.batch, 40) ?? updated.batch, expiry: input.expiry || updated.expiry });
      }
      await insertStockMove({
        id: randomUUID(),
        clinicId,
        itemId: id,
        itemName: item.name,
        qty: delta,
        reason: input.reason,
        amount: input.reason === "sale" ? Math.round(qty * item.price * 100) / 100 : 0,
        note: text(input.note, 120),
        patientName: text(input.patientName, 60),
        at: new Date().toISOString(),
        byName: staff.name,
      });
      const fresh = (await findStockItem(clinicId, id))!;
      return stockView(fresh, await todayFor(clinicId));
    },

    // --- Attendance ---------------------------------------------------------------------------

    async attendance(staff: StaffRecord, month?: string) {
      const clinicId = assertStaff(staff);
      const today = await todayFor(clinicId);
      const monthKey = month && /^\d{4}-\d{2}$/.test(month) ? month : today.slice(0, 7);
      const from = `${monthKey}-01`;
      const to = addDays(addDays(from, 32).slice(0, 7) + "-01", -1);
      const rows = await listAttendance(clinicId, from, to);
      const mine = await findAttendance(clinicId, staff.id, today);
      if (staff.role !== "owner") {
        return { today, month: monthKey, me: mine ?? null, people: [], days: rows.filter((row) => row.staffId === staff.id) };
      }
      const people = (await listClinicStaff(clinicId))
        .filter((person) => person.role !== "superadmin")
        .map((person) => {
          const own = rows.filter((row) => row.staffId === person.id);
          return {
            staffId: person.id,
            name: person.name,
            role: person.role,
            present: own.filter((row) => row.mark === "present").length + own.filter((row) => row.mark === "half").length / 2,
            leave: own.filter((row) => row.mark === "leave").length,
            absent: own.filter((row) => row.mark === "absent").length,
            today: own.find((row) => row.date === today) ?? null,
          };
        });
      return { today, month: monthKey, me: mine ?? null, people, days: rows };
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
