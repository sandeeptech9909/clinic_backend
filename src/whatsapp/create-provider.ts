import type { Env } from "../config/env.ts";
import { createCloudProvider } from "./cloud.ts";
import { createMockProvider } from "./mock.ts";
import type { WhatsAppProvider } from "./provider.ts";

export function createWhatsAppProvider(env: Env): WhatsAppProvider {
  if (env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID) {
    return createCloudProvider({ token: env.WHATSAPP_TOKEN, phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID });
  }
  return createMockProvider();
}
