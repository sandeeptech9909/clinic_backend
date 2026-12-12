import net from "node:net";
// redis-memory-server is a devDependency: import it only when the embedded Redis really starts
// (local dev), so the production image, installed without dev packages, still boots.
import type { RedisMemoryServer } from "redis-memory-server";

let localRedisServer: RedisMemoryServer | undefined;

function isPortListening(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host, port });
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

export async function ensureLocalRedis(redisUrl: string): Promise<void> {
  if (redisUrl.includes("127.0.0.1:6379") || redisUrl.includes("localhost:6379")) {
    const isUp = await isPortListening(6379);
    if (!isUp && !localRedisServer) {
      console.log("[infra] Local Redis not detected on 127.0.0.1:6379. Starting embedded Redis server...");
      try {
        localRedisServer = await (await import("redis-memory-server")).RedisMemoryServer.create({
          // create() only starts the server when autoStart is true.
          autoStart: true,
          instance: { port: 6379, ip: "127.0.0.1" },
        });
        // create() can return before the port accepts connections. Wait so the queue does not
        // connect to a server that is not ready yet.
        let ready = false;
        for (let attempt = 0; attempt < 25 && !ready; attempt += 1) {
          ready = await isPortListening(6379);
          if (!ready) await new Promise((done) => setTimeout(done, 200));
        }
        console.log(
          ready
            ? "[infra] Embedded Redis server listening on 127.0.0.1:6379"
            : "[infra] Embedded Redis started but is not accepting connections on 127.0.0.1:6379",
        );
      } catch (err) {
        console.warn("[infra] Could not start embedded Redis:", err);
      }
    }
  }
}

export async function stopLocalRedis(): Promise<void> {
  if (localRedisServer) {
    try {
      await localRedisServer.stop();
    } catch {
      // ignore on exit
    }
    localRedisServer = undefined;
  }
}
