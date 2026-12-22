import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import type { StaffRecord } from "../../domain.ts";
import type { createRxTemplateService, RxTemplateInput } from "../../services/clinic/rx-template.service.ts";

type RxTemplateService = ReturnType<typeof createRxTemplateService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

const item = z.object({
  medicineName: z.string().max(200),
  dosage: z.string().max(100),
  duration: z.string().max(100),
  instruction: z.string().max(300),
  pattern: z.string().max(20).nullable().optional(),
  timing: z.enum(["after_food", "before_food", "empty_stomach", "bedtime", "with_food"]).nullable().optional(),
  days: z.number().int().min(1).max(365).nullable().optional(),
});

const template = z.object({
  accentColor: z.string().optional(),
  id: z.string(),
  doctorId: z.string().nullable(),
  name: z.string(),
  diagnosis: z.string().nullable(),
  advice: z.string().nullable(),
  followUpDays: z.number().nullable(),
  medicines: z.array(item),
  group: z.string().nullable().optional(),
  fromReady: z.string().nullable().optional(),
  useCount: z.number(),
  updatedAt: z.string(),
});

/** The ready prescriptions ship with the desk; here only their ids are known. */
const readyId = z.string().regex(/^ready-[a-z0-9-]{1,40}$/);

const body = z.object({
  accentColor: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
  name: z.string().max(80),
  diagnosis: z.string().max(400).nullable().optional(),
  advice: z.string().max(2000).nullable().optional(),
  followUpDays: z.number().int().min(0).max(365).nullable().optional(),
  medicines: z.array(item).max(30),
  group: z.string().regex(/^[a-z-]{2,30}$/).nullable().optional(),
  fromReady: readyId.nullable().optional(),
  shared: z.boolean().optional(),
  doctorId: z.string().nullable().optional(),
});

/** Prescription templates and "repeat last Rx" for the doctor's prescription screen. */
export function registerRxTemplateRoutes(app: AppInstance, service: RxTemplateService, actor: ActorFn) {
  app.get(
    "/rx-templates",
    { schema: { querystring: z.object({ doctorId: z.string().optional() }), response: { 200: z.object({ templates: z.array(template), hiddenReady: z.array(z.object({ id: z.string(), doctorId: z.string().nullable() })) }) } } },
    async (request) => service.list(await actor(request.headers.authorization), request.query.doctorId),
  );

  app.post("/rx-templates", { schema: { body, response: { 200: template } } }, async (request) =>
    service.create(await actor(request.headers.authorization), request.body as RxTemplateInput),
  );

  app.post("/rx-templates/preview.pdf", { schema: { body } }, async (request, reply) => {
    const pdf = await service.previewPdf(await actor(request.headers.authorization), request.body as RxTemplateInput);
    return reply.type("application/pdf").header("Cache-Control", "private, no-store")
      .header("Content-Disposition", 'attachment; filename="prescription-preview.pdf"').send(pdf);
  });

  app.put(
    "/rx-templates/:id",
    { schema: { params: z.object({ id: z.string() }), body, response: { 200: template } } },
    async (request) => service.update(await actor(request.headers.authorization), request.params.id, request.body as RxTemplateInput),
  );

  app.put(
    "/rx-templates/ready/:readyId",
    {
      schema: {
        params: z.object({ readyId }),
        body: z.object({ hidden: z.boolean(), doctorId: z.string().nullable().optional() }),
        response: { 200: z.object({ ok: z.literal(true) }) },
      },
    },
    async (request) => service.hideReady(await actor(request.headers.authorization), request.params.readyId, request.body),
  );

  app.delete(
    "/rx-templates/:id",
    { schema: { params: z.object({ id: z.string() }), response: { 200: z.object({ ok: z.literal(true) }) } } },
    async (request) => service.remove(await actor(request.headers.authorization), request.params.id),
  );

  app.post(
    "/rx-templates/:id/used",
    { schema: { params: z.object({ id: z.string() }), response: { 200: z.object({ ok: z.literal(true) }) } } },
    async (request) => service.used(await actor(request.headers.authorization), request.params.id),
  );

  app.get(
    "/appointments/:appointmentId/rx-help",
    {
      schema: {
        params: z.object({ appointmentId: z.string() }),
        response: {
          200: z.object({
            last: z
              .object({
                appointmentId: z.string(),
                visitDate: z.string(),
                doctorName: z.string().nullable(),
                rx: z.object({
                  accentColor: z.string().optional(),
                  diagnosis: z.string().nullable().optional(),
                  advice: z.string().nullable().optional(),
                  followUpDays: z.number().nullable().optional(),
                  medicines: z.array(item),
                }),
              })
              .nullable(),
            frequent: z.array(item),
            /** What this doctor usually writes for each diagnosis. */
            patterns: z.array(
              z.object({ diagnosis: z.string(), count: z.number(), medicines: z.array(item), advice: z.string().nullable(), followUpDays: z.number().nullable() }),
            ),
            usualFollowUpDays: z.number().nullable(),
            /** Medicines from earlier visits still running on this visit's day. */
            running: z.array(z.object({ item, since: z.string(), until: z.string(), doctorName: z.string().nullable() })),
            /** The AI assistant is on: the editor offers "Speak the prescription". */
            voiceRx: z.boolean(),
          }),
        },
      },
    },
    async (request) => service.forVisit(await actor(request.headers.authorization), request.params.appointmentId),
  );
}
