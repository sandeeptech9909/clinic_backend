import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { openDatabase, seedIfEmpty, closeDatabase, collection } from "../db/database.ts";
import { findStaffByEmail } from "../repositories/staff.repository.ts";
import { createDentalLabService } from "../services/dental-lab/dental-lab.service.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import { findDentalInvoice, findDentalCase } from "../repositories/dental-lab.repository.ts";
import type { StaffRecord } from "../domain.ts";
const service = createDentalLabService(
  createNotificationService(
    {
      async send() {
        return { id: "mock" };
      },
    },
    "http://localhost:3000",
    { enqueue: async () => {} },
  ),
  "test-secret-test-secret-test-secret",
  "http://localhost:4000",
);
let owner: StaffRecord, clientId: string, rateId: string;
before(async () => {
  await openDatabase({ ephemeral: true });
  await seedIfEmpty({ demo: true, demoDentalLab: true });
  owner = (await findStaffByEmail("lab@citylab.test"))!;
  clientId = (await service.addClient(owner, { name: "Demo Dentist" })).id;
  rateId = (await service.saveRate(owner, null, { name: "Crown", unit: "tooth", rate: 1000, warrantyMonths: 12 })).id;
});
after(async () => closeDatabase());
const make = () => service.labAddCase(owner, { clientId, rateId, patientName: "Demo Patient", teeth: [11] });
const bill = async () =>
  service.createInvoice(owner, { clientId, caseIds: [], extraItems: [{ service: "Crown", rate: 1000, units: 1 }], send: true });
