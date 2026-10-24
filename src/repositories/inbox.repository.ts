import { collection, mongoOptions } from "../db/database.ts";

export type InboxAudience = "clinic" | "admin";
export type InboxType = "booking" | "arrival" | "whatsapp_failed" | "support" | "plan";

export type InboxItem = {
  id: string;
  audience: InboxAudience;
  clinicId: string | null;
  type: InboxType;
  title: string;
  body: string;
  href: string;
  readAt: string | null;
  createdAt: string;
};

type InboxDoc = {
  _id: string;
  audience: InboxAudience;
  clinicId: string | null;
  type: InboxType;
  title: string;
  body: string;
  href: string;
  readAt: string | null;
  createdAt: string;
};

function mapItem(row: InboxDoc): InboxItem {
  return {
    id: row._id,
    audience: row.audience,
    clinicId: row.clinicId,
    type: row.type,
    title: row.title,
    body: row.body,
    href: row.href,
    readAt: row.readAt,
    createdAt: row.createdAt,
  };
}

export async function insertInboxItem(input: {
  id: string;
  audience: InboxAudience;
  clinicId: string | null;
  type: InboxType;
  title: string;
  body: string;
  href: string;
}): Promise<InboxItem> {
  const now = new Date().toISOString();
  const doc: InboxDoc = {
    _id: input.id,
    audience: input.audience,
    clinicId: input.clinicId,
    type: input.type,
    title: input.title,
    body: input.body,
    href: input.href,
    readAt: null,
    createdAt: now,
  };
  await collection<InboxDoc>("inbox_items").insertOne(doc, mongoOptions());
  return mapItem(doc);
}

export async function listInboxItems(filter: {
  audience: InboxAudience;
  clinicId?: string;
  limit?: number;
}): Promise<InboxItem[]> {
  const query =
    filter.audience === "clinic"
      ? { audience: "clinic" as const, clinicId: filter.clinicId }
      : { audience: "admin" as const };
  const rows = await collection<InboxDoc>("inbox_items")
    .find(query, mongoOptions())
    .sort({ createdAt: -1 })
    .limit(filter.limit ?? 50)
    .toArray();
  return rows.map(mapItem);
}

export async function countUnreadInbox(filter: { audience: InboxAudience; clinicId?: string }): Promise<number> {
  const query =
    filter.audience === "clinic"
      ? { audience: "clinic" as const, clinicId: filter.clinicId, readAt: null }
      : { audience: "admin" as const, readAt: null };
  return collection<InboxDoc>("inbox_items").countDocuments(query, mongoOptions());
}

export async function findInboxItem(id: string): Promise<InboxItem | undefined> {
  const row = await collection<InboxDoc>("inbox_items").findOne({ _id: id }, mongoOptions());
  return row ? mapItem(row) : undefined;
}

export async function markInboxRead(id: string): Promise<InboxItem | undefined> {
  const now = new Date().toISOString();
  await collection<InboxDoc>("inbox_items").updateOne(
    { _id: id, readAt: null },
    { $set: { readAt: now } },
    mongoOptions(),
  );
  return findInboxItem(id);
}

export async function markInboxReadAll(filter: { audience: InboxAudience; clinicId?: string }): Promise<number> {
  const now = new Date().toISOString();
  const query =
    filter.audience === "clinic"
      ? { audience: "clinic" as const, clinicId: filter.clinicId, readAt: null }
      : { audience: "admin" as const, readAt: null };
  const result = await collection<InboxDoc>("inbox_items").updateMany(query, { $set: { readAt: now } }, mongoOptions());
  return result.modifiedCount;
}
