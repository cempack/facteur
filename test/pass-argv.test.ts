import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PassService } from "../src/pass/service.ts";

describe("pass-cli argv", () => {
  it("passes user-supplied field names and ids so a leading '-' can't be read as a flag", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pass-argv-"));
    const bin = join(dir, "fake-pass-cli");
    // a stand-in for pass-cli that, like a strict flag parser, refuses a flag whose value looks like a flag
    writeFileSync(
      bin,
      [
        "#!/bin/sh",
        'prev=""',
        'for a in "$@"; do',
        '  case "$prev" in',
        '    --field|--share-id|--item-id|--vault-name) case "$a" in -*) echo "error: value for $prev looks like a flag: $a" >&2; exit 2;; esac;;',
        "  esac",
        '  prev="$a"',
        "done",
        "echo VALUE",
        "",
      ].join("\n"),
    );
    chmodSync(bin, 0o755);
    const svc = new PassService({ token: "pst_abc::key", bin, sessionDir: join(dir, "session"), tokenFile: join(dir, "token") });

    await expect(svc.field({ shareId: "-share", itemId: "item" }, "-notes", "test reason")).resolves.toBe("VALUE");
    await expect(svc.update({ shareId: "share", itemId: "item" }, { "-custom": "-value" }, "test reason")).resolves.toBeUndefined();
  });
});
