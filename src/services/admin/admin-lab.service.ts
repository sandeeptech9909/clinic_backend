import { planLimitsFor, type PaymentStatus, type StaffRecord } from "../../domain.ts";
import { collection, mongoOptions } from "../../db/database.ts";
import { addDays, getClinicToday } from "../../lib/dates.ts";
import { AppError } from "../../lib/errors.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { getLabSettings, listLabTests, type LabVisit } from "../../repositories/lab.repository.ts";
import { listMessages } from "../../repositories/message.repository.ts";
import { listClinicStaff } from "../../repositories/staff.repository.ts";
import { requireSuperadmin } from "./admin-clinic.service.ts";

type VisitDoc = {
  _id: string;
  visitDate: string;
  status: string;
  paymentStatus?: PaymentStatus | null;
  consultationFee?: number | null;
  lab: LabVisit;
};

/** A sample older than this is not "waiting for a report" any more; it is history. */
const PENDING_DAYS = 14;
const MONTH_DAYS = 30;

/**
 * ClinicTurn admin's view of one pathology lab: today's samples and home collections, reports still
 * to send, its test menu and its month. Numbers only, never a patient's name or report.
 */
export function createAdminLabService() {
  return {
    async overview(staff: StaffRecord, labId: string) {
      requireSuperadmin(staff);
      const lab = await findClinicById(labId);
      if (!lab || lab.kind !== "lab") throw new AppError(404, "Pathology lab not found");
      const today = getClinicToday(lab.timezone || "Asia/Kolkata");
      const from = addDays(today, -(MONTH_DAYS - 1));
      const [visits, tests, settings, team, messages] = await Promise.all([
        collection<VisitDoc>("appointments")
          .find(
            { clinicId: lab.id, visitDate: { $gte: from, $lte: today }, deletedAt: null, lab: { $ne: null }, rescheduledToDate: { $in: [null, undefined] } } as never,
            mongoOptions(),
          )
          .project<VisitDoc>({ _id: 1, visitDate: 1, status: 1, paymentStatus: 1, consultationFee: 1, lab: 1 })
          .toArray(),
        listLabTests(lab.id),
        getLabSettings(lab.id),
        listClinicStaff(lab.id),
        listMessages(lab.id),
      ]);
      const live = visits.filter((row) => row.status !== "cancelled" && row.status !== "no_show");
      const day = live.filter((row) => row.visitDate === today);
      const home = day.filter((row) => row.lab.collection === "home");
      const sample = (status: LabVisit["sampleStatus"]) => day.filter((row) => row.lab.sampleStatus === status).length;
      const total = (row: VisitDoc) => row.lab.total ?? row.consultationFee ?? 0;
      const pendingFrom = addDays(today, -(PENDING_DAYS - 1));
      const pending = live.filter((row) => row.visitDate >= pendingFrom && (row.lab.sampleStatus === "collected" || row.lab.sampleStatus === "processing"));
      const activeTests = tests.filter((row) => row.active);
      const limits = planLimitsFor(lab);
      const logins = (role: string) => team.filter((row) => row.role === role).length;
      const since = Date.now() - 24 * 60 * 60 * 1000;
      const sent = messages.filter((row) => row.direction === "outbound" && Date.parse(row.createdAt) >= since);
      const failed = sent.filter((row) => row.status === "failed");
      return {
        date: today,
        today: {
          visits: day.length,
          atLab: day.length - home.length,
          home: home.length,
          homeUnassigned: home.filter((row) => row.lab.sampleStatus === "booked" && !row.lab.assignedTo).length,
          toCollect: sample("booked"),
          collected: sample("collected"),
          processing: sample("processing"),
          reportsSent: sample("ready"),
          cancelled: visits.filter((row) => row.visitDate === today && row.status === "cancelled").length,
          missed: visits.filter((row) => row.visitDate === today && row.status === "no_show").length,
        },
        /** Samples taken in the last two weeks whose report has not gone out. */
        reportsPending: pending.length,
        oldestPending: pending.map((row) => row.visitDate).sort()[0] ?? null,
        month: {
          days: MONTH_DAYS,
          visits: live.length,
          home: live.filter((row) => row.lab.collection === "home").length,
          reportsSent: live.filter((row) => row.lab.sampleStatus === "ready").length,
          paid: Math.round(live.filter((row) => row.paymentStatus === "paid").reduce((sum, row) => sum + total(row), 0)),
          unpaid: Math.round(live.filter((row) => row.lab.sampleStatus !== "booked" && row.paymentStatus !== "paid" && row.paymentStatus !== "free").reduce((sum, row) => sum + total(row), 0)),
        },
        tests: {
          single: activeTests.filter((row) => row.includes.length === 0).length,
          packages: activeTests.filter((row) => row.includes.length > 0).length,
          homeCollection: activeTests.filter((row) => row.homeCollection).length,
          off: tests.length - activeTests.length,
        },
        settings: { homeCharge: settings.homeCharge, freeAbove: settings.freeAbove, blockReportUntilPaid: settings.blockReportUntilPaid === true },
        logins: {
          reception: { used: logins("receptionist"), limit: limits.maxReceptionists },
          collectors: { used: logins("collector"), limit: limits.maxCollectors },
        },
        messages24h: { sent: sent.length, failed: failed.length },
        lastFailure: failed[0] ? { template: failed[0].template ?? null, error: failed[0].error ?? null, at: failed[0].createdAt } : null,
      };
    },
  };
}

export type AdminLabService = ReturnType<typeof createAdminLabService>;
