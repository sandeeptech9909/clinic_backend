import {
  fallbackParams,
  TEMPLATE_SEND_FALLBACKS,
  logicalTemplateName,
  resolveTemplateName,
} from "./template-catalog.ts";
import type { OutboundMessage, WhatsAppProvider } from "./provider.ts";

const TEMPLATE_LANGUAGES = ["en", "en_US"];
/** Meta codes that mean this template name or language is not approved. */
const MISSING_TEMPLATE = new Set(["132000", "132001", "132005", "132007", "132012"]);

/** Meta refused a template because it is not approved (or does not exist) on the sending account. */
export function isMissingTemplateError(error: unknown) {
  return error instanceof WhatsAppSendError && Boolean(error.metaCode && MISSING_TEMPLATE.has(error.metaCode));
}

export class WhatsAppSendError extends Error {
  readonly status: number;
  readonly metaCode: string | undefined;
  constructor(status: number, metaCode: string | undefined, detail?: string) {
    super(
      detail?.trim() ||
        `WhatsApp API failed (${status}${metaCode ? ` code ${metaCode}` : ""})`,
    );
    this.status = status;
    this.metaCode = metaCode;
  }
}

function templateCandidates(name: string): string[] {
  // Queued rows already store the Meta name (live or *_pro). Live names get their legacy fallbacks;
  // a redesigned *_pro name falls back to the previous approved *_pro (same values).
  const primary = name.trim();
  const logical = logicalTemplateName(primary);
  const extras = TEMPLATE_SEND_FALLBACKS[primary] ?? (primary === logical || primary === resolveTemplateName(logical)
    ? TEMPLATE_SEND_FALLBACKS[logical] ?? []
    : []);
  return [primary, ...extras.filter((item) => item !== primary)];
}

export function createCloudProvider(input: { token: string; phoneNumberId: string }): WhatsAppProvider {
  return {
    async send(message: OutboundMessage) {
      const senderPhoneId = message.fromPhoneNumberId || input.phoneNumberId;
      if (message.templateName && message.upgrade) {
        // The professional version, then the previous approved one while a redesign waits for Meta.
        for (const upgradeName of templateCandidates(message.upgrade.templateName)) {
          for (const language of TEMPLATE_LANGUAGES) {
            try {
              const sent = await post(
                input.token,
                senderPhoneId,
                templateBody({ ...message, templateName: upgradeName, templateParams: message.upgrade.templateParams }, language),
              );
              return { ...sent, templateUsed: upgradeName };
            } catch (error) {
              // Not approved yet (or refused for this language): the live template below still goes out.
              if (!(error instanceof WhatsAppSendError) || error.status >= 500 || error.status === 0) throw error;
            }
          }
        }
      }
      if (message.templateName) {
        let lastMissing: WhatsAppSendError | undefined;
        for (const templateName of templateCandidates(message.templateName)) {
          const templateParams = templateName === message.templateName ? (message.templateParams ?? []) : fallbackParams(message.templateName, templateName, message.templateParams ?? []);
          // A fallback that cannot say the same thing truthfully is skipped.
          if (!templateParams) continue;
          for (const language of TEMPLATE_LANGUAGES) {
            try {
              return await post(
                input.token,
                senderPhoneId,
                templateBody({ ...message, templateName, templateParams }, language),
              );
            } catch (error) {
              if (error instanceof WhatsAppSendError && error.metaCode && MISSING_TEMPLATE.has(error.metaCode)) {
                lastMissing = error;
                continue;
              }
              throw error;
            }
          }
        }
        // Do NOT fall back to freeform text for templates. Cold walk-in numbers have no 24h
        // session, Meta may accept the text, then never deliver — desk sees "sent" with no ticket.
        if (lastMissing) {
          throw new WhatsAppSendError(
            lastMissing.status,
            lastMissing.metaCode,
            "WhatsApp template is not approved on Meta yet (or was deleted). Approve it in Admin → WhatsApp templates, then retry.",
          );
        }
        throw new WhatsAppSendError(
          400,
          "132001",
          "WhatsApp template is not approved on Meta yet. Approve it in Admin → WhatsApp templates, then retry.",
        );
      }
      if (message.interactive) {
        try {
          return await post(input.token, senderPhoneId, interactiveBody(message));
        } catch (error) {
          // Text still carries every choice as a number the bot understands.
          if (!(error instanceof WhatsAppSendError) || error.status !== 400) throw error;
        }
      }
      return await post(input.token, senderPhoneId, textBody(message));
    },
  };
}

