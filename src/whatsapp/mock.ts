import type { OutboundMessage, WhatsAppProvider } from "./provider.ts";

export function createMockProvider(): WhatsAppProvider {
  return {
    async send(_message: OutboundMessage) {
      return { id: `mock_${crypto.randomUUID()}` };
    },
  };
}

export type { OutboundMessage };
