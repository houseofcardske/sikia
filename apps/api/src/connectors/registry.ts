import type { Connector, HealthResult } from "./types.js";
import { emailConnector } from "./email.js";

// Placeholder connectors. Replace each with the real provider integration.
function stub(channel: Connector["channel"]): Connector {
  return {
    channel,
    async send() {
      throw new Error(channel + " connector not configured yet");
    },
    async healthCheck(): Promise<HealthResult> {
      return {
        state: "AMBER",
        reason: "Not configured yet",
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
