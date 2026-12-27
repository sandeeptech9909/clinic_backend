import { singleConsentSubject } from "./patient.repository.ts";
import { optionTitle, renderTemplate, type InteractiveReply } from "../whatsapp/provider.ts";
import { catalogByName } from "../whatsapp/template-catalog.ts";
import { collection, isDuplicateKey, mongoOptions } from "../db/database.ts";
import { logicalTemplateName, resolveTemplateName, templateNameFamily } from "../whatsapp/template-catalog.ts";

/** Once-per-appointment logical templates. Live / *_pro / aliases share one lock via family. */
const IDEMPOTENT_LOGICAL = new Set([
  "visit_booked",
  "walkin_token",
  "reminder_tomorrow",
  "reminder_today",
  "turn_alert",
  "leave_notice",
  "nps_feedback",
  "chamber_refer",
  "prescription_summary",
  "visit_summary",
  "follow_up_recall",
  "no_show_rebook",
  "time_passed",
  "refill_reminder",
  "your_turn",
  "booking_cancelled",
  "visit_payment_due",
  "payment_receipt",
  // A lab's twins of the above.
  "lab_visit_booked",
  "lab_payment_due",
  "lab_payment_receipt",
  "lab_closed_notice",
]);

/** Delay can be updated mid-day — replace queued/failed, allow a fresh notice after a prior send. */
const REPLACEABLE_LOGICAL = new Set(["delay_update", "prescription_update"]);

function isIdempotentTemplate(template: string) {
  return IDEMPOTENT_LOGICAL.has(logicalTemplateName(template));
}

function isReplaceableTemplate(template: string) {
  return REPLACEABLE_LOGICAL.has(logicalTemplateName(template));
}

/** Each run may re-queue a failed once-only template, so without a cap it retries all day. */
const MAX_REQUEUES = 2;

/** Meta can report these out of order. A later "delivered" must not undo "read". */
const DELIVERY_RANK: Record<string, number> = {
  queued: 0,
  sent: 1,
  delivered: 2,
  read: 3,
  failed: 4,
  undelivered: 4,
};

export type MessageDoc = {
  _id: string;
  clinicId: string;
  appointmentId: string | null;
  patientId?: string | null;
  direction: "in" | "out";
  to?: string | null;
  template: string | null;
  waMessageId: string | null;
  status: string;
  error: string | null;
  attempts: number;
  requeues?: number;
  body: string | null;
  templateParams?: string[] | null;
  /** Every value the sender had, so the professional version can be sent even while the live one is queued. */
  templateFullParams?: string[] | null;
  /** How it actually went out: as a chat card inside the 24-hour window, or as this template name. */
  sentAs?: "chat" | null;
  sentTemplate?: string | null;
  interactive?: InteractiveReply | null;
  /** The AI add-on's label for a patient message the desk reads (services/whatsapp/inbox-triage.ts). */
  triage?: { category: string; urgent: boolean; summary: string | null; by: "ai" | "bot" } | null;
  /** "desk" when a person at the clinic typed it; otherwise the bot or an automatic template. */
  author?: "desk" | null;
  /** Set while one sender owns a queued message (see claimOutboundSend). */
  sendClaimedAt?: string | null;
  createdAt: string;
};

async function requeueFailed(
  row: MessageDoc,
  input: { to?: string | null; templateParams?: string[] | null; template?: string | null },
) {
  if ((row.requeues ?? 0) >= MAX_REQUEUES) return { id: row._id, created: false };
  const template = input.template ? resolveTemplateName(input.template) : row.template;
  await collection<MessageDoc>("messages").updateOne(
    { _id: row._id },
    {
      $set: {
        status: "queued",
        error: null,
        attempts: 0,
        sendClaimedAt: null,
        to: input.to ?? row.to ?? null,
        template,
        templateParams: input.templateParams ?? row.templateParams ?? null,
      },
      $inc: { requeues: 1 },
    },
    mongoOptions(),
  );
  return { id: row._id, created: true };
}

