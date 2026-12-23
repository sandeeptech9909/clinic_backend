import { z } from "zod/v4";
import type { StaffRecord } from "../../domain.ts";
import { clientIp } from "../../lib/client-ip.ts";
import { assertRateLimit } from "../../lib/rate-limit.ts";
import type { createDemoService } from "../../services/demo/demo.service.ts";
import type { AppInstance } from "../types.ts";

const kind = z.enum(["clinic", "lab", "dental_lab"]);
const demoRow = z.object({
  id: z.string(),
  date: z.string(),
  time: z.string(),
  label: z.string(),
  name: z.string(),
  clinicName: z.string(),
  phone: z.string(),
  email: z.string(),
  city: z.string().nullable(),
  kind,
  plan: z.string().nullable(),
  note: z.string().nullable(),
  status: z.enum(["booked", "done", "cancelled"]),
  createdAt: z.string(),
});

const demoBody = z.object({
  date: z.string().max(10),
  time: z.string().max(5),
  name: z.string().trim().min(2).max(80),
  clinicName: z.string().trim().min(2).max(120),
  phone: z.string().trim().min(8).max(20),
  email: z.string().trim().min(5).max(160),
  city: z.string().max(80).optional(),
  kind: kind.optional(),
  plan: z.enum(["solo", "starter", "pro", "enterprise"]).optional(),
  note: z.string().max(1000).optional(),
  /** Hidden from people; only bots fill it. */
  website: z.string().max(0).optional(),
});

/** Demo booking on the landing page, and its list in the admin console. */
export function registerDemoRoutes(
  app: AppInstance,
  { demo, actor }: { demo: ReturnType<typeof createDemoService>; actor: (header: string | undefined) => Promise<StaffRecord> },
) {
  app.get(
    "/public/demo/slots",
    { schema: { response: { 200: z.object({ days: z.array(z.object({ date: z.string(), slots: z.array(z.object({ time: z.string(), free: z.boolean() })) })) }) } } },
    async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
      return demo.slots();
    },
  );

  app.post(
    "/public/demo/code",
    { schema: { body: demoBody, response: { 200: z.object({ sent: z.literal(true), devCode: z.string().optional() }) } } },
    async (request) => {
      await assertRateLimit(`demo-code:ip:${clientIp(request)}`, 10, 60 * 60_000);
      await assertRateLimit(`demo-code:email:${request.body.email.toLowerCase()}`, 5, 60 * 60_000);
      return demo.sendCode(request.body);
    },
  );

  app.post(
    "/public/demo",
    {
      schema: {
        body: demoBody.extend({ code: z.string().trim().max(10).optional() }),
        response: { 200: z.object({ ok: z.literal(true), date: z.string(), time: z.string(), label: z.string() }) },
      },
    },
    async (request) => {
      await assertRateLimit(`demo:ip:${clientIp(request)}`, 30, 60 * 60_000);
      return demo.book(request.body);
    },
  );

  app.get("/admin/demos", { schema: { response: { 200: z.object({ demos: z.array(demoRow) }) } } }, async (request) =>
    demo.list(await actor(request.headers.authorization)),
  );

  app.patch(
    "/admin/demos/:demoId",
    { schema: { params: z.object({ demoId: z.string().uuid() }), body: z.object({ status: z.enum(["done", "cancelled"]) }), response: { 200: demoRow } } },
    async (request) => demo.close(await actor(request.headers.authorization), request.params.demoId, request.body.status),
  );
}
