import ICAL from "ical.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CalendarService, expand } from "../src/calendar/service.ts";
import { when } from "../src/mcp/tools/calendar.ts";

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

  it("keeps an all-day event on its own calendar day whatever zone the server runs in", () => {
    const comp = feed(
      ["BEGIN:VEVENT", "UID:holiday", "DTSTART;VALUE=DATE:20261207", "DTEND;VALUE=DATE:20261208", "SUMMARY:holiday", "END:VEVENT"].join("\r\n"),
    );
    const from = new Date("2026-12-06T23:00:00Z"); // Paris midnight
    const to = new Date("2026-12-07T23:00:00Z");
    const before = process.env.TZ;
    try {
      for (const tz of ["UTC", "Asia/Tokyo", "America/New_York", "Pacific/Auckland"]) {
        process.env.TZ = tz;
        const [e] = expand("c", comp, from, to);
        expect(e!.allDay).toBe(true);
        expect(e!.start.toISOString()).toBe("2026-12-07T12:00:00.000Z");
        expect(e!.start.toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" })).toBe("2026-12-07");
        // the day before is not in a window starting at Paris midnight of the 7th
        expect(expand("c", feed(["BEGIN:VEVENT", "UID:x", "DTSTART;VALUE=DATE:20261206", "DTEND;VALUE=DATE:20261207", "SUMMARY:y", "END:VEVENT"].join("\r\n")), from, to)).toEqual([]);
      }
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });
});

describe("calendar floating times", () => {
  it("reads floating and unknown-TZID times as Paris wall time, whatever zone the server runs in", () => {
    const event = (dt: string) =>
      feed(["BEGIN:VEVENT", "UID:f", dt, "DTEND:" + dt.slice(dt.indexOf(":") + 1).replace("T09", "T10"), "SUMMARY:x", "END:VEVENT"].join("\r\n"));
    const from = new Date("2026-06-01T00:00:00Z");
    const to = new Date("2027-01-31T00:00:00Z");
    const before = process.env.TZ;
    try {
      for (const tz of ["UTC", "Asia/Tokyo"]) {
        process.env.TZ = tz;
        // 09:00 in Paris: CET (UTC+1) in December, CEST (UTC+2) in July
        expect(starts(expand("c", event("DTSTART:20261207T090000"), from, to))).toEqual(["2026-12-07T08:00:00.000Z"]);
        expect(starts(expand("c", event("DTSTART;TZID=Europe/Paris:20261207T090000"), from, to))).toEqual(["2026-12-07T08:00:00.000Z"]);
        expect(starts(expand("c", event("DTSTART;TZID=Unknown/Zone:20261207T090000"), from, to))).toEqual(["2026-12-07T08:00:00.000Z"]);
        expect(starts(expand("c", event("DTSTART:20260701T090000"), from, to))).toEqual(["2026-07-01T07:00:00.000Z"]);
        // an explicit Z is still an exact instant
        expect(starts(expand("c", event("DTSTART:20261207T090000Z"), from, to))).toEqual(["2026-12-07T09:00:00.000Z"]);
      }
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });
});

describe("calendar relative dates", () => {
  it("clamps month and year offsets to the last day of the target month", () => {
    const mar31 = new Date(2026, 2, 31, 12);
    expect(when("-1m", mar31)).toEqual(new Date(2026, 1, 28, 12));
    expect(when("+1m", new Date(2026, 0, 31, 12))).toEqual(new Date(2026, 1, 28, 12));
    expect(when("+1y", new Date(2028, 1, 29, 12))).toEqual(new Date(2029, 1, 28, 12));
    expect(when("+1m", new Date(2026, 0, 15, 12))).toEqual(new Date(2026, 1, 15, 12));
  });
});

describe("calendar fetch", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("refuses a redirect to a plain http address instead of sending the key over it", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(url);
        return new Response(null, { status: 302, headers: { location: "http://example.com/feed.ics" } });
      }),
    );
    const svc = new CalendarService([{ name: "Work", url: "https://calendar.example.com/share/abc.ics" }]);
    await expect(svc.events(new Date("2026-12-01T00:00:00Z"), new Date("2026-12-31T00:00:00Z"))).rejects.toThrow(/isn't https/);
    expect(calls).toEqual(["https://calendar.example.com/share/abc.ics"]);
  });

  it("stops reading a feed that goes past the size cap instead of buffering it all", async () => {
    let pulls = 0;
    const chunk = new Uint8Array(1024 * 1024).fill(32); // 1 MiB of spaces, endless
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new ReadableStream({ pull(c) { pulls++; c.enqueue(chunk); } }), { status: 200 })),
    );
    const svc = new CalendarService([{ name: "Work", url: "https://calendar.example.com/huge.ics" }]);
    await expect(svc.events(new Date("2026-12-01T00:00:00Z"), new Date("2026-12-31T00:00:00Z"))).rejects.toThrow(/too large/);
    expect(pulls).toBeLessThanOrEqual(22);
  });

  it("refuses a feed whose Content-Length is over the cap without reading the body", async () => {
    let cancelled = false;
    let pulls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              pull(c) {
                pulls++;
                c.enqueue(new Uint8Array(10));
                c.close();
              },
              cancel() {
                cancelled = true;
              },
            }),
            { status: 200, headers: { "content-length": String(50 * 1024 * 1024) } },
          ),
      ),
    );
    const svc = new CalendarService([{ name: "Work", url: "https://calendar.example.com/big.ics" }]);
    await expect(svc.events(new Date("2026-12-01T00:00:00Z"), new Date("2026-12-31T00:00:00Z"))).rejects.toThrow(/too large/);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(1);
  });

  it("follows an https redirect", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/old.ics")
          ? new Response(null, { status: 301, headers: { location: "/new.ics" } })
          : new Response(
              ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:a", "DTSTART:20261207T090000Z", "DTEND:20261207T100000Z", "SUMMARY:hi", "END:VEVENT", "END:VCALENDAR"].join("\r\n"),
              { status: 200 },
            ),
      ),
    );
    const svc = new CalendarService([{ name: "Work", url: "https://calendar.example.com/old.ics" }]);
    const evs = await svc.events(new Date("2026-12-07T00:00:00Z"), new Date("2026-12-08T00:00:00Z"));
    expect(evs.map((e) => e.title)).toEqual(["hi"]);
  });
});
