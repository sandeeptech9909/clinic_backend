import { z } from "zod/v4";

export const templateStatusRowSchema = z.object({
  name: z.string(),
  language: z.string(),
  category: z.string(),
  mustHave: z.boolean(),
  audience: z.enum(["clinic", "lab", "dental_lab", "both"]),
  outreach: z.boolean(),
  trigger: z.string(),
  group: z.string(),
  usedIn: z.string(),
  body: z.string(),
  buttons: z.array(z.string()),
  sample: z.string(),
  metaBody: z.string().nullable(),
  outdated: z.boolean(),
  status: z.string(),
  metaId: z.string().nullable(),
  rejectedReason: z.string().nullable(),
  quality: z.string().nullable(),
  activeVersion: z.enum(["live", "next"]),
  liveMetaName: z.string(),
  liveStatus: z.string(),
  nextMetaName: z.string().nullable(),
  nextStatus: z.string().nullable(),
  nextButtons: z.array(z.string()),
  nextSample: z.string().nullable(),
  liveSample: z.string(),
  liveButtons: z.array(z.string()),
  canActivateNext: z.boolean(),
  hasNext: z.boolean(),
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
  ownLineLiveAt: z.string().nullable().default(null),
});

export const activateTemplateResponseSchema = z.object({
  ok: z.literal(true),
  name: z.string(),
  activeVersion: z.enum(["live", "next"]),
  metaName: z.string(),
  list: templatesListResponseSchema,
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
