import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase } from "../db/database.ts";
import type { StaffRecord } from "../domain.ts";
import { insertClinic } from "../repositories/clinic.repository.ts";
import { insertPatientOrFindExisting } from "../repositories/patient.repository.ts";
import { createVisitOps } from "../services/clinic/queue/visit-ops.ts";

describe("visit history pages every visit, newest first", () => {
  const clinicId = crypto.randomUUID();
  const shah = crypto.randomUUID();
  const mehta = crypto.randomUUID();
  const ops = createVisitOps({} as never);
  const desk = { id: "s-desk", clinicId, role: "receptionist", name: "Desk", doctorId: null, deletedAt: null } as unknown as StaffRecord;
  const doctor = { id: "s-doc", clinicId, role: "doctor", name: "Dr. Mehta", doctorId: mehta, deletedAt: null } as unknown as StaffRecord;

  before(async () => {
    await openDatabase({ ephemeral: true });
    await insertClinic({ id: clinicId, slug: `hist-${clinicId.slice(0, 8)}`, name: "History Clinic", address: null, phone: null, turnAlertAhead: 2 } as never);
    await collection("doctors").insertMany([
      { _id: shah, clinicId, name: "Dr. Shah", avgConsultMinutes: 8 },
      { _id: mehta, clinicId, name: "Dr. Mehta", avgConsultMinutes: 8 },
    ] as never);
    const statuses = ["done", "no_show", "cancelled", "done", "booked"] as const;
    const sources = ["walkin", "whatsapp", "web"] as const;
    for (let index = 0; index < 30; index += 1) {
      const { patient } = await insertPatientOrFindExisting({
        id: crypto.randomUUID(),
        clinicId,
        name: index === 7 ? "Ramesh Solanki" : `Visitor ${String(index).padStart(2, "0")}`,
        firstName: "Visitor",
        lastName: String(index),
        gender: "male",
        phoneE164: `+9198200${String(20000 + index)}`,
        age: 40,
        guardianName: null,
        consentAt: new Date().toISOString(),
        consentVersion: "v1",
      });
      await collection("appointments").insertOne({
        _id: crypto.randomUUID(),
        clinicId,
        doctorId: index % 2 === 0 ? shah : mehta,
        patientId: patient.id,
        visitDate: `2026-11-${String(1 + (index % 28)).padStart(2, "0")}`,
        tokenNo: index + 1,
        priority: "normal",
        source: sources[index % 3],
        status: statuses[index % 5],
        arrivedAt: null,
        startedAt: null,
        completedAt: null,
        createdAt: new Date().toISOString(),
        paymentStatus: index % 4 === 0 ? "paid" : "pending",
        consultationFee: 300,
        deletedAt: null,
      } as never);
    }
    // A visit moved by a reschedule: the new booking stands for it, so it is not listed twice.
    await collection("appointments").insertOne({
      _id: crypto.randomUUID(), clinicId, doctorId: shah, patientId: "gone", visitDate: "2026-11-10", tokenNo: 99, priority: "normal",
      source: "walkin", status: "cancelled", arrivedAt: null, startedAt: null, completedAt: null, createdAt: new Date().toISOString(),
      rescheduledToDate: "2026-11-12", deletedAt: null,
    } as never);
  });
  after(async () => closeDatabase());

  const page = (staff: StaffRecord, input: Record<string, unknown> = {}) =>
    ops.visitHistory(staff, { fromDate: "2026-11-01", toDate: "2026-11-30", q: "", page: 1, pageSize: 20, ...input });

  test("newest first, every page reachable, rescheduled rows left out", async () => {
    const first = await page(desk);
    assert.equal(first.total, 30);
    assert.equal(first.items.length, 20);
    assert.equal(first.items[0]?.visitDate, "2026-11-28");
    const second = await page(desk, { page: 2 });
    assert.equal(second.items.length, 10);
    assert.ok(second.items.every((row) => row.visitDate <= first.items.at(-1)!.visitDate));
  });

  test("filters narrow the table and counts follow the other filters", async () => {
    const walkins = await page(desk, { source: "walkin", pageSize: 100 });
    assert.equal(walkins.total, 10);
    assert.ok(walkins.items.every((row) => row.source === "walkin"));
    assert.equal(walkins.bySource.whatsapp, 10, "source counts ignore the source filter");
    const done = await page(desk, { status: "done", pageSize: 100 });
    assert.equal(done.total, 12);
    assert.equal(done.byStatus.no_show, 6, "status counts ignore the status filter");
    const paid = await page(desk, { payment: "paid", pageSize: 100 });
    assert.ok(paid.items.every((row) => row.paymentStatus === "paid"));
    assert.equal(paid.total, 8);
  });

  test("search finds a name, a phone and a queue number", async () => {
    assert.equal((await page(desk, { q: "ramesh" })).items[0]?.patientName, "Ramesh Solanki");
    assert.equal((await page(desk, { q: "98200 20007" })).total, 1);
    const token = await page(desk, { q: "#8" });
    assert.ok(token.items.some((row) => row.tokenNo === 8));
    assert.ok(token.items.every((row) => row.patientPhoneMasked.startsWith("••••")));
  });

  test("a doctor sees only their own visits, and long ranges are refused", async () => {
    const own = await page(doctor, { doctorId: shah, pageSize: 100 });
    assert.equal(own.total, 15);
    assert.ok(own.items.every((row) => row.doctorId === mehta));
    await assert.rejects(page(desk, { fromDate: "2024-01-01" }), /up to a year/);
    await assert.rejects(page(desk, { fromDate: "2026-12-01" }), /after the end date/);
  });
});