test("two concurrent receipts, replay and invalid future date", async () => {
  const row = await bill();
  const a = { amount: 300, mode: "cash" as const, key: randomUUID() };
  await Promise.all([
    service.labRecordPayment(owner, row.id, a),
    service.labRecordPayment(owner, row.id, { ...a, key: randomUUID(), amount: 400 }),
  ]);
  const saved = await service.labRecordPayment(owner, row.id, a);
  assert.equal(saved.paid, 700);
  assert.equal(saved.balance, 300);
  assert.equal(saved.payments.length, 2);
  await assert.rejects(service.labRecordPayment(owner, row.id, { amount: 100, mode: "cash", date: "2099-01-01" }), /future/);
});
test("one dispatch wins, rework keeps the original challan and clears delivery proof", async () => {
  const item = await make();
  const dispatch = () => service.dispatchItems(owner, { caseIds: [item.id], mode: "own" });
  const results = await Promise.allSettled([dispatch(), dispatch()]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const trip = (await findDentalCase(item.id))!.dispatch!;
  await assert.rejects(service.deliverItems(owner, { caseIds: [item.id] }), /receiver/);
  await service.deliverItems(owner, { caseIds: [item.id], receivedBy: "Original" });
  await service.setCaseStatus(owner, item.id, { status: "rework" });
  await dispatch();
  const row = (await findDentalCase(item.id))!;
  assert.equal(row.receivedBy, null);
  assert.equal(row.deliveredAt, null);
  assert.equal(row.trips?.length, 2);
  assert.ok((await service.dispatchChallan(owner, trip.id)).pdf.length);
});
test("one shared identity, agreed rate and accurate date on an early invoice", async () => {
  const row = await service.labAddCase(owner, {
    clientId,
    patientName: "Sample",
    rateId,
    teeth: [11],
    moreItems: [{ rateId, teeth: [17] }],
  });
  await service.editCase(owner, row.id, { rateId, patientName: "Correction", teeth: [11] });
  const sibling = (await findDentalCase(row.items[1]!.id))!;
  assert.equal(sibling.patientName, "Correction");
  assert.deepEqual(sibling.teeth, [17]);
  await service.saveRate(owner, rateId, { name: "Crown", unit: "tooth", rate: 1500 });
  const draft = await service.createInvoice(owner, { clientId, caseIds: [row.id] });
  assert.equal(draft.total, 1000);
  assert.equal(draft.items[0]!.deliveryDate, null);
});
test("advance, credit note, reversal and refund reconcile without retrying the same entry twice", async () => {
  const b = await bill();
  const a = { action: "advance" as const, id: clientId, key: randomUUID(), amount: 400, note: "Deposit" };
  await service.workCommand(owner, a);
  await service.workCommand(owner, a);
  await service.workCommand(owner, { ...a, id: b.id, key: randomUUID(), action: "apply", amount: 300 });
  await service.workCommand(owner, { ...a, id: b.id, key: randomUUID(), action: "credit", amount: 200 });
  const paid = await service.labRecordPayment(owner, b.id, { amount: 500, mode: "cash" });
  assert.equal(paid.balance, 0);
  await service.workCommand(owner, {
    ...a,
    id: b.id,
    key: randomUUID(),
    action: "refund",
    receipt: paid.payments[2]!.id,
    amount: 100,
  });
  await service.workCommand(owner, {
    ...a,
    id: b.id,
    key: randomUUID(),
    action: "reversal",
    receipt: paid.payments[0]!.id,
    amount: 300,
  });
  assert.equal((await findDentalInvoice(b.id))?.balance, 400);
  assert.equal((await service.workBoard(owner)).customers.find((c) => c.id === clientId)?.advance, 400);
});
test("credit limit, opening balance and large clinic ledger", async () => {
  const c = await service.addClient(owner, { name: "Ledger" });
  const a = { id: c.id, key: randomUUID(), amount: 100, note: "Opening", action: "opening" as const };
  await service.workCommand(owner, a);
  await service.workCommand(owner, { ...a, key: randomUUID(), action: "limit", amount: 150 });
  await assert.rejects(
    service.createInvoice(owner, {
      clientId: c.id,
      caseIds: [],
      extraItems: [{ service: "Work", rate: 100, units: 1 }],
      send: true,
    }),
    /credit limit/,
  );
  const col = collection<{ _id: string; clientId: string; invoiceNo: string }>("dental_lab_invoices");
  const orig = await col.findOne({ clientId: c.id });
  await col.insertMany(Array.from({ length: 300 }, (_, i) => ({ ...orig!, _id: randomUUID(), invoiceNo: "DEMO" + i })));
  const list = await service.labInvoices(owner, { clientId: c.id });
  assert.equal(list.invoices.length, 301);
  assert.equal(
    list.invoices.reduce((n, r) => n + r.balance, 0),
    30100,
  );
});
test("a new lab starts with ready items: own IDs, no price until the lab sets one, and no bill before that", async () => {
  const { rates, readyItemsLeft } = await service.rates(owner);
  assert.equal(readyItemsLeft, 0);
  const codes = rates.map((row) => row.itemCode);
  assert.ok(codes.every((code) => /^[A-Z0-9]+-IT-\d{3}$/.test(code ?? "")));
  assert.equal(new Set(codes).size, rates.length, "every item has its own ID");
  const crown = rates.find((row) => row.name === "Zirconia crown")!;
  assert.deepEqual([crown.needsPrice, crown.rate, crown.labId], [true, 0, owner.clinicId]);

  const order = await service.labAddCase(owner, { clientId, rateId: crown.id, patientName: "No Price", teeth: [11, 21] });
  await assert.rejects(service.createInvoice(owner, { clientId, caseIds: [order.id] }), /Enter the price of Zirconia crown/);
  // A price typed on the bill is enough, and counts only there.
  const typed = await service.createInvoice(owner, { clientId, caseIds: [order.id], prices: { [order.id]: 2100 } });
  assert.deepEqual([typed.items[0]!.rate, typed.total], [2100, 2100 * typed.items[0]!.units]);
  assert.equal((await service.rates(owner)).rates.find((row) => row.id === crown.id)!.needsPrice, true);
  await service.cancelInvoice(owner, typed.id);

  // Typing the same item by hand prices the ready one: no second line, same ID.
  const priced = await service.saveRate(owner, null, { name: "zirconia crown", material: "Zirconia", unit: "tooth", rate: 2500 });
  assert.deepEqual([priced.id, priced.itemCode, priced.needsPrice], [crown.id, crown.itemCode, false]);
  const invoice = await service.createInvoice(owner, { clientId, caseIds: [order.id] });
  assert.equal(invoice.total, 5000, "the waiting order is billed at the price set later");

  // Renamed for this lab: the ID stays, and "add ready items" does not bring the old name back.
  const renamed = await service.saveRate(owner, crown.id, { name: "Zirconia premium", unit: "tooth", rate: 3000 });
  assert.equal(renamed.itemCode, crown.itemCode);
  assert.equal((await service.addReadyItems(owner)).rates.length, rates.length);
});
test("two first visits at once add the ready items once; a lab with its own list is left alone until it asks", async () => {
  const other = { ...owner, clinicId: "ready-lab" };
  await collection("clinics").insertOne({ ...(await collection("clinics").findOne({ _id: owner.clinicId } as never)), _id: "ready-lab", id: "ready-lab", name: "Ready Lab", slug: "ready-lab", code: "ready-lab" } as never);
  await Promise.all([service.rates(other), service.rates(other), service.rates(other)]);
  const { rates } = await service.rates(other);
  assert.equal(new Set(rates.map((row) => row.name)).size, rates.length);
  assert.equal(rates.find((row) => row.name === "Zirconia crown")!.needsPrice, true, "another lab's price does not reach this lab");

  await collection("dental_lab_rates").deleteMany({ labId: "ready-lab" });
  await collection("dental_lab_rates").insertOne({ _id: "old-1", labId: "ready-lab", name: "Zirconia crown", material: null, unit: "tooth", rate: 1800, active: true, createdAt: "2026-01-01T00:00:00.000Z" } as never);
  const old = await service.rates(other);
  assert.equal(old.rates.length, 1);
  assert.match(old.rates[0]!.itemCode!, /-IT-\d{3}$/, "an old item gets its ID");
  assert.equal(old.readyItemsLeft, 17);
  const filled = await service.addReadyItems(other);
  assert.equal(filled.rates.length, 18);
  assert.equal(filled.rates.find((row) => row.id === "old-1")!.rate, 1800);
});
