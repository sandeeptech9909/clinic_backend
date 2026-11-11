import { z } from "zod/v4";

export const templateStatusRowSchema = z.object({
  name: z.string(),
  language: z.string(),
  category: z.string(),
  mustHave: z.boolean(),
  outreach: z.boolean(),
  trigger: z.string(),
  group: z.string(),
  usedIn: z.string(),
  body: z.string(),
  sample: z.string(),
  metaBody: z.string().nullable(),
  outdated: z.boolean(),
  status: z.string(),
  metaId: z.string().nullable(),
  rejectedReason: z.string().nullable(),
  quality: z.string().nullable(),
});

export const templatesListResponseSchema = z.object({
  scope: z.enum(["shared", "clinic"]),
  clinicId: z.string().nullable(),
  clinicName: z.string().nullable(),
  wabaId: z.string().nullable(),
  connected: z.boolean(),
  connectionError: z.string().nullable(),
  templates: z.array(templateStatusRowSchema),
  outreachReady: z.boolean(),
  outreachFlagOn: z.boolean(),
  missingMustHave: z.number(),
  missingTotal: z.number(),
  needsAction: z.number(),
});

export const submitOneResponseSchema = z.object({
  ok: z.literal(true),
  name: z.string(),
  language: z.string(),
  status: z.string(),
  metaId: z.string().nullable(),
  action: z.enum(["created", "updated", "unchanged"]),
  list: templatesListResponseSchema,
});

export const submitMissingResponseSchema = z.object({
  ok: z.literal(true),
  submitted: z.number(),
  skipped: z.number(),
  failed: z.number(),
  results: z.array(
    z.object({
      name: z.string(),
      language: z.string(),
      status: z.string(),
      metaId: z.string().nullable(),
      created: z.boolean(),
      error: z.string().nullable(),
    }),
  ),
  list: templatesListResponseSchema,
});
