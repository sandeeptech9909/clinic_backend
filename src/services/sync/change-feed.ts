import type { ChangeStream, ChangeStreamDocument, Document } from "mongodb";
import { collection, getDatabase } from "../../db/database.ts";
import { PLATFORM_SCOPE, SYNC_TOPICS, bumpClinic, bumpEveryone, setCacheLive, type SyncTopic } from "../../lib/sync-cache.ts";

/** Which desk lists each collection feeds. Collections not listed never change what the desk shows. */
const TOPICS_BY_COLLECTION: Record<string, readonly SyncTopic[]> = {
  appointments: ["queue"],
  patients: ["queue"],
  day_status: ["queue"],
  doctors: ["doctors", "queue"],
  schedules: ["doctors", "queue"],
  leaves: ["doctors", "queue"],
  messages: ["messages"],
  conversations: ["messages"],
  inbox_items: ["inbox"],
  support_tickets: ["support"],
  staff: ["settings"],
  credit_ledger: ["settings"],
  payments: ["settings"],
  // Hours, plan, and status touch every list the desk shows.
  clinics: SYNC_TOPICS,
};

/** Deletes this close together are told to the desks as one change. */
const BURST_MS = 1_000;

/** Rows that point at a doctor instead of a clinic. Doctors never move clinic, so this is cached. */
const DOCTOR_KEYED = new Set(["schedules", "leaves", "day_status"]);
const clinicOfDoctor = new Map<string, string>();

async function doctorClinic(doctorId: string) {
  const known = clinicOfDoctor.get(doctorId);
  if (known) return known;
  const row = await collection<{ _id: string; clinicId: string }>("doctors").findOne({ _id: doctorId }, { projection: { clinicId: 1 } });
  if (row?.clinicId) clinicOfDoctor.set(doctorId, row.clinicId);
  return row?.clinicId ?? null;
}

async function clinicOf(name: string, document: Document | undefined): Promise<string | null> {
  if (!document) return null;
  if (name === "clinics") return typeof document._id === "string" ? document._id : null;
  if (typeof document.clinicId === "string") return document.clinicId;
  if (DOCTOR_KEYED.has(name) && typeof document.doctorId === "string") return doctorClinic(document.doctorId);
  return null;
}

/**
 * Watches the database and marks what changed for each clinic, whoever made the change: the desk,
 * the WhatsApp bot, the booking page, the scheduler, or ClinicTurn support. The desk then refetches
 * only the lists that changed, and cached reads for them are skipped.
 */
export function startChangeFeed(options: { onError?: (error: unknown) => void } = {}) {
  let stream: ChangeStream | null = null;
  let stopped = false;
  let retryMs = 1_000;

  // Deleting a clinic, or old records, removes thousands of rows. The first one tells every desk at
  // once; the rest of the burst is told together, so nobody refetches once per row.
  let lastAll = 0;
  let allTimer: ReturnType<typeof setTimeout> | null = null;
  const bumpAll = async () => {
    if (allTimer) return;
    const wait = lastAll + BURST_MS - Date.now();
    if (wait <= 0) {
      lastAll = Date.now();
      await bumpEveryone();
      return;
    }
    allTimer = setTimeout(() => {
      allTimer = null;
      lastAll = Date.now();
      void bumpEveryone();
    }, wait);
  };

  const open = () => {
    if (stopped) return;
    try {
      stream = getDatabase().watch(
        [
          { $match: { operationType: { $in: ["insert", "update", "replace", "delete"] }, "ns.coll": { $in: Object.keys(TOPICS_BY_COLLECTION) } } },
        ],
        // An update carries only the changed fields; the clinic is read from the current row.
        { fullDocument: "updateLookup" },
      );
    } catch (error) {
      options.onError?.(error);
      setTimeout(open, retryMs);
      return;
    }
    setCacheLive(true);
    stream.on("change", (event: ChangeStreamDocument) => {
      retryMs = 1_000;
      void (async () => {
        if (!("ns" in event) || !event.ns || !("coll" in event.ns)) return;
        const name = event.ns.coll;
        const topics = TOPICS_BY_COLLECTION[name];
        if (!topics) return;
        if (event.operationType === "delete") {
          // A deleted row no longer says which clinic it was in. Deletes are rare (a leave taken
          // back, hours replaced), so everyone refetches once rather than someone seeing it late.
          if (name === "schedules") return; // replaced hours always insert again, which is seen
          await bumpAll();
          return;
        }
        const document = "fullDocument" in event ? (event.fullDocument as Document | undefined) : undefined;
        // The admin console's inbox and support queue span every clinic.
        if (name === "support_tickets" || (name === "inbox_items" && document?.audience === "admin")) {
          await bumpClinic(PLATFORM_SCOPE, name === "support_tickets" ? ["support", "inbox"] : ["inbox"]);
        }
        const clinicId = await clinicOf(name, document);
        if (clinicId) await bumpClinic(clinicId, topics);
      })().catch((error) => options.onError?.(error));
    });
    stream.on("error", (error) => {
      setCacheLive(false);
      options.onError?.(error);
      void stream?.close().catch(() => undefined);
      stream = null;
      if (stopped) return;
      // Events may have been missed while the stream was down: every desk refetches once.
      void bumpEveryone();
      setTimeout(open, retryMs);
      retryMs = Math.min(retryMs * 2, 30_000);
    });
  };

  open();
  return {
    async stop() {
      stopped = true;
      if (allTimer) clearTimeout(allTimer);
      setCacheLive(false);
      await stream?.close().catch(() => undefined);
      stream = null;
    },
  };
}
