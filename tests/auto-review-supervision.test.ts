import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runIsolated, withTempDir, writeExecutableScript } from "./_helpers.ts";

const MOCK_HC = `#!/bin/sh
echo "$@" >> "$HC_LOG"
if [ "$1" = "run" ]; then echo '{"address":"t100","first_message":{"sent":true}}'; exit 0; fi
if [ "$1" = "ls" ]; then echo '{"terminals":[]}'; exit 0; fi
if [ "$1" = "read" ]; then echo "log"; exit 0; fi
exit 0
`;

function setup(ident: string, status = "mr_open") {
  return `
    var ins = dbRun(
      "INSERT INTO work_bindings (work_item_id, plane_project_id, plane_workspace, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, prompt_title, is_app, gitlab_project_id, mr_iid, mr_url, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      "wi-${ident}", "p1", "ws", "${ident}", "demo", "/r", process.env.TMPDIR, "feat/${ident}",
      "plane-${ident}", "plane-worker", "需求 ${ident}", 0, 7, 12,
      "https://gl/mr/12", "${status}", 1
    );
    var id = Number(ins.lastInsertRowid);
    var dir = bindingArtifactDir(id);
    initLoopState(dir, {
      bindingId: id, ident: "${ident}", trunk: "main", branch: "feat/${ident}",
      worktreePath: process.env.TMPDIR, reviewTemplate: "review-worker", maxRounds: 2, maxErrors: 2, reviewTimeoutSec: 300,
    });
  `;
}

