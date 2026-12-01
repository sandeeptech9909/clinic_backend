import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, openDatabase } from "../db/database.ts";
import { insertClinic } from "../repositories/clinic.repository.ts";
import { insertPatientOrFindExisting, pagePatients } from "../repositories/patient.repository.ts";

describe("the patients list pages in the database", () => {
  const clinicId = crypto.randomUUID();

  before(async () => {
    await openDatabase({ ephemeral: true });
    await insertClinic({ id: clinicId, slug: `page-${clinicId.slice(0, 8)}`, name: "Paging Clinic", address: null, phone: null, turnAlertAhead: 2 } as never);
    for (let index = 0; index < 55; index += 1) {
      await insertPatientOrFindExisting({
        id: crypto.randomUUID(),
        clinicId,
        name: `Patient ${String(index).padStart(2, "0")}`,
        firstName: "Patient",
        lastName: String(index).padStart(2, "0"),
        gender: index % 3 === 0 ? "female" : index % 3 === 1 ? "male" : null,
        phoneE164: `+9198700${String(10000 + index)}`,
        age: 20 + index,
        guardianName: null,
        consentAt: new Date().toISOString(),
        consentVersion: "v1",
      });
    }
  });
  after(async () => closeDatabase());

  const page = (input: Partial<Parameters<typeof pagePatients>[1]> = {}) =>
    pagePatients(clinicId, { query: "", gender: "all", sort: "name-asc", page: 1, pageSize: 20, ...input });

  test("every patient is reachable, not only the first forty", async () => {
    const third = await page({ page: 3 });
    assert.equal(third.total, 55);
    assert.equal(third.rows.length, 15);
    assert.equal(third.rows.at(-1)?.name, "Patient 54");
  });

  test("filters and counts cover the whole search, sorting happens in the database", async () => {
    const women = await page({ gender: "female", pageSize: 100 });
    assert.equal(women.total, 19);
    assert.ok(women.rows.every((row) => row.gender === "female"));
    assert.deepEqual(women.counts, { total: 55, male: 18, female: 19, other: 18 });
    const oldest = await page({ sort: "age-desc", pageSize: 5 });
    assert.equal(oldest.rows[0]?.age, 74);
    const byNumber = await page({ query: "98700 10042" });
    assert.equal(byNumber.total, 1);
    assert.equal(byNumber.rows[0]?.name, "Patient 42");
  });
});
