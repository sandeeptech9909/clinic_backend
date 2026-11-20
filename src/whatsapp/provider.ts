import { resolveTemplateName, templateBodies } from "./template-catalog.ts";

export type OutboundMessage = {
  to: string;
  templateName?: string;
  templateParams?: string[];
  text: string;
  fromPhoneNumberId?: string;
  /** Tappable choices. `text` still lists them, for phones or errors that fall back to plain text. */
  interactive?: InteractiveReply;
  /**
   * Try this (the professional *_pro template) first. While Meta has not approved it, the send falls
   * back to `templateName`, so a message is never lost waiting for review.
   */
  upgrade?: { templateName: string; templateParams: string[] };
  /** An authentication template: the code also fills its Copy code button. */
  otpCode?: string;
};

/**
 * A tappable choice. A plain string is a numbered answer ("2. Tue 3 Nov"); an object with an
 * `id` starting `kw:` is an action the bot reads by id, whatever language the title is in.
 */
export type ReplyOption = string | { id: string; title: string; description?: string };

export type InteractiveReply = {
  prompt: string;
  options: ReplyOption[];
  /** Bold line above the message (60 characters). */
  header?: string;
  /** Small grey line under the message (60 characters). */
  footer?: string;
  /** Label of the button that opens a list of more than 3 choices (20 characters). */
  button?: string;
};

export function optionTitle(option: ReplyOption) {
  return typeof option === "string" ? option : option.title;
}

export interface WhatsAppProvider {
  /** `templateUsed` names the template Meta accepted, when it was the upgrade. */
  send(message: OutboundMessage): Promise<{ id: string; templateUsed?: string }>;
}

export function renderTemplate(template: string, params: string[]): string {
  const name = resolveTemplateName(template);
  return params.reduce(
    (text, value, index) => text.replaceAll(`{{${index + 1}}}`, value),
    templateBodies[name] ?? templateBodies[template] ?? template,
  );
}
