"""
Grade past AlertGods futures signals as won / lost / expired.

Schwab's API has no historical candles for futures, so this uses free
Yahoo Finance candles for the continuous front-month contracts (NQ=F, ES=F).
The live tracker in scanner/tracker.js grades new signals as they happen;
this script is for signals sent before that was running.

Rules (the same ones the live tracker uses):
  * Long  (BUY):  LOST if a candle's low  <= stop,  WON if its high >= target
  * Short (SELL): LOST if a candle's high >= stop,  WON if its low  <= target
  * Stop and target inside the same candle -> LOST (we can't tell which came
    first, so assume the worse one); flagged in the same_bar column
  * Neither by expiry (0DTE = 4:00 PM ET same day, 1DTE = next trading day
    4:00 PM ...) -> EXPIRED, closed at the last candle's close
  * Grading starts with the first candle that opens after the signal time

How far back Yahoo goes:
  1-minute candles for the last ~30 days, 5-minute for the last ~60 days.
  Older signals can't be graded reliably and come out as "no_data".
  => Run this regularly (e.g. weekly) so nothing ages out.

Usage (from the signal-dashboard folder, in PowerShell):
  pip install -r analysis/requirements.txt
  python analysis/grade_signals.py signals_November_300.jsonl
  python analysis/grade_signals.py signals_history.jsonl -o analysis/graded.csv

Input: a .jsonl file with one signal per line — the file from
/api/admin/export-signals, or signals_November_300.jsonl.
Output: a CSV (default analysis/signal_results.csv) with one row per futures
signal, ready for Power BI or Excel.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime, time, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import pandas as pd

ET = ZoneInfo("America/New_York")
POINT_VALUE = {"ES": 50, "NQ": 20, "MES": 5, "MNQ": 2, "YM": 5, "RTY": 50}
YAHOO_SYMBOL = {"ES": "ES=F", "NQ": "NQ=F", "MES": "MES=F", "MNQ": "MNQ=F", "YM": "YM=F", "RTY": "RTY=F"}
# If the signal's entry price is further than this from where Yahoo's
# continuous contract was trading, it's probably a different contract month
# (around a quarterly roll) — don't grade it against the wrong prices.
MAX_PRICE_GAP = 0.004  # 0.4%

COLUMNS = [
    "id", "ts", "date_et", "time_et", "hour_et", "weekday", "ticker", "symbol_root",
    "side", "direction", "entry_price", "stop_price", "target_price",
    "risk_pts", "reward_pts", "reward_to_risk", "confidence", "strategy", "phase",
    "expiry", "delivered", "status", "is_win", "resolved_price", "resolved_at",
    "minutes_open", "pnl_points", "pnl_usd", "r_multiple", "mfe_points", "mae_points",
    "same_bar", "graded_by",
]


# ─── small helpers ────────────────────────────────────────────────────────────

def num(v) -> float | None:
    if isinstance(v, (int, float)):
        return float(v)
    m = re.search(r"-?[\d,]+\.?\d*", str(v or ""))
    return float(m.group().replace(",", "")) if m else None


def contract_root(ticker: str) -> str:
    m = re.match(r"^/([A-Z]+?)[FGHJKMNQUVXZ]\d{2}$", ticker or "")
    return m.group(1) if m else (ticker or "").lstrip("/")


def expiry_time(signal_ts: datetime, expiry: str) -> datetime:
    """4:00 PM ET on the signal's last trading day."""
    m = re.search(r"(\d+)\s*DTE", expiry or "", re.I)
    days_left = int(m.group(1)) if m else 0
    d = signal_ts.astimezone(ET).date()
    while days_left > 0:
        d += timedelta(days=1)
        if d.weekday() < 5:
            days_left -= 1
    return datetime.combine(d, time(16, 0), tzinfo=ET).astimezone(timezone.utc)


# ─── grading ──────────────────────────────────────────────────────────────────

