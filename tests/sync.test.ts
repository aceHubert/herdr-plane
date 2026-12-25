import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { runIsolated, withTempDir, writeExecutableScript } from "./_helpers.ts";

test("syncMrStates：未配置 GitLab 返回 -1，待审和受阻的 MR 按真实终态收口", () => {
  withTempDir("herdr-sync-", (root) => {
    const mockHc = writeExecutableScript(
      root,
      "mock-hc",
      `#!/bin/sh
case "$1" in
  ls) echo '{"terminals":[]}' ;;
  *) exit 0 ;;
esac
`,
    );

    const res = runIsolated(
      `
      import { initDb, dbRun, dbGet, dbAll } from "./src/db.ts";
      import { syncMrStates } from "./src/sync.ts";

      initDb();
      const unconfigured = await syncMrStates("", "");

      const ins = (ident, mrIid, status = "mr_open") => {
        const r = dbRun(
          "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, gitlab_project_id, mr_iid, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
          "wi-" + ident, "p1", ident, "demo", "/nonexistent", "/nonexistent", "feat/" + ident, "plane-" + ident, "plane-orchestrator", 10, mrIid, status, 1
        );
        return Number(r.lastInsertRowid);
      };
      const idOpen = ins("a-1", 101);
      const idErr = ins("a-2", 102);
      const idClosed = ins("a-3", 103);
      const blockedOpen = ins("a-4", 104, "blocked");
      const blockedClosed = ins("a-5", 105, "blocked");
      const blockedMerged = ins("a-6", 106, "blocked");
      dbRun("UPDATE work_bindings SET needs_human = 1 WHERE status = 'blocked'");
      dbRun("INSERT INTO review_notes (binding_id, author, note, created_at) VALUES (?,?,?,?)", idClosed, "u", "@plane x", 1);

      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.endsWith("/merge_requests/101")) return new Response(JSON.stringify({ state: "opened" }), { status: 200 });
        if (u.endsWith("/merge_requests/102")) return new Response("err", { status: 500 });
        if (u.endsWith("/merge_requests/103")) return new Response(JSON.stringify({ state: "closed", description: "" }), { status: 200 });
        if (u.endsWith("/merge_requests/104")) return Response.json({ state: "opened" });
        if (u.endsWith("/merge_requests/105")) return Response.json({ state: "closed" });
        if (u.endsWith("/merge_requests/106")) return Response.json({ state: "merged" });
        return new Response("404", { status: 404 });
      };

      const fixed = await syncMrStates("https://gitlab.example.invalid", "token");
      const statuses = dbAll("SELECT id, status FROM work_bindings ORDER BY id ASC");
      const noteHandled = dbGet("SELECT handled FROM review_notes WHERE binding_id = ?", idClosed).handled;
      console.log(JSON.stringify({ unconfigured, fixed, statuses, noteHandled, ids: { idOpen, idErr, idClosed, blockedOpen, blockedClosed, blockedMerged } }));
      `,
      {
        QUEUE_DB: ":memory:",
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        HC_BIN: mockHc,
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const d = res.json();
    assert.equal(d.unconfigured, -1);
    assert.equal(d.fixed, 3);
    assert.deepEqual(d.statuses, [
      { id: d.ids.idOpen, status: "mr_open" },
      { id: d.ids.idErr, status: "mr_open" },
      { id: d.ids.idClosed, status: "closed" },
      { id: d.ids.blockedOpen, status: "blocked" },
      { id: d.ids.blockedClosed, status: "closed" },
      { id: d.ids.blockedMerged, status: "merged" },
    ]);
    assert.equal(d.noteHandled, 1);
  });
});
