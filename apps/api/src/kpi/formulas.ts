export type CallRow = {
  answered: boolean;
  waitSecs: number;
  talkSecs: number;
  holdSecs: number;
  wrapSecs: number;
};

const pct = (n: number, d: number) => (d === 0 ? 0 : (n / d) * 100);

/** Service level: answered within target seconds / calls offered. */
export const serviceLevel = (calls: CallRow[], targetSecs: number) =>
  pct(calls.filter((c) => c.answered && c.waitSecs <= targetSecs).length, calls.length);

/** Abandon rate: unanswered / offered. Calls abandoned in under ignoreSecs can be excluded. */
export const abandonRate = (calls: CallRow[], ignoreSecs = 0) => {
  const counted = calls.filter((c) => c.answered || c.waitSecs >= ignoreSecs);
  return pct(counted.filter((c) => !c.answered).length, counted.length);
};

/** Average speed of answer, in seconds. */
export const asa = (calls: CallRow[]) => {
  const a = calls.filter((c) => c.answered);
  return a.length === 0 ? 0 : a.reduce((s, c) => s + c.waitSecs, 0) / a.length;
};

/** Average handle time: talk + hold + after-call work, in seconds. */
export const aht = (calls: CallRow[]) => {
  const a = calls.filter((c) => c.answered);
  return a.length === 0
    ? 0
    : a.reduce((s, c) => s + c.talkSecs + c.holdSecs + c.wrapSecs, 0) / a.length;
};
