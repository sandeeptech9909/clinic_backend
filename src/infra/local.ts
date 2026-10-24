import { mkdirSync } from "node:fs";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { RedisMemoryServer } from "redis-memory-server";

const dbPath = fileURLToPath(new URL("../../data/mongo", import.meta.url));
mkdirSync(dbPath, { recursive: true });

const mongo = (await portOpen(27017))
  ? undefined
  : await MongoMemoryReplSet.create({
      replSet: { name: "testset", count: 1, dbName: "clinic_queue", storageEngine: "wiredTiger" },
      instanceOpts: [{ port: 27017, dbPath, storageEngine: "wiredTiger" }],
    });
const redis = (await portOpen(6379))
  ? undefined
  : await RedisMemoryServer.create({ instance: { port: 6379, ip: "127.0.0.1" } });

console.log(mongo ? `MongoDB ${mongo.getUri("clinic_queue")}` : "MongoDB already listening on 127.0.0.1:27017");
console.log(redis ? `Redis redis://${await redis.getHost()}:${await redis.getPort()}` : "Redis already listening on 127.0.0.1:6379");

async function stop() {
  await redis?.stop();
  await mongo?.stop();
  process.exit(0);
}

function portOpen(port: number) {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(400);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

process.on("SIGINT", () => {
  void stop();
});
process.on("SIGTERM", () => {
  void stop();
});