export async function enqueueOutbound(input: {
  clinicId: string;
  appointmentId: string | null;
  template: string | null;
  body?: string | null;
  templateParams?: string[] | null;
  templateFullParams?: string[] | null;
  to?: string | null;
  interactive?: InteractiveReply | null;
  author?: "desk" | null;
}) {
  const messages = collection<MessageDoc>("messages");
  const template = input.template ? resolveTemplateName(input.template) : null;
  const family = template ? templateNameFamily(template) : [];
  if (template && input.appointmentId && isReplaceableTemplate(template)) {
    await messages.deleteMany(
      {
        appointmentId: input.appointmentId,
        template: { $in: family },
        direction: "out",
        status: { $in: ["queued", "failed"] },
      },
      mongoOptions(),
    );
  }
  if (template && input.appointmentId && isIdempotentTemplate(template)) {
    // Treat live / *_pro / legacy aliases as the same once-only message.
    const existing = await messages.findOne(
      { appointmentId: input.appointmentId, template: { $in: family }, direction: "out" },
      mongoOptions(),
    );
    if (existing) {
      // Failed once-only templates must be retryable (unique index otherwise blocks forever).
      if (existing.status === "failed") return requeueFailed(existing, { ...input, template });
      return { id: existing._id, created: false };
    }
  }
  const id = crypto.randomUUID();
  try {
    await messages.insertOne(
      {
        _id: id,
        clinicId: input.clinicId,
        appointmentId: input.appointmentId,
        direction: "out",
        to: input.to ?? null,
        template,
        waMessageId: null,
        status: "queued",
        error: null,
        attempts: 0,
        // Templates are reconstructed at send time. Free-form bot replies keep the body only until sent.
        body: template ? null : (input.body ?? null),
        templateParams: input.templateParams ?? null,
        ...(input.templateFullParams ? { templateFullParams: input.templateFullParams } : {}),
        interactive: input.interactive ?? null,
        ...(input.author ? { author: input.author } : {}),
        createdAt: new Date().toISOString(),
      },
      mongoOptions(),
    );
  } catch (error) {
    // Two concurrent requests queued the same once-only template. The unique index kept one row.
    if (isDuplicateKey(error) && template && input.appointmentId && isIdempotentTemplate(template)) {
      const winner = await messages.findOne(
        { appointmentId: input.appointmentId, template: { $in: family }, direction: "out" },
        mongoOptions(),
      );
      if (winner?.status === "failed") return requeueFailed(winner, { ...input, template });
      if (winner) return { id: winner._id, created: false };
    }
    throw error;
  }
  return { id, created: true };
}

/** Record an inbound message id for de-duplication. The text itself is deliberately not stored. */
export async function claimInbound(input: { clinicId: string; waMessageId: string; from?: string; body?: string }) {
  const messages = collection<MessageDoc>("messages");
  const existing = await messages.findOne({ waMessageId: input.waMessageId, direction: "in" }, mongoOptions());
  if (existing) return false;
  try {
    await messages.insertOne(
      {
        _id: crypto.randomUUID(),
        clinicId: input.clinicId,
        appointmentId: null,
        direction: "in",
        patientId: input.from && /^(stop|start)$/i.test(input.body?.trim() ?? "")
          ? await singleConsentSubject(input.clinicId, input.from) : null,
        // For a reply, `to` holds the patient's number: the other end of the chat.
        to: input.from ?? null,
        template: null,
        waMessageId: input.waMessageId,
        status: "received",
        error: null,
        attempts: 0,
        // What the patient wrote, so the desk can read it. Purged with the clinic's retention.
        body: input.body ? input.body.slice(0, 1000) : null,
        createdAt: new Date().toISOString(),
      },
      mongoOptions(),
    );
  } catch (error) {
    // Meta redelivered the same message while the first copy was still being handled.
    if (isDuplicateKey(error)) return false;
    throw error;
  }
  return true;
}

