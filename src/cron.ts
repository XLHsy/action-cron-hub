const MONTH_NAMES: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const WEEKDAY_NAMES: Record<string, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

export interface ZonedDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dayOfWeek: number;
}

function resolveAlias(raw: string, aliases?: Record<string, number>): number {
  const upper = raw.toUpperCase();
  if (aliases && upper in aliases) {
    const mapped = aliases[upper];
    if (mapped !== undefined) return mapped;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid cron token "${raw}"`);
  }
  return Number(raw);
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  normalizeSevenToZero = false,
): { values: Set<number>; isWildcard: boolean } {
  const trimmed = field.trim();
  if (!trimmed) {
    throw new Error("Empty cron field");
  }

  const isWildcard = trimmed === "*";
  const values = new Set<number>();

  for (const part of trimmed.split(",")) {
    const [rangeExpr, stepExpr, extra] = part.split("/");
    if (extra !== undefined || !rangeExpr) {
      throw new Error(`Invalid cron segment "${part}"`);
    }

    const step = stepExpr === undefined ? 1 : Number(stepExpr);
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step "${stepExpr}" in "${part}"`);
    }

    let start = min;
    let end = max;

    if (rangeExpr !== "*") {
      const dashParts = rangeExpr.split("-");
      if (dashParts.length === 1) {
        const single = resolveAlias(dashParts[0] ?? "", aliases);
        start = single;
        end = stepExpr === undefined ? single : max;
      } else if (dashParts.length === 2) {
        start = resolveAlias(dashParts[0] ?? "", aliases);
        end = resolveAlias(dashParts[1] ?? "", aliases);
      } else {
        throw new Error(`Invalid cron range "${rangeExpr}"`);
      }
    }

    if (start < min || end > max || start > end) {
      throw new Error(`Cron value out of bounds [${min}-${max}] in "${part}"`);
    }

    for (let val = start; val <= end; val += step) {
      values.add(normalizeSevenToZero && val === 7 ? 0 : val);
    }
  }

  return { values, isWildcard };
}

export function parseCronExpression(expr: string): ParsedCron {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Expected 5-field cron expression (min hour dom month dow), got "${expr}"`,
    );
  }

  const [minField, hourField, domField, monthField, dowField] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];

  const minutes = parseCronField(minField, 0, 59);
  const hours = parseCronField(hourField, 0, 23);
  const dom = parseCronField(domField, 1, 31);
  const months = parseCronField(monthField, 1, 12, MONTH_NAMES);
  const dow = parseCronField(dowField, 0, 7, WEEKDAY_NAMES, true);

  return {
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: dom.values,
    months: months.values,
    daysOfWeek: dow.values,
    domWildcard: dom.isWildcard,
    dowWildcard: dow.isWildcard,
  };
}

export function validateTimeZone(timeZone: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new Error(`Invalid IANA timezone "${timeZone}"`);
  }
}

export function getZonedDateParts(epochMs: number, timeZone: string): ZonedDateParts {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });

  const parts = formatter.formatToParts(new Date(epochMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let dayOfWeek = 0;

  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "hour":
        hour = Number(part.value) % 24;
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "weekday": {
        const mapped = WEEKDAY_NAMES[part.value.toUpperCase()];
        if (mapped !== undefined) {
          dayOfWeek = mapped;
        }
        break;
      }
    }
  }

  return { year, month, day, hour, minute, dayOfWeek };
}

export function matchesParsedCron(parsed: ParsedCron, parts: ZonedDateParts): boolean {
  if (!parsed.minutes.has(parts.minute)) return false;
  if (!parsed.hours.has(parts.hour)) return false;
  if (!parsed.months.has(parts.month)) return false;

  const domMatch = parsed.daysOfMonth.has(parts.day);
  const dowMatch = parsed.daysOfWeek.has(parts.dayOfWeek);

  // Standard POSIX cron day matching semantics:
  // If both DOM and DOW are restricted (neither is `*`), match if EITHER matches.
  if (!parsed.domWildcard && !parsed.dowWildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

/**
 * Evaluates whether `cronExpr` in `timeZone` fired within `(windowStartExclusiveMs, windowEndInclusiveMs]`.
 * Caps lookback to 60 minutes to avoid replaying stale schedules after prolonged outages.
 */
export function didCronFireInWindow(
  cronExpr: string,
  timeZone: string,
  windowStartExclusiveMs: number,
  windowEndInclusiveMs: number,
): { fired: boolean; matchedEpochMinuteMs: number | null } {
  validateTimeZone(timeZone);
  const parsed = parseCronExpression(cronExpr);

  const endMinuteMs = Math.floor(windowEndInclusiveMs / 60_000) * 60_000;
  const minAllowedStartMs = endMinuteMs - 60 * 60_000;
  const clampedStartMs = Math.max(
    Math.floor(windowStartExclusiveMs / 60_000) * 60_000,
    minAllowedStartMs,
  );

  let latestMatch: number | null = null;
  for (let tickMs = clampedStartMs + 60_000; tickMs <= endMinuteMs; tickMs += 60_000) {
    const parts = getZonedDateParts(tickMs, timeZone);
    if (matchesParsedCron(parsed, parts)) {
      latestMatch = tickMs;
    }
  }

  return {
    fired: latestMatch !== null,
    matchedEpochMinuteMs: latestMatch,
  };
}

export function formatLocalDateTime(epochMs: number, timeZone: string): string {
  const parts = getZonedDateParts(epochMs, timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)} ${pad(parts.hour)}:${pad(parts.minute)}`;
}
