import { collection, mongoOptions } from "../db/database.ts";

export type SupportCategory = "billing" | "whatsapp" | "queue" | "account" | "other";
export type SupportStatus = "open" | "waiting" | "resolved";
export type SupportAuthorRole = "owner" | "receptionist" | "superadmin";

export type SupportReply = {
  id: string;
  authorRole: SupportAuthorRole;
  authorName: string;
  body: string;
  createdAt: string;
};

export type SupportTicket = {
  id: string;
  clinicId: string;
  subject: string;
  body: string;
  category: SupportCategory;
  status: SupportStatus;
  createdByStaffId: string;
  createdByName: string;
  createdAt: string;
  updatedAt: string;
  replies: SupportReply[];
};

type SupportDoc = {
  _id: string;
  clinicId: string;
  subject: string;
  body: string;
  category: SupportCategory;
  status: SupportStatus;
  createdByStaffId: string;
  createdByName: string;
  createdAt: string;
  updatedAt: string;
  replies: SupportReply[];
};

function mapTicket(row: SupportDoc): SupportTicket {
  return {
    id: row._id,
    clinicId: row.clinicId,
    subject: row.subject,
    body: row.body,
    category: row.category,
    status: row.status,
    createdByStaffId: row.createdByStaffId,
    createdByName: row.createdByName,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    replies: row.replies ?? [],
  };
}

export async function insertSupportTicket(input: {
  id: string;
  clinicId: string;
  subject: string;
  body: string;
  category: SupportCategory;
  createdByStaffId: string;
  createdByName: string;
}): Promise<SupportTicket> {
  const now = new Date().toISOString();
  const doc: SupportDoc = {
    _id: input.id,
    clinicId: input.clinicId,
    subject: input.subject,
    body: input.body,
    category: input.category,
    status: "open",
    createdByStaffId: input.createdByStaffId,
    createdByName: input.createdByName,
    createdAt: now,
    updatedAt: now,
    replies: [],
  };
  await collection<SupportDoc>("support_tickets").insertOne(doc, mongoOptions());
  return mapTicket(doc);
}

export async function findSupportTicket(id: string): Promise<SupportTicket | undefined> {
  const row = await collection<SupportDoc>("support_tickets").findOne({ _id: id }, mongoOptions());
  return row ? mapTicket(row) : undefined;
}

export async function listSupportTicketsForClinic(clinicId: string): Promise<SupportTicket[]> {
  const rows = await collection<SupportDoc>("support_tickets")
    .find({ clinicId }, mongoOptions())
    .sort({ updatedAt: -1 })
    .toArray();
  return rows.map(mapTicket);
}

export async function listAllSupportTickets(): Promise<SupportTicket[]> {
  const rows = await collection<SupportDoc>("support_tickets")
    .find({}, mongoOptions())
    .sort({ updatedAt: -1 })
    .toArray();
  return rows.map(mapTicket);
}

export async function countOpenSupportTickets(): Promise<number> {
  return collection<SupportDoc>("support_tickets").countDocuments({ status: { $in: ["open", "waiting"] } });
}

export async function addSupportReply(
  id: string,
  reply: SupportReply,
  status: SupportStatus,
): Promise<SupportTicket | undefined> {
  const now = new Date().toISOString();
  await collection<SupportDoc>("support_tickets").updateOne(
    { _id: id },
    { $push: { replies: reply }, $set: { status, updatedAt: now } },
    mongoOptions(),
  );
  return findSupportTicket(id);
}

export async function updateSupportStatus(id: string, status: SupportStatus): Promise<SupportTicket | undefined> {
  await collection<SupportDoc>("support_tickets").updateOne(
    { _id: id },
    { $set: { status, updatedAt: new Date().toISOString() } },
    mongoOptions(),
  );
  return findSupportTicket(id);
}
