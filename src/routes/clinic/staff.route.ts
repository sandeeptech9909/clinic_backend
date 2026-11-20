import { z } from "zod/v4";
import { emailField } from "../../lib/validation.ts";
import type { AppInstance } from "../types.ts";
import type { createStaffController } from "../../controllers/clinic/staff.controller.ts";

type StaffController = ReturnType<typeof createStaffController>;

const receptionistSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.enum(["receptionist", "collector"]),
});

export function registerStaffRoutes(app: AppInstance, controller: StaffController) {
  app.get(
    "/staff",
    { schema: { response: { 200: z.object({ staff: z.array(receptionistSchema) }) } } },
    async (request) => controller.listReceptionists(request.headers.authorization),
  );

  app.post(
    "/staff",
    {
      schema: {
        body: z.object({
          name: z.string().trim().min(2).max(120),
          email: emailField,
          password: z.string().min(8).max(128),
          role: z.enum(["receptionist", "collector"]).optional(),
        }),
        response: { 200: receptionistSchema },
      },
    },
    async (request) => controller.createReceptionist(request.headers.authorization, request.body),
  );

  app.post(
    "/staff/:staffId/reset-login",
    {
      schema: {
        params: z.object({ staffId: z.string().max(64) }),
        response: { 200: z.object({ ok: z.literal(true), email: z.string(), temporaryPassword: z.string(), emailed: z.boolean() }) },
      },
    },
    async (request) => controller.resetLogin(request.headers.authorization, request.params.staffId),
  );
}
