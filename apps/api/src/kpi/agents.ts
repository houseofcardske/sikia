/** Midnight at the start of today in the given time zone, as a real instant. */
export function startOfToday(timeZone: string, now: Date = new Date()): Date {
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const midnightAsUtc = new Date(ymd + "T00:00:00Z");
  const offset = new Date(now.toLocaleString("en-US", { timeZone })).getTime() - new Date(now.toLocaleString("en-US", { timeZone: "UTC" })).getTime();
  return new Date(midnightAsUtc.getTime() - offset);
}

type Msg = { direction: string; createdAt: Date };

/**
 * First reply time: from the customer's first message to the first answer after it.
 * Returns null when the customer wrote but nobody has answered yet.
 */
export function firstReply(msgs: Msg[]): { secs: number; repliedAt: Date } | null {
  const firstIn = msgs.find((m) => m.direction === "INBOUND");
  if (!firstIn) return null;
  const reply = msgs.find((m) => m.direction === "OUTBOUND" && m.createdAt.getTime() > firstIn.createdAt.getTime());
  if (!reply) return null;
  return { secs: Math.round((reply.createdAt.getTime() - firstIn.createdAt.getTime()) / 1000), repliedAt: reply.createdAt };
}

export const average = (xs: number[]): number | null =>
  xs.length === 0 ? null : Math.round(xs.reduce((a, b) => a + b, 0) / xs.length);