def grade(signal: dict, bars: pd.DataFrame | None, interval: str) -> dict:
    """bars: UTC-indexed candles with columns open/high/low/close."""
    entry, stop, target = num(signal["price"]), num(signal["stop"]), num(signal["target"])
    is_long = signal["side"] == "BUY"
    ts = datetime.fromisoformat(signal["ts"].replace("Z", "+00:00"))
    expires = expiry_time(ts, signal.get("expiry", "0DTE"))

    out = {"status": "no_data", "graded_by": f"yahoo_{interval}" if interval else ""}
    if bars is None or bars.empty:
        return out
    window = bars[(bars.index >= ts) & (bars.index < expires)]
    if window.empty:
        return out
    if abs(window.iloc[0]["open"] - entry) / entry > MAX_PRICE_GAP:
        out["status"] = "price_mismatch"
        return out
    hi_seen, lo_seen = entry, entry
    result = None
    for t, bar in window.iterrows():
        hi_seen, lo_seen = max(hi_seen, bar["high"]), min(lo_seen, bar["low"])
        hit_stop = bar["low"] <= stop if is_long else bar["high"] >= stop
        hit_target = bar["high"] >= target if is_long else bar["low"] <= target
        if hit_stop:
            result = ("lost", stop, t, bool(hit_target))
            break
        if hit_target:
            result = ("won", target, t, False)
            break
    if result is None:
        if expires > datetime.now(timezone.utc):
            out["status"] = "pending"  # still open — expiry hasn't come yet
            return out
        result = ("expired", float(window.iloc[-1]["close"]), window.index[-1], False)

    status, exit_price, when, same_bar = result
    direction = 1 if is_long else -1
    pts = round(direction * (exit_price - entry), 2)
    pv = POINT_VALUE.get(contract_root(signal["ticker"]))
    out.update(
        status=status,
        resolved_price=exit_price,
        resolved_at=when.isoformat(),
        minutes_open=round((when - ts).total_seconds() / 60),
        pnl_points=pts,
        pnl_usd=round(pts * pv, 2) if pv else "",
        mfe_points=round((hi_seen - entry) if is_long else (entry - lo_seen), 2),
        mae_points=round((entry - lo_seen) if is_long else (hi_seen - entry), 2),
        same_bar=same_bar,
    )
    return out


def to_row(signal: dict, g: dict) -> dict:
    entry, stop, target = num(signal["price"]), num(signal["stop"]), num(signal["target"])
    risk, reward = abs(entry - stop), abs(target - entry)
    ts = datetime.fromisoformat(signal["ts"].replace("Z", "+00:00")).astimezone(ET)
    status = g.get("status", signal.get("status"))
    pnl = g.get("pnl_points", "")
    return {
        "id": signal.get("id"), "ts": signal["ts"],
        "date_et": ts.strftime("%Y-%m-%d"), "time_et": ts.strftime("%H:%M"),
        "hour_et": ts.hour, "weekday": ts.strftime("%A"),
        "ticker": signal["ticker"], "symbol_root": contract_root(signal["ticker"]),
        "side": signal["side"], "direction": "Long" if signal["side"] == "BUY" else "Short",
        "entry_price": entry, "stop_price": stop, "target_price": target,
        "risk_pts": round(risk, 2), "reward_pts": round(reward, 2),
        "reward_to_risk": round(reward / risk, 2) if risk else "",
        "confidence": signal.get("confidence"), "strategy": signal.get("strategy"),
        "phase": signal.get("phase"), "expiry": signal.get("expiry"),
        "delivered": bool(signal.get("delivered")), "status": status,
        "is_win": 1 if status == "won" else (0 if status in ("lost", "expired") else ""),
        "resolved_price": g.get("resolved_price", ""), "resolved_at": g.get("resolved_at", ""),
        "minutes_open": g.get("minutes_open", ""), "pnl_points": pnl, "pnl_usd": g.get("pnl_usd", ""),
        "r_multiple": round(pnl / risk, 2) if pnl != "" and risk else "",
        "mfe_points": g.get("mfe_points", ""), "mae_points": g.get("mae_points", ""),
        "same_bar": g.get("same_bar", ""), "graded_by": g.get("graded_by", ""),
    }


def from_live(signal: dict) -> dict:
    """A signal the live tracker already graded — keep its result."""
    return {
        "status": signal["status"], "resolved_price": signal.get("resolvedPrice", ""),
        "resolved_at": signal.get("resolvedAt", ""), "minutes_open": signal.get("minutesOpen", ""),
        "pnl_points": signal.get("pnlPoints", ""), "pnl_usd": signal.get("pnlUsd", ""),
        "mfe_points": signal.get("mfePoints", ""), "mae_points": signal.get("maePoints", ""),
        "same_bar": signal.get("sameBar", ""), "graded_by": "live",
    }


