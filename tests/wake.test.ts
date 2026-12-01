import test from "node:test";
import assert from "node:assert/strict";
import { sleepWake, wakeNow } from "../src/wake.ts";

test("sleepWake：超时自然唤醒，调用 wakeNow 可提前立即唤醒", async () => {
  // 无等待者时调用 wakeNow 不抛错
  wakeNow();

  const t0 = Date.now();
  await sleepWake(25);
  assert.ok(Date.now() - t0 >= 15);

  const t1 = Date.now();
  const pending = sleepWake(5000);
  setTimeout(() => wakeNow(), 15);
  await pending;
  assert.ok(Date.now() - t1 < 1000, "wakeNow 应远早于 5000ms 唤醒");
});
