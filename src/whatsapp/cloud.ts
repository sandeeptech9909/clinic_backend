import type { OutboundMessage, WhatsAppProvider } from "./provider.ts";

export function createCloudProvider(input: { token: string; phoneNumberId: string }): WhatsAppProvider {
  return {
    async send(message: OutboundMessage) {
      const senderPhoneId = message.fromPhoneNumberId || input.phoneNumberId;
      const response = await fetch(`https://graph.facebook.com/v22.0/${senderPhoneId}/messages`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${input.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: message.to.replace(/^\+/, ""),
          type: "text",
          text: { preview_url: false, body: message.text },
        }),
        // Never let a stuck Meta connection hold a queue worker forever.
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        // The error body can echo the recipient number, so only the status and Meta error code are kept.
        const code = readErrorCode(await response.json().catch(() => null));
        console.error(`WhatsApp Cloud API error: status ${response.status}${code ? ` code ${code}` : ""}`);
        throw new Error(`WhatsApp API failed (${response.status})`);
      }
      const payload: unknown = await response.json();
      const id = readMessageId(payload);
      if (!id) throw new Error("Failed to read message ID from Meta response");
      return { id };
    },
  };
}

function readMessageId(payload: unknown) {
  if (!payload || typeof payload !== "object" || !("messages" in payload)) return undefined;
  const messages = payload.messages;
  if (!Array.isArray(messages)) return undefined;
  const first = messages[0];
  if (!first || typeof first !== "object" || !("id" in first) || typeof first.id !== "string") return undefined;
  return first.id;
}

function readErrorCode(payload: unknown) {
  if (!payload || typeof payload !== "object" || !("error" in payload)) return undefined;
  const error = payload.error;
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  return typeof error.code === "number" || typeof error.code === "string" ? String(error.code) : undefined;
}
