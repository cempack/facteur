import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { join } from "node:path";
import { Audit } from "./audit.ts";
import { CalendarService } from "./calendar/service.ts";
import { DriveService } from "./drive/service.ts";
import { RevealStore } from "./pass/reveal.ts";
import { PassService } from "./pass/service.ts";
import { loadConfig } from "./config.ts";
import { createApp } from "./http/app.ts";
import { log } from "./log.ts";
import { availableScopes } from "./mcp/context.ts";
import { buildServer, SERVER_VERSION } from "./mcp/server.ts";
import { Mailer } from "./mail/send.ts";
import { MailService } from "./mail/service.ts";

const cfg = loadConfig();
const mail = new MailService(cfg);
const mailer = new Mailer(cfg.bridge, cfg.identities[0]!);
const audit = new Audit(cfg.dataDir);
const deps = {
  mail,
  mailer,
  cfg,
  audit,
  pass: new PassService(cfg.pass),
  reveals: new RevealStore(),
  calendar: new CalendarService(cfg.calendars, join(cfg.dataDir, "calendars.json")),
  ...(cfg.drive ? { drive: new DriveService() } : {}),
};

let shutdown: () => Promise<unknown>;

if (cfg.transport === "stdio") {
  // local use: one trusted process, every scope (FACTEUR_SCOPES can narrow it)
  const scopes = new Set((process.env.FACTEUR_SCOPES ?? availableScopes(cfg).join(" ")).split(/[\s,]+/).filter(Boolean));
  const server = buildServer({ ...deps, client: "stdio", scopes });
  await server.connect(new StdioServerTransport());
  log.info("facteur ready on stdio", { version: SERVER_VERSION, scopes: [...scopes] });
  shutdown = () => server.close();
} else {
  const { app, close } = createApp(cfg, deps);
  const http = app.listen(cfg.http.port, "0.0.0.0", () =>
    log.info("facteur listening", { version: SERVER_VERSION, port: cfg.http.port, url: `${cfg.http.publicUrl}/mcp` }),
  );
  shutdown = async () => {
    http.close();
    await close();
  };
}

// check Bridge at boot, without blocking it (Bridge may still be starting)
mail.pool
  .withClient((c) => c.noop())
  .then(() => log.info("bridge imap ok"))
  .catch((e) => log.warn("bridge imap not reachable yet", { error: String(e?.message ?? e) }));
mailer
  .verify()
  .then(() => log.info("bridge smtp ok"))
  .catch((e) => log.warn("bridge smtp not reachable yet", { error: String(e?.message ?? e) }));

if (deps.pass.token()) {
  deps.pass
    .check()
    .then(() => log.info("pass ok"))
    .catch((e) => log.warn("pass not ready", { error: String(e?.message ?? e) }));
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, async () => {
    log.info("shutting down", { signal: sig });
    // flush the audit queue last, so entries recorded just before the signal reach disk
    await Promise.race([
      Promise.allSettled([shutdown(), mail.close(), Promise.resolve(mailer.close())]).then(() => audit.flush()),
      new Promise((r) => setTimeout(r, 5_000)),
    ]);
    process.exit(0);
  });
}
