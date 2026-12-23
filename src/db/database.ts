import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MongoClient, type ClientSession, type Db, type Document } from "mongodb";
import type { MongoMemoryReplSet } from "mongodb-memory-server";
import { hashPassword } from "../lib/password.ts";
import { kolkataToday } from "../lib/dates.ts";

const sessionStore = new AsyncLocalStorage<ClientSession>();

let client: MongoClient | undefined;
let database: Db | undefined;
let localServer: MongoMemoryReplSet | undefined;

// The embedded MongoDB is a dev/test tool (a devDependency). Load it only when it is really
// started, so a production install without dev packages never needs it.
async function memoryReplSet() {
  return (await import("mongodb-memory-server")).MongoMemoryReplSet;
}

export function mongoOptions(): { session?: ClientSession } {
  const session = sessionStore.getStore();
  return session ? { session } : {};
}

/**
 * Runs reads side by side, except inside a transaction: one session must not run operations
 * concurrently, so there they go one after another.
 */
export async function readTogether<A, B>(first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
  if (sessionStore.getStore()) return [await first(), await second()];
  return Promise.all([first(), second()]);
}

export function getDatabase(): Db {
  if (!database) throw new Error("Database is not open");
  return database;
}

export function collection<T extends Document>(name: string) {
  if (!database) throw new Error("Database is not open");
  return database.collection<T>(name);
}

export function isDuplicateKey(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === 11000;
}

export async function transaction<T>(work: () => Promise<T>): Promise<T> {
  if (!client) throw new Error("Database is not open");
  const session = client.startSession();
  try {
    let result: T | undefined;
    await session.withTransaction(async () => {
      result = await sessionStore.run(session, work);
    });
    return result as T;
  } finally {
    await session.endSession();
  }
}

export async function openDatabase(options: { uri?: string; ephemeral?: boolean } = {}) {
  if (database && !options.ephemeral) return database;
  await database?.client.close();
  if (localServer && options.ephemeral) {
    await localServer.stop();
    localServer = undefined;
  }

  if (options.ephemeral) {
    localServer = await (await memoryReplSet()).create({
      replSet: { name: "testset", count: 1, dbName: "clinic_queue", storageEngine: "wiredTiger" },
    });
    client = new MongoClient(localServer.getUri("clinic_queue"));
  } else if (options.uri) {
    const isLocalUri = options.uri.includes("127.0.0.1") || options.uri.includes("localhost");
    // This client stays in use after startup. A hosted cluster needs longer to connect and to fail
    // over, while a missing local server should fall through to the embedded one quickly.
    const probe = new MongoClient(options.uri, { serverSelectionTimeoutMS: isLocalUri ? 1500 : 15_000 });
    try {
      await probe.connect();
      await probe.db("clinic_queue").command({ ping: 1 });
      client = probe;
    } catch {
      await probe.close().catch(() => undefined);
      if (isLocalUri) {
        if (process.env.NODE_ENV === "production") {
          throw new Error("MONGODB_URI is missing. Set the Atlas connection string");
        }
        console.log("[database] Local MongoDB on 127.0.0.1:27017 not detected. Starting automatic embedded MongoDB replica set...");
        client = await connectLocal();
      } else {
        // Never echo the URI: it normally embeds database credentials.
        throw new Error("Failed to connect to the configured MongoDB server (check MONGODB_URI)");
      }
    }
  } else {
    client = await connectLocal();
  }

  await client.connect();
  // Bookings, reschedules and token numbers run in transactions, which a standalone mongod rejects
  // ("Transaction numbers are only allowed on a replica set member"). Catch that at startup instead
  // of on the first booking.
  if (!(await supportsTransactions(client))) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("MongoDB must be a replica set (Atlas is). Transactions are required for bookings");
    }
    console.warn(
      `[database] The MongoDB on this machine is a standalone server, which cannot run transactions. ` +
        `Starting an embedded replica set on port ${EMBEDDED_FALLBACK_PORT} for this API instead.`,
    );
    await client.close().catch(() => undefined);
    // After a dev restart the fallback from the last run is usually still up: reuse it.
    client = (await reuseReplicaSet(EMBEDDED_FALLBACK_PORT)) ?? (await connectEmbedded(EMBEDDED_FALLBACK_PORT));
    await client.connect();
  }
  database = client.db("clinic_queue");
  await ensureIndexes();
  return database;
}

const EMBEDDED_FALLBACK_PORT = 27018;

