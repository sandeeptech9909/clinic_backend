import { hasPermission } from "../../lib/permissions.ts";
import { doctorNameWithoutTitle, planLimitsFor, type StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { clinicBookingLink } from "../../lib/booking-link.ts";
import { effectiveCareTools } from "../../lib/care-tools.ts";
import { addDays, formatClinicDate, getClinicToday } from "../../lib/dates.ts";
import { AppError } from "../../lib/errors.ts";
import { listActivePlans, listMemberships } from "../../repositories/care.repository.ts";
import { findClinicById, type ClinicRecord } from "../../repositories/clinic.repository.ts";
import { listDoctors } from "../../repositories/doctor.repository.ts";
import { claimRevenueRecall, listMissedVisits, listRevenueRecalls, releaseRevenueRecall } from "../../repositories/lost-revenue.repository.ts";
import { findPatient, hasMessagingOptOut } from "../../repositories/patient.repository.ts";
import { outreachFlagOn } from "../../whatsapp/template-catalog.ts";
import { logRecall } from "../../repositories/recall.repository.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";

export const LOST_KINDS = ["followup", "noshow", "membership", "plan"] as const;
export type LostKind = (typeof LOST_KINDS)[number];
export const LOST_PERIODS = [30, 60, 90, 180] as const;

/** One owner tap asks a patient back at most once a week. */
const RECALL_GAP_DAYS = 7;
const MAX_RECALL = 100;
/** A plan with no sitting for this long has stopped. */
const PLAN_STALLED_DAYS = 7;

export type LostItem = {
  kind: LostKind;
  /** Visit, membership or plan id. */
  id: string;
  patientId: string;
  patientName: string;
  phone: string;
  doctorName: string | null;
  /** When it should have happened: the follow-up day, the missed visit, the card's end, the sitting. */
  date: string;
  value: number;
  detail: string;
  recalledAt: string | null;
  /** Why WhatsApp cannot ask this patient back now (null: it can). */
  blocked: string | null;
};

/** The WhatsApp message each kind is asked back with; outreach ones wait for Meta's approval. */
function recallBlock(kind: LostKind, clinic: ClinicRecord): string | null {
  const outreachReady = outreachFlagOn() || !process.env.WHATSAPP_TOKEN;
  // Starter has a fixed set of messages without these: say so, not "switched off".
  const off = (what: string) => (planLimitsFor(clinic).allowChooseAutomation ? `${what} messages are switched off` : "WhatsApp ask-back needs the Pro plan");
  if (kind === "followup" || kind === "plan") return clinic.automation.followUpRecall ? null : off("Follow-up");
  if (!outreachReady) return "Waiting for Meta to approve this message";
  if (kind === "noshow") return clinic.automation.noShowRebook ? null : off("Missed-visit");
  return clinic.automation.chronicRecalls ? null : off("Check-up");
}

/**
 * Money the clinic did not get, for the owner: follow-ups the patient never came for, missed
 * visits never rebooked, memberships that ran out and were not renewed, and treatment plans that
 * stopped. Each with what it was worth and a way to ask the patient back on WhatsApp.
 */
export function createLostRevenueService(notifications: NotificationService) {
  async function ownerClinic(staff: StaffRecord) {
    if (staff.role !== "owner" && !((staff.role === "receptionist" || staff.role === "doctor") && hasPermission(staff, "reports"))) {
      throw new AppError(403, "Only the clinic owner can see this report");
    }
    const clinic = await findClinicById(clinicOf(staff));
    if (!clinic) throw new AppError(404, "Clinic not found");
    return clinic;
  }

  async function collect(clinic: ClinicRecord, days: number) {
    const today = getClinicToday(clinic.timezone || "Asia/Kolkata");
    // Up to yesterday: today's visits and follow-ups can still happen.
    const to = addDays(today, -1);
    const from = addDays(today, -days);
    const tools = effectiveCareTools(clinic);
    const doctors = await listDoctors(clinic.id);
    const doctorById = new Map(doctors.map((row) => [row.id, row]));
    const label = (value: string) => formatClinicDate(value, clinic.dateFormat, { monthStyle: "short" });

    const missed = await listMissedVisits(clinic.id, from, to);
    const items: Array<Omit<LostItem, "recalledAt" | "blocked"> & { noWhatsApp?: boolean }> = [];
    for (const row of missed.followUps) {
      const doctor = doctorById.get(row.doctorId);
      items.push({
        kind: "followup",
        id: row.id,
        patientId: row.patientId,
        patientName: row.patientName,
        phone: row.phone,
        doctorName: doctor?.name ?? null,
        date: row.followUpDate ?? row.visitDate,
        value: doctor?.followUpFee ?? doctor?.consultationFee ?? row.fee ?? 0,
        detail: `Seen on ${label(row.visitDate)}, follow-up was due ${label(row.followUpDate ?? row.visitDate)}`,
        noWhatsApp: row.noWhatsApp,
      });
    }
    for (const row of missed.noShows) {
      const doctor = doctorById.get(row.doctorId);
      items.push({
        kind: "noshow",
        id: row.id,
        patientId: row.patientId,
        patientName: row.patientName,
        phone: row.phone,
        doctorName: doctor?.name ?? null,
        date: row.visitDate,
        value: row.fee ?? doctor?.consultationFee ?? 0,
        detail: `Booked for ${label(row.visitDate)} and did not come`,
        noWhatsApp: row.noWhatsApp,
      });
    }

    if (tools.includes("packages")) {
      const cards = await listMemberships(clinic.id);
      for (const card of cards) {
        if (card.status !== "active" || card.endsOn < from || card.endsOn > to) continue;
        const renewed = cards.some((other) => other.id !== card.id && other.holderPatientId === card.holderPatientId && other.createdAt > card.createdAt && other.status === "active");
        if (renewed) continue;
        const patient = await findPatient(clinic.id, card.holderPatientId);
        if (!patient) continue;
        const left = card.visitsTotal == null ? null : Math.max(0, card.visitsTotal - card.uses.length);
        items.push({
          kind: "membership",
          id: card.id,
          patientId: patient.id,
          patientName: patient.name,
          phone: patient.phoneE164,
          doctorName: null,
          date: card.endsOn,
          value: card.price,
          detail: `${card.packageName} ended ${label(card.endsOn)}, not renewed${left ? ` (${left} visits unused)` : ""}`,
        });
      }
    }

    if (tools.includes("plans")) {
      const stalledBefore = addDays(today, -PLAN_STALLED_DAYS);
      for (const plan of await listActivePlans(clinic.id)) {
        const lastSitting = plan.sittings.at(-1)?.date ?? plan.createdAt.slice(0, 10);
        const due = plan.nextDate ?? lastSitting;
        if (due > stalledBefore || due < from) continue;
        const paid = plan.advance + plan.sittings.reduce((total, sitting) => total + sitting.paid, 0);
        const left = Math.max(0, plan.fee - paid);
        const patient = await findPatient(clinic.id, plan.patientId);
        if (!patient) continue;
        items.push({
          kind: "plan",
          id: plan.id,
          patientId: patient.id,
          patientName: patient.name,
          phone: patient.phoneE164,
          doctorName: plan.doctorId ? (doctorById.get(plan.doctorId)?.name ?? null) : null,
          date: due,
          value: left,
          detail: `${plan.title}: ${plan.sittings.length} of ${plan.totalSittings} sittings done, none since ${label(lastSitting)}`,
        });
      }
    }
    return { from, to, items };
  }

  return {
    async report(staff: StaffRecord, days: number) {
      const clinic = await ownerClinic(staff);
      if (!(LOST_PERIODS as readonly number[]).includes(days)) throw new AppError(400, "Choose 30, 60, 90 or 180 days");
      const { from, to, items } = await collect(clinic, days);
      const recalls = await listRevenueRecalls(clinic.id, items.map((item) => `${item.kind}:${item.id}`));
      const optedOut = new Map<string, boolean>();
      const rows: LostItem[] = [];
      for (const { noWhatsApp, ...item } of items) {
        if (!optedOut.has(item.phone)) optedOut.set(item.phone, item.phone ? await hasMessagingOptOut(clinic.id, item.phone) : true);
        const blocked = !item.phone
          ? "No mobile number"
          : optedOut.get(item.phone)
            ? "Patient replied STOP"
            : noWhatsApp
              ? "Asked for no WhatsApp"
              : recallBlock(item.kind, clinic);
        rows.push({ ...item, recalledAt: recalls.get(`${item.kind}:${item.id}`) ?? null, blocked });
      }
      rows.sort((a, b) => b.value - a.value || b.date.localeCompare(a.date));
      const kinds = Object.fromEntries(
        LOST_KINDS.map((kind) => {
          const list = rows.filter((row) => row.kind === kind);
          return [kind, { count: list.length, value: list.reduce((total, row) => total + row.value, 0) }];
        }),
      ) as Record<LostKind, { count: number; value: number }>;
      const tools = effectiveCareTools(clinic);
      return {
        from,
        to,
        days,
        total: rows.reduce((total, row) => total + row.value, 0),
        patients: new Set(rows.map((row) => row.patientId)).size,
        kinds,
        // Kinds this clinic does not use stay off the page.
        shownKinds: LOST_KINDS.filter((kind) => (kind === "membership" ? tools.includes("packages") : kind === "plan" ? tools.includes("plans") : true)),
        recalledThisPeriod: rows.filter((row) => row.recalledAt).length,
        items: rows,
      };
    },

    /** Asks the chosen patients back on WhatsApp; each one at most once a week. */
    async recall(staff: StaffRecord, picks: Array<{ kind: LostKind; id: string }>, days: number) {
      const clinic = await ownerClinic(staff);
      if (picks.length === 0) throw new AppError(400, "Choose at least one patient");
      if (picks.length > MAX_RECALL) throw new AppError(400, `Choose ${MAX_RECALL} patients or fewer at a time`);
      if (!(LOST_PERIODS as readonly number[]).includes(days)) throw new AppError(400, "Choose 30, 60, 90 or 180 days");
      // Only what the report shows: nobody can be messaged by guessing an id.
      const { items } = await collect(clinic, days);
      const byKey = new Map(items.map((item) => [`${item.kind}:${item.id}`, item]));
      const link = clinicBookingLink(clinic);
      const label = (value: string) => formatClinicDate(value, clinic.dateFormat, { monthStyle: "short" });
      const fallbackDoctor = (await listDoctors(clinic.id)).find((row) => row.isActive)?.name ?? clinic.name;
      const now = new Date();
      let sent = 0;
      let skipped = 0;
      const seen = new Set<string>();

      for (const pick of picks) {
        const key = `${pick.kind}:${pick.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const item = byKey.get(key);
        if (!item || !item.phone || item.noWhatsApp || recallBlock(item.kind, clinic) || (await hasMessagingOptOut(clinic.id, item.phone))) {
          skipped += 1;
          continue;
        }
        if (!(await claimRevenueRecall(clinic.id, key, staff.id, now, RECALL_GAP_DAYS))) {
          skipped += 1;
          continue;
        }
        const doctor = doctorNameWithoutTitle(item.doctorName ?? fallbackDoctor);
        const first = item.patientName.split(" ")[0] || item.patientName;
        const message =
          item.kind === "followup"
            ? { template: "follow_up_recall", params: [first, doctor, "Your follow-up visit is due", link] }
            : item.kind === "plan"
              ? { template: "follow_up_recall", params: [first, doctor, item.detail.split(":")[0]!.slice(0, 80) + ": your next sitting is due", link] }
              : item.kind === "noshow"
                ? { template: "no_show_rebook", params: [first, doctor, label(item.date)] }
                : { template: "chronic_recall", params: [first, clinic.name, link] };
        // No visit id: the automatic once-per-visit message may already have gone; this is the owner's own ask.
        const result = await notifications.queueTemplate({ clinicId: clinic.id, appointmentId: null, template: message.template, to: item.phone, params: message.params });
        if (result.id) {
          sent += 1;
          await logRecall({ clinicId: clinic.id, patientId: item.patientId, phone: item.phone, kind: "ask_back", visitId: item.kind === "followup" || item.kind === "noshow" ? item.id : null });
        }
        else {
          skipped += 1;
          await releaseRevenueRecall(clinic.id, key);
        }
      }
      if (sent > 0) await notifications.deliverQueued(clinic.id);
      return { ok: true as const, sent, skipped };
    },
  };
}
