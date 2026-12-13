// ─────────────────────────────────────────────────────────────────────────────
// SIGNAL TRACKER — tracker.js
// Grades every futures signal as WON / LOST / EXPIRED, live, while the scanner
// runs.
//
// Why live polling: Schwab's API has no historical candles for futures, so a
// signal can't be graded after the fact from Schwab data. Instead, once a
// minute, this asks Schwab for a quote on each contract that has an open
// signal and keeps the highest and lowest price seen since the entry.
//
// Wicks between polls: the quote carries the session high/low. If the session
// high went UP since the last poll, price reached that new high in between,
// so it counts — even if the last price has already pulled back. Same for the
// low. A wick that doesn't set a new session extreme can still be missed
// between polls, which is why the poll runs every minute.
//
// Rules (same as scripts/grade_signals.py, so live and backfilled results
// line up):
//   • Long  (BUY):  LOST if price <= stop, WON if price >= target
//   • Short (SELL): LOST if price >= stop, WON if price <= target
//   • Stop and target both reached in the same poll → counted as LOST
//     (we can't tell which came first, so assume the worse one)
//   • Neither by expiry (0DTE = 4:00 PM ET same day, 1DTE = next trading
//     day 4:00 PM, etc.) → EXPIRED, closed at the last price
//
// Every graded signal is appended to signal_results.jsonl (never trimmed).
// Nothing is posted to Discord and no Claude API call is made — this only
// uses Schwab quotes, and only while a signal is open.
// ─────────────────────────────────────────────────────────────────────────────

import fs from "fs/promises";
import path from "path";
import { fetchQuotes } from "./schwab.js";

const POLL_MS = (parseInt(process.env.TRACKER_POLL_SECONDS) || 60) * 1000;
const EXPIRE_ET_MINUTES = 16 * 60; // 4:00 PM ET

// Dollars per 1.00 point move, per contract
const POINT_VALUE = { ES: 50, NQ: 20, MES: 5, MNQ: 2, YM: 5, RTY: 50 };

export function contractRoot(ticker) {
  // "/NQZ26" -> "NQ", "/MESH27" -> "MES"
  const m = /^\/([A-Z]+?)[FGHJKMNQUVXZ]\d{2}$/.exec(ticker || "");
  return m ? m[1] : (ticker || "").replace("/", "");
}

export function num(v) {
  if (typeof v === "number") return v;
  const m = /-?[\d,]+\.?\d*/.exec(String(v ?? ""));
  return m ? parseFloat(m[0].replace(/,/g, "")) : NaN;
}

function etParts(date) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York", hour12: false,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", weekday: "short",
    }).formatToParts(date).map(x => [x.type, x.value])
  );
  return {
    ymd: `${p.year}-${p.month}-${p.day}`,
    minutes: (parseInt(p.hour) % 24) * 60 + parseInt(p.minute),
    weekday: p.weekday,
  };
}

// Trading days the signal stays open: "0DTE" -> 0, "1DTE" -> 1, "5DTE" -> 5
function dteOf(signal) {
  const m = /(\d+)\s*DTE/i.exec(signal.expiry || "");
  return m ? parseInt(m[1]) : 0;
}

// Has the signal passed 4:00 PM ET on its last trading day?
export function isExpired(signal, now = new Date()) {
  let d = new Date(signal.ts);
  let left = dteOf(signal);
  // walk forward `left` weekdays from the signal's ET date
  while (left > 0) {
    d = new Date(d.getTime() + 24 * 3600 * 1000);
    const wd = etParts(d).weekday;
    if (wd !== "Sat" && wd !== "Sun") left--;
  }
  const expiryDay = etParts(d).ymd;
  const n = etParts(now);
  return n.ymd > expiryDay || (n.ymd === expiryDay && n.minutes >= EXPIRE_ET_MINUTES);
}

// Pure grading step — given the signal and the price range seen since the
// last check, decide if it's resolved. Exported so it can be unit-tested.
export function gradeStep(signal, lo, hi) {
  const entry = num(signal.price), stop = num(signal.stop), target = num(signal.target);
  const isLong = signal.side === "BUY";
  const hitStop   = isLong ? lo <= stop   : hi >= stop;
  const hitTarget = isLong ? hi >= target : lo <= target;
  if (hitStop)   return { status: "lost", exitPrice: stop, sameBar: hitTarget };
  if (hitTarget) return { status: "won",  exitPrice: target, sameBar: false };
  return null;
}

export function buildResult(signal, status, exitPrice, now = new Date()) {
  const entry = num(signal.price);
  const isLong = signal.side === "BUY";
  const dir = isLong ? 1 : -1;
  const root = contractRoot(signal.ticker);
  const pts = +(dir * (exitPrice - entry)).toFixed(2);
  const hi = signal.trackHigh ?? entry, lo = signal.trackLow ?? entry;
  return {
    status,
    resolvedPrice: exitPrice,
    resolvedAt: now.toISOString(),
    minutesOpen: Math.round((now - new Date(signal.ts)) / 60000),
    pnlPoints: pts,
    pnlUsd: POINT_VALUE[root] ? +(pts * POINT_VALUE[root]).toFixed(2) : null,
    // how far it went in your favor / against you before it closed
    mfePoints: +(isLong ? hi - entry : entry - lo).toFixed(2),
    maePoints: +(isLong ? entry - lo : hi - entry).toFixed(2),
    gradedBy: "live",
  };
}

// ─── Live loop ────────────────────────────────────────────────────────────────

const lastSession = {}; // { "/NQZ26": { high, low } } — from the previous poll