async function reuseReplicaSet(port: number) {
  const candidate = new MongoClient(`mongodb://127.0.0.1:${port}/?directConnection=true`, { serverSelectionTimeoutMS: 800 });
  try {
    await candidate.connect();
    if (await supportsTransactions(candidate)) return candidate;
  } catch {
    // Nothing listening there yet.
  }
  await candidate.close().catch(() => undefined);
  return undefined;
}

async function supportsTransactions(candidate: MongoClient) {
  const hello = await candidate.db("admin").command({ hello: 1 });
  return Boolean(hello.setName) || hello.msg === "isdbgrid";
}

async function connectEmbedded(port: number) {
  // A replica set's data folder remembers its port, so the fallback keeps its own folder.
  const folder = port === 27017 ? "../../data/mongo" : `../../data/mongo-${port}`;
  const dbPath = fileURLToPath(new URL(folder, import.meta.url));
  mkdirSync(dbPath, { recursive: true });
  localServer = await (await memoryReplSet()).create({
    replSet: { name: "testset", count: 1, dbName: "clinic_queue", storageEngine: "wiredTiger" },
    instanceOpts: [{ port, dbPath, storageEngine: "wiredTiger" }],
  });
  return new MongoClient(localServer.getUri("clinic_queue"));
}

async function connectLocal() {
  const uri = "mongodb://127.0.0.1:27017";
  const probe = new MongoClient(uri, { serverSelectionTimeoutMS: 800 });
  try {
    await probe.connect();
    await probe.db("clinic_queue").command({ ping: 1 });
    return probe;
  } catch {
    await probe.close().catch(() => undefined);
  }

  return connectEmbedded(27017);
}

export async function closeDatabase() {
  await client?.close();
  client = undefined;
  database = undefined;
  if (localServer) {
    await localServer.stop();
    localServer = undefined;
  }
}

export async function pingDatabase() {
  if (!database) return false;
  await database.command({ ping: 1 });
  return true;
}

