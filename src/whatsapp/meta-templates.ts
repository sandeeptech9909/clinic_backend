import { AppError } from "../lib/errors.ts";
import type { CatalogButton, TemplateCategory } from "./template-catalog.ts";

/** Same Graph version the sender uses. */
const GRAPH = "https://graph.facebook.com/v22.0";
/** Meta subcodes for "this name already exists in this language". */
const DUPLICATE_SUBCODES = new Set([2388023, 2388024]);

export type MetaTemplateStatus = "APPROVED" | "PENDING" | "REJECTED" | "PAUSED" | "DISABLED" | "IN_APPEAL" | string;

export type MetaTemplateRow = {
  id: string;
  name: string;
  language: string;
  status: MetaTemplateStatus;
  category?: string;
  rejected_reason?: string;
  quality_score?: { score?: string };
  components?: Array<{
    type?: string;
    text?: string;
    buttons?: Array<{ type?: string; text?: string; url?: string }>;
  }>;
};

type GraphErrorBody = {
  error?: {
    message?: string;
    code?: number;
    error_subcode?: number;
    error_user_msg?: string;
    error_user_title?: string;
  };
};

export async function listMessageTemplates(wabaId: string, token: string): Promise<MetaTemplateRow[]> {
  const rows: MetaTemplateRow[] = [];
  let url: string | null =
    `${GRAPH}/${encodeURIComponent(wabaId)}/message_templates?limit=100&fields=id,name,language,status,category,rejected_reason,quality_score,components`;

  // Meta pages at 100; a WABA with more than 1000 templates is not ours to scan.
  for (let page = 0; url && page < 10; page += 1) {
    const data: { data?: MetaTemplateRow[]; paging?: { next?: string } } = await graphGet(url, token);
    for (const row of data.data ?? []) rows.push(row);
    url = data.paging?.next ?? null;
  }
  return rows;
}

/** The body text Meta holds for a template, to spot one that no longer matches the catalog. */
export function metaBodyText(row: MetaTemplateRow): string | null {
  return row.components?.find((part) => part.type?.toUpperCase() === "BODY")?.text ?? null;
}

/** Quick-reply / URL button labels Meta holds, for outdated checks. */
export function metaButtonLabels(row: MetaTemplateRow): string[] {
  const buttons = row.components?.find((part) => part.type?.toUpperCase() === "BUTTONS")?.buttons ?? [];
  return buttons
    .map((button) => `${(button.type ?? "").toUpperCase()}:${(button.text ?? "").trim()}`)
    .filter((label) => !label.endsWith(":"));
}

function templateComponents(input: {
  body: string;
  examples: string[];
  buttons?: CatalogButton[];
  category?: TemplateCategory;
}) {
  // A one-time code: Meta's own wording with the safety line, an expiry, and a Copy code button.
  if (input.category === "AUTHENTICATION") {
    const otp = input.buttons?.find((button) => button.type === "OTP");
    return [
      { type: "BODY", add_security_recommendation: true },
      { type: "FOOTER", code_expiration_minutes: 10 },
      { type: "BUTTONS", buttons: [{ type: "OTP", otp_type: "COPY_CODE", text: (otp?.text ?? "Copy code").slice(0, 25) }] },
    ];
  }
  const components: Array<Record<string, unknown>> = [
    {
      type: "BODY",
      text: input.body,
      ...(input.examples.length > 0 ? { example: { body_text: [input.examples] } } : {}),
    },
  ];
  if (input.buttons && input.buttons.length > 0) {
    components.push({
      type: "BUTTONS",
      buttons: input.buttons.map((button) =>
        button.type === "URL"
          ? { type: "URL", text: button.text.slice(0, 25), url: button.url }
          : { type: "QUICK_REPLY", text: button.text.slice(0, 25) },
      ),
    });
  }
  return components;
}