export function startTracker({ getSignals, saveSignals, dataDir }) {
  const RESULTS_FILE = path.join(dataDir, "signal_results.jsonl");
  const todayET = () => etParts(new Date()).ymd;

  async function tick() {
    const open = getSignals().filter(s =>
      (s.isFutures || s.ticker?.startsWith("/")) &&
      s.status === "pending" &&
      !s.skip &&
      // Signals from before the tracker existed have no price path recorded —
      // leave them alone (grade those with scripts/grade_signals.py instead).
      (s.trackStarted || etParts(new Date(s.ts)).ymd === todayET())
    );
    if (!open.length) return;

    const tickers = [...new Set(open.map(s => s.ticker))];
    let quotes;
    try {
      quotes = await fetchQuotes(tickers);
    } catch (e) {
      console.error(`  [Tracker] Quote fetch failed: ${e.message}`);
      return;
    }

    let changed = false;
    for (const s of open) {
      const q = quotes[s.ticker];
      const now = new Date();
      if (!q || q.price == null) {
        if (isExpired(s, now)) { /* no price to close at — leave pending, try next tick */ }
        continue;
      }

      // Range traded since the last poll: last price, plus any new session extreme
      const prev = lastSession[s.ticker];
      let hi = q.price, lo = q.price;
      if (prev && q.high > prev.high) hi = Math.max(hi, q.high);
      if (prev && q.low  < prev.low)  lo = Math.min(lo, q.low);

      if (!s.trackStarted) {
        s.trackStarted = now.toISOString();
        s.trackHigh = num(s.price);
        s.trackLow  = num(s.price);
      }
      s.trackHigh = Math.max(s.trackHigh, hi);
      s.trackLow  = Math.min(s.trackLow, lo);
      changed = true;

      let result = null;
      const step = gradeStep(s, lo, hi);
      if (step) {
        result = { ...buildResult(s, step.status, step.exitPrice, now), sameBar: step.sameBar };
      } else if (isExpired(s, now)) {
        result = buildResult(s, "expired", q.price, now);
      }
      if (!result) continue;

      Object.assign(s, result);
      console.log(`  [Tracker] ${s.ticker} ${s.side} @ ${s.price} → ${result.status.toUpperCase()} at ${result.resolvedPrice} (${result.pnlPoints} pts)`);
      try {
        await fs.appendFile(RESULTS_FILE, JSON.stringify(s) + "\n");
      } catch (e) {
        console.error(`  [Tracker] Could not write result: ${e.message}`);
      }
    }

    // remember session extremes for the next poll's wick check
    for (const [sym, q] of Object.entries(quotes)) {
      lastSession[sym] = { high: q.high, low: q.low };
    }
    if (changed) await saveSignals().catch(() => {});
  }

  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { await tick(); } catch (e) { console.error(`  [Tracker] ${e.message}`); }
    running = false;
  }, POLL_MS);
  timer.unref?.(); // the Express server keeps the process alive, not this timer
  console.log(`  [Tracker] Grading futures signals every ${POLL_MS / 1000}s → ${RESULTS_FILE}`);

  return { RESULTS_FILE, tick };
}

// ─── CSV export (for Power BI / Excel) ───────────────────────────────────────

const CSV_COLUMNS = [
  "id", "ts", "date_et", "time_et", "hour_et", "weekday", "ticker", "symbol_root",
  "side", "direction", "entry_price", "stop_price", "target_price",
  "risk_pts", "reward_pts", "reward_to_risk", "confidence", "strategy", "phase",
  "expiry", "delivered", "status", "is_win", "resolved_price", "resolved_at",
  "minutes_open", "pnl_points", "pnl_usd", "r_multiple", "mfe_points", "mae_points",
  "same_bar", "graded_by",
];

export function toCsvRow(s) {
  const entry = num(s.price), stop = num(s.stop), target = num(s.target);
  const risk = Math.abs(entry - stop), reward = Math.abs(target - entry);
  const d = new Date(s.ts);
  const et = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).format(d).replace(",", "");
  const [date_et, time_et] = et.split(" ");
  const row = {
    id: s.id, ts: s.ts, date_et, time_et, hour_et: parseInt(time_et),
    weekday: new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "long" }).format(d),
    ticker: s.ticker, symbol_root: contractRoot(s.ticker),
    side: s.side, direction: s.side === "BUY" ? "Long" : "Short",
    entry_price: entry, stop_price: stop, target_price: target,
    risk_pts: +risk.toFixed(2), reward_pts: +reward.toFixed(2),
    reward_to_risk: risk ? +(reward / risk).toFixed(2) : "",
    confidence: s.confidence, strategy: s.strategy, phase: s.phase,
    expiry: s.expiry, delivered: !!s.delivered, status: s.status,
    is_win: s.status === "won" ? 1 : s.status === "pending" ? "" : 0,
    resolved_price: s.resolvedPrice ?? "", resolved_at: s.resolvedAt ?? "",
    minutes_open: s.minutesOpen ?? "", pnl_points: s.pnlPoints ?? "", pnl_usd: s.pnlUsd ?? "",
    r_multiple: s.pnlPoints != null && risk ? +(s.pnlPoints / risk).toFixed(2) : "",
    mfe_points: s.mfePoints ?? "", mae_points: s.maePoints ?? "",
    same_bar: s.sameBar ?? "", graded_by: s.gradedBy ?? "",
  };
  return CSV_COLUMNS.map(c => {
    const v = row[c] ?? "";
    const str = String(v);
    return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
  }).join(",");
}

export function toCsv(signalsList) {
  return [CSV_COLUMNS.join(","), ...signalsList.map(toCsvRow)].join("\n") + "\n";
}
