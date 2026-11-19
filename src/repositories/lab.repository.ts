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
  createdAt: string;
};

type LabTestDoc = Omit<LabTest, "id"> & { _id: string };

export type SampleStatus = "booked" | "collected" | "processing" | "ready";

/** The lab part of a visit (stored on the appointment). */
export type LabVisit = {
  tests: Array<{ id: string; name: string; price: number }>;
  total: number;
  collection: "lab" | "home";
  /** Where to collect the sample, for home collection only. */
  address: { line: string; pincode: string; landmark: string | null } | null;
  fastingHours: number;
  sampleStatus: SampleStatus;
  collectedAt: string | null;
  reportReadyAt: string | null;
  reportId: string | null;
  /** Home collection: the staff member who goes, and when they set out. */
  assignedTo?: { staffId: string; name: string } | null;
  onTheWayAt?: string | null;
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
  const set = Object.fromEntries(Object.entries(patch).map(([key, value]) => [`lab.${key}`, value]));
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