export function templateBody(message: OutboundMessage, language: string) {
  const parameters = (message.templateParams ?? []).map((value) => ({
    type: "text" as const,
    text: templateParam(value),
  }));
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: digits(message.to),
    type: "template",
    template: {
      name: message.templateName,
      language: { code: language },
      ...(parameters.length > 0
        ? {
            components: [
              { type: "body", parameters },
              // A one-time code also goes on the template's Copy code button.
              ...(message.otpCode ? [{ type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: message.otpCode }] }] : []),
            ],
          }
        : {}),
    },
  };
}

/** Meta allows up to 3 buttons (20 characters) or 10 list rows (24 characters, 72 for the description). */
export function interactiveBody(message: OutboundMessage) {
  const reply = message.interactive;
  const options = (reply?.options ?? []).slice(0, 10).map((option, index) =>
    typeof option === "string"
      ? { id: `opt_${index + 1}`, title: option, description: undefined }
      : { id: option.id.slice(0, 200), title: option.title, description: option.description },
  );
  const body = { text: (reply?.prompt ?? message.text).slice(0, 1024) };
  const header = reply?.header?.trim() ? { header: { type: "text", text: reply.header.trim().slice(0, 60) } } : {};
  const footer = reply?.footer?.trim() ? { footer: { text: reply.footer.trim().slice(0, 60) } } : {};
  const useButtons = options.length <= 3 && options.every((option) => !option.description);
  const action = useButtons
    ? {
        buttons: options.map((option) => ({ type: "reply", reply: { id: option.id, title: option.title.slice(0, 20) } })),
      }
    : {
        button: (reply?.button ?? "Choose").slice(0, 20),
        sections: [
          {
            rows: options.map((option) => ({
              id: option.id,
              title: option.title.slice(0, 24),
              ...(option.description ? { description: option.description.slice(0, 72) } : {}),
            })),
          },
        ],
      };
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: digits(message.to),
    type: "interactive",
    interactive: { type: useButtons ? "button" : "list", ...header, body, ...footer, action },
  };
}

export function textBody(message: OutboundMessage) {
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: digits(message.to),
    type: "text",
    text: { preview_url: false, body: message.text.slice(0, 4096) },
  };
}

/** WhatsApp template parameters reject newlines, tabs, and empty text. */
export function templateParam(value: string) {
  const clean = value.replace(/[\n\r\t]+/g, " ").replace(/ {5,}/g, "    ").trim();
  return (clean || "-").slice(0, 900);
}

function digits(to: string) {
  return to.replace(/\D/g, "");
}

async function post(token: string, senderPhoneId: string, body: unknown) {
  // Digits-only IDs only — never interpolate raw owner-supplied strings into the Graph path.
  if (!/^\d{6,30}$/.test(senderPhoneId)) {
    throw new Error("Invalid WhatsApp phone number id");
  }
  const response = await fetch(`https://graph.facebook.com/v22.0/${encodeURIComponent(senderPhoneId)}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    const code = readErrorCode(await response.json().catch(() => null));
    console.error(`WhatsApp Cloud API error: status ${response.status}${code ? ` code ${code}` : ""}`);
    throw new WhatsAppSendError(response.status, code);
  }
  const payload: unknown = await response.json();
  const id = readMessageId(payload);
  if (!id) throw new Error("Failed to read message ID from Meta response");
  return { id };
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
