import { mkdtempSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, sameOrigin } from "../src/http/app.ts";
import { ago, page } from "../src/http/pages.ts";

const req = (headers: Record<string, string>) => ({ headers }) as never;
const BASE = "https://facteur.example.com";

describe("sameOrigin", () => {
  it("accepts our own forms and refuses others", () => {
    expect(sameOrigin(req({ origin: BASE }), BASE)).toBe(true);
    expect(sameOrigin(req({ origin: "https://evil.example" }), BASE)).toBe(false);
    // Origin: null (sandboxed frames, no-referrer pages) needs a matching Referer
    expect(sameOrigin(req({ origin: "null" }), BASE)).toBe(false);
    expect(sameOrigin(req({ origin: "null", referer: `${BASE}/connections` }), BASE)).toBe(true);
    expect(sameOrigin(req({ referer: "https://evil.example/x" }), BASE)).toBe(false);
  });
});

describe("ago", () => {
  it("reads like a person would say it", () => {
    const now = Date.UTC(2026, 11, 7, 12);
    expect(ago(now - 20_000, now)).toBe("just now");
    expect(ago(now - 60_000, now)).toBe("1 minute ago");
    expect(ago(now - 5 * 3_600_000, now)).toBe("5 hours ago");
    expect(ago(now - 30 * 3_600_000, now)).toBe("yesterday");
    expect(ago(now - 90 * 86_400_000, now)).toBe("3 months ago");
  });
});

describe("sign out", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  });
  const start = () => {
    const cfg = {
      dataDir: mkdtempSync(join(tmpdir(), "facteur-logout-")),
      timeZone: "UTC",
      http: { publicUrl: BASE, sessionDays: 30, trustProxy: false, apiToken: undefined, apiTokenScopes: undefined, accessTeam: undefined, accessAud: undefined, adminPassword: "hunter2hunter2" },
      bridge: undefined,
    };
    const { app } = createApp(cfg as never, { mail: { account: "me@example.com" } } as never);
    return new Promise<string>((resolve) => {
      const server = app.listen(0, "127.0.0.1", () => {
        servers.push(server);
        resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
      });
    });
  };

  it("never signs out on GET (logout CSRF): offers the button instead", async () => {
    const url = await start();
    const res = await fetch(`${url}/logout`, { redirect: "manual" });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.text()).toContain('<form method="post" action="/logout"');
  });

  it("refuses a cross-site POST and signs out from our own pages", async () => {
    const url = await start();
    const evil = await fetch(`${url}/logout`, { method: "POST", redirect: "manual", headers: { origin: "https://evil.example" } });
    expect(evil.status).toBe(403);
    expect(evil.headers.get("set-cookie")).toBeNull();
    const own = await fetch(`${url}/logout`, { method: "POST", redirect: "manual", headers: { origin: BASE } });
    expect(own.status).toBe(303);
    expect(own.headers.get("set-cookie")).toMatch(/^facteur_owner=;.*Expires=Thu, 01 Jan 1970/);
  });

  it("serves the enhancement script from 'self', the only script source the CSP allows", async () => {
    const url = await start();
    const res = await fetch(`${url}/assets/facteur.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/javascript/);
    expect(res.headers.get("content-security-policy")).toContain("script-src 'self';");
    expect(await res.text()).toContain("data-copy");
  });

  it("puts a sign-out form, not a link, in the masthead", () => {
    const html = page("x", "", { nav: { owner: "me", signOut: true } });
    expect(html).not.toContain('href="/logout"');
    expect(html).toContain('<form method="post" action="/logout">');
  });
});
