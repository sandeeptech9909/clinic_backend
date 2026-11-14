import { collection, mongoOptions } from "../db/database.ts";

/** Reads behind the Enterprise reports: the weekly owner email and the visit CSV export. */

type VisitRow = {
  _id: string;
  doctorId: string;
  patientId: string;
  visitDate: string;
  tokenNo: number;
  status: string;
  source: string;
  consultationFee?: number | null;
  paymentStatus?: string | null;
  paymentMode?: string | null;
  rescheduledToDate?: string | null;
  arrivedAt?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  createdAt: string;
};

async function visitsBetween(clinicId: string, fromDate: string, toDate: string) {
  const rows = await collection<VisitRow>("appointments")
    .find({ clinicId, visitDate: { $gte: fromDate, $lte: toDate }, deletedAt: null }, mongoOptions())
    .sort({ visitDate: 1, tokenNo: 1 })
    .toArray();
  // A rescheduled visit continues as a new row; count the new one only.
  return rows.filter((row) => !row.rescheduledToDate);
}

async function namesById(name: "doctors" | "patients", ids: string[]) {
  if (ids.length === 0) return new Map<string, { name: string; phoneE164?: string }>();
  const rows = await collection<{ _id: string; name: string; phoneE164?: string }>(name)
    .find({ _id: { $in: [...new Set(ids)] } }, mongoOptions())
    .toArray();
  return new Map(rows.map((row) => [row._id, { name: row.name, phoneE164: row.phoneE164 }]));
}

/** Totals for a date range (both ends included), for the weekly report. */
export async function periodTotals(clinicId: string, fromDate: string, toDate: string) {
  const visits = await visitsBetween(clinicId, fromDate, toDate);
  const doctors = await namesById("doctors", visits.map((row) => row.doctorId));
  const byDay = new Map<string, number>();
  const byDoctor = new Map<string, number>();
  let collected = 0;
  for (const visit of visits) {
    byDay.set(visit.visitDate, (byDay.get(visit.visitDate) ?? 0) + 1);
    const doctor = doctors.get(visit.doctorId)?.name ?? "Doctor";
    if (visit.status === "done") byDoctor.set(doctor, (byDoctor.get(doctor) ?? 0) + 1);
    if (visit.paymentStatus === "paid" && visit.consultationFee) collected += visit.consultationFee;
  }
  const count = (status: string) => visits.filter((row) => row.status === status).length;
  const busiest = [...byDay.entries()].sort((a, b) => b[1] - a[1])[0] ?? null;
  const fromIso = new Date(`${fromDate}T00:00:00+05:30`).toISOString();
  const toIso = new Date(`${toDate}T23:59:59+05:30`).toISOString();
  const newPatients = await collection("patients").countDocuments(
    { clinicId, deletedAt: null, createdAt: { $gte: fromIso, $lte: toIso } } as never,
    mongoOptions(),
  );
  return {
    total: visits.length,
    done: count("done"),
    noShow: count("no_show"),
    cancelled: count("cancelled"),
    whatsapp: visits.filter((row) => row.source === "whatsapp").length,
    walkIns: visits.filter((row) => row.source === "walkin").length,
    collected,
    newPatients,
    busiestDay: busiest ? { date: busiest[0], visits: busiest[1] } : null,
    doctors: [...byDoctor.entries()].sort((a, b) => b[1] - a[1]).map(([name, seen]) => ({ name, seen })),
  };
}

/** One row per visit for the CSV export, oldest first. */
export async function visitsForExport(clinicId: string, fromDate: string, toDate: string) {
  const visits = await visitsBetween(clinicId, fromDate, toDate);
  const doctors = await namesById("doctors", visits.map((row) => row.doctorId));
  const patients = await namesById("patients", visits.map((row) => row.patientId));
  return visits.map((visit) => ({
    date: visit.visitDate,
    token: visit.tokenNo,
    patient: patients.get(visit.patientId)?.name ?? "",
    phone: patients.get(visit.patientId)?.phoneE164 ?? "",
    doctor: doctors.get(visit.doctorId)?.name ?? "",
    status: visit.status,
    bookedVia: visit.source,
    fee: visit.consultationFee ?? null,
    payment: visit.paymentStatus ?? "",
    paymentMode: visit.paymentMode ?? "",
    arrivedAt: visit.arrivedAt ?? "",
    startedAt: visit.startedAt ?? "",
    completedAt: visit.completedAt ?? "",
  }));
}

/** Waiting patients per doctor today: how many have arrived, and since when the oldest. */
export async function waitingNow(clinicId: string, date: string) {
  const rows = await collection<VisitRow>("appointments")
    .find({ clinicId, visitDate: date, status: "arrived", deletedAt: null }, mongoOptions())
    .project<{ doctorId: string; arrivedAt?: string | null }>({ doctorId: 1, arrivedAt: 1 })
    .toArray();
  const byDoctor = new Map<string, { waiting: number; oldestArrivedAt: string | null }>();
  for (const row of rows) {
    const entry = byDoctor.get(row.doctorId) ?? { waiting: 0, oldestArrivedAt: null };
    entry.waiting += 1;
    if (row.arrivedAt && (!entry.oldestArrivedAt || row.arrivedAt < entry.oldestArrivedAt)) entry.oldestArrivedAt = row.arrivedAt;
    byDoctor.set(row.doctorId, entry);
  }
  return byDoctor;
}

/** True only for the first caller with this key: "send once" for scheduled automations. */
export async function claimAutomation(key: string) {
  try {
    await collection<{ _id: string; at: string }>("automation_claims").insertOne({ _id: key, at: new Date().toISOString() }, mongoOptions());
    return true;
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === 11000) return false;
    throw error;
  }
}
