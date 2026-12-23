import { randomUUID } from "node:crypto";
import { checkDemoCode, demoCodeUsed, dropDemoCode, newDemoCode } from "./demo-code.ts";
import type { StaffRecord } from "../../domain.ts";
import { kolkataToday } from "../../lib/dates.ts";
import { DEMO_TIMES, demoDates, demoSlotAhead, demoSlotLabel, isDemoSlot } from "../../lib/demo-slots.ts";
import { AppError } from "../../lib/errors.ts";
import { toE164 } from "../../lib/phone.ts";
import { emailProblem, nameProblem } from "../../lib/signup-checks.ts";
import { closeDemo, hasUpcomingDemo, insertDemo, listDemos, takenDemoSlots, type DemoBooking, type DemoKind } from "../../repositories/demo-booking.repository.ts";
import { requireSuperadmin } from "../admin/admin-clinic.service.ts";
import { pushAdminInbox } from "../clinic/inbox-notify.service.ts";
import { sendDemoBookedEmail, sendDemoCancelledEmail, sendDemoCodeEmail, sendDemoOpsEmail } from "../email/mail.service.ts";

/** Everyone who is mailed about a demo booking. DEMO_BOOKING_EMAIL can name others, separated by commas. */
export const demoInboxes = () => [
  ...new Set(
    (process.env.DEMO_BOOKING_EMAIL || "info@clinicturn.com,info@buildbysandeep.dev")
      .split(",")
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  ),
];

const withLabel = (demo: DemoBooking) => ({ ...demo, label: demoSlotLabel(demo.date, demo.time) });

type DemoInput = {
  date: string;
  time: string;
  name: string;
  clinicName: string;
  phone: string;
  email: string;
  city?: string;
  kind?: DemoKind;
  plan?: string;
  note?: string;
};

/** The details as they will be saved, or why they cannot be. */
function cleanDetails(input: DemoInput) {
  const problem = nameProblem(input.name, "person") ?? nameProblem(input.clinicName, "clinic") ?? emailProblem(input.email);
  if (problem) throw new AppError(400, problem);
  return { phone: toE164(input.phone, "IN"), email: input.email.trim().toLowerCase() };
}

/** Refuses a time that is gone, and a second demo for the same person, who must not hold the whole weekend. */
async function assertBookable(input: DemoInput, contact: { phone: string; email: string }, now: Date) {
  if (!isDemoSlot(input.date, input.time, now)) throw new AppError(409, "That time can no longer be booked. Please pick another one.", "slot_taken");
  if (await hasUpcomingDemo(contact.phone, contact.email, kolkataToday(now))) {
    throw new AppError(409, "You already have a demo booked. The time is in your email; to change it, call or message us.", "already_booked");
  }
}

export function createDemoService(options: { production: boolean; sendCode?: typeof sendDemoCodeEmail }) {
  const sendCodeEmail = options.sendCode ?? sendDemoCodeEmail;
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

    /** Step 1: checks the details and mails a 6-digit code. Nothing is booked and no slot is held yet. */
    async sendCode(input: DemoInput, now = new Date()) {
      const contact = cleanDetails(input);
      await assertBookable(input, contact, now);
      if ((await takenDemoSlots(input.date)).has(`${input.date} ${input.time}`)) {
        throw new AppError(409, "Someone just took that time. Please pick another one.", "slot_taken");
      }
      const code = await newDemoCode(contact.email);
      // Without a mail service (local runs) the page shows the code; on the live site it must arrive.
      if (!(await sendCodeEmail({ to: contact.email, code })) && options.production) {
        await dropDemoCode(contact.email);
        throw new AppError(502, "We could not send the code to this email. Check the address and try again.");
      }
      return { sent: true as const, ...(options.production ? {} : { devCode: code }) };
    },

    /** Step 2: books with the code from the email, so made-up addresses cannot fill the slots. */
    async book(input: DemoInput & { code?: string }, now = new Date()) {
      const contact = cleanDetails(input);
      if (!input.code) throw new AppError(400, "We now confirm your email with a code. Refresh this page and book again.", "code_required");
      await checkDemoCode(contact.email, input.code);
      // From here the code was right. It stays usable until a demo is booked, so someone who lost a
      // time by seconds picks another one without a new code.
      await assertBookable(input, contact, now);
      const { phone, email } = contact;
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
      await demoCodeUsed(email);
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
      void Promise.allSettled([...demoInboxes().map((to) => sendDemoOpsEmail({ to, demo, label, adminUrl })), sendDemoBookedEmail({ demo, label })]);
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
