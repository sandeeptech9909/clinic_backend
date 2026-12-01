import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { gunzipSync } from "node:zlib";
import Fastify from "fastify";
import { REQUESTS_PER_MINUTE, registerHttpHardening } from "../lib/http-hardening.ts";

describe("every API response", () => {
  async function server() {
    const app = Fastify();
    registerHttpHardening(app);
    const rows = Array.from({ length: 300 }, (_, index) => ({ id: index, name: `Patient ${index}`, status: "booked" }));
    app.get("/list", async () => ({ rows }));
    app.get("/tiny", async () => ({ ok: true }));
    app.post("/whatsapp/webhook", async () => ({ ok: true }));
    await app.ready();
    return app;
  }

  test("large JSON is gzipped for clients that accept it, and only for them", async () => {
    const app = await server();
    const zipped = await app.inject({ url: "/list", headers: { "accept-encoding": "gzip, br" } });
    assert.equal(zipped.headers["content-encoding"], "gzip");
    const body = JSON.parse(gunzipSync(zipped.rawPayload).toString("utf8"));
    assert.equal(body.rows.length, 300);
    assert.ok(zipped.rawPayload.length < JSON.stringify(body).length / 3, "several times smaller");
    const plain = await app.inject({ url: "/list" });
    assert.equal(plain.headers["content-encoding"], undefined);
    const tiny = await app.inject({ url: "/tiny", headers: { "accept-encoding": "gzip" } });
    assert.equal(tiny.headers["content-encoding"], undefined, "small bodies are sent as they are");
    await app.close();
  });

  test("one address is capped per minute; signed webhooks are not", async () => {
    const app = await server();
    const ip = "203.0.113.77";
    let last = 0;
    for (let i = 0; i <= REQUESTS_PER_MINUTE; i += 1) {
      last = (await app.inject({ url: "/tiny", remoteAddress: ip })).statusCode;
    }
    assert.equal(last, 429);
    const webhook = await app.inject({ method: "POST", url: "/whatsapp/webhook", remoteAddress: ip, payload: {} });
    assert.equal(webhook.statusCode, 200);
    await app.close();
  });
});