/** Undo a claim when handling failed, so Meta's retry of the same message is processed. */
export async function releaseInbound(waMessageId: string) {
  await collection<MessageDoc>("messages").deleteOne({ waMessageId, direction: "in" }, mongoOptions());
}

export async function findOutbound(id: string) {
  const row = await collection<MessageDoc>("messages").findOne({ _id: id }, mongoOptions());
  if (!row) return undefined;
  return {
    id: row._id,
    clinicId: row.clinicId,
    appointmentId: row.appointmentId,
    direction: row.direction,
    to: row.to ?? null,
    template: row.template,
    templateParams: row.templateParams ?? null,
    templateFullParams: row.templateFullParams ?? null,
    interactive: row.interactive ?? null,
    body: row.body,
    status: row.status,
    attempts: row.attempts,
  };
}

/** A claim older than this belongs to a sender that crashed mid-way; another may take over. */
const SEND_CLAIM_STALE_MS = 5 * 60_000;

/**
 * Takes the right to send a queued outbound message, in one atomic write. The desk's "send now"
 * and the background worker can reach the same message at the same moment; only the one that
 * gets the claim sends, so the patient never receives it twice (and no second credit is taken).
 * Returns the message, or undefined when it is not queued or another sender holds it.
 */
export async function claimOutboundSend(id: string, now = new Date()) {
  const stale = new Date(now.getTime() - SEND_CLAIM_STALE_MS).toISOString();
  const row = await collection<MessageDoc>("messages").findOneAndUpdate(
    { _id: id, direction: "out", status: "queued", $or: [{ sendClaimedAt: null }, { sendClaimedAt: { $lt: stale } }] },
    { $set: { sendClaimedAt: now.toISOString() } },
    { ...mongoOptions(), returnDocument: "after" },
  );
  if (!row) return undefined;
  return findOutbound(row._id);
}

export async function markMessageSent(id: string, waMessageId: string, how?: { sentAs?: "chat"; sentTemplate?: string }) {
  await collection<MessageDoc>("messages").updateOne(
    { _id: id },
    // The bot's own words stay for the desk's chat view; they hold no clinical detail.
    {
      $set: {
        status: "sent",
        waMessageId,
        error: null,
        ...(how?.sentAs ? { sentAs: how.sentAs } : {}),
        ...(how?.sentTemplate ? { sentTemplate: how.sentTemplate } : {}),
      },
    },
    mongoOptions(),
  );
}

/** Fails a message at once, with no further attempts (the clinic may not send it). */
export async function markMessageBlocked(id: string, errorText: string) {
  await collection<MessageDoc>("messages").updateOne(
    { _id: id, status: "queued" },
    { $set: { status: "failed", error: errorText, attempts: 3, sendClaimedAt: null } },
    mongoOptions(),
  );
}

export async function markMessageFailed(id: string, errorText: string) {
  // One atomic pipeline update: concurrent workers cannot lose an attempt, and the status
  // flips to "failed" in the same write that records the third attempt.
  await collection<MessageDoc>("messages").updateOne(
    { _id: id },
    [
      // The claim is released, so the worker's next attempt can take the message again at once.
      { $set: { attempts: { $add: ["$attempts", 1] }, error: errorText, sendClaimedAt: null } },
      { $set: { status: { $cond: [{ $gte: ["$attempts", 3] }, "failed", "queued"] } } },
    ],
    mongoOptions(),
  );
}

/**
 * Support's manual retry: failed outbound messages go back to the send queue with a fresh attempt
 * count (one message, or every failed one when `id` is left out). Only rows created after `since`
 * qualify, so an old turn alert is never resent. Returns how many were queued again.
 */
