import { z } from "zod/v4";
import { createdAccountResponseSchema } from "../common.schema.ts";

export const adminAccountsResponseSchema = z.object({
  accounts: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      email: z.string(),
    }),
  ),
});

export { createdAccountResponseSchema };
