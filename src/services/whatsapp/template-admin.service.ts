import type { Env } from "../../config/env.ts";
import { saveTemplateCategories } from "../../repositories/pricing.repository.ts";
import { clearPricingCache } from "../pricing/pricing.service.ts";
import type { StaffRecord } from "../../domain.ts";
import { AppError } from "../../lib/errors.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { requireSuperadmin } from "../admin/admin-clinic.service.ts";
import {
  createMessageTemplate,
  deleteMessageTemplate,
  editMessageTemplate,
  listMessageTemplates,
  metaBodyText,
  type MetaTemplateRow,
} from "../../whatsapp/meta-templates.ts";
import { renderTemplate } from "../../whatsapp/provider.ts";
import {
  catalogByName,
  MUST_HAVE_TEMPLATE_NAMES,
  OUTREACH_TEMPLATE_NAMES,
  outreachFlagOn,
  SUBMIT_LANGUAGE,
  TEMPLATE_CATALOG,
  TEMPLATE_LANGUAGES,
  templateLintErrors,
  type CatalogTemplate,
  type TemplateCategory,
  type TemplateGroup,
} from "../../whatsapp/template-catalog.ts";

export type TemplateScope = "shared" | "clinic";

export type TemplateStatusRow = {
  name: string;
  language: string;
  category: string;
  mustHave: boolean;
  outreach: boolean;
  trigger: string;
  group: TemplateGroup;
  usedIn: string;
  body: string;
  /** The body with sample values, as a patient would read it. */
  sample: string;
  /** The body Meta holds, when it differs from the catalog. */
  metaBody: string | null;
  outdated: boolean;
  status: "APPROVED" | "PENDING" | "REJECTED" | "PAUSED" | "DISABLED" | "IN_APPEAL" | "NOT_SUBMITTED" | string;
  metaId: string | null;
  rejectedReason: string | null;
  quality: string | null;
};

export type TemplatesListResult = {
  scope: TemplateScope;
  clinicId: string | null;
  clinicName: string | null;
  wabaId: string | null;
  /** False when the token or account is not set; the catalog still lists so it can be reviewed. */
  connected: boolean;
  connectionError: string | null;
  templates: TemplateStatusRow[];
  outreachReady: boolean;
  outreachFlagOn: boolean;
  missingMustHave: number;
  missingTotal: number;
  needsAction: number;
};

type SubmitAction = "created" | "updated" | "unchanged";

