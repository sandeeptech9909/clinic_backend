import { collection, mongoOptions } from "../db/database.ts";

type AlertDoc = { _id: string; lastAt: string };

const HEARTBEAT_ID = "cron_heartbeat";

/** True for the one caller allowed to raise this alert now. Later callers wait out `cutoffIso`. */
export async function claimAlert(key: string, cutoffIso: string, nowIso: string) {
  try {
    const claimed = await collection<AlertDoc>("system_alerts").updateOne(
      { _id: key, lastAt: { $lt: cutoffIso } },
      { $set: { lastAt: nowIso } },
      { upsert: true, ...mongoOptions() },
    );
    return claimed.modifiedCount > 0 || claimed.upsertedCount > 0;
  } catch {
    // The upsert lost to a row with a recent lastAt: the alert already went out.
    return false;
  }
}

export async function saveCronHeartbeat(nowIso: string) {
  await collection<AlertDoc>("system_alerts").updateOne(
    { _id: HEARTBEAT_ID },
    { $set: { lastAt: nowIso } },
    { upsert: true, ...mongoOptions() },
  );
}

export async function findCronHeartbeat() {
  const row = await collection<AlertDoc>("system_alerts").findOne({ _id: HEARTBEAT_ID }, mongoOptions());
  return row?.lastAt ?? null;
}
