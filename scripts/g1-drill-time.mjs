// The drill's clock rules, pure so they can be tested. Everything is UTC
// milliseconds.
//
// The G1 cron fires at minutes 5, 15, ... 55 (a "tick"). What the drill must
// keep clear of is not a minute but two things: the cron run (a case's rows
// must not be dialled, and no fixture SQL may change what a run reads) and the
// hour boundaries, because Cloudflare's totals are hourly (the reconciliation
// needs outer boundaries nothing of the drill's touches).
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
/** A cron run is over within this long of its tick (the drill's cron-overlap case checks it). */
export const RUN_SPAN = 5 * MINUTE;
/** The update limiter allows one a minute per address: sends are at least this far apart. */
export const MIN_GAP = 61_000;
/** Nothing of the drill's runs within this long of an hour boundary: it neither starts within QUIET after one nor ends within QUIET before one. */
export const QUIET = 120_000;
/**
 * How long one drill call (a request, a d1 call) is assumed to take, for the
 * boundary rule and the tick lead. An assumption, not a measurement: a call may
 * take longer (wrangler's own timeout is 120 s). A sensitive case therefore
 * makes one call between its update and the deletion, and the final assessment
 * fails a case whose sensitive interval a run overlapped.
 */
export const OP_SPAN = 20_000;
/** SQL stays away from a tick this long before it, and until its run's summary is seen. */
export const TICK_LEAD = 15_000;

export const minuteStart = (ms) => Math.floor(ms / MINUTE) * MINUTE;
export const hourStart = (ms) => Math.floor(ms / HOUR) * HOUR;

/** The first cron tick strictly after `ms`. */
export function nextTick(ms) {
  let t = minuteStart(ms) + MINUTE;
  while (new Date(t).getUTCMinutes() % 10 !== 5) t += MINUTE;
  return t;
}

/** The last cron tick at or before `ms`. */
export function lastTick(ms) {
  if (!Number.isFinite(new Date(ms).getTime())) return null;
  let t = minuteStart(ms);
  while (new Date(t).getUTCMinutes() % 10 !== 5) t -= MINUTE;
  return t;
}

/** The first hour boundary strictly after `ms`. */
export const nextHour = (ms) => hourStart(ms) + HOUR;

/**
 * The earliest time at or after `now` from which a call of `span` ms keeps
 * clear of every hour boundary: it neither starts within QUIET after one nor
 * ends within QUIET before one.
 */
export function clearOfBoundary(now, span = OP_SPAN) {
  let t = now;
  for (;;) {
    const h = nextHour(t - QUIET - 1);
    // h is the first boundary with h + QUIET > t. The call [t, t + span] must end before h - QUIET, or start after h + QUIET.
    if (t + span > h - QUIET && t < h + QUIET) t = h + QUIET;
    else return t;
  }
}

export const iso = (ms) => (ms == null ? "-" : new Date(ms).toISOString().replace(/\.\d+Z$/, "Z"));

/** As `iso`, with the milliseconds: for the deadlines, which a second's rounding would hide. */
export const isoMs = (ms) => (ms == null ? "-" : new Date(ms).toISOString());

/**
 * The G1 ticks whose summaries a run must have seen in time: every tick from
 * the one the tail was ready for, to the last whose deadline (RUN_SPAN after
 * it) had passed when the tail was stopped. Null when there is none.
 */
export function requiredTicks(tailReady, stopped) {
  if (!Number.isFinite(tailReady) || !Number.isFinite(stopped)) return null;
  const from = nextTick(tailReady - 1);
  const to = lastTick(stopped - RUN_SPAN);
  return to >= from ? { from, to } : null;
}
