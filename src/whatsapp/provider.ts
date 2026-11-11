import { resolveTemplateName, templateBodies } from "./template-catalog.ts";

export type OutboundMessage = {
  to: string;
  templateName?: string;
  templateParams?: string[];
  text: string;
  fromPhoneNumberId?: string;
  /** Tappable choices. `text` still lists them, for phones or errors that fall back to plain text. */
  interactive?: { prompt: string; options: string[] };
};

export interface WhatsAppProvider {
  send(message: OutboundMessage): Promise<{ id: string }>;
}

export function renderTemplate(template: string, params: string[]): string {
  const name = resolveTemplateName(template);
  return params.reduce(
    (text, value, index) => text.replaceAll(`{{${index + 1}}}`, value),
    templateBodies[name] ?? templateBodies[template] ?? template,
  );
}