export async function requeueFailedMessages(clinicId: string, since: string, id?: string) {
  const result = await collection<MessageDoc>("messages").updateMany(
    { clinicId, direction: "out", status: "failed", createdAt: { $gte: since }, ...(id ? { _id: id } : {}) },
    { $set: { status: "queued", attempts: 0, error: null, sendClaimedAt: null } },
    mongoOptions(),
  );
  return result.modifiedCount;
}

export async function updateDeliveryStatus(
  waMessageId: string,
  status: string,
  errorText?: string | null,
) {
  const normalized = status === "undelivered" ? "failed" : status;
  const rank = DELIVERY_RANK[normalized];
  // A message the phone already received or read cannot fail afterwards. A late "failed" from Meta
  // must not undo that, or `hasTemplate` stops counting it and the reminder goes out again.
  const allowedFrom =
    rank === undefined || normalized === "failed"
      ? ["queued", "sent"]
      : Object.keys(DELIVERY_RANK).filter((name) => (DELIVERY_RANK[name] ?? 0) < rank);
  await collection<MessageDoc>("messages").updateOne(
    { direction: "out", waMessageId, status: { $in: allowedFrom } },
    {
      $set: {
        status: normalized,
        ...(errorText ? { error: errorText.slice(0, 300) } : {}),
      },
    },
    mongoOptions(),
  );
}

export async function listMessages(clinicId: string) {
  const messages = await collection<MessageDoc>("messages")
    .find({ clinicId }, mongoOptions())
    .sort({ createdAt: -1 })
    .limit(400)
    .toArray();
  const appointmentIds = messages.flatMap((row) => (row.appointmentId ? [row.appointmentId] : []));
  const appointments = await collection<{ _id: string; tokenNo: number; patientId: string }>("appointments")
    .find({ _id: { $in: appointmentIds } }, mongoOptions())
    .toArray();
  const patients = await collection<{ _id: string; name: string }>("patients")
    .find({ _id: { $in: appointments.map((row) => row.patientId) } }, mongoOptions())
    .toArray();
  const appointmentById = new Map(appointments.map((row) => [row._id, row]));
  const patientById = new Map(patients.map((row) => [row._id, row.name]));
  // Chat rows (patient replies and bot answers) have no visit; name them from the patient on that phone.
  const replyPhones = [...new Set(messages.flatMap((row) => (!row.appointmentId && row.to ? [row.to] : [])))];
  const replyPatients = replyPhones.length
    ? await collection<{ _id: string; name: string; phoneE164: string }>("patients")
        .find({ clinicId, phoneE164: { $in: replyPhones }, deletedAt: null }, mongoOptions())
        .toArray()
    : [];
  const nameByPhone = new Map<string, string>();
  for (const row of replyPatients) if (!nameByPhone.has(row.phoneE164)) nameByPhone.set(row.phoneE164, row.name);
  return messages.map((row) => {
    const appointment = row.appointmentId ? appointmentById.get(row.appointmentId) : undefined;
    const inbound = row.direction === "in";
    return {
      id: row._id,
      direction: row.direction === "out" ? "outbound" : row.direction === "in" ? "inbound" : row.direction,
      template: row.template,
      status: row.status,
      attempts: row.attempts,
      error: row.error,
      body: inbound ? (row.body ?? null) : null,
      text: inbound ? (row.body ?? "") : outboundText(row),
      buttons: inbound ? [] : outboundButtons(row),
      author: inbound ? ("patient" as const) : row.template ? ("automatic" as const) : row.author === "desk" ? ("desk" as const) : ("bot" as const),
      createdAt: row.createdAt,
      triage: inbound && row.triage ? row.triage : null,
      tokenNo: appointment?.tokenNo ?? null,
      patientName: appointment
        ? (patientById.get(appointment.patientId) ?? null)
        : row.to
          ? (nameByPhone.get(row.to) ?? null)
          : null,
      to: row.to ?? null,
    };
  });
}

/** Templates whose variables carry clinical detail: the desk log shows the message without it. */
const CLINICAL_PARAMS: Record<string, number[]> = { prescription_summary: [3, 4] };

