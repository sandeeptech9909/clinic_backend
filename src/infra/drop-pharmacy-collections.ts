/**
 * One-shot: drop leftover pharmacy stock collections after the feature was removed.
 *
 * Safe by default (dry run). Pass --apply to drop.
 *
 *   node --env-file=.env.production src/infra/drop-pharmacy-collections.ts
 *   node --env-file=.env.production src/infra/drop-pharmacy-collections.ts --apply
 */
import { MongoClient, type Document } from "mongodb";

const NAMES = ["pharmacy_items", "pharmacy_moves"] as const;

async function main() {
  const apply = process.argv.includes("--apply");
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) {
    console.error("Set MONGODB_URI (or MONGO_URI) before running.");
    process.exit(1);
  }
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db("clinic_queue");
  console.log(db.databaseName, apply ? "apply" : "dry run");
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((row) => row.name));

  for (const name of NAMES) {
    if (!existing.has(name)) {
      console.log(`${name}: not present`);
      continue;
    }
    const count = await db.collection(name).estimatedDocumentCount();
    if (!apply) {
      console.log(`${name}: ${count} docs (dry run — pass --apply to drop)`);
      continue;
    }
    await db.collection(name).drop();
    console.log(`${name}: dropped (${count} docs)`);
  }

  // Strip legacy careTools entries that no longer exist.
  const clinics = db.collection("clinics");
  const withPharmacy = await clinics.countDocuments({ careTools: "pharmacy" });
  if (!apply) {
    console.log(`clinics.careTools "pharmacy": ${withPharmacy} clinics (dry run)`);
  } else if (withPharmacy > 0) {
    const result = await clinics.updateMany(
      { careTools: "pharmacy" },
      // Mongo $pull of a string from a string[] — cast keeps the one-shot script typecheck-clean.
      { $pull: { careTools: "pharmacy" } } as Document,
    );
    console.log(`clinics.careTools "pharmacy": pulled from ${result.modifiedCount} clinics`);
  } else {
    console.log(`clinics.careTools "pharmacy": none`);
  }

  await client.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