test("superviseRunningAutoReview：启动宽限内不误判退出，宽限后才转 auto_review_exited", () => {
  withTempDir("herdr-auto-boot-", (root) => {
    const mockHc = writeExecutableScript(root, "mock-hc", MOCK_HC);
    const res = runIsolated(
      `
      import { initDb, dbRun, dbGet } from "./src/db.ts";
      import { reconcileAutoMergeReview } from "./src/orchestrator.ts";
      import {
        bindingArtifactDir, ensureAutoReviewReady, initLoopState,
        readLoopState, recordAutoReviewDispatch,
      } from "./src/review_protocol.ts";
      initDb();
      ${setup("boot-1")}
      ensureAutoReviewReady(dir, { sha: "abc1234", now: 1000 });
      recordAutoReviewDispatch(dir, { sha: "abc1234", round: 1, reviewerTerminalId: "t9", now: 1000 });
      let calls = 0;
      const opts = {
        terminals: [], now: 1010, autoMergeEnabled: true,
        autoMergeReviewTimeoutSec: 9999, stallDelaySec: 30,
        getMergeRequestReviewStateFn: async () => { calls++; return { ok: false, status: 0, error: "no" }; },
        getMergeRequestHumanActivityFn: async () => { calls++; return { ok: false, status: 0, error: "no" }; },
      };
      const first = await reconcileAutoMergeReview(opts);
      const running = readLoopState(dir)?.auto_review;
      const second = await reconcileAutoMergeReview({ ...opts, now: 1040 });
      console.log(JSON.stringify({
        first, second, calls, running,
        row: dbGet("SELECT needs_human, fail_reason FROM work_bindings WHERE id = ?", id),
        ar: readLoopState(dir)?.auto_review,
      }));
      `,
      {
        QUEUE_DB: ":memory:",
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        HC_BIN: mockHc,
        HC_LOG: path.join(root, "hc.log"),
        BOOT_GRACE_SEC: "30",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const d = res.json();
    assert.equal(d.first, false);
    assert.equal(d.running.status, "running");
    assert.equal(d.second, true);
    assert.equal(d.calls, 0, "启动宽限内不发起 GitLab 轮询");
    assert.deepEqual(d.row, { needs_human: 1, fail_reason: "auto_review_exited" });
    assert.equal(d.ar.status, "needs_human");
  });
});

test("superviseRunningAutoReview：live+done 未写裁决时按防抖提醒，不直接 kill；已写终态则正常收尾", () => {
  withTempDir("herdr-auto-done-", (root) => {
    const hcLog = path.join(root, "hc.log");
    const mockHc = writeExecutableScript(root, "mock-hc", MOCK_HC);
    const res = runIsolated(
      `
      import { initDb, dbRun, dbGet, dbAll } from "./src/db.ts";
      import { reconcileAutoMergeReview } from "./src/orchestrator.ts";
      import {
        bindingArtifactDir, ensureAutoReviewReady, initLoopState,
        readLoopState, recordAutoReviewDispatch, recordAutoReviewVerdict,
      } from "./src/review_protocol.ts";
      initDb();
      ${setup("done-1")}
      const id1 = id;
      ensureAutoReviewReady(dir, { sha: "abc1234", now: 1000 });
      recordAutoReviewDispatch(dir, { sha: "abc1234", round: 1, reviewerTerminalId: "t9", now: 1000 });
      ${setup("done-2")}
      const id2 = id;
      const dir2 = bindingArtifactDir(id2);
      ensureAutoReviewReady(dir2, { sha: "def5678", now: 1000 });
      recordAutoReviewDispatch(dir2, { sha: "def5678", round: 1, reviewerTerminalId: "t8", now: 1000 });
      recordAutoReviewVerdict(dir2, {
        sha: "def5678", verdict: "changes_requested", summary: "需修改",
        feedback: "请补充边界测试", now: 1100,
      });

      const sent = [];
      let mrCalls = 0;
      const notifyDeps = {
        env: { FEISHU_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/test" },
        events: new Set(["blocked"]),
        kit: {
          async pushMessage(factory, { channels }) {
            for (const ch of channels) sent.push(await factory(ch));
            return channels.map(ch => ({ channel: ch, status: "accepted" }));
          },
        },
      };
      const terminals = [
        { address: "t9", name: "mrv-done-1", parent: null, state: "live", status: "done", turn: 2 },
        { address: "t8", name: "mrv-done-2", parent: null, state: "live", status: "done", turn: 1 },
      ];
      const opts = {
        terminals, now: 2000, autoMergeEnabled: true, stallDelaySec: 30,
        autoMergeReviewTimeoutSec: 9999, notifyDeps,
        getMergeRequestReviewStateFn: async () => { mrCalls++; return { ok: false, status: 0, error: "no" }; },
        getMergeRequestHumanActivityFn: async () => { mrCalls++; return { ok: false, status: 0, error: "no" }; },
      };
      const first = await reconcileAutoMergeReview(opts);
      const second = await reconcileAutoMergeReview({ ...opts, now: 2010 });
      const third = await reconcileAutoMergeReview({ ...opts, now: 2035 });
      await Bun.sleep(20);
      console.log(JSON.stringify({
        first, second, third, sent: sent.map(s => ({ title: s.title, content: s.content })), mrCalls,
        ar1: readLoopState(bindingArtifactDir(id1))?.auto_review,
        row1: dbGet("SELECT needs_human, fail_reason FROM work_bindings WHERE id = ?", id1),
        ar2: readLoopState(dir2)?.auto_review,
        notes: dbAll("SELECT author, note FROM review_notes WHERE binding_id = ?", id2),
      }));
      `,
      {
        QUEUE_DB: ":memory:",
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        HC_BIN: mockHc,
        HC_LOG: hcLog,
        BOOT_GRACE_SEC: "30",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const d = res.json();
    assert.equal(d.first, true);
    assert.equal(d.second, false);
    assert.equal(d.third, false);
    assert.equal(d.sent.length, 1);
    assert.match(d.sent[0].content, /未写回裁决/);
    assert.equal(d.mrCalls, 0, "done 防抖期间不依赖 GitLab 轮询");
    assert.equal(d.ar1.status, "running");
    assert.deepEqual(d.row1, { needs_human: 0, fail_reason: "" });
    assert.equal(d.ar2.status, "changes_requested");
    assert.equal(d.notes.length, 1);
    assert.match(d.notes[0].note, /请补充边界测试/);
    const hcCalls = fs.readFileSync(hcLog, "utf8");
    assert.doesNotMatch(hcCalls, /kill t9/);
  });
});

test("reconcileAutoMergeReview：关闭开关后仍监督运行中/残留 mrv-，但不轮询 waiting 或注入新返修", () => {
  withTempDir("herdr-auto-disabled-", (root) => {
    const hcLog = path.join(root, "hc.log");
    const mockHc = writeExecutableScript(root, "mock-hc", MOCK_HC);
    const res = runIsolated(
      `
      import { initDb, dbRun } from "./src/db.ts";
      import { reconcileAutoMergeReview } from "./src/orchestrator.ts";
      import {
        bindingArtifactDir, ensureAutoReviewReady, initLoopState,
        readLoopState, recordAutoReviewDispatch, recordAutoReviewVerdict,
      } from "./src/review_protocol.ts";
      initDb();
      ${setup("off-running")}
      const idRunning = id;
      ensureAutoReviewReady(dir, { sha: "abc1234", now: 1000 });
      recordAutoReviewDispatch(dir, { sha: "abc1234", round: 1, reviewerTerminalId: "t9", now: 1000 });
      dbRun("INSERT INTO review_notes (binding_id, author, note, created_at) VALUES (?,?,?,?)", idRunning, "alice", "@plane 人工处理", 1100);

      ${setup("off-waiting")}
      const idWaiting = id;
      ensureAutoReviewReady(dir, { sha: "def5678", now: 1000 });

      ${setup("off-merged", "merged")}
      const idMerged = id;
      const dirMerged = bindingArtifactDir(idMerged);
      ensureAutoReviewReady(dirMerged, { sha: "ghi9012", now: 1000 });
      recordAutoReviewDispatch(dirMerged, { sha: "ghi9012", round: 1, reviewerTerminalId: "t8", now: 1000 });
      recordAutoReviewVerdict(dirMerged, { sha: "ghi9012", verdict: "merged", summary: "ok", now: 1100 });

      let calls = 0;
      const progressed = await reconcileAutoMergeReview({
        terminals: [
          { address: "t9", name: "mrv-off-running", parent: null, state: "live", status: "working" },
          { address: "t8", name: "mrv-off-merged", parent: null, state: "live", status: "working" },
        ],
        now: 2000, autoMergeEnabled: false,
        getMergeRequestReviewStateFn: async () => { calls++; return { ok: false, status: 0, error: "no" }; },
        getMergeRequestHumanActivityFn: async () => { calls++; return { ok: false, status: 0, error: "no" }; },
      });
      console.log(JSON.stringify({
        progressed, calls,
        running: readLoopState(bindingArtifactDir(idRunning))?.auto_review,
        waiting: readLoopState(bindingArtifactDir(idWaiting))?.auto_review,
      }));
      `,
      {
        QUEUE_DB: ":memory:",
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        HC_BIN: mockHc,
        HC_LOG: hcLog,
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const d = res.json();
    assert.equal(d.progressed, true);
    assert.equal(d.calls, 0, "关闭时不轮询 waiting 或注入新返修");
    assert.equal(d.running.status, "aborted");
    assert.equal(d.waiting.status, "waiting");
    const hcCalls = fs.readFileSync(hcLog, "utf8");
    assert.match(hcCalls, /kill t9/);
    assert.match(hcCalls, /kill t8/);
  });
});

test("handleTerminalAutoReview：审核已 merged 但 Webhook 丢失时立即补收口", () => {
  withTempDir("herdr-auto-finalize-", (root) => {
    const mockHc = writeExecutableScript(root, "mock-hc", MOCK_HC);
    const res = runIsolated(
      `
      import { initDb, dbRun } from "./src/db.ts";
      import { reconcileAutoMergeReview } from "./src/orchestrator.ts";
      import {
        bindingArtifactDir, ensureAutoReviewReady, initLoopState,
        readLoopState, recordAutoReviewDispatch, recordAutoReviewVerdict,
      } from "./src/review_protocol.ts";
      initDb();
      ${setup("finalize-1")}
      ensureAutoReviewReady(dir, { sha: "abc1234", now: 1000 });
      recordAutoReviewDispatch(dir, { sha: "abc1234", round: 1, reviewerTerminalId: "t9", now: 1000 });
      recordAutoReviewVerdict(dir, { sha: "abc1234", verdict: "merged", summary: "审核通过", now: 1100 });
      const events = [];
      let mrCalls = 0;
      const progressed = await reconcileAutoMergeReview({
        terminals: [], now: 2000, autoMergeEnabled: true,
        getMergeRequestReviewStateFn: async () => { mrCalls++; return { ok: false, status: 0, error: "no" }; },
        getMergeRequestHumanActivityFn: async () => { mrCalls++; return { ok: false, status: 0, error: "no" }; },
        handleGitlabMrEventFn: async (body) => { events.push(body.object_attributes.action); },
      });
      console.log(JSON.stringify({
        progressed, events, mrCalls,
        ar: readLoopState(dir)?.auto_review,
      }));
      `,
      {
        QUEUE_DB: ":memory:",
        ARTIFACTS_ROOT: path.join(root, "artifacts"),
        HC_BIN: mockHc,
        HC_LOG: path.join(root, "hc.log"),
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const d = res.json();
    assert.equal(d.progressed, true);
    assert.deepEqual(d.events, ["merge"]);
    assert.equal(d.mrCalls, 0);
    assert.equal(d.ar.status, "merged");
  });
});
