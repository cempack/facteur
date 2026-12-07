import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

function start(imapError: Error | undefined) {
  const cfg = {
    dataDir: mkdtempSync(join(tmpdir(), "facteur-health-")),
    timeZone: "UTC",
    http: { publicUrl: "https://facteur.example.com", sessionDays: 30, trustProxy: false, apiToken: undefined, apiTokenScopes: undefined, accessTeam: undefined, accessAud: undefined, adminPassword: undefined },
    bridge: undefined,
  };
  const deps = {
    mail: {
      account: "me@example.com",
      pool: {
        withClient: async () => {
          if (imapError) throw imapError;
          return undefined;
        },
      },
    },
  };
  const { app } = createApp(cfg as never, deps as never);
  return new Promise<string>((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      servers.push(server);
      resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    });
  });
}

describe("/healthz", () => {
  it("answers ok without the deep check", async () => {
    const base = await start(new Error("unused"));
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("deep check failure returns a generic status without the IMAP error text", async () => {
    const base = await start(new Error("LOGIN failed for me@example.com at imap.proton.me:1143"));
    const res = await fetch(`${base}/healthz?deep`);
    const text = await res.text();
    expect(res.status).toBe(503);
    expect(JSON.parse(text)).toEqual({ ok: false, imap: false });
    expect(text).not.toContain("imap.proton.me");
    expect(text).not.toContain("LOGIN failed");
  });

  it("deep check success reports imap ok", async () => {
    const base = await start(undefined);
    const res = await fetch(`${base}/healthz?deep`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, imap: true });
  });
});
