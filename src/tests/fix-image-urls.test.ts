import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeDatabase, getDatabase, openDatabase } from "../db/database.ts";
import { checkBases, rewriteImageUrls } from "../infra/fix-image-urls.ts";

const OLD = "https://abc123.r2.cloudflarestorage.com/clinic-turn";
const NEW = "https://files.example.com";

before(async () => {
  await openDatabase({ ephemeral: true });
  const db = getDatabase();
  await db.collection<any>("clinics").insertMany([
    { _id: "fix-c1", slug: "fix-c1", logoUrl: `${OLD}/clinics/fix-c1/logo.png`, bannerUrl: `${OLD}/clinics/fix-c1/banner.jpg`, website: "https://clinic.example" },
    { _id: "fix-c2", slug: "fix-c2", logoUrl: `${NEW}/clinics/fix-c2/logo.png` },
  ]);
  await db.collection<any>("doctors").insertOne({ _id: "fix-d1", photoUrl: `${OLD}/clinics/fix-c1/doctors/d1.jpg` });
  await db.collection<any>("staff").insertOne({ _id: "fix-s1", profile: { photoUrl: `${OLD}/clinics/fix-c1/doctors/staff-s1.jpg` } });
});
after(closeDatabase);

test("refuses a private R2 address or the same address as target", () => {
  assert.throws(() => checkBases([OLD], "https://x.r2.cloudflarestorage.com/clinic-turn"), /private/);
  assert.throws(() => checkBases([NEW], `${NEW}/`), /same/);
  assert.throws(() => checkBases([], NEW), /--from/);
});

test("dry run counts and writes nothing", async () => {
  const result = await rewriteImageUrls(getDatabase(), { from: [OLD], to: NEW, apply: false });
  assert.equal(result.totalLinks, 4);
  assert.equal(result.written, 0);
  const clinic = await getDatabase().collection<any>("clinics").findOne({ _id: "fix-c1" });
  assert.equal(clinic.logoUrl, `${OLD}/clinics/fix-c1/logo.png`);
});

test("apply rewrites only the old links, nested ones too, and is safe to re-run", async () => {
  const db = getDatabase();
  const result = await rewriteImageUrls(db, { from: [`${OLD}/`], to: `${NEW}/`, apply: true });
  assert.equal(result.written, 3); // 3 documents
  const clinic = await db.collection<any>("clinics").findOne({ _id: "fix-c1" });
  assert.equal(clinic.logoUrl, `${NEW}/clinics/fix-c1/logo.png`);
  assert.equal(clinic.bannerUrl, `${NEW}/clinics/fix-c1/banner.jpg`);
  assert.equal(clinic.website, "https://clinic.example");
  assert.equal((await db.collection<any>("doctors").findOne({ _id: "fix-d1" })).photoUrl, `${NEW}/clinics/fix-c1/doctors/d1.jpg`);
  assert.equal((await db.collection<any>("staff").findOne({ _id: "fix-s1" })).profile.photoUrl, `${NEW}/clinics/fix-c1/doctors/staff-s1.jpg`);
  const again = await rewriteImageUrls(db, { from: [OLD], to: NEW, apply: true });
  assert.equal(again.totalLinks, 0);
});
