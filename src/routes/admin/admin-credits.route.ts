import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import type { createAdminCreditsController } from "../../controllers/admin/admin-credits.controller.ts";
import { creditSummarySchema } from "../../schemas/credits/credits.schema.ts";

type AdminCreditsController = ReturnType<typeof createAdminCreditsController>;

export function registerAdminCreditsRoutes(app: AppInstance, controller: AdminCreditsController) {
  app.get(
    "/admin/clinics/:clinicId/credits",
    { schema: { params: z.object({ clinicId: z.string().uuid() }), response: { 200: creditSummarySchema } } },
    async (request) => controller.summary(request.headers.authorization, request.params.clinicId),
  );

  app.post(
    "/admin/clinics/:clinicId/credits",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid() }),
        body: z.object({
          credits: z.number().int().min(-1_000_000).max(1_000_000),
          note: z.string().trim().max(200).nullable().optional(),
        }),
        response: { 200: creditSummarySchema },
      },
    },
    async (request) => controller.grant(request.headers.authorization, request.params.clinicId, request.body),
  );

  const seatsShape = z.object({
    doctors: z.number(),
    reception: z.number(),
    collectors: z.number(),
    branches: z.number(),
    messages: z.number(),
  });
  const seatsResponse = z.object({
    kind: z.enum(["clinic", "lab"]),
    plan: z.enum(["solo", "starter", "pro", "enterprise"]),
    planSeats: seatsShape,
    overrides: z.object({
      doctors: z.number().nullable(),
      reception: z.number().nullable(),
      collectors: z.number().nullable(),
      branches: z.number().nullable(),
      messages: z.number().nullable(),
    }),
    effective: seatsShape,
    inUse: z.object({ doctors: z.number(), reception: z.number(), collectors: z.number(), branches: z.number() }),
    extraSeats: z.object({ doctors: z.number(), reception: z.number(), collectors: z.number(), branches: z.number() }),
    bonusSeats: z.object({ doctors: z.number(), reception: z.number(), collectors: z.number(), branches: z.number() }),
    prices: z.object({ doctor: z.number(), reception: z.number(), collector: z.number(), branch: z.number() }),
    planMonthly: z.number(),
    extrasMonthly: z.number(),
    custom: z.boolean(),
  });
  const seat = z.number().int().min(0).max(1_000_000).nullable().optional();
  const count = z.number().int().min(0).max(500).optional();
  const seatGroup = z.object({ doctors: count, reception: count, collectors: count, branches: count }).optional();

  /** Seats agreed with one clinic or lab instead of its plan's. */
  app.get(
    "/admin/clinics/:clinicId/seats",
    { schema: { params: z.object({ clinicId: z.string().uuid() }), response: { 200: seatsResponse } } },
    async (request) => controller.seats(request.headers.authorization, request.params.clinicId),
  );

  app.put(
    "/admin/clinics/:clinicId/seats",
    {
      schema: {
        params: z.object({ clinicId: z.string().uuid() }),
        body: z.object({ doctors: seat, reception: seat, collectors: seat, branches: seat, messages: seat, extraSeats: seatGroup, bonusSeats: seatGroup }),
        response: { 200: seatsResponse },
      },
    },
    async (request) => controller.setSeats(request.headers.authorization, request.params.clinicId, request.body),
  );
}
