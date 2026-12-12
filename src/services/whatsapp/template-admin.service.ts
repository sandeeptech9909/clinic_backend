import { canRunDesk } from "../../domain.ts";
import { setOtpTemplateApproved } from "../public/otp-channel.ts";
import type { Env } from "../../config/env.ts";
import { saveTemplateCategories } from "../../repositories/pricing.repository.ts";
import {
  readActiveTemplateVersions,
  setActiveTemplateVersion,
  type TemplateActiveVersion,
} from "../../repositories/whatsapp-template-active.repository.ts";
import { clearPricingCache } from "../pricing/pricing.service.ts";
import type { ClinicKind, StaffRecord } from "../../domain.ts";
import { AppError } from "../../lib/errors.ts";
import { findClinicById, updateClinic } from "../../repositories/clinic.repository.ts";
import { requireSuperadmin } from "../admin/admin-clinic.service.ts";
import {
  createMessageTemplate,
  deleteMessageTemplate,
  editMessageTemplate,
  listMessageTemplates,
  metaBodyText,
  metaButtonLabels,
  type MetaTemplateRow,
} from "../../whatsapp/meta-templates.ts";
import { renderTemplate } from "../../whatsapp/provider.ts";
import {
  catalogByName,
  liveVersion,
  MUST_HAVE_TEMPLATE_NAMES,
  OUTREACH_TEMPLATE_NAMES,
  outreachFlagOn,
  SUBMIT_LANGUAGE,
  TEMPLATE_CATALOG,
  templateAudience,
  templatesForKind,
  TEMPLATE_LANGUAGES,
  templateLintErrors,
  versionDef,
  type CatalogTemplate,
  type TemplateCategory,
  type TemplateGroup,
  type TemplateVersionDef,
} from "../../whatsapp/template-catalog.ts";

export type TemplateScope = "shared" | "clinic";

export type TemplateStatusRow = {
  name: string;
  language: string;
  category: string;
  mustHave: boolean;
  /** Clinic, lab, or both: the admin submits each set on its own. */
  audience: "clinic" | "lab" | "dental_lab" | "both";
  outreach: boolean;
  trigger: string;
  group: TemplateGroup;
  usedIn: string;
  body: string;
  /** Quick-reply / URL button labels for the active version. */
  buttons: string[];
  sample: string;
  metaBody: string | null;
  outdated: boolean;
  status: "APPROVED" | "PENDING" | "REJECTED" | "PAUSED" | "DISABLED" | "IN_APPEAL" | "NOT_SUBMITTED" | string;
  metaId: string | null;
  rejectedReason: string | null;
  quality: string | null;
  /** Which version ClinicTurn sends today. */
  activeVersion: TemplateActiveVersion;
  liveMetaName: string;
  liveStatus: string;
  nextMetaName: string | null;
  nextStatus: string | null;
  nextButtons: string[];
  nextSample: string | null;
  liveSample: string;
  liveButtons: string[];
  /** True when next exists on Meta as APPROVED and can become live. */
  canActivateNext: boolean;
  hasNext: boolean;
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
  /** Clinic's own number: when it went live (every template approved), else null. */
  ownLineLiveAt: string | null;
};

type SubmitAction = "created" | "updated" | "unchanged";

