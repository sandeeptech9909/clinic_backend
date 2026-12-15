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