async function ensureIndexes() {
  await collection<Document & { _id: string }>("feedback").createIndex({ clinicId: 1, createdAt: -1 });
  await collection<Document & { _id: string }>("feedback").createIndex({ clinicId: 1, appointmentId: 1 });
  await collection<Document & { _id: string }>("rx_templates").createIndex({ clinicId: 1, doctorId: 1, useCount: -1 });
  await collection<Document & { _id: string }>("rx_ready_hidden").createIndex({ clinicId: 1, doctorId: 1 });
  await collection<Document & { _id: string }>("rx_library").createIndex({ clinicId: 1, doctorId: 1, kind: 1, nameKey: 1 });
  await collection<Document & { _id: string }>("patient_care").createIndex({ clinicId: 1, remindersOn: 1 });
  await collection<Document & { _id: string }>("treatment_plans").createIndex({ clinicId: 1, patientId: 1, createdAt: -1 });
  await collection<Document & { _id: string }>("treatment_plans").createIndex({ clinicId: 1, status: 1, nextDate: 1 });
  await collection<Document & { _id: string }>("care_packages").createIndex({ clinicId: 1 });
  // AI add-on: usage per clinic for the owner's view, and the front desk's daily caps (gone after 2 days).
  await collection<Document & { _id: string }>("ai_usage").createIndex({ clinicId: 1, at: -1 });
  await collection<Document & { _id: string }>("ai_usage").createIndex({ at: 1 });
  await collection<Document & { _id: string }>("lab_reports").createIndex({ clinicId: 1, patientId: 1, uploadedAt: -1 });
  await collection<Document & { _id: string }>("ai_front_desk").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await collection<Document & { _id: string }>("memberships").createIndex({ clinicId: 1, holderPatientId: 1 });
  await collection<Document & { _id: string }>("memberships").createIndex({ clinicId: 1, createdAt: -1 });
  await collection<Document & { _id: string }>("attendance").createIndex({ clinicId: 1, date: 1 });
  // Recall and dose-reminder logs are read per clinic by date range; day close per clinic and day.
  await collection<Document & { _id: string }>("recall_log").createIndex({ clinicId: 1, sentAt: -1 });
  await collection<Document & { _id: string }>("dose_answers").createIndex({ clinicId: 1, at: -1 });
  await collection<Document & { _id: string }>("day_closes").createIndex({ clinicId: 1, date: 1 });
  // Failed mails waiting for a retry (cron). Partial: only the few retryable ones are indexed.
  await collection<Document & { _id: string }>("mail_outbox").createIndex(
    { status: 1, nextRetryAt: 1 },
    { name: "mail_retry_due", partialFilterExpression: { retryable: true } },
  );
  // Dental labs: their clinics, price list, cases, case files and invoices. New collections only.
  const { ensureDentalLabIndexes } = await import("../repositories/dental-lab.repository.ts");
  await ensureDentalLabIndexes();
  const { ensureDemoIndexes } = await import("../repositories/demo-booking.repository.ts");
  await ensureDemoIndexes();
  await collection<Document & { _id: string }>("consent_log").createIndex({ clinicId: 1, patientId: 1, createdAt: 1 });
  await collection<Document & { _id: string }>("consent_log").createIndex({ clinicId: 1, phoneLast4: 1 });
  await collection<Document & { _id: string }>("audits").createIndex({ clinicId: 1, entity: 1, entityId: 1, createdAt: -1 });
  // The owner's activity log: a clinic's newest entries, by person or kind of action.
  await collection<Document & { _id: string }>("audits").createIndex({ clinicId: 1, createdAt: -1 });
  await collection<Document & { _id: string }>("audits").createIndex({ clinicId: 1, actor: 1, createdAt: -1 });
  const db = collection<Document & { _id: string }>("clinics");
  await db.createIndex({ slug: 1 }, { unique: true });
  await collection<Document & { _id: string }>("staff").createIndex({ emailKey: 1 }, { unique: true });
  await collection<Document & { _id: string }>("doctors").createIndex({ clinicId: 1, name: 1 });
  try {
    await collection<Document & { _id: string }>("schedules").dropIndex("doctorId_1_weekday_1");
  } catch {
    // ignore if doesn't exist
  }
  await collection<Document & { _id: string }>("schedules").createIndex({ doctorId: 1, weekday: 1, startTime: 1 }, { unique: true });
  await collection<Document & { _id: string }>("leaves").createIndex({ doctorId: 1, leaveDate: 1 }, { unique: true });
  await collection<Document & { _id: string }>("day_status").createIndex({ doctorId: 1, visitDate: 1 }, { unique: true });
  await collection<Document & { _id: string }>("patients").createIndex(
    { clinicId: 1, phoneE164: 1, nameKey: 1 },
    { unique: true, partialFilterExpression: { deletedAt: null } },
  );
  await collection<Document & { _id: string }>("patients").createIndex({ clinicId: 1, phoneE164: 1 });
  await collection<Document & { _id: string }>("appointments").createIndex({ caseId: 1 }, { unique: true, sparse: true });
  await collection<Document & { _id: string }>("appointments").createIndex({ doctorId: 1, visitDate: 1, tokenNo: 1 }, { unique: true });
  await collection<Document & { _id: string }>("appointments").createIndex(
    { doctorId: 1, visitDate: 1, patientId: 1 },
    {
      unique: true,
      partialFilterExpression: { status: { $in: ["booked", "arrived", "in_consultation"] } },
    },
  );
  await collection<Document & { _id: string }>("appointments").createIndex({ clinicId: 1, visitDate: 1, doctorId: 1, status: 1 });
  await collection<Document & { _id: string }>("appointments").createIndex({ patientId: 1, status: 1 });
  await collection<Document & { _id: string }>("appointments").createIndex(
    { followUpStatus: 1, followUpDate: 1 },
    { partialFilterExpression: { followUpStatus: "pending" } },
  );
  // Only one patient may be in consultation per doctor per day. If legacy data already breaks the
  // rule, keep booting and let the service-level check carry on instead of failing startup.
  try {
    await collection<Document & { _id: string }>("appointments").createIndex(
      { doctorId: 1, visitDate: 1 },
      { unique: true, partialFilterExpression: { status: "in_consultation" }, name: "one_in_consultation_per_doctor_day" },
    );
  } catch (error) {
    console.warn(
      `[database] Could not create the one-in-consultation index (existing data conflicts): ${
        error instanceof Error ? error.name : "error"
      }`,
    );
  }
  await collection<Document & { _id: string }>("conversations").createIndex({ clinicId: 1, phoneE164: 1 }, { unique: true });
  await collection<Document & { _id: string }>("conversations").createIndex({ phoneE164: 1, updatedAt: -1 });
  // Live + *_pro + legacy aliases — keep the once-only unique lock when admin activates pro.
  const { IDEMPOTENT_META_TEMPLATE_NAMES } = await import("../whatsapp/template-catalog.ts");
  await ensureOnceOnlyIndex(IDEMPOTENT_META_TEMPLATE_NAMES);
  await collection<Document & { _id: string }>("messages").createIndex(
    { waMessageId: 1 },
    { unique: true, partialFilterExpression: { direction: "in", waMessageId: { $type: "string" } } },
  );
  await collection<Document & { _id: string }>("messages").createIndex({ clinicId: 1, createdAt: -1 });
  await collection<Document & { _id: string }>("appointments").createIndex(
    { clinicId: 1, refillStatus: 1, refillDueDate: 1 },
    { partialFilterExpression: { refillStatus: "pending" } },
  );
  await collection<Document & { _id: string }>("patients").createIndex(
    { clinicId: 1, nextRecallDate: 1 },
    { partialFilterExpression: { nextRecallDate: { $type: "string" } } },
  );
  await collection<Document & { _id: string }>("payments").createIndex({ clinicId: 1, createdAt: -1 });
  await collection<Document & { _id: string }>("password_resets").createIndex({ tokenHash: 1 }, { unique: true });
  await collection<Document & { _id: string }>("password_resets").createIndex({ staffId: 1, usedAt: 1 });
  await collection<Document & { _id: string }>("support_tickets").createIndex({ clinicId: 1, updatedAt: -1 });
  await collection<Document & { _id: string }>("support_tickets").createIndex({ status: 1, updatedAt: -1 });
  await collection<Document & { _id: string }>("inbox_items").createIndex({ audience: 1, clinicId: 1, createdAt: -1 });
  await collection<Document & { _id: string }>("inbox_items").createIndex({ audience: 1, clinicId: 1, readAt: 1 });
  await collection<Document & { _id: string }>("credit_ledger").createIndex({ clinicId: 1, createdAt: -1 });
}

