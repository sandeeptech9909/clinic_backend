import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import Fastify from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "@fastify/type-provider-zod";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { AppError } from "../lib/errors.ts";
import { registerClientErrorRoutes } from "../routes/clinic/client-error.route.ts";
import { createAuthService } from "../services/clinic/auth.service.ts";
import { alertDevelopers, resetDeveloperAlerts } from "../services/sync/developer-alerts.ts";

describe("technical problems go to the developers, not the screen", () => {
  const auth = createAuthService("test-secret-test-secret-test-secret");
  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    resetDeveloperAlerts();
  });
  after(async () => closeDatabase());

  const adminItems = (title: string) => collection("inbox_items").countDocuments({ audience: "admin", title } as never);

  test("a problem lands in the admin inbox once, not once per request", async () => {
    for (let i = 0; i < 5; i += 1) {
      await alertDevelopers({ title: "API error", where: "GET /queue", message: "TypeError: x is undefined", requestId: `req-${i}` });
    }
    assert.equal(await adminItems("API error"), 1);
    const row = await collection<{ body: string }>("inbox_items").findOne({ title: "API error" } as never);
    assert.match(row!.body, /TypeError: x is undefined/);
    assert.match(row!.body, /Request id: req-0/);
  });

  test("the desk reports its crashes only when signed in", async () => {
    const app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.setErrorHandler((error, _request, reply) =>
      reply.status(error instanceof AppError ? error.statusCode : 500).send({ error: error instanceof Error ? error.message : "error" }),
    );
    registerClientErrorRoutes(app, (header) => auth.requireStaff(header));
    await app.ready();
    const payload = { kind: "crash", where: "/app/queue", message: "ReferenceError: foo is not defined" };
    const anonymous = await app.inject({ method: "POST", url: "/client-errors", payload });
    assert.equal(anonymous.statusCode, 401);
    const token = (await auth.login("owner@cityclinic.test", "owner12345")).token;
    const signedIn = await app.inject({ method: "POST", url: "/client-errors", headers: { authorization: `Bearer ${token}` }, payload });
    assert.equal(signedIn.statusCode, 200, signedIn.body);
    const row = await collection<{ body: string; clinicId: string | null }>("inbox_items").findOne({ title: "Desk crashed" } as never);
    assert.ok(row, "the developers see it");
    assert.match(row!.body, /City Clinic · owner · \/app\/queue/);
    assert.ok(row!.clinicId, "tied to the clinic, so support can open it");
    await app.close();
  });
});
