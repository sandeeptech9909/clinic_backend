export type WhatsAppInbound = {
  id: string;
  from: string;
  text: { body: string };
  phoneNumberId?: string;
  displayPhoneNumber?: string;
};
export type WhatsAppStatus = { id: string; status: string };

export function readWhatsAppEvents(body: unknown) {
  const messages: WhatsAppInbound[] = [];
  const statuses: WhatsAppStatus[] = [];
  if (!body || typeof body !== "object") return { messages, statuses };
  collect(body, messages, statuses);
  const entry = "entry" in body ? body.entry : undefined;
  if (!Array.isArray(entry)) return { messages, statuses };
  for (const item of entry) {
    if (!item || typeof item !== "object" || !("changes" in item) || !Array.isArray(item.changes)) continue;
    for (const change of item.changes) {
      if (!change || typeof change !== "object" || !("value" in change)) continue;
      collect(change.value, messages, statuses);
    }
  }
  return { messages, statuses };
}

function collect(value: unknown, messages: WhatsAppInbound[], statuses: WhatsAppStatus[]) {
  if (!value || typeof value !== "object") return;
  const metadata = "metadata" in value && value.metadata && typeof value.metadata === "object" ? value.metadata : undefined;
  const phoneNumberId =
    metadata && "phone_number_id" in metadata && typeof metadata.phone_number_id === "string"
      ? metadata.phone_number_id
      : undefined;
  const displayPhoneNumber =
    metadata && "display_phone_number" in metadata && typeof metadata.display_phone_number === "string"
      ? metadata.display_phone_number
      : undefined;

  if ("messages" in value && Array.isArray(value.messages)) {
    for (const message of value.messages) {
      if (!message || typeof message !== "object") continue;
      if (!("id" in message) || typeof message.id !== "string") continue;
      if (!("from" in message) || typeof message.from !== "string") continue;
      if (!("text" in message) || !message.text || typeof message.text !== "object") continue;
      if (!("body" in message.text) || typeof message.text.body !== "string") continue;
      messages.push({
        id: message.id,
        from: message.from,
        text: { body: message.text.body },
        phoneNumberId,
        displayPhoneNumber,
      });
    }
  }
  if ("statuses" in value && Array.isArray(value.statuses)) {
    for (const status of value.statuses) {
      if (!status || typeof status !== "object") continue;
      if (!("id" in status) || typeof status.id !== "string") continue;
      if (!("status" in status) || typeof status.status !== "string") continue;
      statuses.push({ id: status.id, status: status.status });
    }
  }
}
