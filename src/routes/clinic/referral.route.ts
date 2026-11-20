import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import type { createReferralService } from "../../services/clinic/referral.service.ts";
import type { StaffRecord } from "../../domain.ts";

type ReferralService = ReturnType<typeof createReferralService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function registerReferralRoutes(app: AppInstance, referrals: ReferralService, actor: ActorFn) {
  app.get(
    "/referrals",
    {
      schema: {
        querystring: z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }),
        response: {
          200: z.object({
            month: z.string(),
            patients: z.number(),
            business: z.number(),
            doctors: z.array(
              z.object({
                name: z.string(),
                phone: z.string().nullable(),
                patients: z.number(),
                business: z.number(),
                paid: z.number(),
                lastVisit: z.string(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => referrals.referrals(await actor(request.headers.authorization), request.query.month),
  );

  app.patch(
    "/appointments/:appointmentId/referral",
    {
      schema: {
        params: z.object({ appointmentId: z.string().min(1).max(64) }),
        body: z.object({
          name: z.string().max(80),
          phone: z.string().max(20).nullable().optional(),
        }),
        response: {
          200: z.object({
            ok: z.literal(true),
            referredBy: z.object({ name: z.string(), phone: z.string().nullable() }).nullable(),
          }),
        },
      },
    },
    async (request) =>
      referrals.setReferral(await actor(request.headers.authorization), request.params.appointmentId, request.body),
  );
}
