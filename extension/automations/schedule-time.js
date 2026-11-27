// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure schedule computation in local time. Every run is computed from the calendar
// (never by adding fixed intervals), so wall-clock times survive DST changes.

export const REPEAT_TYPES = ["none", "once", "daily", "weekly", "monthly", "annually"];
export const SCHEDULE_FIELDS = [
  "repeatType", "specificTime", "specificDate", "dayOfWeek", "dayOfMonth", "monthAndDay",
];

export function parseTime(text) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(text ?? ""));
  return m ? { hours: Number(m[1]), minutes: Number(m[2]) } : null;
}

export function parseDate(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text ?? ""));
  if (!m) return null;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month - 1)) return null;
  return { year, month: month - 1, day };
}

export function parseMonthDay(text) {
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(String(text ?? ""));
  if (!m) return null;
  const month = Number(m[1]);
  const day = Number(m[2]);
  // 2000 is a leap year, so 2-29 is accepted.
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(2000, month - 1)) return null;
  return { month: month - 1, day };
}

export function daysInMonth(year, monthIndex) {
  return new Date(year, monthIndex + 1, 0).getDate();
}

// A wall-clock time skipped by a spring-forward change is moved later by the Date
// constructor; a repeated one resolves to its first occurrence.
function at(year, monthIndex, day, time) {
  return new Date(year, monthIndex, day, time.hours, time.minutes, 0, 0).getTime();
}

/** Returns an error message for an invalid schedule, or null. */
export function scheduleError(s) {
  const type = s.repeatType ?? "none";
  if (!REPEAT_TYPES.includes(type)) return "Unknown repeat type.";
  if (type === "none") return null;
  if (!parseTime(s.specificTime)) return "A time in HH:MM form is required.";
  if (type === "once" && !parseDate(s.specificDate)) return "A valid date is required.";
  if (type === "weekly" && !(Number.isInteger(s.dayOfWeek) && s.dayOfWeek >= 0 && s.dayOfWeek <= 6)) {
    return "Choose a day of the week.";
  }
  if (type === "monthly" && !(Number.isInteger(s.dayOfMonth) && s.dayOfMonth >= 1 && s.dayOfMonth <= 31)) {
    return "The day of the month must be between 1 and 31.";
  }
  if (type === "annually" && !parseMonthDay(s.monthAndDay)) return "A valid month and day are required.";
  return null;
}

/**
 * Next run strictly after `after` (epoch ms), or null when there is none.
 * Monthly days beyond the end of a month run on its last day; 2-29 runs on 28 February
 * in other years.
 */
export function computeNextRun(s, after = Date.now()) {
  const type = s.repeatType ?? "none";
  if (type === "none" || scheduleError(s)) return null;
  const time = parseTime(s.specificTime);
  const now = new Date(after);
  const y = now.getFullYear();
  const m = now.getMonth();
  const d = now.getDate();

  if (type === "once") {
    const date = parseDate(s.specificDate);
    const when = at(date.year, date.month, date.day, time);
    return when > after ? when : null;
  }
  if (type === "daily" || type === "weekly") {
    for (let i = 0; i <= 15; i++) {
      const when = at(y, m, d + i, time);
      if (when <= after) continue;
      if (type === "weekly" && new Date(y, m, d + i, 12).getDay() !== s.dayOfWeek) continue;
      return when;
    }
    return null;
  }
  if (type === "monthly") {
    for (let i = 0; i <= 2; i++) {
      const first = new Date(y, m + i, 1, 12);
      const yy = first.getFullYear();
      const mm = first.getMonth();
      const when = at(yy, mm, Math.min(s.dayOfMonth, daysInMonth(yy, mm)), time);
      if (when > after) return when;
    }
    return null;
  }
  const md = parseMonthDay(s.monthAndDay);
  for (let i = 0; i <= 1; i++) {
    const when = at(y + i, md.month, Math.min(md.day, daysInMonth(y + i, md.month)), time);
    if (when > after) return when;
  }
  return null;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function describeSchedule(s) {
  switch (s.repeatType) {
    case "once": return `Once on ${s.specificDate} at ${s.specificTime}`;
    case "daily": return `Daily at ${s.specificTime}`;
    case "weekly": return `Every ${WEEKDAYS[s.dayOfWeek]} at ${s.specificTime}`;
    case "monthly": return `Monthly on day ${s.dayOfMonth} at ${s.specificTime}`;
    case "annually": return `Every year on ${s.monthAndDay} (month-day) at ${s.specificTime}`;
    default: return "Not scheduled";
  }
}