/** What the patient saw: the template filled in, or the bot's reply. */
function outboundText(row: MessageDoc) {
  // A reply with buttons: the patient saw the prompt, with the choices as buttons under it.
  if (!row.template) return row.interactive?.prompt ?? row.body ?? "";
  const shown = shownVersion(row);
  if (shown) {
    const hidden = new Set(CLINICAL_PARAMS[logicalTemplateName(row.template)] ?? []);
    return renderTemplate(shown.metaName, shown.params.map((value, index) => (hidden.has(index) ? "(see the visit record)" : value)));
  }
  const logical = logicalTemplateName(row.template);
  const hidden = new Set(CLINICAL_PARAMS[logical] ?? []);
  const params = (row.templateParams ?? []).map((value, index) => (hidden.has(index) ? "(see the visit record)" : value));
  return renderTemplate(row.template, params);
}

/** The buttons the patient saw under the message. */
/** The professional version, when that is what the patient got (a chat card, or the *_pro template). */
function shownVersion(row: MessageDoc) {
  if (!row.template) return null;
  const next = catalogByName(row.template)?.next;
  const params = row.templateFullParams ?? (row.template === next?.metaName ? row.templateParams : null);
  if (!next || !params) return null;
  if (row.sentAs === "chat" || row.sentTemplate === next.metaName) return { metaName: next.metaName, params, buttons: next.buttons ?? [] };
  return null;
}

function outboundButtons(row: MessageDoc): string[] {
  if (!row.template) return (row.interactive?.options ?? []).map((option) => optionTitle(option));
  const shown = shownVersion(row);
  if (shown) return shown.buttons.map((button) => button.text);
  const catalog = catalogByName(row.template);
  if (!catalog) return [];
  const version = catalog.next?.metaName === row.template.trim() ? catalog.next : catalog;
  return (version.buttons ?? []).map((button) => button.text);
}

/** Patients who wrote to this clinic since `sinceIso`, newest first: the only chats the desk may answer. */
export async function recentInboundPhones(clinicId: string, sinceIso: string) {
  const rows = await collection<MessageDoc>("messages")
    .find({ clinicId, direction: "in", createdAt: { $gte: sinceIso }, to: { $ne: null } }, mongoOptions())
    .sort({ createdAt: -1 })
    .limit(500)
    .project<{ to: string; createdAt: string }>({ to: 1, createdAt: 1 })
    .toArray();
  return [...new Set(rows.map((row) => row.to))];
}

/** Every number this clinic has a chat with, to find one chat's number by its thread id. */
export async function chatPhones(clinicId: string) {
  const phones = await collection<MessageDoc>("messages").distinct("to", { clinicId, to: { $ne: null } } as never, mongoOptions());
  return phones.filter((phone): phone is string => typeof phone === "string");
}

/** The patient wrote to this clinic recently, so WhatsApp allows any message without a template. */
export async function hasRecentInbound(clinicId: string, phone: string, sinceIso: string) {
  const row = await collection<MessageDoc>("messages").findOne(
    { clinicId, to: phone, direction: "in", createdAt: { $gte: sinceIso } },
    { ...mongoOptions(), projection: { _id: 1 } },
  );
  return Boolean(row);
}

export async function listRetryable(clinicId?: string) {
  const rows = await collection<MessageDoc>("messages")
    .find(
      { direction: "out", status: "queued", attempts: { $lt: 3 }, ...(clinicId ? { clinicId } : {}) },
      mongoOptions(),
    )
    .sort({ createdAt: 1 })
    .toArray();
  return rows.map((row) => ({
    id: row._id,
    clinicId: row.clinicId,
    appointmentId: row.appointmentId,
    template: row.template,
    body: row.body,
    attempts: row.attempts,
  }));
}

