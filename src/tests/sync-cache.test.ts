import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { addDays, kolkataToday } from "../lib/dates.ts";
import { cachedRead, clinicVersions, resetSyncMemory } from "../lib/sync-cache.ts";
import { findClinicBySlug } from "../repositories/clinic.repository.ts";
import { deleteLeave, insertLeave, listDoctors, replaceSchedules } from "../repositories/doctor.repository.ts";
import { createBookingService } from "../services/clinic/booking.service.ts";
import { startChangeFeed } from "../services/sync/change-feed.ts";
import { createNotificationService } from "../services/whatsapp/notification.service.ts";
import type { WhatsAppProvider } from "../whatsapp/provider.ts";

/** The feed reacts a moment after the write; wait for it instead of guessing a delay. */
async function until(check: () => Promise<boolean>, ms = 5_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail("timed out waiting for the change feed");
}

describe("lists are refetched only when their data changed", () => {
  const provider: WhatsAppProvider = { async send() { return { id: `mock_${crypto.randomUUID()}` }; } };
  const booking = createBookingService(createNotificationService(provider, "https://clinicturn.com", { enqueue: async () => undefined }));
  let clinicId = "";
  let mehtaId = "";
  let feed: ReturnType<typeof startChangeFeed>;

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    resetSyncMemory();
    clinicId = (await findClinicBySlug("city-clinic"))!.id;
    mehtaId = (await listDoctors(clinicId)).find((doctor) => doctor.name.includes("Mehta"))!.id;
    await replaceSchedules(mehtaId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startTime: "00:00", endTime: "23:59", maxTokens: 50 })));
    feed = startChangeFeed();
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  after(async () => {
    await feed.stop();
    await closeDatabase();
  });

  test("a booking from anywhere moves the clinic's queue version", async () => {
    const before = (await clinicVersions(clinicId)).queue;
    await booking.book({ clinicId, doctorId: mehtaId, visitDate: addDays(kolkataToday(), 1), name: "Feed Patient", phone: "+919822200001", age: 30, source: "whatsapp", consent: true });
    await until(async () => (await clinicVersions(clinicId)).queue > before);
  });

  test("a cached read is served until a change, then read fresh", async () => {
    let loads = 0;
    const read = () =>
      cachedRead(clinicId, ["queue"], "test-count", 60_000, async () => {
        loads += 1;
        return collection("appointments").countDocuments({ clinicId } as never);
      });
    const first = await read();
    assert.equal(await read(), first);
    assert.equal(loads, 1, "the second read came from cache");
    const version = (await clinicVersions(clinicId)).queue;
    await booking.book({ clinicId, doctorId: mehtaId, visitDate: addDays(kolkataToday(), 2), name: "Second Feed", phone: "+919822200002", age: 30, source: "whatsapp", consent: true });
    await until(async () => (await clinicVersions(clinicId)).queue > version);
    assert.equal(await read(), first + 1, "the new booking is seen");
    assert.equal(loads, 2);
  });

  test("a deleted row with no clinic on it makes everyone refetch once", async () => {
    const day = addDays(kolkataToday(), 5);
    await insertLeave(mehtaId, day, "Trip");
    const epoch = (await clinicVersions(clinicId)).epoch;
    await deleteLeave(mehtaId, day);
    await until(async () => (await clinicVersions(clinicId)).epoch > epoch);
  });

  test("with the feed stopped, nothing is served from cache", async () => {
    await feed.stop();
    let loads = 0;
    const read = () => cachedRead(clinicId, ["queue"], "test-off", 60_000, async () => ++loads);
    await read();
    await read();
    assert.equal(loads, 2);
    feed = startChangeFeed();
  });
});