const ONCE_ONLY_INDEX = "once_per_outbound_appointment_template_v1";

/**
 * One message of each once-only template per visit. A new template changes the list, and MongoDB
 * refuses an index that differs from the stored one under the same name (codes 85 and 86): without
 * this the API would not start. So the old index is replaced. If the new one cannot be built (another
 * instance is building it at the same moment), the API still starts: the code checks before sending.
 */
export async function ensureOnceOnlyIndex(templates: string[]) {
  const messages = collection<Document & { _id: string }>("messages");
  const build = () =>
    messages.createIndex(
      { appointmentId: 1, template: 1, direction: 1 },
      {
        name: ONCE_ONLY_INDEX,
        unique: true,
        // "$gt" matches real visit ids only: recalls and care reminders carry no visit, and without
        // it the second one in the whole database was refused as a duplicate.
        partialFilterExpression: { direction: "out", template: { $in: templates }, appointmentId: { $gt: "" } },
      },
    );
  try {
    await build();
  } catch (error) {
    const code = (error as { code?: number }).code;
    if (code !== 85 && code !== 86) throw error;
    try {
      await messages.dropIndex(ONCE_ONLY_INDEX).catch(() => undefined);
      await build();
      console.warn("[database] Rebuilt the once-only message index for a changed template list");
    } catch (rebuild) {
      console.warn(`[database] Could not rebuild the once-only message index: ${rebuild instanceof Error ? rebuild.name : "error"}`);
    }
  }
}

export type SeedOptions = {
  /** Insert the demo clinic, demo staff, and the demo platform admin. Never enable in production. */
  demo?: boolean;
  /** Also add the local demo dental lab (lab@citylab.test). Local development only, never in tests or production. */
  demoDentalLab?: boolean;
  /** Create the first platform superadmin when none exists (used when demo data is off). */
  admin?: { email: string; password: string };
};

export async function seedIfEmpty(options: SeedOptions = { demo: true }) {
  const demo = options.demo ?? false;
  await ensurePlatformAdmin(demo, options.admin);
  if (!demo) return;
  await seedDemoClinic();
  if (options.demoDentalLab) await ensureDemoDentalLab();
}

