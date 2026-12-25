import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runIsolated, withTempDir, writeExecutableScript } from "./_helpers.ts";

const MOCK_HC = `#!/bin/sh
echo "$@" >> "$HC_LOG"
if [ "$1" = "run" ]; then
  echo '{"address":"t100","first_message":{"sent":true}}'
  exit 0
fi
if [ "$1" = "ls" ]; then
  echo '{"terminals":[]}'
  exit 0
fi
if [ "$1" = "read" ]; then
  echo "mock log"
  exit 0
fi
exit 0
`;

function setupBindingSql(ident: string, repo = "demo", mrIid = 12) {
  return `
    var ins = dbRun(
      "INSERT INTO work_bindings (work_item_id, plane_project_id, plane_workspace, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, prompt_title, gitlab_project_id, mr_iid, mr_url, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      "wi-${ident}", "p1", "ws", "${ident}", "${repo}", "/r", process.env.TMPDIR, "feat/${ident}",
      "plane-${ident}", "plane-orchestrator", "需求 ${ident}", 7, ${mrIid},
      "https://gl/mr/${mrIid}", "mr_open", 1
    );
    var id = Number(ins.lastInsertRowid);
    var dir = bindingArtifactDir(id);
    initLoopState(dir, {
      bindingId: id, ident: "${ident}", trunk: "main", branch: "feat/${ident}",
      worktreePath: process.env.TMPDIR,
    });
  `;
}

const NO_HUMAN = `async () => ({ ok: true, hasHumanNote: false, hasUnresolvedDiscussion: false, humanNotes: [], unresolvedDiscussionCount: 0 })`;
const OPEN_MR = (sha: string, ident: string) => `async () => ({
  ok: true,
  mr: {
    iid: 12, projectId: 7, state: "opened", sha: "${sha}", draft: false, workInProgress: false,
    hasConflicts: false, sourceBranch: "feat/${ident}", targetBranch: "main", webUrl: "https://gl/mr/12",
    detailedMergeStatus: "mergeable", headPipeline: { status: "success" },
  },
})`;

