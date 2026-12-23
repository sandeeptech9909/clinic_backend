import { collection, mongoOptions, readTogether } from "../../db/database.ts";
import { chargeOwnNumberMessage, ownNumberPaymentBlocked } from "../clinic/meta-funds.service.ts";
import { ownLineLive } from "../../lib/whatsapp-line.ts";
import type { InteractiveReply } from "../../whatsapp/provider.ts";
import { UnrecoverableError } from "bullmq";
import { findAppointment } from "../../repositories/appointment.repository.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import { isTrialExpired } from "../../lib/subscription.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import {
  enqueueOutbound,
  claimOutboundSend,
  findOutbound,
  hasRecentInbound,
  listRetryable,
  markMessageBlocked,
  markMessageFailed,
  markMessageSent,
  updateDeliveryStatus,
} from "../../repositories/message.repository.ts";
import {
  readActiveTemplateVersion,
} from "../../repositories/whatsapp-template-active.repository.ts";
import { renderTemplate, type WhatsAppProvider } from "../../whatsapp/provider.ts";
import {
  adaptTemplateParams,
  catalogByName,
  logicalTemplateName,
  TEMPLATE_BUTTON_KEYWORDS,
  versionDef,
  type CatalogButton,
  LAB_TEMPLATE_TWINS,
} from "../../whatsapp/template-catalog.ts";

/** Meta allows any message for 24 hours after the patient's last one; keep an hour in hand. */
const CHAT_WINDOW_MS = 23 * 60 * 60 * 1000;

/** Template buttons as chat buttons: the id carries the bot keyword, as on the bot's own replies. */
function chatButtons(buttons: CatalogButton[]) {
  return buttons
    .filter((button) => button.type === "QUICK_REPLY")
    .slice(0, 3)
    .map((button) => ({ id: `kw:${TEMPLATE_BUTTON_KEYWORDS[button.text.toLowerCase()] ?? "menu"}`, title: button.text }));
}
import { chargeSentMessage, creditGate } from "../clinic/credit.service.ts";

/** About a visit that is still to happen: pointless, or wrong, once it is cancelled or deleted. */
const NEEDS_VISIT = new Set(["visit_booked", "lab_booked", "lab_visit_booked", "walkin_token", "visit_payment_due", "lab_payment_due"]);
/** Reminders and queue news: also pointless once the patient was seen or marked missed. */
const NEEDS_OPEN_VISIT = new Set([
  "reminder_today",
  "reminder_tomorrow",
  "lab_reminder_today",
  "lab_reminder_tomorrow",
  "turn_alert",
  "turn_reminder",
  "your_turn",
  "delay_update",
  "queue_paused",
  "time_passed",
  "lab_collector_on_way",
]);

/**
 * A message can wait in the queue (Redis or WhatsApp was down, or support retried it) while the desk
 * cancels or deletes the visit. Says why it must not go any more, or null when it still may.
 */
function visitStops(template: string, status: string | undefined) {
  const name = logicalTemplateName(template);
  const open = NEEDS_OPEN_VISIT.has(name);
  if (!open && !NEEDS_VISIT.has(name)) return null;
  if (!status) return "Not sent: the visit was deleted";
  if (status === "cancelled") return "Not sent: the visit was cancelled";
  if (open && (status === "done" || status === "no_show")) return "Not sent: the visit is over";
  return null;
}

export type MessageJobs = {
  enqueue(messageId: string): Promise<unknown>;
};

