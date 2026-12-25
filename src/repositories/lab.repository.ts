import { Binary } from "mongodb";
import { collection, mongoOptions } from "../db/database.ts";

/** Reads and writes for diagnostic labs: the test catalogue, the lab part of a visit, and reports. */

export type SampleType = "blood" | "urine" | "stool" | "swab" | "other";

export type LabTest = {
  id: string;
  clinicId: string;
  name: string;
  price: number;
  sampleType: SampleType;
  /** Hours without food before the sample; 0 when no fasting is needed. */
  fastingHours: number;
  /** When the report is usually ready, as the lab says it: "Same day", "Next day 6 pm". */
  reportTime: string;
  /** The lab can collect this sample at the patient's home. */
  homeCollection: boolean;
  active: boolean;
  /** A package (health checkup): the tests it bundles, at its own lower price. Empty for a single test. */
  includes: string[];
  createdAt: string;
};

type LabTestDoc = Omit<LabTest, "id"> & { _id: string };

export type SampleStatus = "booked" | "collected" | "processing" | "ready";

/** The lab part of a visit (stored on the appointment). */
export type LabVisit = {
  /** What was booked. A package carries the names of the tests inside it. */
  tests: Array<{ id: string; name: string; price: number; includes?: string[] }>;
  /** What the patient pays: tests + home collection charge - discount. */
  total: number;
  /** The tests' prices added up, before the charge and the discount. Older visits: same as total. */
  subtotal?: number;
  homeCharge?: number;
  discount?: { amount: number; reason: string; by: string } | null;
  /** The doctor who sent the patient, as the patient or the desk wrote it. */
  referredBy?: { name: string; phone: string | null } | null;
  /** Who took the money, so the desk knows what cash each collector carries. */
  paidTo?: { staffId: string; name: string } | null;
  collection: "lab" | "home";
  /** Where to collect the sample, for home collection only. */
  address: { line: string; pincode: string; landmark: string | null; location?: { lat: number; lng: number } | null } | null;
  fastingHours: number;
  sampleStatus: SampleStatus;
  collectedAt: string | null;
  reportReadyAt: string | null;
  reportId: string | null;
  /** Home collection: the staff member who goes, and when they set out. */
  assignedTo?: { staffId: string; name: string } | null;
  onTheWayAt?: string | null;
  /** The collector reached the patient's home. */
  reachedAt?: string | null;
  /** The sample reached the lab from the collector. */
  handedOverAt?: string | null;
  /** The cash the collector took for this visit was handed in at the lab. */
  cashHandedOverAt?: string | null;
};

const toTest = (row: LabTestDoc): LabTest => ({
  id: row._id,
  clinicId: row.clinicId,
  name: row.name,
  price: row.price,
  sampleType: row.sampleType,
  fastingHours: row.fastingHours ?? 0,
  reportTime: row.reportTime ?? "",
  homeCollection: row.homeCollection !== false,
  active: row.active !== false,
  includes: row.includes ?? [],
  createdAt: row.createdAt,
});

export async function listLabTests(clinicId: string, options: { activeOnly?: boolean } = {}) {
  const rows = await collection<LabTestDoc>("lab_tests")
    .find({ clinicId, ...(options.activeOnly ? { active: { $ne: false } } : {}) }, mongoOptions())
    .sort({ name: 1 })
    .toArray();
  return rows.map(toTest);
}

export async function insertLabTest(test: LabTest) {
  const { id, ...rest } = test;
  await collection<LabTestDoc>("lab_tests").insertOne({ _id: id, ...rest }, mongoOptions());
  return test;
}

export async function updateLabTest(clinicId: string, id: string, patch: Partial<Omit<LabTest, "id" | "clinicId" | "createdAt">>) {
  const result = await collection<LabTestDoc>("lab_tests").findOneAndUpdate(
    { _id: id, clinicId },
    { $set: patch },
    { returnDocument: "after", ...mongoOptions() },
  );
  return result ? toTest(result) : null;
}

type VisitLabDoc = { _id: string; clinicId: string; lab?: LabVisit | null };

