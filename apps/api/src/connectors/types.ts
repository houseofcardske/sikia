export type HealthResult = {
  state: "GREEN" | "AMBER" | "RED";
  /** What is wrong, in plain words. */
  reason?: string;
  /** What to do about it, in plain words. */
  fix?: string;
  /** false when nobody has set this channel up yet. It is then not a fault. */
  configured?: boolean;
  checkedAt: string;
};

/** Extra details some channels need. Email uses both. */
export type SendOptions = {
  subject?: string | null;
  inReplyTo?: string | null;
};

export interface Connector {
  channel: "VOICE" | "WHATSAPP" | "MESSENGER" | "INSTAGRAM" | "EMAIL" | "SMS";
  /** Send one message. Throw on failure; the outbox retries with backoff. */
  send(to: string, body: string, opts?: SendOptions): Promise<void>;
  /** Cheap live test used by the health panel and by post-release checks. */
  healthCheck(): Promise<HealthResult>;
}
