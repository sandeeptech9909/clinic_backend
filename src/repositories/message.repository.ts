import { collection, isDuplicateKey, mongoOptions } from "../db/database.ts";

/** Once-per-appointment templates. Failed rows can be re-queued; sent rows stay locked. */
const IDEMPOTENT_TEMPLATES = new Set([
  "booking_confirmation",
  "reminder_evening",
  "reminder_morning",
  "turn_alert",
  "leave_notice",
  "nps_feedback",
  "chamber_handoff",
  "prescription_summary",
  "follow_up_recall",
]);

/** Delay can be updated mid-day — replace queued/failed, allow a fresh notice after a prior send. */
const REPLACEABLE_TEMPLATES = new Set(["delay_notice"]);

type MessageDoc = {
  _id: string;
  clinicId: string;
  appointmentId: string | null;
  direction: "in" | "out";
  to?: string | null;
  template: string | null;
  waMessageId: string | null;
  status: string;
  error: string | null;
  attempts: number;
  body: string | null;
  templateParams?: string[] | null;
  createdAt: string;
};

export async function enqueueOutbound(input: {
  clinicId: string;
  appointmentId: string | null;
  template: string | null;
  body?: string | null;
  templateParams?: string[] | null;
  to?: string | null;
}) {
  const messages = collection<MessageDoc>("messages");
  if (input.template && input.appointmentId && REPLACEABLE_TEMPLATES.has(input.template)) {
    await messages.deleteMany(
      {
        appointmentId: input.appointmentId,
        template: input.template,
        direction: "out",
        status: { $in: ["queued", "failed"] },
      },
      mongoOptions(),
    );
  }
  if (input.template && input.appointmentId && IDEMPOTENT_TEMPLATES.has(input.template)) {
    const existing = await messages.findOne(
      { appointmentId: input.appointmentId, template: input.template, direction: "out" },
      mongoOptions(),
    );
    if (existing) {
      // Failed once-only templates must be retryable (unique index otherwise blocks forever).
      if (existing.status === "failed") {
        await messages.updateOne(
          { _id: existing._id },
          {
            $set: {
              status: "queued",
              error: null,
              attempts: 0,
              to: input.to ?? existing.to ?? null,
              templateParams: input.templateParams ?? existing.templateParams ?? null,
            },
          },
          mongoOptions(),
        );
        return { id: existing._id, created: true };
      }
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
        template: input.template,
        waMessageId: null,
        status: "queued",
        error: null,
        attempts: 0,
        // Templates are reconstructed at send time. Free-form bot replies keep the body only until sent.
        body: input.template ? null : (input.body ?? null),
        templateParams: input.templateParams ?? null,
        createdAt: new Date().toISOString(),
      },
      mongoOptions(),
    );
  } catch (error) {
    // Two concurrent requests queued the same once-only template. The unique index kept one row.
    if (
      isDuplicateKey(error) &&
      input.template &&
      input.appointmentId &&
      IDEMPOTENT_TEMPLATES.has(input.template)
    ) {
      const winner = await messages.findOne(
        { appointmentId: input.appointmentId, template: input.template, direction: "out" },
        mongoOptions(),
      );
      if (winner?.status === "failed") {
        await messages.updateOne(
          { _id: winner._id },
          {
            $set: {
              status: "queued",
              error: null,
              attempts: 0,
              to: input.to ?? winner.to ?? null,
              templateParams: input.templateParams ?? winner.templateParams ?? null,
            },
          },
          mongoOptions(),
        );
        return { id: winner._id, created: true };
      }
      if (winner) return { id: winner._id, created: false };
    }
    throw error;
  }
  return { id, created: true };
}

/** Record an inbound message id for de-duplication. The text itself is deliberately not stored. */
export async function claimInbound(input: { clinicId: string; waMessageId: string }) {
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
        template: null,
        waMessageId: input.waMessageId,
        status: "received",
        error: null,
        attempts: 0,
        body: null,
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
    body: row.body,
    status: row.status,
    attempts: row.attempts,
  };
}

export async function markMessageSent(id: string, waMessageId: string) {
  await collection<MessageDoc>("messages").updateOne(
    { _id: id },
    { $set: { status: "sent", waMessageId, error: null, body: null } },
    mongoOptions(),
  );
}

export async function markMessageFailed(id: string, errorText: string) {
  // One atomic pipeline update: concurrent workers cannot lose an attempt, and the status
  // flips to "failed" in the same write that records the third attempt.
  await collection<MessageDoc>("messages").updateOne(
    { _id: id },
    [
      { $set: { attempts: { $add: ["$attempts", 1] }, error: errorText } },
      { $set: { status: { $cond: [{ $gte: ["$attempts", 3] }, "failed", "queued"] } } },
    ],
    mongoOptions(),
  );
}

export async function updateDeliveryStatus(waMessageId: string, status: string) {
  await collection<MessageDoc>("messages").updateOne(
    { direction: "out", waMessageId },
    { $set: { status } },
    mongoOptions(),
  );
}

export async function listMessages(clinicId: string) {
  const messages = await collection<MessageDoc>("messages")
    .find({ clinicId }, mongoOptions())
    .sort({ createdAt: -1 })
    .limit(100)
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
  return messages.map((row) => {
    const appointment = row.appointmentId ? appointmentById.get(row.appointmentId) : undefined;
    return {
      id: row._id,
      direction: row.direction === "out" ? "outbound" : row.direction === "in" ? "inbound" : row.direction,
      template: row.template,
      status: row.status,
      attempts: row.attempts,
      error: row.error,
      body: null,
      createdAt: row.createdAt,
      tokenNo: appointment?.tokenNo ?? null,
      patientName: appointment ? (patientById.get(appointment.patientId) ?? null) : null,
      to: row.to ?? null,
    };
  });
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
  const row = await collection<MessageDoc>("messages").findOne(
    { appointmentId, template, direction: "out", status: "sent" },
    mongoOptions(),
  );
  return Boolean(row);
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