export function createTemplateAdminService(env: Env) {
  return {
    async listForAdmin(staff: StaffRecord, scope: TemplateScope, clinicId?: string | null) {
      requireSuperadmin(staff);
      return listMerged(env, scope, clinicId);
    },

    async submitOneForAdmin(staff: StaffRecord, input: { scope: TemplateScope; clinicId?: string | null; name: string }) {
      requireSuperadmin(staff);
      return submitOne(env, input.scope, input.clinicId, input.name);
    },

    async createCustomForAdmin(
      staff: StaffRecord,
      input: {
        scope: TemplateScope;
        clinicId?: string | null;
        name: string;
        category: TemplateCategory;
        body: string;
        examples: string[];
      },
    ) {
      requireSuperadmin(staff);
      return createCustom(env, input);
    },

    async submitMissingForAdmin(
      staff: StaffRecord,
      input: { scope: TemplateScope; clinicId?: string | null; names?: string[]; mustHaveOnly?: boolean },
    ) {
      requireSuperadmin(staff);
      return submitMissing(env, input.scope, input.clinicId, input.names, input.mustHaveOnly);
    },

    async deleteForAdmin(
      staff: StaffRecord,
      input: { scope: TemplateScope; clinicId?: string | null; name: string },
    ) {
      requireSuperadmin(staff);
      return deleteOne(env, input.scope, input.clinicId, input.name);
    },

    async listForClinic(staff: StaffRecord) {
      if ((staff.role !== "owner" && staff.role !== "receptionist") || !staff.clinicId) {
        throw new AppError(403, "Only the clinic owner or reception can view WhatsApp templates");
      }
      const clinic = await findClinicById(staff.clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (clinic.whatsappChannelType === "dedicated" && clinic.whatsappBusinessAccountId?.trim()) {
        return listMerged(env, "clinic", clinic.id);
      }
      // Shared line (or dedicated without a WABA yet): read-only view of ClinicTurn's shared catalog.
      return listMerged(env, "shared", null);
    },

    async submitOneForClinic(staff: StaffRecord, input: { name: string }) {
      const clinic = await requireDedicatedOwnerClinic(staff);
      return submitOne(env, "clinic", clinic.id, input.name);
    },

    async submitMissingForClinic(staff: StaffRecord, input: { names?: string[]; mustHaveOnly?: boolean }) {
      const clinic = await requireDedicatedOwnerClinic(staff);
      return submitMissing(env, "clinic", clinic.id, input.names, input.mustHaveOnly);
    },
  };
}

async function requireDedicatedOwnerClinic(staff: StaffRecord) {
  if (staff.role !== "owner" || !staff.clinicId) {
    throw new AppError(403, "Only the clinic owner can manage WhatsApp templates");
  }
  const clinic = await findClinicById(staff.clinicId);
  if (!clinic) throw new AppError(404, "Clinic not found");
  if (clinic.whatsappChannelType !== "dedicated") {
    throw new AppError(403, "WhatsApp templates for shared line are managed by ClinicTurn admin");
  }
  if (!clinic.whatsappBusinessAccountId?.trim()) {
    throw new AppError(400, "Set the clinic Meta WABA / Messaging Account ID first");
  }
  return clinic;
}

/** Which account the templates live on. Missing setup comes back as `error` so the list can still show. */
async function resolveTarget(env: Env, scope: TemplateScope, clinicId?: string | null) {
  if (scope === "shared") {
    const wabaId = env.WHATSAPP_BUSINESS_ACCOUNT_ID?.trim() || null;
    return {
      wabaId,
      clinicId: null as string | null,
      clinicName: null as string | null,
      error: wabaId ? null : "Set WHATSAPP_BUSINESS_ACCOUNT_ID on the API for the shared ClinicTurn account.",
    };
  }
  if (!clinicId) throw new AppError(400, "clinicId is required for clinic scope");
  const clinic = await findClinicById(clinicId);
  if (!clinic) throw new AppError(404, "Clinic not found");
  if (clinic.whatsappChannelType !== "dedicated") {
    throw new AppError(400, "That clinic uses the shared WhatsApp line");
  }
  const wabaId = clinic.whatsappBusinessAccountId?.trim() || null;
  return {
    wabaId,
    clinicId: clinic.id,
    clinicName: clinic.name,
    error: wabaId ? null : "This clinic has no WhatsApp Business Account ID. Save it on the clinic first.",
  };
}

async function requireConnection(env: Env, scope: TemplateScope, clinicId?: string | null) {
  const target = await resolveTarget(env, scope, clinicId);
  const token = env.WHATSAPP_TOKEN?.trim();
  if (!token) throw new AppError(400, "WHATSAPP_TOKEN is not set on the API");
  if (!target.wabaId) throw new AppError(400, target.error ?? "No WhatsApp Business Account ID");
  return { ...target, wabaId: target.wabaId, token };
}

/** Prefer an approved copy; otherwise the language the sender tries first. */
function findOnMeta(meta: MetaTemplateRow[], name: string) {
  const copies = TEMPLATE_LANGUAGES.map((language) =>
    meta.find((row) => row.name === name && row.language === language),
  ).filter((row): row is MetaTemplateRow => Boolean(row));
  return copies.find((row) => row.status === "APPROVED") ?? copies[0];
}

function sameBody(a: string, b: string) {
  const clean = (value: string) => value.replace(/\s+/g, " ").trim();
  return clean(a) === clean(b);
}

function toRow(item: CatalogTemplate, hit: MetaTemplateRow | undefined): TemplateStatusRow {
  const metaBody = hit ? metaBodyText(hit) : null;
  const outdated = Boolean(metaBody && !sameBody(metaBody, item.body));
  return {
    name: item.name,
    language: hit?.language ?? SUBMIT_LANGUAGE,
    category: hit?.category ?? item.category,
    mustHave: item.mustHave,
    outreach: item.outreach,
    trigger: item.trigger,
    group: item.group,
    usedIn: item.usedIn,
    body: item.body,
    sample: renderTemplate(item.name, item.examples),
    metaBody: outdated ? metaBody : null,
    outdated,
    status: hit?.status ?? "NOT_SUBMITTED",
    metaId: hit?.id ?? null,
    // Show any Meta reason (not only REJECTED). PENDING can still carry INCORRECT_CATEGORY
    // after allow_category_change while Meta finishes review.
    rejectedReason:
      hit?.rejected_reason && hit.rejected_reason !== "NONE" ? hit.rejected_reason : null,
    quality: hit?.quality_score?.score && hit.quality_score.score !== "UNKNOWN" ? hit.quality_score.score : null,
  };
}

function needsResubmit(row: TemplateStatusRow) {
  return row.status === "REJECTED" || row.status === "PAUSED" || row.outdated;
}

async function listMerged(env: Env, scope: TemplateScope, clinicId?: string | null): Promise<TemplatesListResult> {
  const target = await resolveTarget(env, scope, clinicId);
  const token = env.WHATSAPP_TOKEN?.trim();
  let meta: MetaTemplateRow[] = [];
  let connectionError = !token ? "WHATSAPP_TOKEN is not set on the API, so messages use the mock sender." : target.error;
  if (!connectionError && token && target.wabaId) {
    try {
      meta = await listMessageTemplates(target.wabaId, token);
      // Meta bills by the category it assigned, which can differ from what we submitted.
      if (scope === "shared") {
        await saveTemplateCategories(
          Object.fromEntries(
            TEMPLATE_CATALOG.map((item) => [item.name, findOnMeta(meta, item.name)?.category])
              .filter((pair): pair is [string, string] => typeof pair[1] === "string"),
          ),
        );
        clearPricingCache();
      }
    } catch (error) {
      connectionError = error instanceof Error ? error.message : "Could not read templates from Meta";
    }
  }
  const connected = !connectionError;
  const templates = TEMPLATE_CATALOG.map((item) => {
    const row = toRow(item, findOnMeta(meta, item.name));
    return connected ? row : { ...row, status: "NOT_CONNECTED" };
  });
  const missing = templates.filter((row) => row.status === "NOT_SUBMITTED");
  return {
    scope,
    clinicId: target.clinicId,
    clinicName: target.clinicName,
    wabaId: target.wabaId,
    connected,
    connectionError,
    templates,
    outreachReady: OUTREACH_TEMPLATE_NAMES.every((name) =>
      templates.some((row) => row.name === name && row.status === "APPROVED"),
    ),
    outreachFlagOn: outreachFlagOn(),
    missingMustHave: missing.filter((row) => row.mustHave).length,
    missingTotal: missing.length,
    needsAction: templates.filter(needsResubmit).length,
  };
}

/** Creates the template, or sends the catalog body again when Meta rejected it or holds an old body. */
async function submitOne(env: Env, scope: TemplateScope, clinicId: string | null | undefined, name: string) {
  const catalog = catalogByName(name);
  if (!catalog) throw new AppError(400, `Unknown ClinicTurn template: ${name}`);

  const target = await requireConnection(env, scope, clinicId);
  const hit = findOnMeta(await listMessageTemplates(target.wabaId, target.token), name);
  let action: SubmitAction = "unchanged";
  let status = hit?.status ?? "PENDING";
  let metaId = hit?.id ?? null;

  if (!hit) {
    const created = await createMessageTemplate(target.wabaId, target.token, {
      name: catalog.name,
      language: SUBMIT_LANGUAGE,
      category: catalog.category,
      body: catalog.body,
      examples: catalog.examples,
    });
    action = "created";
    status = created.status;
    metaId = created.id;
  } else if (needsResubmit(toRow(catalog, hit))) {
    if (hit.status === "PENDING" || hit.status === "IN_APPEAL") {
      throw new AppError(409, "Meta is still reviewing this template. Wait for its decision first.");
    }
    const edited = await editMessageTemplate(hit.id, target.token, {
      body: catalog.body,
      examples: catalog.examples,
      ...(hit.status === "REJECTED" ? { category: catalog.category } : {}),
    });
    action = "updated";
    status = edited.status;
  }

  return {
    ok: true as const,
    name,
    language: hit?.language ?? SUBMIT_LANGUAGE,
    status,
    metaId,
    action,
    list: await listMerged(env, scope, target.clinicId),
  };
}

async function submitMissing(
  env: Env,
  scope: TemplateScope,
  clinicId: string | null | undefined,
  names?: string[],
  mustHaveOnly?: boolean,
) {
  const wanted = names?.length ? names : mustHaveOnly ? MUST_HAVE_TEMPLATE_NAMES : TEMPLATE_CATALOG.map((row) => row.name);
  const allowed = new Set(wanted.filter((name) => catalogByName(name)));
  if (allowed.size === 0) throw new AppError(400, "No valid template names to submit");

  const target = await requireConnection(env, scope, clinicId);
  const existing = await listMessageTemplates(target.wabaId, target.token);

  const results: Array<{
    name: string;
    language: string;
    status: string;
    metaId: string | null;
    created: boolean;
    error: string | null;
  }> = [];

  for (const item of TEMPLATE_CATALOG) {
    if (!allowed.has(item.name)) continue;
    const hit = findOnMeta(existing, item.name);
    if (hit) {
      results.push({ name: item.name, language: hit.language, status: hit.status, metaId: hit.id, created: false, error: null });
      continue;
    }
    try {
      const created = await createMessageTemplate(target.wabaId, target.token, {
        name: item.name,
        language: SUBMIT_LANGUAGE,
        category: item.category,
        body: item.body,
        examples: item.examples,
      });
      results.push({ name: item.name, language: SUBMIT_LANGUAGE, status: created.status, metaId: created.id, created: true, error: null });
    } catch (error) {
      // Made in Meta's own screen between our read and this create: nothing left to do.
      const duplicate = error instanceof AppError && error.statusCode === 409;
      results.push({
        name: item.name,
        language: SUBMIT_LANGUAGE,
        status: duplicate ? "PENDING" : "ERROR",
        metaId: null,
        created: false,
        error: duplicate ? null : error instanceof Error ? error.message : "Submit failed",
      });
    }
  }

  return {
    ok: true as const,
    submitted: results.filter((row) => row.created).length,
    skipped: results.filter((row) => !row.created && !row.error).length,
    failed: results.filter((row) => row.error).length,
    results,
    list: await listMerged(env, scope, target.clinicId),
  };
}

/** Deletes a template from Meta by name (catalog or custom). */
async function deleteOne(env: Env, scope: TemplateScope, clinicId: string | null | undefined, name: string) {
  const clean = name.trim();
  if (!clean) throw new AppError(400, "Template name is required");
  const target = await requireConnection(env, scope, clinicId);
  const existing = await listMessageTemplates(target.wabaId, target.token);
  const hit = existing.find((row) => row.name === clean);
  if (!hit) {
    throw new AppError(404, `${clean} is not on Meta for this WhatsApp account`);
  }
  if (hit.status === "APPROVED") {
    // Meta allows delete of approved templates, but warn via a soft gate: admin must confirm in UI.
  }
  await deleteMessageTemplate(target.wabaId, target.token, clean);
  return {
    ok: true as const,
    name: clean,
    deleted: true as const,
    list: await listMerged(env, scope, target.clinicId),
  };
}

/** Creates a one-off template on Meta that is not in the catalog. */
async function createCustom(
  env: Env,
  input: {
    scope: TemplateScope;
    clinicId?: string | null;
    name: string;
    category: TemplateCategory;
    body: string;
    examples: string[];
  },
) {
  const name = input.name.trim();
  if (!/^[a-z0-9_]{2,64}$/.test(name)) {
    throw new AppError(400, "Name must be 2-64 characters: lowercase letters, numbers and underscores");
  }
  const body = input.body.trim();
  const examples = input.examples.map((value) => value.trim());
  const problems = templateLintErrors({ body, examples });
  if (problems.length > 0) throw new AppError(400, `Template not valid: ${problems.join("; ")}`);

  const target = await requireConnection(env, input.scope, input.clinicId);
  const existing = await listMessageTemplates(target.wabaId, target.token);
  if (existing.some((row) => row.name === name)) {
    throw new AppError(409, `A template named ${name} already exists on Meta`);
  }
  const created = await createMessageTemplate(target.wabaId, target.token, {
    name,
    language: SUBMIT_LANGUAGE,
    category: input.category,
    body,
    examples,
  });
  return {
    ok: true as const,
    name,
    language: SUBMIT_LANGUAGE,
    status: created.status,
    metaId: created.id,
    action: "created" as const,
    list: await listMerged(env, input.scope, target.clinicId),
  };
}
