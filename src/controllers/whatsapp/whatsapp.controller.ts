import { randomUUID } from "node:crypto";
import type { StaffRecord } from "../../domain.ts";
import type { createBotService } from "../../services/whatsapp/bot.service.ts";
import type { NotificationService } from "../../services/whatsapp/notification.service.ts";

type BotService = ReturnType<typeof createBotService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createWhatsAppController(
  bot: BotService,
  notifications: NotificationService,
  actor: ActorFn,
) {
  return {
    webhook: async (body: {
      messages?: Array<{
        id: string;
        from: string;
        text: { body: string };
        phoneNumberId?: string;
        displayPhoneNumber?: string;
        label?: string;
        kind?: string;
        replyTo?: string;
      }>;
      statuses?: Array<{
        id: string;
        status: string;
        errors?: Array<{ code?: number; title?: string; message?: string }>;
      }>;
    }) => {
      for (const status of body.statuses ?? []) {
        await notifications.recordDelivery(status.id, status.status, status.errors);
      }
      const replies: string[] = [];
      for (const message of body.messages ?? []) {
        replies.push(
          await bot.handle(message.from, message.text.body, message.id, {
            phoneNumberId: message.phoneNumberId,
            displayPhoneNumber: message.displayPhoneNumber,
            label: message.label,
            replyTo: message.replyTo,
          }, message.kind ?? "text"),
        );
      }
      return { ok: true as const, replies };
    },
    simulate: async (header: string | undefined, phone: string, text: string) => {
      await actor(header);
      const reply = await bot.handle(phone, text, `sim_${randomUUID()}`);
      return { reply };
    },
  };
}
