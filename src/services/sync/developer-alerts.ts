import { pushAdminInbox } from "../clinic/inbox-notify.service.ts";

/** The same problem is reported once in this window, not once per request. */
const REPEAT_WINDOW_MS = 15 * 60_000;
const lastSent = new Map<string, number>();

function firstTime(key: string) {
  const now = Date.now();
  for (const [entry, at] of lastSent) if (now - at > REPEAT_WINDOW_MS) lastSent.delete(entry);
  if (lastSent.has(key)) return false;
  lastSent.set(key, now);
  return true;
}

/**
 * Technical detail for ClinicTurn's developers, in the admin inbox. People using the desk only ever
 * see a plain message ("Something went wrong on our side. Please try again."); this is where the
 * real reason goes, with the request id to find it in the logs.
 */
export async function alertDevelopers(input: {
  title: string;
  /** Path or screen, used with the message to recognise a repeat. */
  where: string;
  message: string;
  detail?: string;
  clinicId?: string | null;
  requestId?: string;
}) {
  const key = `${input.title}|${input.where}|${input.message}`.slice(0, 500);
  if (!firstTime(key)) return;
  const body = [
    input.where,
    input.message,
    input.detail ? input.detail.slice(0, 900) : null,
    input.requestId ? `Request id: ${input.requestId}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  await pushAdminInbox({
    clinicId: input.clinicId ?? null,
    type: "system",
    title: input.title,
    body,
    href: input.clinicId ? `/clinics/${input.clinicId}` : "/inbox",
  });
}

export function resetDeveloperAlerts() {
  lastSent.clear();
}