export function createNotificationService(
  provider: WhatsAppProvider,
  appBaseUrl: string,
  jobs: MessageJobs,
) {
  return {
    async queueTemplate(input: {
      clinicId: string;
      appointmentId: string | null;
      template: string;
      params: string[];
      to: string;
      /** Already loaded by a caller telling several patients at once, so it is not read again for each one. */
      known?: { clinic: ClinicRecord; noWhatsApp: boolean };
    }): Promise<{ id: string | null; created: boolean; skipped?: "off" | "credits" | "inactive" }> {
      const { known } = input;
      const visitId = input.appointmentId;
      const [clinic, visit] = known
        ? [known.clinic, { noWhatsApp: known.noWhatsApp }]
        : await readTogether(
            () => findClinicById(input.clinicId),
            async () =>
              visitId
                ? collection<{ _id: string; noWhatsApp?: boolean }>("appointments").findOne(
                    { _id: visitId },
                    { projection: { noWhatsApp: 1 }, ...mongoOptions() },
                  )
                : null,
          );
      // Suspended, archived, deleted or plan lapsed: the clinic sends nothing to patients.
      if (!clinicMaySend(clinic)) return { id: null, created: false, skipped: "inactive" };
      // A lab sends its own twin of a clinic template, in a lab's words.
      const twin = clinic?.kind === "lab" ? LAB_TEMPLATE_TWINS[logicalTemplateName(input.template)] : undefined;
      if (twin && clinic) {
        input = { ...input, template: twin.name, params: twin.params ? twin.params(input.params, clinic) : input.params };
      }
      // The clinic chose not to send this message, or has no WhatsApp credit left this month.
      const logical = logicalTemplateName(input.template);
      const catalog = catalogByName(logical);
      const switchKey = catalog?.switchKey;
      if (clinic && switchKey && clinic.automation[switchKey] === false) {
        return { id: null, created: false, skipped: "off" };
      }
      // A walk-in who asked for no WhatsApp messages about this visit gets none.
      if (visit?.noWhatsApp) return { id: null, created: false, skipped: "off" };
      if (clinic && !(await creditGate(clinic, logical))) {
        return { id: null, created: false, skipped: "credits" };
      }
      // Live Meta stays on the APPROVED name until admin activates next (*_pro).
      const preferred = catalog?.next ? await readActiveTemplateVersion(logical) : "live";
      const activeVersion = preferred === "next" && catalog?.next ? "next" : "live";
      const active = catalog ? versionDef(catalog, activeVersion) : null;
      const metaName = active?.metaName ?? logical;
      const params = catalog ? adaptTemplateParams(catalog, activeVersion, input.params) : input.params;
      return enqueueOutbound({
        clinicId: input.clinicId,
        appointmentId: input.appointmentId,
        template: metaName,
        templateParams: params,
        // Kept whole, so the professional version can go out the moment it can (chat window or approval).
        templateFullParams: input.params,
        to: input.to,
      });
    },
    async queueText(input: {
      clinicId: string;
      to: string;
      text: string;
      appointmentId?: string | null;
      interactive?: InteractiveReply | null;
      author?: "desk" | null;
    }) {
      // A reply to a patient who wrote in still goes (it tells them the clinic is paused and whom to
      // call). A message the desk starts does not, once the clinic is no longer active.
      if (input.author === "desk" && !clinicMaySend(await findClinicById(input.clinicId))) {
        return { id: null, created: false };
      }
      return enqueueOutbound({
        clinicId: input.clinicId,
        appointmentId: input.appointmentId ?? null,
        template: null,
        body: input.text,
        to: input.to,
        interactive: input.interactive ?? null,
        author: input.author ?? null,
      });
    },
    async deliverQueued(clinicId?: string) {
      const pending = await listRetryable(clinicId);
      // One failed enqueue means the queue is down, so the rest skip straight to a direct send
      // instead of each waiting out the same timeout while staff watch a spinner.
      let queueDown = false;
      for (const message of pending) {
        if (!queueDown) {
          try {
            await jobs.enqueue(message.id);
            continue;
          } catch (error) {
            const text = error instanceof Error ? error.message : "";
            if (/already exists|duplicate|jobid/i.test(text)) continue;
            console.error(`whatsapp enqueue failed ${message.id}`);
            queueDown = true;
          }
        }
        try {
          await this.sendOne(message.id);
        } catch {
          // sendOne already stored the failure on the message row.
        }
      }
    },
    async sendOne(messageId: string) {
      // Claim it first: the desk's "send now" and the worker may both reach this message.
      const message = await claimOutboundSend(messageId);
      if (!message) return;
      const appointment = message.appointmentId ? await findAppointment(message.clinicId, message.appointmentId) : undefined;
      const clinic = await findClinicById(message.clinicId);
      // Queued before the clinic was suspended, archived or lapsed (or retried after): it stays
      // unsent. Only a plain reply to a patient's own message may still go.
      if (message.template && !clinicMaySend(clinic)) {
        await markMessageBlocked(message.id, "Not sent: clinic is not active (suspended, archived or plan lapsed)");
        throw new UnrecoverableError("Clinic is not active");
      }
      const stopped = message.template && message.appointmentId ? visitStops(message.template, appointment?.status) : null;
      if (stopped) {
        await markMessageBlocked(message.id, stopped);
        return;
      }
      // Never fall back to the clinic reception line — that mis-delivers patient templates.
      const to = ((message as { to?: string | null }).to || appointment?.patientPhone || "").trim();
      // Queued rows already store the Meta name chosen at queue time (live or *_pro).
      const template = message.template?.trim() || null;
      const text = template
        ? renderTemplate(template, message.templateParams ?? [])
        : (message.body ?? "");
      if (!to || !text) {
        await markMessageFailed(message.id, "Missing patient destination");
        throw new UnrecoverableError("Missing patient destination");
      }
      // The clinic's own number once Meta approved its templates; the ClinicTurn number until then.
      const from = ownLineLive(clinic) && clinic?.whatsappPhoneNumberId ? { fromPhoneNumberId: clinic.whatsappPhoneNumberId } : {};
      // The professional layout: the *_pro version with every value the sender had.
      const next = template ? catalogByName(template)?.next : undefined;
      const fullParams =
        message.templateFullParams ?? (template && template === next?.metaName ? (message.templateParams ?? []) : null);
      const pro = next && fullParams ? { metaName: next.metaName, params: fullParams, buttons: next.buttons ?? [] } : null;
      // Meta's id once the patient has the message: from then on nothing may send it again.
      let delivered: string | null = null;
      try {
        // Inside the 24-hour window any message is allowed, so the patient gets the professional card
        // with buttons at once, whatever Meta's review says, and it costs no credit.
        if (pro && (await hasRecentInbound(message.clinicId, to, new Date(Date.now() - CHAT_WINDOW_MS).toISOString()))) {
          const card = renderTemplate(pro.metaName, pro.params);
          const buttons = chatButtons(pro.buttons);
          let chat: { id: string } | null = null;
          try {
            chat = await provider.send({
              to,
              text: card,
              ...(buttons.length > 0 ? { interactive: { prompt: card, options: buttons } } : {}),
              ...from,
            });
          } catch {
            // The window may have just closed; the template below still reaches the patient.
          }
          // Only a failed send falls through to the template; once the card went out, a problem
          // saving that fact must not send the patient a second message.
          if (chat) {
            delivered = chat.id;
            await markMessageSent(message.id, chat.id, { sentAs: "chat" });
            return;
          }
        }
        const outbound = {
          to,
          text,
          ...(template
            ? {
                templateName: template,
                templateParams: message.templateParams ?? [],
                // Not yet on the professional version: try it first, the live one stays the fallback.
                ...(pro && template !== pro.metaName ? { upgrade: { templateName: pro.metaName, templateParams: pro.params } } : {}),
              }
            : {}),
          ...(message.interactive ? { interactive: message.interactive } : {}),
        };
        // A live own number never falls back to the ClinicTurn number; a failure shows in Messages.
        const sent = await provider.send({ ...outbound, ...from });
        delivered = sent.id;
        // Sent from the clinic's own number: Meta bills the clinic, so no ClinicTurn credit.
        const viaOwnNumber = Boolean(from.fromPhoneNumberId);
        await markMessageSent(message.id, sent.id, sent.templateUsed ? { sentTemplate: sent.templateUsed } : undefined);
        // Only automatic messages cost a credit; replies to a patient's own message are free.
        // Own number: Meta bills the clinic; keep its balance estimate and warn when it runs low.
        if (template && clinic && viaOwnNumber) {
          await chargeOwnNumberMessage(clinic, template).catch((error) => {
            console.error(`meta funds charge failed ${message.id}: ${error instanceof Error ? error.message : "unknown"}`);
          });
        }
        // A clinic's own number is billed by Meta to the clinic; the ClinicTurn number costs a credit.
        if (template && clinic && !viaOwnNumber) {
          try {
            await chargeSentMessage(clinic, template);
          } catch (error) {
            console.error(`credit charge failed ${message.id}: ${error instanceof Error ? error.message : "unknown"}`);
          }
        }
      } catch (error) {
        if (delivered) {
          // The patient already has it; only saving that (or the credit) failed. Never retry.
          await markMessageSent(message.id, delivered).catch(() => undefined);
          console.error(`whatsapp sent but not recorded ${message.id}`);
          throw new UnrecoverableError("Sent, but the status could not be saved");
        }
        const reason = error instanceof Error ? error.message.slice(0, 180) : "Send failed";
        // Meta stopped the clinic's own number for a payment problem: tell the owner at once.
        if (clinic && from.fromPhoneNumberId && (error as { metaCode?: string }).metaCode === "131042") {
          await ownNumberPaymentBlocked(clinic).catch(() => undefined);
        }
        await markMessageFailed(message.id, reason);
        const current = await findOutbound(messageId);
        if (current?.status === "failed") {
          const { pushAdminInbox, pushClinicInbox } = await import("../inbox.notify.ts");
          const failBody = [
            appointment ? `Token ${appointment.tokenNo} · ${appointment.patientName}` : "Outbound alert did not send",
            template ? `Template: ${template}` : null,
            reason,
          ]
            .filter(Boolean)
            .join(" · ");
          await pushClinicInbox({
            clinicId: message.clinicId,
            type: "whatsapp_failed",
            title: "WhatsApp send failed",
            body: appointment
              ? `Token ${appointment.tokenNo} · ${appointment.patientName}`
              : "An outbound alert did not send.",
            href: "/app/messages",
          });
          // Platform inbox keeps the real Meta/error line so ops can open the modal and act.
          await pushAdminInbox({
            clinicId: message.clinicId,
            type: "whatsapp_failed",
            title: "WhatsApp send failed",
            body: failBody,
            href: `/clinics/${message.clinicId}`,
          });
        }
        if ((current?.attempts ?? 3) >= 3 || current?.status === "failed") {
          throw new UnrecoverableError("Send failed");
        }
        throw new Error("Send failed");
      }
    },
    /** Answers a sender we cannot tie to a clinic. There is no clinic to log the message against. */
    /**
     * The booking page's one-time code. Always from the ClinicTurn number, even for a clinic live
     * on its own number, and never kept in the message log the desk reads.
     */
    async sendOtp(to: string, code: string) {
      return provider.send({ to, text: renderTemplate("booking_otp", [code]), templateName: "booking_otp", templateParams: [code], otpCode: code });
    },
    async replyUnrouted(to: string, text: string) {
      try {
        await provider.send({ to, text });
      } catch {
        console.error("whatsapp unrouted reply failed");
      }
    },
    recordDelivery(
      waMessageId: string,
      status: string,
      errors?: Array<{ code?: number; title?: string; message?: string }>,
    ) {
      const errorText =
        errors && errors.length > 0
          ? errors
              .map((row) =>
                [row.code != null ? `code ${row.code}` : null, row.title, row.message]
                  .filter(Boolean)
                  .join(": "),
              )
              .join(" · ")
          : null;
      if (status === "failed" || status === "undelivered") {
        console.error(`whatsapp delivery ${status} ${waMessageId}${errorText ? ` · ${errorText}` : ""}`);
      }
      return updateDeliveryStatus(waMessageId, status, errorText);
    },
    queueLink(clinicSlug: string, doctorId: string, tokenNo?: number) {
      if (tokenNo) return `${appBaseUrl}/q/${clinicSlug}/${doctorId}?token=${tokenNo}`;
      return `${appBaseUrl}/q/${clinicSlug}/${doctorId}`;
    },
    bookingLink(clinicSlug: string, doctorId?: string) {
      if (doctorId) return `${appBaseUrl}/q/${clinicSlug}/${doctorId}`;
      return `${appBaseUrl}/q/${clinicSlug}`;
    },
  };
}

export type NotificationService = ReturnType<typeof createNotificationService>;

/** Patient messages go out only while the clinic is active and its plan is current. */
export function clinicMaySend(clinic: ClinicRecord | undefined | null): clinic is ClinicRecord {
  if (!clinic || clinic.deletedAt || clinic.orgFrozen) return false;
  if (clinic.status && clinic.status !== "active") return false;
  return !isTrialExpired(clinic);
}
