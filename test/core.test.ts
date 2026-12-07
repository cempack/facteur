import ICAL from "ical.js";
import { describe, expect, it } from "vitest";
import { expand } from "../src/calendar/service.ts";

const feed = (...vevents: string[]) =>
  new ICAL.Component(ICAL.parse(["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", ...vevents, "END:VCALENDAR"].join("\r\n")));

const starts = (list: { start: Date }[]) => list.map((e) => e.start.toISOString()).sort();

describe("calendar expand", () => {
  it("finds occurrences of a long-running daily series (no occurrence cap before the window)", () => {
    const comp = feed(
      [
        "BEGIN:VEVENT",
        "UID:daily",
        "DTSTART:20000101T090000Z",
        "DTEND:20000101T100000Z",
        "RRULE:FREQ=DAILY",
        "SUMMARY:standup",
        "END:VEVENT",
      ].join("\r\n"),
    );
    const from = new Date("2026-12-07T00:00:00Z");
    const to = new Date("2026-12-08T00:00:00Z");
    expect(starts(expand("c", comp, from, to))).toEqual(["2026-12-07T09:00:00.000Z"]);
  });

  it("includes a moved occurrence whose new time is inside the window", () => {
    const comp = feed(
      [
        "BEGIN:VEVENT",
        "UID:weekly",
        "DTSTART:20261102T100000Z",
        "DTEND:20261102T110000Z",
        "RRULE:FREQ=WEEKLY;COUNT=10",
        "SUMMARY:review",
        "END:VEVENT",
      ].join("\r\n"),
      [
        "BEGIN:VEVENT",
        "UID:weekly",
        "RECURRENCE-ID:20261130T100000Z",
        "DTSTART:20261210T150000Z",
        "DTEND:20261210T160000Z",
        "SUMMARY:review moved",
        "END:VEVENT",
      ].join("\r\n"),
    );
    const from = new Date("2026-12-09T00:00:00Z");
    const to = new Date("2026-12-11T00:00:00Z");
    expect(starts(expand("c", comp, from, to))).toEqual(["2026-12-10T15:00:00.000Z"]);
  });

  it("drops a moved occurrence that now falls outside the window", () => {
    const comp = feed(
      [
        "BEGIN:VEVENT",
        "UID:weekly",
        "DTSTART:20261102T100000Z",
        "DTEND:20261102T110000Z",
        "RRULE:FREQ=WEEKLY;COUNT=10",
        "SUMMARY:review",
        "END:VEVENT",
      ].join("\r\n"),
      [
        "BEGIN:VEVENT",
        "UID:weekly",
        "RECURRENCE-ID:20261207T100000Z",
        "DTSTART:20261220T150000Z",
        "DTEND:20261220T160000Z",
        "SUMMARY:review moved",
        "END:VEVENT",
      ].join("\r\n"),
    );
    const from = new Date("2026-12-07T00:00:00Z");
    const to = new Date("2026-12-08T00:00:00Z");
    expect(expand("c", comp, from, to)).toEqual([]);
  });
});
