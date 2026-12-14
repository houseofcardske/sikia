import type { Connector, HealthResult } from "./types.js";
import { emailConnector } from "./email.js";

// Placeholder connectors. Replace each with the real provider integration.
function stub(channel: Connector["channel"]): Connector {
  return {
    channel,
    async send() {
      throw new Error(channel + " is not set up yet");
    },
    async healthCheck(): Promise<HealthResult> {
      return {
        state: "AMBER",
        configured: false,
        reason: "Not set up yet.",
        checkedAt: new Date().toISOString(),
      };
    },
  };
}

export const connectors: Connector[] = [
  stub("VOICE"),
  stub("WHATSAPP"),
  stub("MESSENGER"),
  stub("INSTAGRAM"),
  emailConnector,
  stub("SMS"),
];
