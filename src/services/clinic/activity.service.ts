import type { StaffRecord } from "../../domain.ts";
import { collection, mongoOptions } from "../../db/database.ts";
import { ACTIONS, ACTIVITY_GROUPS, actionsInGroup, type ActivityGroup } from "../../lib/activity.ts";
import { clinicOf } from "../../lib/access.ts";
import { addDays, isValidIsoDate } from "../../lib/dates.ts";
import { AppError } from "../../lib/errors.ts";
import { listAudits } from "../../repositories/audit.repository.ts";

const PAGE_SIZE = 50;
const MAX_DAYS = 92;

/**
 * The owner's activity log: who did what and when (opened a patient's file, changed a bill,
 * cancelled a visit), with the patient or visit it was about, filtered by person, kind and dates.
 */
export function createActivityService() {
  return {
    async list(
      staff: StaffRecord,
      filter: { from: string; to: string; staffId?: string | null; group?: ActivityGroup | null; patientId?: string | null; page?: number },
    ) {
      if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can see the activity log");
      const clinicId = clinicOf(staff);
      if (!isValidIsoDate(filter.from) || !isValidIsoDate(filter.to) || filter.from > filter.to) throw new AppError(400, "Choose a valid date range");
      if (Math.round((Date.parse(filter.to) - Date.parse(filter.from)) / 86_400_000) > MAX_DAYS) throw new AppError(400, "Choose three months or less");
      const page = Math.max(0, Math.min(200, filter.page ?? 0));
      // Dates are the clinic's (India): a day runs from 18:30 UTC the evening before.
      const fromIso = new Date(`${filter.from}T00:00:00+05:30`).toISOString();
      const toIso = new Date(`${addDays(filter.to, 1)}T00:00:00+05:30`).toISOString();

      // A patient's trail: their own file, and every visit of theirs.
      let entityIds: string[] | null = null;
      if (filter.patientId) {
        const visits = await collection<{ _id: string }>("appointments")
          .find({ clinicId, patientId: filter.patientId } as never, mongoOptions())
          .project<{ _id: string }>({ _id: 1 })
          .limit(500)
          .toArray();
        entityIds = [filter.patientId, ...visits.map((row) => row._id)];
      }
      const { items, total } = await listAudits(
        clinicId,
        { from: fromIso, to: toIso, actor: filter.staffId ?? null, actions: filter.group ? actionsInGroup(filter.group) : null, entityId: null },
        page,
        PAGE_SIZE,
        entityIds,
      );

      // Names for people, patients, visits and doctors in this page.
      // Removed logins too, so old entries still say who did them.
      const staffRows = await collection<{ _id: string; name: string; role: string }>("staff")
        .find({ clinicId } as never, mongoOptions())
        .project<{ _id: string; name: string; role: string }>({ name: 1, role: 1 })
        .toArray();
      const people = new Map(staffRows.map((row) => [row._id, { name: row.name, role: row.role }]));
      const ids = (entity: string) => [...new Set(items.filter((row) => row.entity === entity && row.entityId).map((row) => row.entityId!))];
      const [visits, patients, doctors] = await Promise.all([
        collection<{ _id: string; patientId: string; tokenNo: number; visitDate: string; doctorId: string }>("appointments")
          .find({ _id: { $in: ids("appointment") }, clinicId } as never, mongoOptions())
          .project<{ _id: string; patientId: string; tokenNo: number; visitDate: string; doctorId: string }>({ patientId: 1, tokenNo: 1, visitDate: 1, doctorId: 1 })
          .toArray(),
        collection<{ _id: string; name: string }>("patients")
          .find({ _id: { $in: ids("patient") }, clinicId } as never, mongoOptions())
          .project<{ _id: string; name: string }>({ name: 1 })
          .toArray(),
        collection<{ _id: string; name: string }>("doctors").find({ clinicId } as never, mongoOptions()).project<{ _id: string; name: string }>({ name: 1 }).toArray(),
      ]);
      const visitPatients = await collection<{ _id: string; name: string }>("patients")
        .find({ _id: { $in: [...new Set(visits.map((row) => row.patientId))] }, clinicId } as never, mongoOptions())
        .project<{ _id: string; name: string }>({ name: 1 })
        .toArray();
      const patientName = new Map([...patients, ...visitPatients].map((row) => [row._id, row.name]));
      const visitById = new Map(visits.map((row) => [row._id, row]));
      const doctorName = new Map(doctors.map((row) => [row._id, row.name]));

      return {
        total,
        page,
        pageSize: PAGE_SIZE,
        groups: [...ACTIVITY_GROUPS],
        people: [...people.entries()].filter(([, person]) => person.role !== "superadmin").map(([id, person]) => ({ id, name: person.name, role: person.role })),
        items: items.map((row) => {
          const meta = ACTIONS[row.action];
          const visit = row.entity === "appointment" && row.entityId ? visitById.get(row.entityId) : undefined;
          const about =
            row.entity === "patient" && row.entityId
              ? { kind: "patient" as const, patientId: row.entityId, label: patientName.get(row.entityId) ?? "A deleted patient" }
              : visit
                ? { kind: "visit" as const, patientId: visit.patientId, label: `${patientName.get(visit.patientId) ?? "Patient"} · #${visit.tokenNo} · ${visit.visitDate}` }
                : row.entity === "doctor" && row.entityId
                  ? { kind: "doctor" as const, patientId: null, label: doctorName.get(row.entityId) ?? "A doctor" }
                  : row.entity === "staff" && row.entityId && people.get(row.entityId)
                    ? { kind: "staff" as const, patientId: null, label: people.get(row.entityId)!.name }
                    : null;
          const who = row.actor ? people.get(row.actor) : undefined;
          return {
            id: String(row._id),
            at: row.createdAt,
            action: row.action,
            label: meta?.label ?? row.action.replace(/_/g, " "),
            group: meta?.group ?? "settings",
            detail: row.detail ?? null,
            actor: row.actor ? { id: row.actor, name: who?.name ?? "A removed login", role: who?.role ?? null } : null,
            about,
          };
        }),
      };
    },
  };
}