export async function setLabVisit(appointmentId: string, lab: LabVisit) {
  // The tests' total is the visit fee, so payments, collection and reports count it like a consultation.
  await collection<VisitLabDoc & { consultationFee?: number }>("appointments").updateOne(
    { _id: appointmentId },
    { $set: { lab, consultationFee: lab.total } },
    mongoOptions(),
  );
}

export async function findLabVisit(clinicId: string, appointmentId: string) {
  const row = await collection<VisitLabDoc>("appointments").findOne({ _id: appointmentId, clinicId }, mongoOptions());
  return row?.lab ?? null;
}

export async function updateLabVisit(appointmentId: string, patch: Partial<LabVisit>) {
  const set: Record<string, unknown> = Object.fromEntries(Object.entries(patch).map(([key, value]) => [`lab.${key}`, value]));
  // The total is also the visit fee, so payments and reports stay in step.
  if (typeof patch.total === "number") set.consultationFee = patch.total;
  await collection<VisitLabDoc>("appointments").updateOne({ _id: appointmentId }, { $set: set }, mongoOptions());
}

/** Lab details for many visits at once, keyed by appointment id. */
export async function labVisitsFor(clinicId: string, appointmentIds: string[]) {
  if (appointmentIds.length === 0) return new Map<string, LabVisit>();
  const rows = await collection<VisitLabDoc>("appointments")
    .find({ clinicId, _id: { $in: appointmentIds }, lab: { $ne: null } }, mongoOptions())
    .project<{ _id: string; lab: LabVisit }>({ _id: 1, lab: 1 })
    .toArray();
  return new Map(rows.filter((row) => row.lab).map((row) => [row._id, row.lab]));
}

type ReportDoc = {
  _id: string;
  clinicId: string;
  appointmentId: string;
  fileName: string;
  contentType: "application/pdf";
  size: number;
  data: Binary;
  uploadedAt: string;
  uploadedBy: string;
};

/** Reports stay in the database, never in public file storage: they are health records. */
export async function insertLabReport(input: { id: string; clinicId: string; appointmentId: string; fileName: string; data: Buffer; uploadedBy: string }) {
  await collection<ReportDoc>("lab_reports").insertOne(
    {
      _id: input.id,
      clinicId: input.clinicId,
      appointmentId: input.appointmentId,
      fileName: input.fileName,
      contentType: "application/pdf",
      size: input.data.length,
      data: new Binary(input.data),
      uploadedAt: new Date().toISOString(),
      uploadedBy: input.uploadedBy,
    },
    mongoOptions(),
  );
}

export async function findLabReport(id: string) {
  const row = await collection<ReportDoc>("lab_reports").findOne({ _id: id }, mongoOptions());
  if (!row) return null;
  return { id: row._id, clinicId: row.clinicId, appointmentId: row.appointmentId, fileName: row.fileName, data: Buffer.from(row.data.buffer) };
}

/** A lab's home collection charge: a flat fee, waived on bookings of at least `freeAbove` rupees. */
export type LabSettings = {
  homeCharge: number;
  freeAbove: number | null;
  /** When true, the patient report link opens only after the visit is Paid / Free. */
  blockReportUntilPaid?: boolean;
};

type ClinicLabDoc = { _id: string; labSettings?: Partial<LabSettings> | null };

export async function getLabSettings(clinicId: string): Promise<LabSettings> {
  const row = await collection<ClinicLabDoc>("clinics").findOne({ _id: clinicId }, { projection: { labSettings: 1 }, ...mongoOptions() });
  return {
    homeCharge: row?.labSettings?.homeCharge ?? 0,
    freeAbove: row?.labSettings?.freeAbove ?? null,
    blockReportUntilPaid: row?.labSettings?.blockReportUntilPaid === true,
  };
}

export async function saveLabSettings(clinicId: string, settings: LabSettings) {
  await collection<ClinicLabDoc>("clinics").updateOne({ _id: clinicId }, { $set: { labSettings: settings } }, mongoOptions());
}

/** The home collection charge on a booking of `subtotal` rupees. */
export function homeChargeFor(settings: LabSettings, subtotal: number) {
  if (settings.homeCharge <= 0) return 0;
  if (settings.freeAbove !== null && subtotal >= settings.freeAbove) return 0;
  return settings.homeCharge;
}
