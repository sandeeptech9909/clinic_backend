import { collection, mongoOptions } from "../db/database.ts";

export type ConversationRecord = {
  clinicId: string;
  phoneE164: string;
  state: string;
  context: Record<string, string>;
  updatedAt: string;
};

type ConversationDoc = {
  _id: string;
  clinicId: string;
  phoneE164: string;
  state: string;
  context: Record<string, string>;
  updatedAt: string;
};

function mapConversation(row: ConversationDoc): ConversationRecord {
  return {
    clinicId: row.clinicId,
    phoneE164: row.phoneE164,
    state: row.state,
    context: row.context,
    updatedAt: row.updatedAt,
  };
}

export async function findConversation(clinicId: string, phone: string) {
  const row = await collection<ConversationDoc>("conversations").findOne({ clinicId, phoneE164: phone }, mongoOptions());
  return row ? mapConversation(row) : undefined;
}

export async function findConversationByPhone(phone: string) {
  const row = await collection<ConversationDoc>("conversations")
    .find({ phoneE164: phone }, mongoOptions())
    .sort({ updatedAt: -1 })
    .limit(1)
    .next();
  return row ? mapConversation(row) : undefined;
}

export async function saveConversation(input: {
  clinicId: string;
  phoneE164: string;
  state: string;
  context: Record<string, string>;
}) {
  await collection<ConversationDoc>("conversations").updateOne(
    { clinicId: input.clinicId, phoneE164: input.phoneE164 },
    {
      $set: { state: input.state, context: input.context, updatedAt: new Date().toISOString() },
      $setOnInsert: { _id: `${input.clinicId}:${input.phoneE164}`, clinicId: input.clinicId, phoneE164: input.phoneE164 },
    },
    { upsert: true, ...mongoOptions() },
  );
}
