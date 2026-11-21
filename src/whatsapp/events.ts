export type WhatsAppInbound = {
  id: string;
  from: string;
  text: { body: string };
  /** What the patient saw on a tapped button, for the desk's message log (the bot reads `text`). */
  label?: string;
  /** "text" for anything the bot can read (typed text, a tapped button or list row). */
  kind?: InboundKind;
  /** The message a tapped template button belongs to (Meta's context.id), so the bot knows which visit it was about. */
  replyTo?: string;
  phoneNumberId?: string;
  displayPhoneNumber?: string;
};
export type WhatsAppStatus = {
  id: string;
  status: string;
  /** Meta failure codes when status is failed / undeliverable. */
  errors?: Array<{ code?: number; title?: string; message?: string; href?: string }>;
  recipientId?: string;
};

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

export type InboundKind = "text" | "image" | "audio" | "video" | "document" | "location" | "sticker" | "contacts" | "other";

const MEDIA_KINDS = new Set<InboundKind>(["image", "audio", "video", "document", "location", "sticker", "contacts"]);

const MEDIA_LABELS: Record<InboundKind, string> = {
  text: "",
  image: "[photo]",
  audio: "[voice note]",
  video: "[video]",
  document: "[document]",
  location: "[location]",
  sticker: "[sticker]",
  contacts: "[contact card]",
  other: "[unsupported message]",
};

/** What a patient sent that is not text, so it can be logged and answered instead of dropped. */
function mediaKind(message: object): InboundKind | undefined {
  const type = "type" in message && typeof message.type === "string" ? message.type : undefined;
  if (!type || type === "text" || type === "button" || type === "interactive") return undefined;
  if (type === "voice") return "audio";
  return MEDIA_KINDS.has(type as InboundKind) ? (type as InboundKind) : "other";
}

function inboundText(message: object): string | undefined {
  if ("text" in message && message.text && typeof message.text === "object" && "body" in message.text && typeof message.text.body === "string") {
    return message.text.body;
  }
  if ("button" in message && message.button && typeof message.button === "object" && "text" in message.button && typeof message.button.text === "string") {
    return message.button.text;
  }
  if ("interactive" in message && message.interactive && typeof message.interactive === "object") {
    const interactive = message.interactive;
    const button = "button_reply" in interactive ? interactive.button_reply : undefined;
    const list = "list_reply" in interactive ? interactive.list_reply : undefined;
    const reply = button ?? list;
    // An action button carries its meaning in the id, so a Hindi title still works.
    if (reply && typeof reply === "object" && "id" in reply && typeof reply.id === "string" && reply.id.startsWith("kw:")) {
      return reply.id.slice(3);
    }
    // A row that names its visit ("do:cancel:<visit>") keeps its meaning whenever it is tapped.
    if (reply && typeof reply === "object" && "id" in reply && typeof reply.id === "string" && /^do:[a-z]+(:[A-Za-z0-9-]{1,64})?$/.test(reply.id)) {
      return reply.id;
    }
    if (reply && typeof reply === "object" && "title" in reply && typeof reply.title === "string") return reply.title;
  }
  return undefined;
}

/** The title of a tapped bot button, when the bot reads its id instead. */
function tappedTitle(message: object): string | undefined {
  if (!("interactive" in message) || !message.interactive || typeof message.interactive !== "object") return undefined;
  const interactive = message.interactive;
  const reply = ("button_reply" in interactive ? interactive.button_reply : undefined) ?? ("list_reply" in interactive ? interactive.list_reply : undefined);
  return reply && typeof reply === "object" && "title" in reply && typeof reply.title === "string" ? reply.title : undefined;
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
      const body = inboundText(message);
      const media = body ? undefined : mediaKind(message);
      if (!body && !media) continue;
      const label = tappedTitle(message);
      const replyTo =
        "context" in message && message.context && typeof message.context === "object" && "id" in message.context && typeof message.context.id === "string"
          ? message.context.id
          : undefined;
      messages.push({
        id: message.id,
        from: message.from,
        text: { body: body ?? MEDIA_LABELS[media ?? "other"] },
        ...(label && label !== body ? { label } : {}),
        ...(replyTo ? { replyTo } : {}),
        kind: media ?? "text",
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
      const errors =
        "errors" in status && Array.isArray(status.errors)
          ? status.errors.flatMap((item: unknown) => {
              if (!item || typeof item !== "object") return [];
              return [
                {
                  code: "code" in item && typeof item.code === "number" ? item.code : undefined,
                  title: "title" in item && typeof item.title === "string" ? item.title : undefined,
                  message: "message" in item && typeof item.message === "string" ? item.message : undefined,
                  href: "href" in item && typeof item.href === "string" ? item.href : undefined,
                },
              ];
            })
          : undefined;
      const recipientId =
        "recipient_id" in status && typeof status.recipient_id === "string" ? status.recipient_id : undefined;
      statuses.push({ id: status.id, status: status.status, errors, recipientId });
    }
  }
}
