import { collection, mongoOptions } from "../db/database.ts";

export async function writeAudit(input: {
  clinicId: string;
  actor: string | null;
  action: string;
  entity: string;
  entityId: string | null;
  /** A short human line: "Paid ₹400 by UPI", "Moved to 2 Dec". */
  detail?: string | null;
}) {
  await collection("audits").insertOne(
    {
      clinicId: input.clinicId,
      actor: input.actor,
      action: input.action,
      entity: input.entity,
      entityId: input.entityId,
      ...(input.detail ? { detail: input.detail.slice(0, 200) } : {}),
      createdAt: new Date().toISOString(),
    },
    mongoOptions(),
  );
}

export type AuditRow = { _id: unknown; clinicId: string; actor: string | null; action: string; entity: string; entityId: string | null; detail?: string; createdAt: string };

/** One clinic's log, newest first, with filters; one page at a time. */
export async function listAudits(
  clinicId: string,
  filter: { from: string; to: string; actor?: string | null; actions?: string[] | null; entityId?: string | null },
  page: number,
  size: number,
  entityIds?: string[] | null,
) {
  const query: Record<string, unknown> = { clinicId, createdAt: { $gte: filter.from, $lt: filter.to } };
  if (filter.actor) query.actor = filter.actor;
  if (filter.actions?.length) query.action = { $in: filter.actions };
  if (filter.entityId) query.entityId = filter.entityId;
  if (entityIds) query.entityId = { $in: entityIds };
  const rows = collection<AuditRow>("audits");
  const [items, total] = await Promise.all([
    rows.find(query as never, mongoOptions()).sort({ createdAt: -1 }).skip(page * size).limit(size).toArray(),
    rows.countDocuments(query as never, mongoOptions()),
  ]);
  return { items, total };
}
