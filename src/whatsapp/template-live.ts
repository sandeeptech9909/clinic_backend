import { loadEnv } from "../config/env.ts";
import { listMessageTemplates } from "./meta-templates.ts";

/**
 * Whether Meta has approved a new template on the ClinicTurn account, for messages that must not
 * go out (and fail, once per patient per dose) before approval. Checked at most every 10 minutes.
 * Without live WhatsApp (local runs, tests) the local sender takes everything, so it counts as live.
 */
const CHECK_MS = 10 * 60 * 1000;
let known: { names: Set<string>; at: number } | null = null;

export function resetTemplateLiveForTests() {
  known = null;
}

export async function templateLiveOnMeta(metaName: string, now = Date.now()): Promise<boolean> {
  const env = loadEnv();
  const token = env.WHATSAPP_TOKEN?.trim();
  const wabaId = env.WHATSAPP_BUSINESS_ACCOUNT_ID?.trim();
  if (!token || !wabaId) return true;
  if (!known || now - known.at >= CHECK_MS) {
    try {
      const rows = await listMessageTemplates(wabaId, token);
      known = { names: new Set(rows.filter((row) => row.status === "APPROVED").map((row) => row.name)), at: now };
    } catch {
      // Meta did not answer: keep what we knew for another minute, else treat it as not approved.
      known = { names: known?.names ?? new Set(), at: now - CHECK_MS + 60_000 };
    }
  }
  return known.names.has(metaName);
}
