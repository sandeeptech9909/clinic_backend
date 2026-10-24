import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import { emailField, passwordField } from "../../lib/validation.ts";
import {
  adminAccountsResponseSchema,
  createdAccountResponseSchema,
} from "../../schemas/admin/admin-account.schema.ts";
import type { createAdminAccountController } from "../../controllers/admin/admin-account.controller.ts";

type AdminAccountController = ReturnType<typeof createAdminAccountController>;

export function registerAdminAccountRoutes(app: AppInstance, controller: AdminAccountController) {
  const header = (authorization: string | undefined) => authorization;

  app.get("/admin/accounts", { schema: { response: { 200: adminAccountsResponseSchema } } }, async (request) =>
    controller.adminAccounts(header(request.headers.authorization)),
  );

  app.post(
    "/admin/superadmins",
    {
      schema: {
        body: z.object({
          name: z.string().trim().min(2).max(120),
          email: emailField,
          password: passwordField,
        }),
        response: { 200: createdAccountResponseSchema },
      },
    },
    async (request) => controller.createSuperadmin(header(request.headers.authorization), request.body),
  );
}
