const pct = (n, d) => (d === 0 ? 0 : (n / d) * 100);
/** Service level: answered within target seconds / calls offered. */
export const serviceLevel = (calls, targetSecs) => pct(calls.filter((c) => c.answered && c.waitSecs <= targetSecs).length, calls.length);
/** Abandon rate: unanswered / offered. Calls abandoned in under ignoreSecs can be excluded. */
export const abandonRate = (calls, ignoreSecs = 0) => {
    const counted = calls.filter((c) => c.answered || c.waitSecs >= ignoreSecs);
    return pct(counted.filter((c) => !c.answered).length, counted.length);
};
/** Average speed of answer, in seconds. */
export const asa = (calls) => {
    const a = calls.filter((c) => c.answered);
    return a.length === 0 ? 0 : a.reduce((s, c) => s + c.waitSecs, 0) / a.length;
};
/** Average handle time: talk + hold + after-call work, in seconds. */
export const aht = (calls) => {
    const a = calls.filter((c) => c.answered);
    return a.length === 0
        ? 0
        : a.reduce((s, c) => s + c.talkSecs + c.holdSecs + c.wrapSecs, 0) / a.length;
};
