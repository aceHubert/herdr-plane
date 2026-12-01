import test from "node:test";
import assert from "node:assert/strict";
import { log } from "../src/log.ts";

test("log：向 console.log 输出带 [MM-DD HH:MM:SS] 前缀的消息", () => {
  const captured: unknown[][] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    captured.push(args);
  };
  try {
    log("hello world");
  } finally {
    console.log = orig;
  }
  assert.equal(captured.length, 1);
  assert.match(String(captured[0][0]), /^\[\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] hello world$/);
});
