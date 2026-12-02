import { describe, expect, it } from "vitest";
import {
  didCronFireInWindow,
  formatLocalDateTime,
  getZonedDateParts,
  matchesParsedCron,
  parseCronExpression,
} from "../src/cron";

describe("Timezone-aware Cron Engine", () => {
  it("converts UTC midnight window accurately into Asia/Shanghai (UTC+8)", () => {
    // 2026-12-02T00:30:00Z === 2026-12-02 08:30 Asia/Shanghai (Wednesday, dow=3)
    const utcMs = Date.parse("2026-12-02T00:30:00Z");
    const parts = getZonedDateParts(utcMs, "Asia/Shanghai");
    expect(parts).toEqual({
      year: 2026,
      month: 12,
      day: 2,
      hour: 8,
      minute: 30,
      dayOfWeek: 3,
    });
    expect(formatLocalDateTime(utcMs, "Asia/Shanghai")).toBe("2026-12-02 08:30");
  });

  it("matches 08:30 Asia/Shanghai inside a 5-minute heartbeat window with edge jitter", () => {
    const windowEnd = Date.parse("2026-12-02T00:32:19Z"); // 08:32:19 Beijing
    const windowStart = windowEnd - 6 * 60_000;

    const hit = didCronFireInWindow("30 8 * * *", "Asia/Shanghai", windowStart, windowEnd);
    expect(hit.fired).toBe(true);
    expect(hit.matchedEpochMinuteMs).toBe(Date.parse("2026-12-02T00:30:00Z"));

    // Must NOT match at 08:30 UTC (which is 16:30 Beijing)
    const wrongUtc = Date.parse("2026-12-02T08:31:00Z");
    const miss = didCronFireInWindow(
      "30 8 * * *",
      "Asia/Shanghai",
      wrongUtc - 6 * 60_000,
      wrongUtc,
    );
    expect(miss.fired).toBe(false);
  });

  it("supports steps, ranges, weekday aliases, and Sunday=7 normalization", () => {
    const parsed = parseCronExpression("*/15 9-11 * * MON-WED,7");
    expect(parsed.minutes.has(0)).toBe(true);
    expect(parsed.minutes.has(45)).toBe(true);
    expect(parsed.hours.has(10)).toBe(true);
    expect(parsed.daysOfWeek.has(0)).toBe(true); // 7 -> 0 (Sunday)
    expect(parsed.daysOfWeek.has(3)).toBe(true); // WED -> 3
    expect(parsed.daysOfWeek.has(5)).toBe(false);

    expect(
      matchesParsedCron(parsed, {
        year: 2026,
        month: 12,
        day: 6, // Sunday
        hour: 9,
        minute: 15,
        dayOfWeek: 0,
      }),
    ).toBe(true);
  });

  it("rejects malformed cron expressions and invalid timezones", () => {
    expect(() => parseCronExpression("30 8 * *")).toThrow();
    expect(() => parseCronExpression("65 8 * * *")).toThrow();
    expect(() =>
      didCronFireInWindow("30 8 * * *", "Mars/Olympus_Mons", 0, 60_000),
    ).toThrow();
  });
});