export function createTemplateAdminService(env: Env) {
  return {
    async listForAdmin(staff: StaffRecord, scope: TemplateScope, clinicId?: string | null) {
      requireSuperadmin(staff);
      return listMerged(env, scope, clinicId);
    },

    async submitOneForAdmin(
      staff: StaffRecord,
      input: {
        scope: TemplateScope;
        clinicId?: string | null;
        name: string;
        /** Default: next when the catalog has one, else live. */
        version?: TemplateActiveVersion;
      },
    ) {
      requireSuperadmin(staff);
      return submitOne(env, input.scope, input.clinicId, input.name, input.version);
    },

    async activateForAdmin(
      staff: StaffRecord,
      input: {
        scope: TemplateScope;
        clinicId?: string | null;
        name: string;
        version: TemplateActiveVersion;
      },
    ) {
      requireSuperadmin(staff);
      return activateVersion(env, staff, input);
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
      if (!canRunDesk(staff) || !staff.clinicId) {
        throw new AppError(403, "Only the clinic owner or reception can view WhatsApp templates");
      }
      const clinic = await findClinicById(staff.clinicId);
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (clinic.whatsappChannelType === "dedicated" && clinic.whatsappBusinessAccountId?.trim()) {
        return listMerged(env, "clinic", clinic.id);
      }
      // Shared line (or dedicated without a WABA yet): read-only view of ClinicTurn's shared catalog.
      return listMerged(env, "shared", null, clinic.kind);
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
      kind: null as ClinicKind | null,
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
    kind: clinic.kind as ClinicKind | null,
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

function versionButtonKeys(version: TemplateVersionDef) {
  return (version.buttons ?? []).map((button) => `${button.type}:${button.text.trim()}`);
}

function sameButtons(catalog: string[], meta: string[]) {
  if (catalog.length !== meta.length) return false;
  return catalog.every((label, index) => label === meta[index]);
}

function versionOutdated(version: TemplateVersionDef, hit: MetaTemplateRow | undefined) {
  if (!hit) return false;
  // A one-time-code template has Meta's own wording and Copy code button, stored in Meta's shape:
  // it can never match our text, and Meta does not let it be edited, so it is never "outdated".
  if (version.buttons?.some((button) => button.type === "OTP")) return false;
  const metaBody = metaBodyText(hit);
  const bodyOutdated = Boolean(metaBody && !sameBody(metaBody, version.body));
  const buttonsOutdated = !sameButtons(versionButtonKeys(version), metaButtonLabels(hit));
  return bodyOutdated || buttonsOutdated;
}

function toRow(
  item: CatalogTemplate,
  meta: MetaTemplateRow[],
  activeMap: Record<string, TemplateActiveVersion>,
): TemplateStatusRow {
  const live = liveVersion(item);
  const next = item.next ?? null;
  const liveHit = findOnMeta(meta, live.metaName);
  const nextHit = next ? findOnMeta(meta, next.metaName) : undefined;
  const preferred = activeMap[item.name] === "next" && next ? "next" : "live";
  const active = preferred === "next" && next ? next : live;
  const activeHit = preferred === "next" ? nextHit : liveHit;
  const activeOutdated = versionOutdated(active, activeHit);
  const metaBody = activeHit ? metaBodyText(activeHit) : null;
  const bodyOutdated = Boolean(metaBody && !sameBody(metaBody, active.body));

  return {
    name: item.name,
    language: activeHit?.language ?? SUBMIT_LANGUAGE,
    category: activeHit?.category ?? active.category ?? item.category,
    mustHave: item.mustHave,
    audience: templateAudience(item.name),
    outreach: item.outreach,
    trigger: item.trigger,
    group: item.group,
    usedIn: item.usedIn,
    body: active.body,
    buttons: (active.buttons ?? []).map((button) => button.text),
    sample: renderTemplate(active.metaName, active.examples),
    metaBody: bodyOutdated ? metaBody : null,
    outdated: activeOutdated,
    status: activeHit?.status ?? "NOT_SUBMITTED",
    metaId: activeHit?.id ?? null,
    rejectedReason:
      activeHit?.rejected_reason && activeHit.rejected_reason !== "NONE" ? activeHit.rejected_reason : null,
    quality:
      activeHit?.quality_score?.score && activeHit.quality_score.score !== "UNKNOWN"
        ? activeHit.quality_score.score
        : null,
    activeVersion: preferred,
    liveMetaName: live.metaName,
    liveStatus: liveHit?.status ?? "NOT_SUBMITTED",
    nextMetaName: next?.metaName ?? null,
    nextStatus: next ? nextHit?.status ?? "NOT_SUBMITTED" : null,
    nextButtons: (next?.buttons ?? []).map((button) => button.text),
    nextSample: next ? renderTemplate(next.metaName, next.examples) : null,
    // The live version's text too, so the admin can compare both whichever one is sending.
    liveSample: renderTemplate(live.metaName, live.examples),
    liveButtons: (live.buttons ?? []).map((button) => button.text),
    canActivateNext: Boolean(next && nextHit?.status === "APPROVED"),
    hasNext: Boolean(next),
  };
}

function needsResubmit(row: TemplateStatusRow) {
  // Only the next (pro) version is meant to be pushed while live stays APPROVED.
  if (row.hasNext) {
    return row.nextStatus === "REJECTED" || row.nextStatus === "PAUSED" || row.nextStatus === "NOT_SUBMITTED";
  }
  return row.status === "REJECTED" || row.status === "PAUSED" || row.outdated;
}

async function listMerged(
  env: Env,
  scope: TemplateScope,
  clinicId?: string | null,
  /** Shared line seen by one clinic: show only what that clinic or lab sends. */
  viewerKind?: ClinicKind,
): Promise<TemplatesListResult> {
  const target = await resolveTarget(env, scope, clinicId);
  const catalog = templatesForKind(target.kind ?? viewerKind, scope);
  const token = env.WHATSAPP_TOKEN?.trim();
  let meta: MetaTemplateRow[] = [];
  let connectionError = !token ? "WHATSAPP_TOKEN is not set on the API, so messages use the mock sender." : target.error;
  if (!connectionError && token && target.wabaId) {
    try {
      meta = await listMessageTemplates(target.wabaId, token);
      // The booking page sends its code on WhatsApp once this is approved on the ClinicTurn account.
      if (scope === "shared") setOtpTemplateApproved(findOnMeta(meta, "booking_otp")?.status === "APPROVED");
      // Meta bills by the category it assigned, which can differ from what we submitted.
      if (scope === "shared") {
        await saveTemplateCategories(
          Object.fromEntries(
            TEMPLATE_CATALOG.flatMap((item) => {
              const pairs: Array<[string, string | undefined]> = [
                [item.name, findOnMeta(meta, item.name)?.category],
              ];
              if (item.next) pairs.push([item.next.metaName, findOnMeta(meta, item.next.metaName)?.category]);
              return pairs;
            }).filter((pair): pair is [string, string] => typeof pair[1] === "string"),
          ),
        );
        clearPricingCache();
      }
    } catch (error) {
      connectionError = error instanceof Error ? error.message : "Could not read templates from Meta";
    }
  }
  const connected = !connectionError;
  const activeMap = await readActiveTemplateVersions();
  const templates = catalog.map((item) => {
    const row = toRow(item, meta, activeMap);
    if (connected) return row;
    return {
      ...row,
      status: "NOT_CONNECTED",
      liveStatus: "NOT_CONNECTED",
      nextStatus: row.hasNext ? "NOT_CONNECTED" : null,
      canActivateNext: false,
    };
  });
  // A clinic's own number goes live once Meta approved every template it sends: from then on all
  // its messages leave from that number and the ClinicTurn number is no longer used for it.
  let ownLineLiveAt: string | null = null;
  if (scope === "clinic" && target.clinicId) {
    ownLineLiveAt = await markOwnLineLiveIfApproved(target.clinicId, connected, templates);
  }
  // Clinic / ops care whether the LIVE (sending) must-haves exist — not the next redesign.
  // A clinic's own account starts empty: the professional (*_pro) copies count as missing too.
  const missing = templates.filter(
    (row) => row.liveStatus === "NOT_SUBMITTED" || (scope === "clinic" && row.nextStatus === "NOT_SUBMITTED"),
  );
  return {
    scope,
    clinicId: target.clinicId,
    clinicName: target.clinicName,
    wabaId: target.wabaId,
    connected,
    connectionError,
    templates,
    outreachReady: OUTREACH_TEMPLATE_NAMES.every((name) =>
      templates.some((row) => row.name === name && (row.liveStatus === "APPROVED" || row.status === "APPROVED")),
    ),
    outreachFlagOn: outreachFlagOn(),
    missingMustHave: missing.filter((row) => row.mustHave).length,
    missingTotal: missing.length,
    needsAction: templates.filter(needsResubmit).length,
    ownLineLiveAt,
  };
}

/** Every template's sending (live) version approved on the clinic's own account. */
export function allTemplatesApproved(templates: Array<{ liveStatus?: string; status: string }>) {
  return templates.length > 0 && templates.every((row) => (row.liveStatus ?? row.status) === "APPROVED");
}

async function markOwnLineLiveIfApproved(
  clinicId: string,
  connected: boolean,
  templates: Array<{ liveStatus?: string; status: string }>,
) {
  const clinic = await findClinicById(clinicId);
  if (!clinic) return null;
  if (clinic.whatsappOwnLineLiveAt) return clinic.whatsappOwnLineLiveAt;
  if (!connected || !clinic.whatsappPhoneNumberId || !allTemplatesApproved(templates)) return null;
  const now = new Date().toISOString();
  await updateClinic(clinicId, { whatsappOwnLineLiveAt: now });
  return now;
}

/** Prefer submitting the next (pro) Meta name so live APPROVED templates stay untouched. */
async function submitOne(
  env: Env,
  scope: TemplateScope,
  clinicId: string | null | undefined,
  name: string,
  version?: TemplateActiveVersion,
) {
  const catalog = catalogByName(name);
  if (!catalog) throw new AppError(400, `Unknown ClinicTurn template: ${name}`);

  const targetVersion: TemplateActiveVersion =
    version ?? (catalog.next ? "next" : "live");
  const def = versionDef(catalog, targetVersion);
  if (!def) throw new AppError(400, `${catalog.name} has no ${targetVersion} version`);

  const target = await requireConnection(env, scope, clinicId);
  if (catalog.platformOnly && scope === "clinic") {
    throw new AppError(400, "This message always goes from the ClinicTurn number, so a clinic's own account does not need it.");
  }
  if (!templatesForKind(target.kind, scope).some((row) => row.name === catalog.name)) {
    throw new AppError(400, target.kind === "lab" ? "Labs do not send this message." : "Only labs send this message.");
  }
  const hit = findOnMeta(await listMessageTemplates(target.wabaId, target.token), def.metaName);
  let action: SubmitAction = "unchanged";
  let status = hit?.status ?? "PENDING";
  let metaId = hit?.id ?? null;

  if (!hit) {
    const created = await createMessageTemplate(target.wabaId, target.token, {
      name: def.metaName,
      language: SUBMIT_LANGUAGE,
      category: def.category ?? catalog.category,
      body: def.body,
      examples: def.examples,
      buttons: def.buttons,
    });
    action = "created";
    status = created.status;
    metaId = created.id;
  } else {
    const outdated = versionOutdated(def, hit);
    const shouldEdit = hit.status === "REJECTED" || hit.status === "PAUSED" || outdated;
    if (shouldEdit) {
      if (hit.status === "PENDING" || hit.status === "IN_APPEAL") {
        throw new AppError(409, "Meta is still reviewing this template. Wait for its decision first.");
      }
      // Never edit live APPROVED unless it is rejected/paused — keep sending stable.
      if (targetVersion === "live" && hit.status === "APPROVED" && !outdated) {
        // unchanged
      } else {
        const edited = await editMessageTemplate(hit.id, target.token, {
          body: def.body,
          examples: def.examples,
          buttons: def.buttons,
          ...(hit.status === "REJECTED" ? { category: def.category ?? catalog.category } : {}),
        });
        action = "updated";
        status = edited.status;
      }
    }
  }

  return {
    ok: true as const,
    name: def.metaName,
    language: hit?.language ?? SUBMIT_LANGUAGE,
    status,
    metaId,
    action,
    list: await listMerged(env, scope, target.clinicId),
  };
}

async function activateVersion(
  env: Env,
  staff: StaffRecord,
  input: {
    scope: TemplateScope;
    clinicId?: string | null;
    name: string;
    version: TemplateActiveVersion;
  },
) {
  const catalog = catalogByName(input.name);
  if (!catalog) throw new AppError(400, `Unknown ClinicTurn template: ${input.name}`);
  const def = versionDef(catalog, input.version);
  if (!def) throw new AppError(400, `${catalog.name} has no ${input.version} version`);

  if (input.version === "next") {
    const target = await requireConnection(env, input.scope, input.clinicId);
    const hit = findOnMeta(await listMessageTemplates(target.wabaId, target.token), def.metaName);
    if (!hit || hit.status !== "APPROVED") {
      throw new AppError(409, `${def.metaName} must be APPROVED on Meta before you can activate it`);
    }
  }

  await setActiveTemplateVersion(catalog.name, input.version, staff.id);
  return {
    ok: true as const,
    name: catalog.name,
    activeVersion: input.version,
    metaName: def.metaName,
    list: await listMerged(env, input.scope, input.clinicId),
  };
}

async function submitMissing(
  env: Env,
  scope: TemplateScope,
  clinicId: string | null | undefined,
  names?: string[],
  mustHaveOnly?: boolean,
) {
  const target = await requireConnection(env, scope, clinicId);
  // A lab's own number gets the lab set; a clinic's never gets lab_* (shared line: everything).
  const catalog = templatesForKind(target.kind, scope);
  const wanted = names?.length ? names : mustHaveOnly ? MUST_HAVE_TEMPLATE_NAMES : catalog.map((row) => row.name);
  const kindNames = new Set(catalog.map((row) => row.name));
  const allowed = new Set(wanted.filter((name) => catalogByName(name) && kindNames.has(name)));
  if (allowed.size === 0) throw new AppError(400, "No valid template names to submit");

  const existing = await listMessageTemplates(target.wabaId, target.token);

  const results: Array<{
    name: string;
    language: string;
    status: string;
    metaId: string | null;
    created: boolean;
    error: string | null;
  }> = [];

  for (const item of catalog) {
    if (!allowed.has(item.name)) continue;
    // Ensure live exists first (keeps today's sends working). Then create next (*_pro) if missing.
    const versions = [liveVersion(item), ...(item.next ? [item.next] : [])];
    for (const def of versions) {
      const hit = findOnMeta(existing, def.metaName);
      if (hit) {
        results.push({
          name: def.metaName,
          language: hit.language,
          status: hit.status,
          metaId: hit.id,
          created: false,
          error: null,
        });
        continue;
      }
      try {
        const created = await createMessageTemplate(target.wabaId, target.token, {
          name: def.metaName,
          language: SUBMIT_LANGUAGE,
          category: def.category ?? item.category,
          body: def.body,
          examples: def.examples,
          buttons: def.buttons,
        });
        results.push({
          name: def.metaName,
          language: SUBMIT_LANGUAGE,
          status: created.status,
          metaId: created.id,
          created: true,
          error: null,
        });
      } catch (error) {
        const duplicate = error instanceof AppError && error.statusCode === 409;
        results.push({
          name: def.metaName,
          language: SUBMIT_LANGUAGE,
          status: duplicate ? "PENDING" : "ERROR",
          metaId: null,
          created: false,
          error: duplicate ? null : error instanceof Error ? error.message : "Submit failed",
        });
      }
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
