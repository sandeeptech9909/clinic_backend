import { collection, mongoOptions } from "../db/database.ts";

export type TemplateActiveVersion = "live" | "next";

type ActiveDoc = {
  _id: string;
  version: TemplateActiveVersion;
  updatedAt: string;
  updatedBy: string | null;
};

/** Which Meta template version ClinicTurn sends for each logical catalog name. Default = live. */
export async function readActiveTemplateVersions(): Promise<Record<string, TemplateActiveVersion>> {
  const rows = await collection<ActiveDoc>("whatsapp_template_active").find({}, mongoOptions()).toArray();
  return Object.fromEntries(rows.map((row) => [row._id, row.version]));
}

export async function readActiveTemplateVersion(logicalName: string): Promise<TemplateActiveVersion> {
  const row = await collection<ActiveDoc>("whatsapp_template_active").findOne({ _id: logicalName }, mongoOptions());
  return row?.version === "next" ? "next" : "live";
}

export async function setActiveTemplateVersion(
  logicalName: string,
  version: TemplateActiveVersion,
  updatedBy: string | null,
) {
  await collection<ActiveDoc>("whatsapp_template_active").updateOne(
    { _id: logicalName },
    {
      $set: {
        version,
        updatedAt: new Date().toISOString(),
        updatedBy,
      },
    },
    { ...mongoOptions(), upsert: true },
  );
}
