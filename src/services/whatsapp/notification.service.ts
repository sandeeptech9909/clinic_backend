import { UnrecoverableError } from "bullmq";
import { findAppointment } from "../../repositories/appointment.repository.ts";
import { findClinicById } from "../../repositories/clinic.repository.ts";
import {
  enqueueOutbound,
  findOutbound,
  listRetryable,
  markMessageFailed,
  markMessageSent,
  updateDeliveryStatus,
} from "../../repositories/message.repository.ts";
import { renderTemplate, type WhatsAppProvider } from "../../whatsapp/provider.ts";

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
    }) {
      return enqueueOutbound({
        clinicId: input.clinicId,
        appointmentId: input.appointmentId,
        template: input.template,
        templateParams: input.params,
        to: input.to,
      });
    },
    async queueText(input: { clinicId: string; to: string; text: string; appointmentId?: string | null }) {
      return enqueueOutbound({
        clinicId: input.clinicId,
        appointmentId: input.appointmentId ?? null,
        template: null,
        body: input.text,
        to: input.to,
      });
    },
    async deliverQueued(clinicId?: string) {
      const pending = await listRetryable(clinicId);
      for (const message of pending) {
        try {
          await jobs.enqueue(message.id);
        } catch (error) {
          const text = error instanceof Error ? error.message : "";
          if (/already exists|duplicate|jobid/i.test(text)) continue;
          console.error(`whatsapp enqueue failed ${message.id}`);
          try {
            await this.sendOne(message.id);
          } catch {
            // sendOne already stored the failure on the message row.
          }
        }
      }
    },
    async sendOne(messageId: string) {
      const message = await findOutbound(messageId);
      if (!message || message.direction !== "out" || message.status === "sent" || message.status === "failed") return;
      const appointment = message.appointmentId ? await findAppointment(message.clinicId, message.appointmentId) : undefined;
      const clinic = await findClinicById(message.clinicId);
      // Never fall back to the clinic reception line — that mis-delivers patient templates.
      const to = ((message as { to?: string | null }).to || appointment?.patientPhone || "").trim();
      const text = message.template
        ? renderTemplate(message.template, message.templateParams ?? [])
        : (message.body ?? "");
      if (!to || !text) {
        await markMessageFailed(message.id, "Missing patient destination");
        throw new UnrecoverableError("Missing patient destination");
      }
      try {
        const sent = await provider.send({
          to,
          text,
          ...(message.template
            ? { templateName: message.template, templateParams: message.templateParams ?? [] }
            : {}),
          ...(clinic?.whatsappChannelType === "dedicated" && clinic.whatsappPhoneNumberId
            ? { fromPhoneNumberId: clinic.whatsappPhoneNumberId }
            : {}),
        });
        await markMessageSent(message.id, sent.id);
      } catch (error) {
        const reason = error instanceof Error ? error.message.slice(0, 180) : "Send failed";
        await markMessageFailed(message.id, reason);
        const current = await findOutbound(messageId);
        if (current?.status === "failed") {
          const { pushClinicInbox } = await import("../inbox.notify.ts");
          await pushClinicInbox({
            clinicId: message.clinicId,
            type: "whatsapp_failed",
            title: "WhatsApp send failed",
            body: appointment
              ? `Token ${appointment.tokenNo} · ${appointment.patientName}`
              : "An outbound alert did not send.",
            href: "/app/messages",
          });
        }
        if ((current?.attempts ?? 3) >= 3 || current?.status === "failed") {
          throw new UnrecoverableError("Send failed");
        }
        throw new Error("Send failed");
      }
    },
    recordDelivery(waMessageId: string, status: string) {
      return updateDeliveryStatus(waMessageId, status);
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
