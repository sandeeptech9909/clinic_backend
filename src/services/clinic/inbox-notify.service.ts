import { randomUUID } from "node:crypto";
import { PLAN_LIMITS } from "../../domain.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { hasOpenDoctorAlert, insertInboxItem, type InboxType } from "../../repositories/inbox.repository.ts";

function clean(text: string) {
  return text.replace(/\+\d{8,15}/g, "").replace(/\s+/g, " ").trim();
}

export async function pushClinicInbox(input: {
  clinicId: string;
  type: InboxType;
  title: string;
  body: string;
  href: string;
}): Promise<void> {
  try {
    const clinic = await findClinicById(input.clinicId);
    if (!clinic || !PLAN_LIMITS[clinic.plan || "starter"].allowStaffInbox) return;
    await insertInboxItem({
      id: randomUUID(),
      audience: "clinic",
      clinicId: input.clinicId,
      type: input.type,
      title: clean(input.title).slice(0, 140),
      body: clean(input.body).slice(0, 240),
      href: input.href,
    });
  } catch {
    // Inbox is best-effort and must not block booking or queue updates.
  }
}

/** Tells the doctor, on their own login, that a patient is in today's waiting line. */
export async function pushDoctorWaiting(input: {
  clinicId: string;
  doctorId: string;
  appointmentId: string;
  tokenNo: number;
  patientName: string;
}): Promise<void> {
  try {
    if (await hasOpenDoctorAlert(input.clinicId, input.doctorId, input.appointmentId)) return;
    await insertInboxItem({
      id: randomUUID(),
      audience: "doctor",
      clinicId: input.clinicId,
      doctorId: input.doctorId,
      appointmentId: input.appointmentId,
      type: "arrival",
      title: "Patient waiting",
      body: clean(`Token ${input.tokenNo} · ${input.patientName} is waiting`).slice(0, 240),
      href: "/app/doctor",
    });
  } catch {
    // A missed alert must not block the booking.
  }
}

/** A problem with the platform itself, so it belongs to no clinic. */
export async function pushPlatformAlert(input: { title: string; body: string }): Promise<void> {
  try {
    await insertInboxItem({
      id: randomUUID(),
      audience: "admin",
      clinicId: null,
      type: "whatsapp_failed",
      title: clean(input.title).slice(0, 140),
      body: clean(input.body).slice(0, 240),
      href: "/inbox",
    });
  } catch {
    // Inbox is best-effort. The email has already gone out.
  }
}

export async function pushAdminInbox(input: {
  clinicId: string;
  type: InboxType;
  title: string;
  body: string;
  href: string;
}): Promise<void> {
  try {
    await insertInboxItem({
      id: randomUUID(),
      audience: "admin",
      clinicId: input.clinicId,
      type: input.type,
      title: clean(input.title).slice(0, 140),
      body: clean(input.body).slice(0, 240),
      href: input.href,
    });
  } catch {
    // Inbox is best-effort.
  }
}