export async function createMessageTemplate(
  wabaId: string,
  token: string,
  input: {
    name: string;
    language: string;
    category: TemplateCategory;
    body: string;
    examples: string[];
    buttons?: CatalogButton[];
  },
): Promise<{ id: string; status: string }> {
  const data = await graphPost<{ id?: string; status?: string }>(
    `${GRAPH}/${encodeURIComponent(wabaId)}/message_templates`,
    token,
    {
      name: input.name,
      language: input.language,
      category: input.category,
      allow_category_change: true,
      components: templateComponents(input),
    },
  );

  if (!data.id) {
    throw new AppError(502, "Meta did not return a template id");
  }
  return { id: data.id, status: data.status ?? "PENDING" };
}

/**
 * Sends a new body for an existing template, which goes back to Meta review.
 * Meta allows this for rejected and paused templates, and for approved ones a limited number of times.
 */
export async function editMessageTemplate(
  templateId: string,
  token: string,
  input: {
    body: string;
    examples: string[];
    category?: TemplateCategory;
    buttons?: CatalogButton[];
  },
): Promise<{ status: string }> {
  await graphPost<{ success?: boolean }>(`${GRAPH}/${encodeURIComponent(templateId)}`, token, {
    ...(input.category ? { category: input.category } : {}),
    components: templateComponents(input),
  });
  return { status: "PENDING" };
}

/** Deletes by Meta template name (all languages). PENDING / REJECTED usually delete; APPROVED may be restricted. */
export async function deleteMessageTemplate(
  wabaId: string,
  token: string,
  name: string,
): Promise<{ success: boolean }> {
  const response = await graphFetch(
    `${GRAPH}/${encodeURIComponent(wabaId)}/message_templates?name=${encodeURIComponent(name)}`,
    { method: "DELETE", headers: { Authorization: `Bearer ${token}` } },
  );
  const data = await readGraph<{ success?: boolean }>(response);
  return { success: data.success === true };
}

async function graphGet<T>(url: string, token: string): Promise<T> {
  const response = await graphFetch(url, { headers: { Authorization: `Bearer ${token}` } });
  return readGraph<T>(response);
}

async function graphPost<T>(url: string, token: string, body: unknown): Promise<T> {
  const response = await graphFetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return readGraph<T>(response);
}

async function graphFetch(url: string, init: RequestInit) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new AppError(502, "Could not reach Meta. Try again in a minute.");
  }
}

async function readGraph<T>(response: Response): Promise<T> {
  const raw = (await response.json().catch(() => ({}))) as T & GraphErrorBody;
  if (response.ok && !raw.error) return raw;

  const error = raw.error ?? {};
  const detail = error.error_user_msg || error.message || `Meta WhatsApp API failed (${response.status})`;
  const message = error.error_user_title ? `${error.error_user_title}: ${detail}` : detail;
  if ((error.error_subcode && DUPLICATE_SUBCODES.has(error.error_subcode)) || /already exists/i.test(message)) {
    throw new AppError(409, message);
  }
  // Never 401 here: the apps read 401 as "your sign-in ended", but this is the platform's Meta token.
  if (response.status === 401 || error.code === 190) {
    throw new AppError(502, "The WhatsApp token is invalid or expired. Update WHATSAPP_TOKEN on the API.");
  }
  if (response.status === 403 || error.code === 10 || error.code === 200) {
    // Keep Meta's own words: the same code covers a missing permission and rules such as
    // "verify your business before one-time-code templates", and only Meta's text tells them apart.
    const code = [error.code, error.error_subcode].filter((part) => part != null).join("/");
    throw new AppError(
      502,
      `Meta refused this (code ${code || response.status}): ${message.replace(/\.$/, "")}. If other templates submit fine, the token is OK and this is a Meta rule for this template.`,
    );
  }
  if (response.status === 404 || error.code === 803) {
    throw new AppError(400, "Meta could not find this WhatsApp Business Account. Check the WABA ID.");
  }
  if (response.status === 429 || error.code === 4 || error.code === 80008) {
    throw new AppError(429, "Meta rate limit reached. Try again in a few minutes.");
  }
  throw new AppError(response.status >= 500 ? 502 : 400, message);
}
