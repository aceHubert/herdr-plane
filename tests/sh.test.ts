import test from "node:test";
import assert from "node:assert/strict";
import { sh } from "../src/sh.ts";
import { withTempDir } from "./_helpers.ts";

test("sh：返回退出码、stdout/stderr 并支持 cwd", () => {
  const ok = sh(["/bin/sh", "-c", "printf 'out'; printf 'err' >&2"]);
  assert.equal(ok.code, 0);
  assert.equal(ok.stdout, "out");
  assert.equal(ok.stderr, "err");

  const fail = sh(["/bin/sh", "-c", "exit 7"]);
  assert.equal(fail.code, 7);

  withTempDir("herdr-sh-", (dir) => {
    const r = sh(["/bin/pwd"], 5000, dir);
    assert.equal(r.code, 0);
    assert.ok(r.stdout.trim().endsWith(dir.split("/").pop()!));
  });
});