# ─── Yahoo download ──────────────────────────────────────────────────────────

def pick_interval(oldest: datetime) -> str | None:
    age = datetime.now(timezone.utc) - oldest
    if age < timedelta(days=29):
        return "1m"
    if age < timedelta(days=59):
        return "5m"
    return None


def download(yahoo_symbol: str, start: datetime, end: datetime, interval: str) -> pd.DataFrame:
    import yfinance as yf  # imported here so the grading logic can be tested without it

    chunk = timedelta(days=7 if interval == "1m" else 50)  # Yahoo's per-request limit
    parts, t = [], start
    while t < end:
        df = yf.download(yahoo_symbol, start=t, end=min(t + chunk, end), interval=interval,
                         prepost=True, progress=False, auto_adjust=False)
        if not df.empty:
            if isinstance(df.columns, pd.MultiIndex):
                df.columns = df.columns.get_level_values(0)
            parts.append(df)
        t += chunk
    if not parts:
        return pd.DataFrame()
    df = pd.concat(parts)
    df = df[~df.index.duplicated()].sort_index()
    df.index = df.index.tz_convert("UTC") if df.index.tz else df.index.tz_localize("UTC")
    df.columns = [c.lower() for c in df.columns]
    return df[["open", "high", "low", "close"]]


# ─── main ─────────────────────────────────────────────────────────────────────

def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("signals", help=".jsonl file, one signal per line")
    ap.add_argument("-o", "--out", default="analysis/signal_results.csv")
    args = ap.parse_args()

    signals = []
    for line in Path(args.signals).read_text(encoding="utf-8").splitlines():
        if line.strip():
            s = json.loads(line)
            if (s.get("isFutures") or str(s.get("ticker", "")).startswith("/")) and not s.get("skip"):
                signals.append(s)
    # the history file can hold the same signal twice (signal + later result); keep the last
    signals = list({s.get("id") or s["ts"]: s for s in signals}.values())
    if not signals:
        sys.exit("No futures signals found in that file.")
    print(f"{len(signals)} futures signals")

    rows = []
    for root in sorted({contract_root(s["ticker"]) for s in signals}):
        group = [s for s in signals if contract_root(s["ticker"]) == root]
        todo = [s for s in group if s.get("status") not in ("won", "lost", "expired")]
        for s in group:
            if s not in todo:
                rows.append(to_row(s, from_live(s)))
        if not todo:
            continue
        times = [datetime.fromisoformat(s["ts"].replace("Z", "+00:00")) for s in todo]
        # if only some are too old for 1m/5m, grade the recent ones at 1m and the rest at 5m
        bars_by_interval = {}
        for iv in ("1m", "5m"):
            in_range = [t for t in times if pick_interval(t) == iv]
            if in_range and root in YAHOO_SYMBOL:
                start = min(in_range) - timedelta(minutes=10)
                end = min(max(in_range) + timedelta(days=8), datetime.now(timezone.utc))
                print(f"  {root}: downloading {iv} candles {start:%Y-%m-%d} → {end:%Y-%m-%d} ...")
                bars_by_interval[iv] = download(YAHOO_SYMBOL[root], start, end, iv)
        for s, t in zip(todo, times):
            iv = pick_interval(t)
            rows.append(to_row(s, grade(s, bars_by_interval.get(iv), iv or "")))

    df = pd.DataFrame(rows, columns=COLUMNS).sort_values("ts")
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    df.to_csv(args.out, index=False)

    graded = df[df.status.isin(["won", "lost", "expired"])]
    print(f"\nWrote {len(df)} rows to {args.out}")
    print(df.status.value_counts().to_string())
    if len(graded):
        print(f"\nWin rate (won ÷ won+lost+expired): {graded.is_win.astype(float).mean():.1%}")
        print(f"Total points: {pd.to_numeric(graded.pnl_points).sum():,.2f}   "
              f"Total $ (1 contract each): {pd.to_numeric(graded.pnl_usd).sum():,.0f}")


if __name__ == "__main__":
    main()
