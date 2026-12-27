import { collection, mongoOptions } from "../db/database.ts";
import type { MessageDoc } from "./message.repository.ts";
import type { OutboxEmailDoc } from "./mail-outbox.repository.ts";

/** Takes queued WhatsApp jobs out of Redis. Set once at startup by the app. */
let removeJobs: ((messageIds: string[]) => Promise<void>) | null = null;
export function setMessageJobRemover(remove: ((messageIds: string[]) => Promise<void>) | null) {
  removeJobs = remove;
}

/** Never throws: a job left behind finds its message stopped or gone, sends nothing and leaves Redis. */
export async function dropMessageJobs(messageIds: string[]) {
  if (!removeJobs || messageIds.length === 0) return;
  await removeJobs(messageIds).catch(() => console.error("queued messages not taken out of Redis"));
}

export async function waitingMessageIds(filter: Record<string, unknown>): Promise<string[]> {
  const rows = await collection<MessageDoc>("messages")
    .find({ ...filter, direction: "out", status: "queued" } as never, { projection: { _id: 1 }, ...mongoOptions() })
    .toArray();
  return rows.map((row) => row._id);
}

/**
 * Messages still waiting to go out are stopped for good, with the reason on the row, and leave the
 * Redis queue. They do not come back when the account is opened again: by then they are old news.
 */
export async function stopWaitingMessages(filter: Record<string, unknown>, reason: string) {
  const ids = await waitingMessageIds(filter);
  if (ids.length === 0) return 0;
  await collection<MessageDoc>("messages").updateMany(
    { _id: { $in: ids }, status: "queued" },
    { $set: { status: "failed", error: `Not sent: ${reason}`, attempts: 3, sendClaimedAt: null } },
    mongoOptions(),
  );
  await dropMessageJobs(ids);
  return ids.length;
}

/** Emails that failed and wait for another try are not tried again. */
export async function stopEmailRetries(filter: Record<string, unknown>) {
  await collection<OutboxEmailDoc>("mail_outbox").updateMany(
    { ...filter, status: "failed", nextRetryAt: { $ne: null } } as never,
    { $set: { nextRetryAt: null, retryable: false } },
    mongoOptions(),
  );
}

/** Everything a clinic or lab still had waiting to go out stops at once. */
export async function stopClinicWork(clinicId: string, reason: string) {
  await stopWaitingMessages({ clinicId }, reason);
  await stopEmailRetries({ clinicId });
}