async function seedDemoClinic() {
  const existing = await collection<Document & { _id: string }>("clinics").findOne({}, mongoOptions());
  if (existing) return;

  const now = new Date().toISOString();
  const today = kolkataToday();
  const clinicId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const deskId = crypto.randomUUID();
  const doctorStaffId = crypto.randomUUID();
  const mehtaId = crypto.randomUUID();
  const shahId = crypto.randomUUID();

  await collection<Document & { _id: string }>("clinics").insertOne(
    {
      _id: clinicId,
      orgId: clinicId,
      orgPrimary: true,
      orgFrozen: false,
      slug: "city-clinic",
      name: "City Clinic",
      address: "CG Road, Ahmedabad",
      phone: "+917900000000",
      plan: "pro",
      subscriptionStatus: "active",
      trialDays: 60,
      trialEndsAt: null,
      timezone: "Asia/Kolkata",
      defaultLanguage: "en",
      turnAlertAhead: 2,
      retentionDays: 1096,
      createdAt: now,
    },
    mongoOptions(),
  );

  const staff = [
    ["owner", "Clinic Owner", "owner@cityclinic.test", "owner12345", ownerId],
    ["receptionist", "Front Desk", "desk@cityclinic.test", "desk12345", deskId],
    ["doctor", "Dr. Mehta", "doctor@cityclinic.test", "doctor12345", doctorStaffId],
  ] as const;
  await collection<Document & { _id: string }>("staff").insertMany(
    staff.map(([role, name, email, password, id]) => ({
      _id: id,
      clinicId,
      role,
      name,
      email,
      emailKey: email.toLowerCase(),
      passwordHash: hashPassword(password),
    })),
    mongoOptions(),
  );

  await collection<Document & { _id: string }>("doctors").insertMany(
    [
      {
        _id: mehtaId,
        clinicId,
        staffId: doctorStaffId,
        name: "Dr. Mehta",
        specialty: "General physician",
        avgConsultMinutes: 8,
        isActive: true,
      },
      {
        _id: shahId,
        clinicId,
        staffId: null,
        name: "Dr. Shah",
        specialty: "Paediatrics",
        avgConsultMinutes: 8,
        isActive: true,
      },
    ],
    mongoOptions(),
  );

  const schedules = [mehtaId, shahId].flatMap((doctorId) =>
    [1, 2, 3, 4, 5, 6].map((weekday) => ({
      _id: crypto.randomUUID(),
      doctorId,
      weekday,
      startTime: "09:00",
      endTime: "13:00",
      maxTokens: 40,
    })),
  );
  await collection<Document & { _id: string }>("schedules").insertMany(schedules, mongoOptions());

  const people = [
    ["Anita Shah", "+919800000001", 34],
    ["Ravi Patel", "+919800000002", 41],
    ["Neha Joshi", "+919800000003", 28],
  ] as const;
  for (const [index, person] of people.entries()) {
    const [name, phone, age] = person;
    const patientId = crypto.randomUUID();
    await collection<Document & { _id: string }>("patients").insertOne(
      {
        _id: patientId,
        clinicId,
        name,
        nameKey: name.toLowerCase(),
        phoneE164: phone,
        age,
        language: "en",
        consentAt: now,
        consentVersion: "2026-10-17",
        guardianName: null,
        deletedAt: null,
        createdAt: now,
      },
      mongoOptions(),
    );
    await collection<Document & { _id: string }>("appointments").insertOne(
      {
        _id: crypto.randomUUID(),
        clinicId,
        doctorId: mehtaId,
        patientId,
        visitDate: today,
        tokenNo: index + 1,
        priority: "normal",
        source: "whatsapp",
        status: "booked",
        arrivedAt: null,
        startedAt: null,
        completedAt: null,
        createdAt: now,
      },
      mongoOptions(),
    );
  }
  await collection<Document & { _id: string }>("token_counters").insertOne({ _id: `${mehtaId}:${today}`, seq: people.length }, mongoOptions());
}

/**
 * Local development only: one dental lab with an owner login, so the lab desk can be opened from
 * the login page's local buttons. Added once, even on a database that already has the demo clinic.
 */
async function ensureDemoDentalLab() {
  const email = "lab@citylab.test";
  const staffRows = collection<Document & { _id: string }>("staff");
  if (await staffRows.findOne({ emailKey: email }, mongoOptions())) return;
  const now = new Date().toISOString();
  const labId = crypto.randomUUID();
  await collection<Document & { _id: string }>("clinics").insertOne(
    {
      _id: labId,
      orgId: labId,
      orgPrimary: true,
      orgFrozen: false,
      kind: "dental_lab",
      specialty: "Dental lab",
      slug: "city-dental-lab",
      name: "City Dental Lab",
      address: "Navrangpura, Ahmedabad",
      phone: "+917900000001",
      plan: "pro",
      subscriptionStatus: "active",
      trialDays: 0,
      trialEndsAt: null,
      timezone: "Asia/Kolkata",
      defaultLanguage: "en",
      turnAlertAhead: 2,
      retentionDays: 1096,
      createdAt: now,
    },
    mongoOptions(),
  );
  await staffRows.insertOne(
    { _id: crypto.randomUUID(), clinicId: labId, role: "owner", name: "Lab Owner", email, emailKey: email, passwordHash: hashPassword("lab12345") },
    mongoOptions(),
  );
}