export async function hasTemplate(appointmentId: string, template: string) {
  const family = templateNameFamily(template);
  const row = await collection<MessageDoc>("messages").findOne(
    {
      appointmentId,
      template: { $in: family },
      direction: "out",
      status: { $in: ["sent", "delivered", "read"] },
    },
    mongoOptions(),
  );
  return Boolean(row);
}

/**
 * Advance online pay queues payment_receipt once. When the visit is later fully paid,
 * drop that advance-only row so a full-amount receipt can use the same once-per-visit slot.
 * Returns true when an advance receipt was cleared.
 */
export async function clearAdvancePaymentReceipt(appointmentId: string) {
  const family = templateNameFamily("payment_receipt");
  const messages = collection<MessageDoc>("messages");
  const rows = await messages
    .find({ appointmentId, template: { $in: family }, direction: "out" }, mongoOptions())
    .toArray();
  const advanceIds = rows
    .filter((row) => (row.templateParams ?? []).some((param) => /\badvance\b/i.test(param)))
    .map((row) => row._id);
  if (advanceIds.length === 0) return false;
  await messages.deleteMany({ _id: { $in: advanceIds } }, mongoOptions());
  return true;
}

/** Automatic template messages waiting to send. Each will take a credit once Meta accepts it. */
export async function countQueuedTemplates(clinicId: string) {
  return collection<MessageDoc>("messages").countDocuments(
    { clinicId, direction: "out", status: "queued", template: { $ne: null } },
    mongoOptions(),
  );
}

export async function countTemplates(template: string) {
  return collection<MessageDoc>("messages").countDocuments({ template }, mongoOptions());
}

/** Remove outbound logs older than the clinic retention window. Bodies are already cleared on send. */
export async function purgeMessagesBefore(clinicId: string, cutoffIso: string) {
  const result = await collection<MessageDoc>("messages").deleteMany(
    { clinicId, createdAt: { $lt: cutoffIso } },
    mongoOptions(),
  );
  return result.deletedCount;
}

/** Held back on purpose (see markMessageBlocked): nothing is wrong with WhatsApp, so no alert counts it. */
const REALLY_FAILED = { direction: "out", status: "failed", error: { $not: /^Not sent: / } } as const;

/** Outbound messages that ended as failed since `sinceIso`, for the platform alert. */
export async function countFailedSince(sinceIso: string) {
  return collection<MessageDoc>("messages").countDocuments(
    { ...REALLY_FAILED, createdAt: { $gte: sinceIso } },
    mongoOptions(),
  );
}

/** Recent failed outbound rows so platform alerts can show what actually broke. */
export async function listFailedSince(sinceIso: string, limit = 12) {
  const rows = await collection<MessageDoc>("messages")
    .find({ ...REALLY_FAILED, createdAt: { $gte: sinceIso } }, mongoOptions())
    .sort({ createdAt: -1 })
    .limit(limit)
    .toArray();
  return rows.map((row) => ({
    id: row._id,
    clinicId: row.clinicId,
    appointmentId: row.appointmentId,
    template: row.template,
    error: row.error,
    attempts: row.attempts,
    to: row.to ?? null,
    createdAt: row.createdAt,
  }));
}

/** The clinic that last wrote to this phone. A STOP, CANCEL, or REBOOK is a reply to that message. */
export async function latestSenderClinic(phone: string) {
  const digits = phone.replace(/\D/g, "");
  const variants = [...new Set([phone, digits ? `+${digits}` : "", digits].filter(Boolean))];
  const row = await collection<MessageDoc>("messages")
    .find({ direction: "out", to: { $in: variants } }, mongoOptions())
    .sort({ createdAt: -1 })
    .limit(1)
    .next();
  return row?.clinicId;
}

/** The visit a sent message was about, found by WhatsApp's message id (a tapped button replies to it). */
export async function appointmentForSentMessage(clinicId: string, waMessageId: string): Promise<string | null> {
  const row = await collection<MessageDoc>("messages").findOne({ clinicId, waMessageId, direction: "out" }, mongoOptions());
  return row?.appointmentId ?? null;
}
