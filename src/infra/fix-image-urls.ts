/**
 * One-time fix: image links saved with the wrong storage address.
 *
 * Logos, banners and photos are saved in the database as full links. Links made while
 * R2_PUBLIC_URL pointed at R2's private S3 address (https://<account>.r2.cloudflarestorage.com/...)
 * never open in a browser. After R2_PUBLIC_URL is set to the bucket's public address, this
 * rewrites the old links: only the start of the link changes, the file path stays the same.
 *
 * Safe by default: without --apply it only reports what it would change.
 *
 *   node --env-file=.env.production src/infra/fix-image-urls.ts \
 *     --from https://<account>.r2.cloudflarestorage.com/clinic-turn \
 *     --to https://files.clinicturn.com            # dry run: counts only
 *   ... same command ... --apply                    # writes
 *   ... same command ... --apply --check            # writes, then opens 3 new links to confirm
 *
 * --from can be given more than once (for example the address with and without the bucket name).
 */
import { MongoClient, type Db, type Document } from "mongodb";

/** Collections that hold image links (clinic logo/banner, doctor photo, staff profile photo, lab profile). */
export const IMAGE_COLLECTIONS = ["clinics", "doctors", "staff", "dental_lab_profiles"] as const;

export type RewriteResult = {
  apply: boolean;
  collections: Record<string, { documents: number; links: number }>;
  totalLinks: number;
  written: number;
  sampleNewLinks: string[];
};

function trimSlash(value: string) {
  return value.trim().replace(/\/+$/, "");
}

/** Every string in a document (nested objects and arrays too) that starts with one of the old bases. */
function findLinks(value: unknown, from: string[], path: string, out: Array<{ path: string; old: string; next: string }>, to: string) {
  if (typeof value === "string") {
    const base = from.find((prefix) => value === prefix || value.startsWith(`${prefix}/`));
    if (base) out.push({ path, old: value, next: `${to}${value.slice(base.length)}` });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => findLinks(item, from, path ? `${path}.${index}` : String(index), out, to));
    return;
  }
  if (value && typeof value === "object" && !(value instanceof Date) && !("_bsontype" in value)) {
    for (const [key, item] of Object.entries(value)) {
      if (key === "_id") continue;
      findLinks(item, from, path ? `${path}.${key}` : key, out, to);
    }
  }
}

export function checkBases(fromInput: string[], toInput: string) {
  const to = trimSlash(toInput);
  const from = [...new Set(fromInput.map(trimSlash).filter(Boolean))];
  if (from.length === 0) throw new Error("Give the old address with --from");
  if (!/^https:\/\/[^/]+/.test(to)) throw new Error("--to must be an https:// address");
  if (/\.r2\.cloudflarestorage\.com/i.test(to)) {
    throw new Error("--to is R2's private S3 address. Use the bucket's public r2.dev URL or a custom domain.");
  }
  if (from.includes(to)) throw new Error("--from and --to are the same");
  // Longest first, so ".../clinic-turn" wins over the bare account address.
  from.sort((a, b) => b.length - a.length);
  return { from, to };
}

export async function rewriteImageUrls(db: Db, options: { from: string[]; to: string; apply: boolean }): Promise<RewriteResult> {
  const { from, to } = checkBases(options.from, options.to);
  const result: RewriteResult = { apply: options.apply, collections: {}, totalLinks: 0, written: 0, sampleNewLinks: [] };
  // These collections hold one row per clinic / doctor / staff member, so a full scan is cheap.
  for (const name of IMAGE_COLLECTIONS) {
    const stats = { documents: 0, links: 0 };
    for await (const row of db.collection<Document & { _id: string }>(name).find({})) {
      const links: Array<{ path: string; old: string; next: string }> = [];
      findLinks(row, from, "", links, to);
      if (links.length === 0) continue;
      stats.documents += 1;
      stats.links += links.length;
      if (result.sampleNewLinks.length < 3) result.sampleNewLinks.push(links[0]!.next);
      if (options.apply) {
        // Only if each link is still the old one: a new upload in between is never overwritten.
        const filter: Document = { _id: row._id };
        const set: Document = {};
        for (const link of links) {
          filter[link.path] = link.old;
          set[link.path] = link.next;
        }
        const written = await db.collection<Document & { _id: string }>(name).updateOne(filter as never, { $set: set });
        result.written += written.modifiedCount;
      }
    }
    result.collections[name] = stats;
    result.totalLinks += stats.links;
  }
  return result;
}

function argValues(flag: string) {
  const values: string[] = [];
  process.argv.forEach((arg, index) => {
    if (arg === flag && process.argv[index + 1]) values.push(process.argv[index + 1]!);
    else if (arg.startsWith(`${flag}=`)) values.push(arg.slice(flag.length + 1));
  });
  return values;
}

if (import.meta.main) {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("Set MONGODB_URI (run with --env-file=.env.production)");
  const to = argValues("--to")[0] ?? "";
  const from = argValues("--from");
  checkBases(from, to);
  const client = new MongoClient(uri);
  try {
    await client.connect();
    const result = await rewriteImageUrls(client.db("clinic_queue"), { from, to, apply: process.argv.includes("--apply") });
    console.log(JSON.stringify(result, null, 2));
    if (!result.apply) console.log(result.totalLinks ? "Dry run: nothing written. Add --apply to write." : "No old links found.");
    if (result.apply && process.argv.includes("--check")) {
      for (const link of result.sampleNewLinks) {
        const response = await fetch(link, { method: "HEAD", signal: AbortSignal.timeout(10_000) }).catch(() => null);
        console.log(`${response?.status ?? "no answer"}  ${link}`);
      }
    }
  } finally {
    await client.close();
  }
}
