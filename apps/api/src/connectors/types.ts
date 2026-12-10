export type HealthResult = {
  state: "GREEN" | "AMBER" | "RED";
  reason?: string;
  checkedAt: string;
};

export interface Connector {
  channel: "VOICE" | "WHATSAPP" | "MESSENGER" | "INSTAGRAM" | "EMAIL" | "SMS";
  /** Send one message. Throw on failure; the outbox retries with backoff. */
  send(to: string, body: string): Promise<void>;
  /** Cheap live test used by the health panel and by post-release checks. */
  healthCheck(): Promise<HealthResult>;
}