test("reconcileAutoMergeReview：开关关闭零轮询；统一延时与 CI 并行门禁后拉起 mr-verify- 顶级终端", () => {
  withTempDir("herdr-auto-orch-gate-", (root) => {
    const hcLog = path.join(root, "hc.log");
    const mockHc = writeExecutableScript(root, "mock-hc", MOCK_HC);
    const res = runIsolated(
      `
      import { initDb, dbRun } from "./src/db.ts";
      import { reconcileAutoMergeReview } from "./src/orchestrator.ts";
      import { bindingArtifactDir, initLoopState, ensureAutoReviewReady, readLoopState } from "./src/review_protocol.ts";

      initDb();
      ${setupBindingSql("gate-1", "demo", 12)}
      const id1 = id;
      ensureAutoReviewReady(dir, { sha: "abc1234", now: 1000 });
      ${setupBindingSql("gate-2", "other", 13)}
      const id2 = id;
      ensureAutoReviewReady(bindingArtifactDir(id2), { sha: "def5678", now: 1000 });

      let disabledCalls = 0;
      const disabled = await reconcileAutoMergeReview({
        terminals: [], now: 1100, autoMergeEnabled: false,
        getMergeRequestReviewStateFn: async () => { disabledCalls++; throw new Error("不应轮询"); },
      });

      let mrCalls = 0;
      const getMr = async ({ mrIid }) => {
        mrCalls++;
        return {
          ok: true,
          mr: {
            iid: mrIid, projectId: 7, state: "opened",
            sha: mrIid === 12 ? "abc1234" : "def5678",
            draft: false, workInProgress: false, hasConflicts: false,
            sourceBranch: mrIid === 12 ? "feat/gate-1" : "feat/gate-2", targetBranch: "main", webUrl: "https://gl/mr/" + mrIid,
            detailedMergeStatus: "mergeable",
            headPipeline: mrIid === 12 ? null : { status: "running" },
          },
        };
      };
      const before = await reconcileAutoMergeReview({
        terminals: [], now: 1100, autoMergeEnabled: true, autoMergeDelaySec: 300,
        syncMergeTargetFn: async () => { throw new Error("等待时不应合入目标分支"); },
        autoReviewPollIntervalSec: 0, autoMergeCiGraceSec: 15,
        getMergeRequestReviewStateFn: getMr,
        getMergeRequestHumanActivityFn: ${NO_HUMAN},
      });
      const waitingState = readLoopState(bindingArtifactDir(id1))?.auto_review;
      const draws = ["111111", "222222", "333333"];
      const launched = await reconcileAutoMergeReview({
        terminals: [
          { address: "t20", name: "mr-verify-111111", state: "live", labels: { plane_binding: "99" } },
          { address: "t21", name: "mrv-222222", state: "finished" },
        ], drawSuffix: () => draws.shift(), now: 1305, autoMergeEnabled: true, autoMergeDelaySec: 300,
        syncMergeTargetFn: async () => ({ status: "ready" }),
        autoReviewPollIntervalSec: 0, autoMergeCiGraceSec: 15,
        getMergeRequestReviewStateFn: getMr,
        getMergeRequestHumanActivityFn: ${NO_HUMAN},
      });
      console.log(JSON.stringify({
        disabled, disabledCalls, before, waitingState,
        launched,
        ar1: readLoopState(bindingArtifactDir(id1))?.auto_review,
        ar2: readLoopState(bindingArtifactDir(id2))?.auto_review,
        mrCalls,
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
    assert.equal(d.disabled, false);
    assert.equal(d.disabledCalls, 0);
    assert.equal(d.before, false);
    assert.equal(d.waitingState.status, "waiting");
    assert.equal(d.launched, true);
    assert.equal(d.ar1.status, "running");
    assert.equal(d.ar1.round, 1);
    assert.equal(d.ar1.reviewer_terminal_id, "t100");
    assert.equal(d.ar2.status, "waiting", "CI running 继续等待");
    const hcCalls = fs.readFileSync(hcLog, "utf8");
    assert.match(hcCalls, /run --bg --json --name mr-verify-333333 --cwd .* --label plane_binding=1 /);
  });
});

test("reconcileAutoMergeReview：延时期间人类评论立即让位；运行期轮询人工 merged 立即 kill", () => {
  withTempDir("herdr-auto-orch-human-", (root) => {
    const hcLog = path.join(root, "hc.log");
    const mockHc = writeExecutableScript(root, "mock-hc", MOCK_HC);
    const res = runIsolated(
      `
      import { initDb, dbRun } from "./src/db.ts";
      import { reconcileAutoMergeReview } from "./src/orchestrator.ts";
      import {
        bindingArtifactDir, initLoopState, ensureAutoReviewReady,
        readLoopState, recordAutoReviewDispatch,
      } from "./src/review_protocol.ts";

      initDb();
      ${setupBindingSql("human-1", "demo", 12)}
      const id1 = id;
      ensureAutoReviewReady(dir, { sha: "abc1234", now: 1000 });
      const human = await reconcileAutoMergeReview({
        terminals: [], now: 1100, autoMergeEnabled: true, autoMergeDelaySec: 300,
        autoReviewPollIntervalSec: 0,
        getMergeRequestReviewStateFn: ${OPEN_MR("abc1234", "human-1")},
        getMergeRequestHumanActivityFn: async () => ({
          ok: true, hasHumanNote: true, hasUnresolvedDiscussion: false,
          humanNotes: [{ author: "alice", body: "我来处理", createdAt: 1050 }], unresolvedDiscussionCount: 0,
        }),
      });
      const ar1 = readLoopState(bindingArtifactDir(id1))?.auto_review;

      ${setupBindingSql("human-2", "demo2", 13)}
      const id2 = id;
      const dir2 = bindingArtifactDir(id2);
      ensureAutoReviewReady(dir2, { sha: "def5678", now: 1000 });
      recordAutoReviewDispatch(dir2, { sha: "def5678", round: 1, reviewerTerminalId: "t9", now: 1010 });
      const events = [];
      const killed = await reconcileAutoMergeReview({
        terminals: [{ address: "t9", name: "mrv-human-2", parent: null, state: "live", status: "working" }],
        now: 2000, autoMergeEnabled: true, autoReviewPollIntervalSec: 20,
        autoMergeReviewTimeoutSec: 9999,
        getMergeRequestReviewStateFn: async () => ({
          ok: true,
          mr: {
            iid: 13, projectId: 7, state: "merged", sha: "def5678", draft: false, workInProgress: false,
            hasConflicts: false, sourceBranch: "feat/human-2", targetBranch: "main", webUrl: "https://gl/mr/13",
            headPipeline: { status: "success" },
          },
        }),
        getMergeRequestHumanActivityFn: ${NO_HUMAN},
        handleGitlabMrEventFn: async (body) => { events.push(body.object_attributes.action); },
      });
      const ar2 = readLoopState(dir2)?.auto_review;
      console.log(JSON.stringify({ human, ar1, killed, events, ar2 }));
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
    assert.equal(d.human, true);
    assert.equal(d.ar1.status, "aborted");
    assert.equal(d.ar1.abort_reason, "human_activity");
    assert.equal(d.killed, true);
    assert.deepEqual(d.events, ["merge"]);
    assert.equal(d.ar2.status, "aborted");
    const hcCalls = fs.readFileSync(hcLog, "utf8");
    assert.match(hcCalls, /kill t9/);
    assert.match(hcCalls, /rm t9/);
  });
});

test("reconcileAutoMergeReview：打回注入返修队列且不重复；超限/超时转 needs_human 并发通知", () => {
  withTempDir("herdr-auto-orch-verdict-", (root) => {
    const hcLog = path.join(root, "hc.log");
    const mockHc = writeExecutableScript(root, "mock-hc", MOCK_HC);
    const res = runIsolated(
      `
      import { initDb, dbRun, dbGet, dbAll } from "./src/db.ts";
      import { reconcileAndDispatchMrOpen, reconcileAutoMergeReview } from "./src/orchestrator.ts";
      import {
        bindingArtifactDir, initLoopState, ensureAutoReviewReady,
        readLoopState, recordAutoReviewDispatch, recordAutoReviewVerdict,
      } from "./src/review_protocol.ts";

      initDb();
      ${setupBindingSql("fix-1", "demo", 12)}
      const id1 = id;
      ensureAutoReviewReady(dir, { sha: "abc1234", now: 1000 });
      recordAutoReviewDispatch(dir, { sha: "abc1234", round: 1, reviewerTerminalId: "t1", now: 1010 });
      recordAutoReviewVerdict(dir, {
        sha: "abc1234", verdict: "changes_requested", summary: "缺测试",
        feedback: "请补充边界测试", now: 1020,
      });

      ${setupBindingSql("max-2", "demo2", 13)}
      const id2 = id;
      const dir2 = bindingArtifactDir(id2);
      ensureAutoReviewReady(dir2, { sha: "def5678", now: 1000 });
      recordAutoReviewDispatch(dir2, { sha: "def5678", round: 2, reviewerTerminalId: "t2", now: 1010 });
      recordAutoReviewVerdict(dir2, {
        sha: "def5678", verdict: "changes_requested", summary: "仍有问题",
        feedback: "第二轮仍未通过", now: 1020,
      });

      ${setupBindingSql("timeout-3", "demo3", 14)}
      const id3 = id;
      const dir3 = bindingArtifactDir(id3);
      ensureAutoReviewReady(dir3, { sha: "ghi9012", now: 1000 });
      recordAutoReviewDispatch(dir3, { sha: "ghi9012", round: 1, reviewerTerminalId: "t3", now: 1000 });

      const sent = [];
      const notifyDeps = {
        env: { FEISHU_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/test" },
        events: new Set(["auto_merge_needs_human"]),
        kit: {
          async pushMessage(factory, { channels }) {
            for (const ch of channels) sent.push(await factory(ch));
            return channels.map(ch => ({ channel: ch, status: "accepted" }));
          },
        },
      };
      const opts = {
        terminals: [{ address: "t3", name: "mrv-timeout-3", parent: null, state: "live", status: "working" }],
        now: 2000, autoMergeEnabled: true, autoMergeDelaySec: 0,
        autoMergeMaxRounds: 2, autoMergeReviewTimeoutSec: 900,
        autoReviewPollIntervalSec: 0, notifyDeps,
        getMergeRequestReviewStateFn: ${OPEN_MR("abc1234", "fix-1")},
        getMergeRequestHumanActivityFn: ${NO_HUMAN},
      };
      const first = await reconcileAutoMergeReview(opts);
      const second = await reconcileAutoMergeReview(opts);
      await Bun.sleep(20);
      const notes = dbAll("SELECT author, note, handled FROM review_notes WHERE binding_id = ?", id1);
      await reconcileAndDispatchMrOpen({
        now: 2100,
        terminals: [{ address: "t7", name: "plane-fix-1", parent: null, state: "live", status: "idle" }],
      });
      console.log(JSON.stringify({
        first, second, notes,
        ar1: readLoopState(bindingArtifactDir(id1))?.auto_review,
        row2: dbGet("SELECT status, needs_human, fail_reason FROM work_bindings WHERE id = ?", id2),
        ar2: readLoopState(dir2)?.auto_review,
        row3: dbGet("SELECT status, needs_human, fail_reason FROM work_bindings WHERE id = ?", id3),
        ar3: readLoopState(dir3)?.auto_review,
        sent: sent.map(s => ({ title: s.title, content: s.content })),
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
    assert.equal(d.first, true);
    assert.equal(d.second, false, "已注入返修不重复处理");
    assert.equal(d.notes.length, 1);
    assert.equal(d.notes[0].author, "merge-reviewer");
    assert.match(d.notes[0].note, /请补充边界测试/);
    const prompt = fs.readFileSync(hcLog, "utf8");
    assert.match(prompt, /send t7 Plane Work Item fix-1/);
    assert.match(prompt, /Plane 工作区: ws（.*不得按编号跨工作区查找/);
    assert.ok(prompt.includes("@merge-reviewer: " + d.notes[0].note));
    assert.ok(d.ar1.repair_injected_at);
    assert.equal(d.row2.needs_human, 1);
    assert.equal(d.row2.fail_reason, "auto_review_max_rounds");
    assert.equal(d.ar2.status, "needs_human");
    assert.equal(d.row3.needs_human, 1);
    assert.equal(d.row3.fail_reason, "auto_review_timeout");
    assert.equal(d.ar3.status, "needs_human");
    assert.ok(d.sent.length >= 2);
    assert.ok(d.sent.every((m: any) => m.title.includes("独立合并审核需人工")));
  });
});

test("reconcileAutoMergeReview：全局并发与同仓库串行只拉起一个独立审核", () => {
  withTempDir("herdr-auto-orch-serial-", (root) => {
    const hcLog = path.join(root, "hc.log");
    const mockHc = writeExecutableScript(root, "mock-hc", MOCK_HC);
    const res = runIsolated(
      `
      import { initDb, dbRun } from "./src/db.ts";
      import { reconcileAutoMergeReview } from "./src/orchestrator.ts";
      import { bindingArtifactDir, initLoopState, ensureAutoReviewReady, readLoopState } from "./src/review_protocol.ts";
      initDb();
      ${setupBindingSql("serial-1", "same-repo", 12)}
      const id1 = id;
      ensureAutoReviewReady(dir, { sha: "abc1234", now: 1000 });
      ${setupBindingSql("serial-2", "same-repo", 13)}
      const id2 = id;
      ensureAutoReviewReady(bindingArtifactDir(id2), { sha: "def5678", now: 1000 });
      const progressed = await reconcileAutoMergeReview({
        terminals: [], now: 2000, autoMergeEnabled: true, autoMergeDelaySec: 0,
        maxMergeReviewConcurrent: 2,
        syncMergeTargetFn: async () => ({ status: "ready" }),
        getMergeRequestReviewStateFn: async ({ mrIid }) => ({
          ok: true,
          mr: {
            iid: mrIid, projectId: 7, state: "opened", sha: mrIid === 12 ? "abc1234" : "def5678",
            draft: false, workInProgress: false, hasConflicts: false,
            sourceBranch: mrIid === 12 ? "feat/serial-1" : "feat/serial-2", targetBranch: "main", webUrl: "",
            detailedMergeStatus: "mergeable",
            headPipeline: { status: "success" },
          },
        }),
        getMergeRequestHumanActivityFn: ${NO_HUMAN},
      });
      console.log(JSON.stringify({
        progressed,
        ar1: readLoopState(bindingArtifactDir(id1))?.auto_review,
        ar2: readLoopState(bindingArtifactDir(id2))?.auto_review,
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
    assert.equal(d.ar1.status, "running");
    assert.equal(d.ar2.status, "waiting", "同仓库串行");
  });
});
