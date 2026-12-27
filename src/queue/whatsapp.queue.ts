import { Queue, UnrecoverableError, Worker } from "bullmq";
import { Redis } from "ioredis";

const queueName = "whatsapp";

export type WhatsAppJob = { messageId: string };

/** Without a limit, a Redis outage leaves the booking request waiting forever. */
const ENQUEUE_TIMEOUT_MS = 2_000;
const CLOSE_TIMEOUT_MS = 2_000;

function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Shutdown must not hang on a Redis that is already gone. */
async function closeQuietly(work: Promise<unknown>, connection: Redis) {
  await withTimeout(work, CLOSE_TIMEOUT_MS, "close").catch(() => undefined);
  connection.disconnect();
}

function logRedisErrors(connection: Redis) {
  let lastLogged = 0;
  connection.on("error", () => {
    if (Date.now() - lastLogged < 60_000) return;
    lastLogged = Date.now();
    console.error("whatsapp queue cannot reach Redis");
  });
}

export function createWhatsAppQueue(redisUrl: string) {
  const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
  logRedisErrors(connection);
  const queue = new Queue<WhatsAppJob>(queueName, {
    connection,
    // Finished jobs are removed; the log of queue events, which nobody reads, stays short too.
    streams: { events: { maxLen: 500 } },
  });
  queue.on("error", () => undefined);

  return {
    async enqueue(messageId: string) {
      await withTimeout(
        queue.add(
          "send",
          { messageId },
          {
            jobId: messageId,
            attempts: 3,
            backoff: { type: "exponential", delay: 5_000 },
            removeOnComplete: true,
            removeOnFail: true,
          },
        ),
        ENQUEUE_TIMEOUT_MS,
        "whatsapp enqueue",
      );
    },
    /**
     * Takes these messages' jobs out of Redis (the account or visit they were for is gone). A job
     * being sent this moment cannot be taken out; it finds its message stopped and ends by itself.
     */
    async remove(messageIds: string[]) {
      for (let start = 0; start < messageIds.length; start += 100) {
        const batch = messageIds.slice(start, start + 100);
        await withTimeout(Promise.all(batch.map((id) => queue.remove(id))), ENQUEUE_TIMEOUT_MS, "whatsapp job removal");
      }
    },
    async close() {
      await closeQuietly(queue.close(), connection);
    },
  };
}

export function startWhatsAppWorker(redisUrl: string, send: (messageId: string) => Promise<void>) {
  const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
  logRedisErrors(connection);
  const worker = new Worker<WhatsAppJob>(
    queueName,
    async (job) => {
      try {
        await send(job.data.messageId);
      } catch (error) {
        if (error instanceof UnrecoverableError) throw error;
        throw new Error("Send failed");
      }
    },
    { connection, concurrency: 4 },
  );
  worker.on("error", () => undefined);
  worker.on("failed", (job) => {
    console.error(`whatsapp job failed ${job?.id ?? "unknown"}`);
  });

  return {
    async close() {
      await closeQuietly(worker.close(), connection);
    },
  };
}
