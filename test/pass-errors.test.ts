import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PassService } from "../src/pass/service.ts";

describe("pass-cli failures", () => {
  it("never echoes argv (which can carry a new password) in the error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pass-test-"));
    const bin = join(dir, "fake-pass-cli");
    // a stand-in for pass-cli: signs in fine, fails silently on item update
    writeFileSync(bin, '#!/bin/sh\nif [ "$1" = item ] && [ "$2" = update ]; then exit 3; fi\nexit 0\n');
    chmodSync(bin, 0o755);
    const svc = new PassService({ token: "pst_abc::key", bin, sessionDir: join(dir, "session"), tokenFile: join(dir, "token") });
    const err = await svc
      .update({ shareId: "share", itemId: "item" }, { password: "hunter2-SECRET" }, "test reason")
      .then(() => undefined, (e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).not.toContain("hunter2");
    expect(err!.message).toContain("pass-cli item update");
  });
});
