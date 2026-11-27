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
  advancePaidInr?: number | null;
  refundOutsideAt?: string | null;
  paidOnline?: boolean | null;
  /** Present on diagnostic lab visits (sample booking payload). */
  lab?: unknown | null;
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

/** Minutes between two ISO times, or null when either is missing or the order is wrong. */
function minutesBetween(from?: string | null, to?: string | null) {
  if (!from || !to) return null;
  const minutes = (new Date(to).getTime() - new Date(from).getTime()) / 60000;
  return Number.isFinite(minutes) && minutes >= 0 && minutes < 12 * 60 ? minutes : null;
}

const average = (values: number[]) => (values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : null);

/** The hour of day in India for an ISO time (0-23). */
function istHour(iso: string) {
  return Number(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hour12: false, timeZone: "Asia/Kolkata" }).format(new Date(iso))) % 24;
}

/**
 * Totals for a date range (both ends included): the weekly report email uses the first fields, the
 * owner's insights page uses all of them (daily trend, sources, payment modes, peak hours, waits).
 */
export async function periodTotals(clinicId: string, fromDate: string, toDate: string) {
  const visits = await visitsBetween(clinicId, fromDate, toDate);
  const doctors = await namesById("doctors", visits.map((row) => row.doctorId));
  const byDay = new Map<string, { visits: number; done: number; collected: number }>();
  const byDoctor = new Map<string, { seen: number; collected: number; visits: number }>();
  const paymentModes = { cash: 0, upi: 0, card: 0, other: 0 };
  const pending = { count: 0, amount: 0 };
  const hours = new Map<number, number>();
  const waits: number[] = [];
  const consults: number[] = [];
  let collected = 0;
  for (const visit of visits) {
    const day = byDay.get(visit.visitDate) ?? { visits: 0, done: 0, collected: 0 };
    day.visits += 1;
    const doctorName = doctors.get(visit.doctorId)?.name ?? "Doctor";
    const doc = byDoctor.get(doctorName) ?? { seen: 0, collected: 0, visits: 0 };
    doc.visits += 1;
    if (visit.status === "done") {
      day.done += 1;
      doc.seen += 1;
    }
    const fee = visit.consultationFee ?? 0;
    if (visit.paymentStatus === "paid" && fee > 0) {
      collected += fee;
      day.collected += fee;
      doc.collected += fee;
      const mode = visit.paymentMode === "cash" || visit.paymentMode === "upi" || visit.paymentMode === "card" ? visit.paymentMode : "other";
      paymentModes[mode] += fee;
    } else if (visit.paymentStatus === "pending" && fee > 0) {
      // OPD: only after the patient is in the clinic. Labs: unpaid bookings stay "booked" until collected.
      const countable = visit.lab
        ? visit.status !== "cancelled" && visit.status !== "no_show"
        : visit.status === "done" || visit.status === "in_consultation" || visit.status === "arrived";
      if (countable) {
        const due = Math.max(0, fee - (visit.advancePaidInr ?? 0));
        if (due > 0) {
          pending.count += 1;
          pending.amount += due;
        }
      }
    }
    if (visit.arrivedAt) hours.set(istHour(visit.arrivedAt), (hours.get(istHour(visit.arrivedAt)) ?? 0) + 1);
    const wait = minutesBetween(visit.arrivedAt, visit.startedAt);
    if (wait !== null) waits.push(wait);
    const consult = minutesBetween(visit.startedAt, visit.completedAt);
    if (consult !== null) consults.push(consult);
    byDay.set(visit.visitDate, day);
    byDoctor.set(doctorName, doc);
  }
  const count = (status: string) => visits.filter((row) => row.status === status).length;
  const busiest = [...byDay.entries()].sort((a, b) => b[1].visits - a[1].visits)[0] ?? null;
  const fromIso = new Date(`${fromDate}T00:00:00+05:30`).toISOString();
  const toIso = new Date(`${toDate}T23:59:59+05:30`).toISOString();
  const newPatients = await collection("patients").countDocuments(
    { clinicId, deletedAt: null, createdAt: { $gte: fromIso, $lte: toIso } } as never,
    mongoOptions(),
  );
  // Patients seen in the range who were already on file before it started.
  const seenIds = [...new Set(visits.map((row) => row.patientId))];
  const returningPatients = seenIds.length
    ? await collection("patients").countDocuments({ _id: { $in: seenIds }, createdAt: { $lt: fromIso } } as never, mongoOptions())
    : 0;
  // Every day of the range, so the chart has no gaps (ranges are capped at a year by the service).
  const days: Array<{ date: string; visits: number; done: number; collected: number }> = [];
  for (let date = fromDate, guard = 0; date <= toDate && guard < 400; guard += 1) {
    days.push({ date, ...(byDay.get(date) ?? { visits: 0, done: 0, collected: 0 }) });
    const next = new Date(`${date}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    date = next.toISOString().slice(0, 10);
  }
  return {
    total: visits.length,
    done: count("done"),
    noShow: count("no_show"),
    cancelled: count("cancelled"),
    whatsapp: visits.filter((row) => row.source === "whatsapp").length,
    walkIns: visits.filter((row) => row.source === "walkin").length,
    web: visits.filter((row) => row.source === "web").length,
    collected,
    newPatients,
    returningPatients,
    busiestDay: busiest ? { date: busiest[0], visits: busiest[1].visits } : null,
    doctors: [...byDoctor.entries()]
      .sort((a, b) => b[1].seen - a[1].seen)
      .map(([name, row]) => ({ name, seen: row.seen, collected: row.collected, visits: row.visits })),
    days,
    paymentModes,
    pending,
    peakHours: [...hours.entries()].sort((a, b) => a[0] - b[0]).map(([hour, arrivals]) => ({ hour, arrivals })),
    avgWaitMinutes: average(waits),
    avgConsultMinutes: average(consults),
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

/** Every visit in the range with the patient and doctor names, for the billing report. */
export async function billingVisits(clinicId: string, fromDate: string, toDate: string) {
  const visits = await visitsBetween(clinicId, fromDate, toDate);
  const doctors = await namesById("doctors", visits.map((row) => row.doctorId));
  const patients = await namesById("patients", visits.map((row) => row.patientId));
  return visits.map((visit) => ({
    id: visit._id,
    date: visit.visitDate,
    token: visit.tokenNo,
    doctorId: visit.doctorId,
    doctorName: doctors.get(visit.doctorId)?.name ?? "",
    patientName: patients.get(visit.patientId)?.name ?? "",
    phoneLast4: (patients.get(visit.patientId)?.phoneE164 ?? "").slice(-4),
    status: visit.status,
    source: visit.source,
    fee: visit.consultationFee ?? 0,
    paymentStatus: (visit.paymentStatus ?? "pending") as string,
    paymentMode: visit.paymentMode ?? null,
    advance: visit.advancePaidInr ?? 0,
    online: Boolean(visit.paidOnline),
    refunded: Boolean(visit.refundOutsideAt),
  }));
}
