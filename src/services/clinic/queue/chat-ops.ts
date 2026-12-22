import { cachedRead } from "../../../lib/sync-cache.ts";
import { type StaffRecord, planLimitsFor } from "../../../domain.ts";
import { clinicOf } from "../../../lib/access.ts";
import { AppError } from "../../../lib/errors.ts";
import { assertRateLimit } from "../../../lib/rate-limit.ts";
import { maskPhone } from "../../../lib/phone.ts";
import { writeAudit } from "../../../repositories/audit.repository.ts";
import { findClinicById } from "../../../repositories/clinic.repository.ts";
import { chatPhones, listMessages, recentInboundPhones } from "../../../repositories/message.repository.ts";
import { CACHE_TTL_MS, assertDesk, chatThread, type QueueContext } from "./shared.ts";

/** The WhatsApp inbox at the desk: replying and reading chats. */
export function createChatOps(ctx: QueueContext) {
  const { notifications } = ctx;
  return {
    /**
     * A person at the desk answers a patient in the chat. WhatsApp only allows free text within
     * 24 hours of the patient's last message, so older chats are refused instead of failing silently.
     */
    async replyInChat(staff: StaffRecord, input: { thread: string; text: string }) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic || !planLimitsFor(clinic).allowDedicatedWhatsApp) {
        throw new AppError(403, "Replying on WhatsApp is included on Pro and Enterprise plans.");
      }
      if (!clinic.chatRepliesAllowed) {
        throw new AppError(403, "Typing messages to patients is off for this clinic until ClinicTurn approves it. Please call the patient.");
      }
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const phone = (await recentInboundPhones(clinic.id, since)).find((row) => chatThread(clinic.id, row) === input.thread);
      if (!phone) {
        throw new AppError(409, "WhatsApp allows a typed reply only within 24 hours of the patient's last message. Please call the patient instead.");
      }
      const queued = await notifications.queueText({ clinicId: clinic.id, to: phone, text: input.text.trim(), author: "desk" });
      await notifications.deliverQueued(clinic.id);
      return { ok: true as const, id: queued.id };
    },

    /** The full number behind a chat, for calling the patient. Rate limited and audited like a patient reveal. */
    async revealChatPhone(staff: StaffRecord, thread: string) {
      assertDesk(staff);
      await assertRateLimit(`reveal:${staff.id}`, 60, 60 * 60_000);
      const clinicId = clinicOf(staff);
      const phone = (await chatPhones(clinicId)).find((row) => chatThread(clinicId, row) === thread);
      if (!phone) throw new AppError(404, "Chat not found");
      await writeAudit({ clinicId, actor: staff.id, action: "reveal_phone", entity: "chat", entityId: thread });
      return { phone };
    },

    async messages(staff: StaffRecord) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic || !planLimitsFor(clinic).allowDedicatedWhatsApp) {
        throw new AppError(403, "WhatsApp message log is included on Pro and Enterprise plans.");
      }
      // Phone numbers are masked in every staff-facing response; revealing one is audited.
      return cachedRead(clinic.id, ["messages"], "messages", CACHE_TTL_MS, async () =>
        (await listMessages(clinic.id)).map((row) => ({
          ...row,
          thread: row.to ? chatThread(clinic.id, row.to) : null,
          to: row.to ? maskPhone(row.to) : row.to,
        })),
      );
    },
  };
}
