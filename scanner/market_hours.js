//define the open, mid day and power hour phases for the day.

const SCAN_INTERVALS = {
  EARLY_OPEN:  10 * 60 * 1000,  // 10 minutes — scans, but dispatch is held back
  OPEN:        10 * 60 * 1000,  // 10 minutes
  MID:         30 * 60 * 1000,  // 30 minutes
  POWER_HOUR:  15 * 60 * 1000,  // 15 minutes
  CLOSED:       5 * 60 * 1000,  //  5 min (just to recheck)
};

// Get current ET time components
function getETTime() {
  const now = new Date();
  const etStr = now.toLocaleString("en-US", { timeZone: "America/New_York" });
  const et = new Date(etStr);
  return {
    hours: et.getHours(),
    minutes: et.getMinutes(),
    day: et.getDay(), // 0=Sun, 6=Sat
    totalMinutes: et.getHours() * 60 + et.getMinutes(),
  };
}

export function isMarketOpen() {
  const { day, totalMinutes } = getETTime();
  if (day === 0 || day === 6) return false; // weekend
  const marketOpen  = 9 * 60 + 30;  // 9:30 AM
  const marketClose = 16 * 60;       // 4:00 PM
  return totalMinutes >= marketOpen && totalMinutes < marketClose;
}

export function getMarketPhase() {
  const { day, totalMinutes } = getETTime();

  // Weekend
  if (day === 0 || day === 6) return "CLOSED";

  const t = totalMinutes;
  const MARKET_OPEN    = 9 * 60 + 30;  // 9:30 AM — nothing scans before this, period
  const EARLY_OPEN_END = 9 * 60 + 50;  // 9:50 AM — end of the held-back "chop" window
  const MID_START       = 11 * 60 + 30; // 11:30 AM
  const POWER_HOUR      = 15 * 60;      // 3:00 PM
  const CLOSE           = 16 * 60;      // 4:00 PM

  if (t < MARKET_OPEN)    return "CLOSED";
  if (t < EARLY_OPEN_END) return "EARLY_OPEN";
  if (t < MID_START)      return "OPEN";
  if (t < POWER_HOUR)     return "MID";
  if (t < CLOSE)          return "POWER_HOUR";
  return "CLOSED";
}

export function getScanInterval(phase) {
  return SCAN_INTERVALS[phase] || SCAN_INTERVALS.CLOSED;
}

// Returns human-readable phase description for Claude's context
export function getPhaseContext(phase) {
  const contexts = {
    EARLY_OPEN:  "First 20min after the bell (9:30-9:50 AM ET). Spreads are wide and direction isn't set yet. Analyze normally and be honest about setups, but know that whatever you return here is held back from subscribers regardless of confidence — this window is for visibility only, not dispatch.",
    OPEN:        "Market open (9:50-11:30 AM ET). High volatility, high volume, direction established. This is prime time for 0DTE entries. Look for directional moves off the open.",
    MID:         "Mid-day session (11:30 AM - 3 PM ET). Lower volatility, often choppy. Be very selective — only high-conviction setups. Theta decay accelerating on 0DTE.",
    POWER_HOUR:  "Power hour (3-4 PM ET). Volume surging into close. 0DTE gamma risk is extreme. Look for momentum continuation or late reversals. Tight stops required.",
    CLOSED:      "Market closed.",
  };
  return contexts[phase] || "";
}