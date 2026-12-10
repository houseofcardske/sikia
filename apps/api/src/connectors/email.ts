import type { Connector, HealthResult } from "./types.js";

export const emailConnector: Connector = {
  channel: "EMAIL",

  async send(to: string, body: string): Promise<void> {
    // Placeholder: logs instead of sending. Replace with a real email provider later.
    console.log(`[email] to=${to} body=${body}`);
  },

  async healthCheck(): Promise<HealthResult> {
    return { state: "GREEN", checkedAt: new Date().toISOString() };
  },
};