import { Queue, UnrecoverableError, Worker } from "bullmq";
import { Redis } from "ioredis";

const queueName = "whatsapp";

export type WhatsAppJob = { messageId: string };

export function createWhatsAppQueue(redisUrl: string) {
  const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
  const queue = new Queue<WhatsAppJob>(queueName, { connection });

  return {
    async enqueue(messageId: string) {
      await queue.add(
        "send",
        { messageId },
        {
          jobId: messageId,
          attempts: 3,
          backoff: { type: "exponential", delay: 5_000 },
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
    },
    async close() {
      await queue.close();
      await connection.quit();
    },
  };
}

export function startWhatsAppWorker(redisUrl: string, send: (messageId: string) => Promise<void>) {
  const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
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
  worker.on("failed", (job) => {
    console.error(`whatsapp job failed ${job?.id ?? "unknown"}`);
  });

  return {
    async close() {
      await worker.close();
      await connection.quit();
    },
  };
}
