import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import type { createOrgController } from "../../controllers/clinic/org.controller.ts";

type OrgController = ReturnType<typeof createOrgController>;

const branchSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  kind: z.enum(["clinic", "lab", "dental_lab"]),
  orgPrimary: z.boolean(),
  orgFrozen: z.boolean(),
  isActive: z.boolean(),
  phone: z.string().nullable(),
  address: z.string().nullable(),
});

export function registerOrgRoutes(app: AppInstance, controller: OrgController) {
  app.get(
    "/org/branches",
    {
      schema: {
        response: {
          200: z.object({
            orgId: z.string(),
            maxBranches: z.number(),
            plan: z.enum(["solo", "starter", "pro", "enterprise"]),
            activeClinicId: z.string(),
            canAdd: z.boolean(),
            branches: z.array(branchSchema),
          }),
        },
      },
    },
    async (request) => controller.listBranches(request.headers.authorization),
  );

  app.post(
    "/org/branches",
    {
      schema: {
        body: z.object({
          name: z.string().min(2).max(120),
          slug: z.string().min(2).max(64).optional(),
          phone: z.string().min(8).max(20),
          address: z.string().max(300).nullable().optional(),
        }),
      },
    },
    async (request) => controller.createBranch(request.headers.authorization, request.body),
  );

  app.post(
    "/org/switch",
    {
      schema: {
        body: z.object({ clinicId: z.string().min(1).max(64) }),
      },
    },
    async (request) => controller.switchBranch(request.headers.authorization, request.body.clinicId),
  );

  app.post(
    "/org/branches/:clinicId/retire",
    {
      schema: {
        params: z.object({ clinicId: z.string().min(1).max(64) }),
        response: {
          200: z.object({ ok: z.literal(true), clinicId: z.string() }),
        },
      },
    },
    async (request) => controller.retireBranch(request.headers.authorization, request.params.clinicId),
  );

  app.get(
    "/org/money",
    {
      schema: {
        querystring: z.object({ from: z.string().max(10), to: z.string().max(10) }),
        response: {
          200: z.object({
            orgId: z.string(),
            from: z.string(),
            to: z.string(),
            branchCount: z.number(),
            totals: z.object({
              visits: z.number(),
              collected: z.number(),
              pendingAmount: z.number(),
              pendingCount: z.number(),
            }),
            branches: z.array(
              z.object({
                clinicId: z.string(),
                name: z.string(),
                orgPrimary: z.boolean(),
                visits: z.number(),
                collected: z.number(),
                pendingAmount: z.number(),
                pendingCount: z.number(),
                paymentModes: z.object({
                  cash: z.number(),
                  upi: z.number(),
                  card: z.number(),
                  other: z.number(),
                }),
              }),
            ),
          }),
        },
      },
    },
    async (request) =>
      controller.moneySummary(request.headers.authorization, request.query.from, request.query.to),
  );
}