async function ensurePlatformAdmin(demo: boolean, admin?: { email: string; password: string }) {
  const existing = await collection<Document & { _id: string }>("staff").findOne({ role: "superadmin" }, mongoOptions());
  if (existing) return;
  const email = demo ? "admin@clinicqueue.test" : admin?.email.trim().toLowerCase();
  const password = demo ? "admin12345" : admin?.password;
  if (!email || !password) {
    console.warn(
      "[database] No platform admin exists. Set BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD (12+ characters) once to create the first one.",
    );
    return;
  }
  await collection<Document & { _id: string }>("staff").insertOne(
    {
      _id: crypto.randomUUID(),
      clinicId: null,
      role: "superadmin",
      name: "Platform Admin",
      email,
      emailKey: email,
      passwordHash: hashPassword(password),
    },
    mongoOptions(),
  );
}

/**
 * One-shot from env (`ADMIN_SET_PASSWORD`): set the first / matching superadmin's password, and
 * move their login email to BOOTSTRAP_ADMIN_EMAIL when that is set. Bootstrap alone never updates
 * an existing admin — that is why env login often fails until this runs once. Remove
 * ADMIN_SET_PASSWORD from .env after a successful restart.
 */
export async function applyAdminSetPassword(input: { email?: string; password: string }) {
  const password = input.password.trim();
  if (password.length < 12) {
    console.warn("[database] ADMIN_SET_PASSWORD ignored — use at least 12 characters.");
    return;
  }
  const staff = collection<Document & { _id: string; email?: string; emailKey?: string; role?: string }>("staff");
  const email = input.email?.trim().toLowerCase();
  const target =
    (email
      ? await staff.findOne({ role: "superadmin", $or: [{ email }, { emailKey: email }] }, mongoOptions())
      : null) ?? (await staff.findOne({ role: "superadmin" }, mongoOptions()));
  if (!target) {
    console.warn("[database] ADMIN_SET_PASSWORD set, but no superadmin exists yet.");
    return;
  }
  if (email && email !== (target.email ?? target.emailKey)) {
    const clash = await staff.findOne(
      { _id: { $ne: target._id }, $or: [{ email }, { emailKey: email }] },
      mongoOptions(),
    );
    if (clash) {
      console.warn(`[database] ADMIN_SET_PASSWORD ignored — ${email} is already used by another login.`);
      return;
    }
  }
  await staff.updateOne(
    { _id: target._id },
    {
      $set: {
        passwordHash: hashPassword(password),
        passwordSet: true,
        ...(email ? { email, emailKey: email } : {}),
      },
      $inc: { tokenVersion: 1 },
    },
    mongoOptions(),
  );
  console.warn(
    `[database] Admin login updated to ${email ?? target.email ?? target.emailKey ?? target._id}. Remove ADMIN_SET_PASSWORD from .env now.`,
  );
}

/**
 * One-shot for production / existing DBs: every unpaid trial account must wait for ClinicTurn
 * admin Approve (same as new registration). Paid accounts are left alone. Remove
 * BACKFILL_REQUIRES_ADMIN_APPROVAL from .env after boot.
 */
export async function backfillRequiresAdminApproval() {
  const clinics = collection<Document & { _id: string }>("clinics");
  // Only accounts that never had the field — do not re-lock ones you already Approved (false).
  const result = await clinics.updateMany(
    {
      deletedAt: null,
      subscriptionStatus: "trialing",
      $or: [{ requiresAdminApproval: { $exists: false } }, { requiresAdminApproval: null }],
    },
    { $set: { requiresAdminApproval: true } },
    mongoOptions(),
  );
  console.warn(
    `[database] Marked ${result.modifiedCount} existing trial account(s) as awaiting admin approval. Remove BACKFILL_REQUIRES_ADMIN_APPROVAL from .env now.`,
  );
  return result.modifiedCount;
}

