import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import type { StaffRecord } from "../../domain.ts";
import type { createFeedbackService } from "../../services/clinic/feedback.service.ts";

type FeedbackService = ReturnType<typeof createFeedbackService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

const item = z.object({
  id: z.string(),
  appointmentId: z.string().nullable(),
  patientId: z.string().nullable(),
  patientName: z.string(),
  doctorId: z.string().nullable(),
  doctorName: z.string().nullable(),
  visitDate: z.string().nullable(),
  phoneLast4: z.string(),
  rating: z.number(),
  comment: z.string().nullable(),
  followedUpAt: z.string().nullable(),
  followedUpBy: z.string().nullable(),
  createdAt: z.string(),
});

/** Patient feedback after visits (Pro and Enterprise). */
export function registerFeedbackRoutes(app: AppInstance, service: FeedbackService, actor: ActorFn) {
  app.get(
    "/feedback",
    {
      schema: {
        querystring: z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }),
        response: {
          200: z.object({
            days: z.number(),
            summary: z.object({
              count: z.number(),
              average: z.number().nullable(),
              happyPercent: z.number().nullable(),
              toFollowUp: z.number(),
              byDoctor: z.array(z.object({ doctorId: z.string().nullable(), doctorName: z.string(), count: z.number(), average: z.number(), unhappy: z.number() })),
            }),
            items: z.array(item),
          }),
        },
      },
    },
    async (request) => service.list(await actor(request.headers.authorization), request.query.days),
  );

  app.patch(
    "/feedback/:id",
    {
      schema: {
        params: z.object({ id: z.string() }),
        body: z.object({ followedUp: z.boolean() }),
        response: { 200: z.object({ ok: z.literal(true) }) },
      },
    },
    async (request) => service.followUp(await actor(request.headers.authorization), request.params.id, request.body.followedUp),
  );
}
