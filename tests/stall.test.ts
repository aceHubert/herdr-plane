import test from "node:test";
import assert from "node:assert/strict";
import { runIsolated } from "./_helpers.ts";

test("stall：有效执行时长扣除停摆，停摆满 STALL_RELEASE_SEC 释放并发槽，两类超时分别判定", () => {
  const res = runIsolated(
    `
    import { activeElapsedSec, slotReleased, stallElapsedSec, workingTimeoutKind } from "./src/stall.ts";
    const base = { working_started_at: 1000, started_at: 1000, created_at: 900, stalled_seconds: 0, stall_since: null };
    const pausedThenStalled = { ...base, stalled_seconds: 400, stall_since: 1600 };
    console.log(JSON.stringify({
      wall: activeElapsedSec(base, 2000),
      pausedTotal: activeElapsedSec(pausedThenStalled, 2000),
      stallFor: stallElapsedSec(pausedThenStalled, 2000),
      releasedJustBefore: slotReleased({ ...base, stall_since: 1000 }, 1299),
      releasedAtLimit: slotReleased({ ...base, stall_since: 1000 }, 1300),
      releasedWhenIdle: slotReleased(base, 99999),
      workingKind: workingTimeoutKind(base, 1601),
      withinKind: workingTimeoutKind(pausedThenStalled, 2199),
      stallKind: workingTimeoutKind({ ...base, stall_since: 1000 }, 2601),
      stallKindDisabled: workingTimeoutKind({ ...base, stall_since: 1000 }, 2601, { stallMaxSec: 0 }),
      startFromCreated: activeElapsedSec({ created_at: 1000 }, 1500),
      startMissing: activeElapsedSec({}, 1500),
    }));
    `,
    { MAX_WORKING_SECONDS: "600", STALL_RELEASE_SEC: "300", STALL_MAX_SECONDS: "1600" },
  );
  assert.equal(res.exitCode, 0, res.stderr + res.stdout);
  assert.deepEqual(res.json(), {
    // 没有停摆时就是墙钟时长
    wall: 1000,
    // 2000 - 1000 - 已结束的 400 - 进行中的 400
    pausedTotal: 200,
    stallFor: 400,
    releasedJustBefore: false,
    releasedAtLimit: true,
    releasedWhenIdle: false,
    // 有效时长 601 > 600
    workingKind: "working",
    // 有效时长 200，停摆 599，都未超限
    withinKind: null,
    // 有效时长 0，停摆 1601 > 1600
    stallKind: "stall",
    stallKindDisabled: null,
    startFromCreated: 500,
    startMissing: 1500,
  });
});
