import { randomUUID } from "node:crypto";
import type { StaffRecord } from "../../domain.ts";
import { kolkataToday } from "../../lib/dates.ts";
import { DEMO_TIMES, demoDates, demoSlotAhead, demoSlotLabel, isDemoSlot } from "../../lib/demo-slots.ts";
import { AppError } from "../../lib/errors.ts";
import { toE164 } from "../../lib/phone.ts";
import { emailProblem, nameProblem } from "../../lib/signup-checks.ts";
import { closeDemo, hasUpcomingDemo, insertDemo, listDemos, takenDemoSlots, type DemoBooking, type DemoKind } from "../../repositories/demo-booking.repository.ts";
import { requireSuperadmin } from "../admin/admin-clinic.service.ts";
import { pushAdminInbox } from "../clinic/inbox-notify.service.ts";
import { sendDemoBookedEmail, sendDemoCancelledEmail, sendDemoOpsEmail } from "../email/mail.service.ts";

/** Where every demo booking is mailed. */
export const demoInbox = () => (process.env.DEMO_BOOKING_EMAIL || "info@buildbysandeep.dev").trim().toLowerCase();

const withLabel = (demo: DemoBooking) => ({ ...demo, label: demoSlotLabel(demo.date, demo.time) });

export function createDemoService() {
  return {
    /** The coming weekends with each slot free or taken. */
    async slots(now = new Date()) {
      const taken = await takenDemoSlots(kolkataToday(now));
      return {
        days: demoDates(now).map((date) => ({
          date,
          slots: DEMO_TIMES.map((time) => ({ time, free: demoSlotAhead(date, time, now) && !taken.has(`${date} ${time}`) })),
        })),
      };
    },

    async book(
      input: { date: string; time: string; name: string; clinicName: string; phone: string; email: string; city?: string; kind?: DemoKind; plan?: string; note?: string },
      now = new Date(),
    ) {
      const problem = nameProblem(input.name, "person") ?? nameProblem(input.clinicName, "clinic") ?? emailProblem(input.email);
      if (problem) throw new AppError(400, problem);
      const phone = toE164(input.phone, "IN");
      const email = input.email.trim().toLowerCase();
      if (!isDemoSlot(input.date, input.time, now)) throw new AppError(409, "That time can no longer be booked. Please pick another one.", "slot_taken");
      // One person must not hold the whole weekend.
      if (await hasUpcomingDemo(phone, email, kolkataToday(now))) {
        throw new AppError(409, "You already have a demo booked. The time is in your email; to change it, call or message us.", "already_booked");
      }
      const demo: DemoBooking = {
        id: randomUUID(),
        date: input.date,
        time: input.time,
        name: input.name.trim(),
        clinicName: input.clinicName.trim(),
        phone,
        email,
        city: input.city?.trim() || null,
        kind: input.kind ?? "clinic",
        plan: input.plan ?? null,
        note: input.note?.trim() || null,
        status: "booked",
        createdAt: now.toISOString(),
      };
      if (!(await insertDemo(demo))) throw new AppError(409, "Someone just took that time. Please pick another one.", "slot_taken");
      const label = demoSlotLabel(demo.date, demo.time);
      await pushAdminInbox({
        clinicId: null,
        type: "booking",
        title: `Demo: ${demo.clinicName}, ${label}`,
        body: `${demo.name} · ${demo.phone} · ${demo.email}${demo.city ? ` · ${demo.city}` : ""}${demo.note ? `. ${demo.note}` : ""}`,
        href: "/demos",
      });
      // The booking is saved; mail delivery is checked for a few seconds, so the page does not wait for it.
      // A failed mail is sent again by the cron run.
      const adminUrl = `${(process.env.ADMIN_APP_URL || "http://localhost:3003").replace(/\/$/, "")}/demos`;
      void Promise.allSettled([sendDemoOpsEmail({ to: demoInbox(), demo, label, adminUrl }), sendDemoBookedEmail({ demo, label })]);
      return { ok: true as const, date: demo.date, time: demo.time, label };
    },

    async list(staff: StaffRecord) {
      requireSuperadmin(staff);
      return { demos: (await listDemos()).map(withLabel) };
    },

    /** Done after the call, or cancelled: the slot opens again and the clinic is told by email. */
    async close(staff: StaffRecord, id: string, status: "done" | "cancelled") {
      requireSuperadmin(staff);
      const demo = await closeDemo(id, status);
      if (!demo) throw new AppError(409, "This demo is already closed.");
      if (status === "cancelled") void sendDemoCancelledEmail({ demo, label: demoSlotLabel(demo.date, demo.time) }).catch(() => undefined);
      return withLabel(demo);
    },
  };
}
