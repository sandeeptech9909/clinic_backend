import { Binary } from "mongodb";
import { collection, mongoOptions } from "../db/database.ts";

/**
 * Lab reports on a patient's file: the original file (kept in the database, never on a public
 * link) and, when the AI add-on read it, the values it found. Values the AI read are marked so,
 * and the desk can always open the original.
 */
export type LabValue = { test: string; value: string; unit: string | null; range: string | null; flag: "high" | "low" | "normal" | "unknown" };
export type LabReport = {
  id: string;
  clinicId: string;
  patientId: string;
  fileName: string;
  mimeType: string;
  size: number;
  uploadedAt: string;
  uploadedBy: string;
  status: "stored" | "read" | "failed";
  reportDate: string | null;
  labName: string | null;
  results: LabValue[];
};

type LabReportDoc = Omit<LabReport, "id"> & { _id: string; file: Binary };

const toReport = ({ _id, file: _file, ...rest }: LabReportDoc): LabReport => ({ id: _id, ...rest });

export async function insertLabReport(input: Omit<LabReport, "id" | "status" | "reportDate" | "labName" | "results"> & { data: Buffer }) {
  const { data, ...rest } = input;
  const doc: LabReportDoc = { _id: crypto.randomUUID(), ...rest, status: "stored", reportDate: null, labName: null, results: [], file: new Binary(data) };
  await collection<LabReportDoc>("lab_reports").insertOne(doc, mongoOptions());
  return toReport(doc);
}

export async function listLabReports(clinicId: string, patientId: string) {
  const rows = await collection<LabReportDoc>("lab_reports")
    .find({ clinicId, patientId }, { ...mongoOptions(), projection: { file: 0 } })
    .sort({ uploadedAt: -1 })
    .limit(100)
    .toArray();
  return rows.map((row) => toReport({ ...row, file: new Binary(Buffer.alloc(0)) }));
}

/** An export must include attachments older than the desk's latest 100. */
export async function exportLabReports(clinicId: string, patientId: string) {
  const reports = await collection<LabReportDoc>("lab_reports").find({ clinicId, patientId }, {
    ...mongoOptions(), projection: { file: 0 },
  }).sort({ uploadedAt: 1 }).toArray();
  return reports.map(({ _id, fileName, mimeType, size, uploadedAt, results }) => ({
    id: _id, fileName, mimeType, size, uploadedAt, results,
    filePath: `/patients/${encodeURIComponent(patientId)}/lab-reports/${encodeURIComponent(_id)}/file`,
  }));
}

export async function findLabReport(clinicId: string, id: string) {
  const row = await collection<LabReportDoc>("lab_reports").findOne({ _id: id, clinicId }, mongoOptions());
  return row ? { report: toReport(row), data: Buffer.from(row.file.buffer) } : null;
}

export async function saveLabReading(clinicId: string, id: string, reading: { status: "read" | "failed"; reportDate: string | null; labName: string | null; results: LabValue[] }) {
  await collection<LabReportDoc>("lab_reports").updateOne({ _id: id, clinicId }, { $set: reading }, mongoOptions());
}

export async function deleteLabReport(clinicId: string, id: string) {
  const result = await collection<LabReportDoc>("lab_reports").deleteOne({ _id: id, clinicId }, mongoOptions());
  return result.deletedCount > 0;
}
