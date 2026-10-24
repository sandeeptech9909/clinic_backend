import { collection, mongoOptions } from "../db/database.ts";

export async function writeAudit(input: {
  clinicId: string;
  actor: string | null;
  action: string;
  entity: string;
  entityId: string | null;
}) {
  await collection("audits").insertOne(
    {
      clinicId: input.clinicId,
      actor: input.actor,
      action: input.action,
      entity: input.entity,
      entityId: input.entityId,
      createdAt: new Date().toISOString(),
    },
    mongoOptions(),
  );
}
