import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_URL,
  RequestError,
  type SetTimer,
  elapsedOf,
  fetchStatus,
  formatDuration,
  formatRelative,
  getText,
  isLoopback,
  logText,
  messageOf,
  normalizeBaseUrl,
  pageQuery,
  parseSnapshot,
  reportsText,
  testConnection,
  timingOf,
  toRequestError,
  withTimeout,
  wsStatusUrl,
} from "../src/mod/api.ts";

type ResponseLike = { status: number; text: () => Promise<string> };

/** 真实定时器。Bun 的测试环境里有 setTimeout；Herdr 里没有，所以 api.ts 要求调用方注入。 */
const setTimer: SetTimer = (fn, ms) => {
  const id = setTimeout(fn, ms);
  return () => clearTimeout(id);
};
/** 从不触发的定时器，给本来就不该超时的请求用。 */
const idle: SetTimer = () => () => {};

/** 一个总是回同一种响应的 fetch。 */
const respond =
  (status: number, text: string) =>
  async (): Promise<ResponseLike> => ({ status, text: async () => text });

test("normalizeBaseUrl：补协议与默认端口、忽略路径、拒绝非法输入", () => {
  const norm = (input: unknown) => normalizeBaseUrl(input);
  assert.equal(norm("").error, "请输入地址");
  assert.equal(norm("  192.168.2.203  ").url, "http://192.168.2.203:8901");
  assert.equal(norm("192.168.2.203:9000/").url, "http://192.168.2.203:9000");
  assert.equal(norm("herdr.local:9000").url, "http://herdr.local:9000");
  assert.equal(norm("HTTP://Mac-Book.local:8901/api/status?x=1").url, "http://mac-book.local:8901");
  // https 不补端口：一般经反向代理
  assert.equal(norm("https://herdr.example.com/").url, "https://herdr.example.com");
  assert.equal(norm("https://herdr.example.com:8443").url, "https://herdr.example.com:8443");
  assert.equal(norm("ftp://host").error, "只支持 http:// 或 https:// 开头的地址");
  for (const bad of ["http://", "http://host:abc", "http://host:0", "http://host:70000", "my machine", "user@host"]) {
    assert.ok(norm(bad).error, bad);
  }
  // 主机和端口单独给出，供 TCP 探测使用：IPv6 去掉方括号，https 默认 443
  assert.deepEqual([norm("[::1]:8901").url, norm("[::1]:8901").host, norm("[::1]:8901").port], ["http://[::1]:8901", "::1", 8901]);
  assert.deepEqual([norm("https://herdr.example.com").host, norm("https://herdr.example.com").port], ["herdr.example.com", 443]);
});

test("isLoopback：只有守护进程在本机时才算", () => {
  assert.equal(isLoopback(DEFAULT_URL), true);
  assert.equal(isLoopback("http://localhost:8901"), true);
  assert.equal(isLoopback("http://[::1]:8901"), true);
  assert.equal(isLoopback("http://192.168.2.203:8901"), false);
  assert.equal(isLoopback("https://herdr.example.com"), false);
  assert.equal(isLoopback(""), false);
});

test("toRequestError：按错误文本区分连接被拒绝与超时", () => {
  assert.equal(toRequestError(new Error("Connection refused (os error 61)")).reason, "refused");
  assert.equal(toRequestError("connect ETIMEDOUT 10.0.0.1").reason, "timeout");
  assert.equal(toRequestError("WebSocket handshake timed out").reason, "timeout");
  assert.equal(toRequestError(new Error("boom")).reason, "error");
  const mine = new RequestError("status", "HTTP 503", 503);
  assert.equal(toRequestError(mine), mine);
  assert.equal(mine.status, 503);
});

test("getText：200 返回正文，其他状态码抛 status，连接失败保留原因", async () => {
  assert.deepEqual(await getText(respond(200, "ok"), "http://x/healthz", { setTimer }), { status: 200, text: "ok" });
  await assert.rejects(
    getText(respond(503, "busy"), "http://x/healthz", { setTimer }),
    (e: unknown) => e instanceof RequestError && e.reason === "status" && e.status === 503,
  );
  await assert.rejects(
    getText(async () => { throw new Error("Connection refused"); }, "http://x/healthz", { setTimer }),
    (e: unknown) => e instanceof RequestError && e.reason === "refused",
  );
  // 连都没连上时状态码是 0：按连接失败处理，不当成 HTTP 状态码
  await assert.rejects(
    getText(respond(0, ""), "http://x/healthz", { setTimer }),
    (e: unknown) => e instanceof RequestError && e.reason === "error",
  );
});

test("getText：超过时限判为超时；定时器在请求结束后被取消", async () => {
  const cancelled: boolean[] = [];
  const firing: SetTimer = (fn) => {
    queueMicrotask(fn);
    return () => cancelled.push(true);
  };
  const never = () => new Promise<ResponseLike>(() => {});
  await assert.rejects(
    getText(never, "http://x/healthz", { setTimer: firing, timeoutMs: 1000 }),
    (e: unknown) => e instanceof RequestError && e.reason === "timeout" && e.message === "1 秒内没有响应",
  );
  assert.deepEqual(cancelled, [true]);
  cancelled.length = 0;
  // 请求正常结束：定时器同样要被取消，否则它会留着等一个已经结束的请求
  await getText(respond(200, "ok"), "http://x/healthz", { setTimer: () => () => cancelled.push(true), timeoutMs: 1000 });
  assert.deepEqual(cancelled, [true]);
});

test("testConnection：探测 healthz 并把结果归类成给用户看的一句话", async () => {
  assert.deepEqual(await testConnection(respond(200, "ok\n"), "127.0.0.1", { setTimer }), {
    state: "ok", message: "已连接", url: "http://127.0.0.1:8901",
  });
  // 通了但不是这个守护进程：正文不对，或状态码不对
  const page = await testConnection(respond(200, "<html>welcome</html>"), "http://nginx.example.com", { setTimer });
  assert.equal(page.state, "bad");
  assert.equal(page.url, "http://nginx.example.com:8901");
  assert.match((await testConnection(respond(404, "nope"), "10.0.0.5", { setTimer })).message, /HTTP 404/);
  const fail = (message: string) => async (): Promise<ResponseLike> => { throw new Error(message); };
  assert.equal((await testConnection(fail("Connection refused"), "10.0.0.5", { setTimer })).state, "refused");
  assert.equal((await testConnection(fail("timed out"), "10.0.0.5", { setTimer })).state, "timeout");
  assert.equal((await testConnection(fail("boom"), "10.0.0.5", { setTimer })).state, "error");
  assert.equal((await testConnection(respond(200, "ok"), "ftp://x", { setTimer })).state, "invalid");
});

test("testConnection：fetch 很快失败时，用 TCP 探测区分连接被拒绝与主机名解析不了", async () => {
  // Herdr 运行时的 fetch 对这两种情况报的是同一句话，窗口里实测的文本如下
  const runtimeText = (url: string) => `fetching ${url}/healthz failed: error sending request for url (${url}/healthz)`;
  const failWith = (message: string) => async (): Promise<ResponseLike> => { throw new Error(message); };
  const refused = async () => { throw new Error("connecting to 127.0.0.1:8999 failed: Connection refused (os error 61)"); };

  // 端口上没有服务：net 模块明确报拒绝
  const dead = await testConnection(failWith(runtimeText("http://127.0.0.1:8999")), "127.0.0.1:8999", { setTimer: idle, connect: refused });
  assert.equal(dead.state, "refused");
  assert.equal(dead.message, "连接被拒绝：地址可达，但没有服务在监听");

  // 主机名解析不了：net 模块不会报拒绝（实测它直接算连上）
  let probed = "";
  const closed: string[] = [];
  const unresolved = await testConnection(failWith(runtimeText("http://my-mac.tailnet.invalid:8901")), "my-mac.tailnet.invalid", {
    setTimer: idle,
    connect: async (host: string, port: number) => {
      probed = `${host}:${port}`;
      return { close: () => closed.push("closed") };
    },
  });
  assert.equal(unresolved.state, "unresolved");
  assert.match(unresolved.message, /my-mac\.tailnet\.invalid.*解析/);
  assert.equal(probed, "my-mac.tailnet.invalid:8901");
  assert.deepEqual(closed, ["closed"]);

  // 探测本身超过时限：也算解析不了（地址不通的情况到不了这里，fetch 已先超时）。
  // 第一个定时器属于 fetch，不能让它在 fetch 之前就触发。
  let timers = 0;
  const hang = await testConnection(failWith(runtimeText("http://my-mac.tailnet.invalid:8901")), "my-mac.tailnet.invalid", {
    setTimer: (fn) => {
      timers += 1;
      if (timers === 2) queueMicrotask(fn);
      return () => {};
    },
    connect: () => new Promise<{ close: () => void }>(() => {}),
  });
  assert.equal(hang.state, "unresolved");

  // IP 地址不存在解析问题：探测没报拒绝就原样报告，不乱下结论
  const ip = await testConnection(failWith(runtimeText("http://127.0.0.1:8999")), "127.0.0.1:8999", {
    setTimer: idle,
    connect: async () => ({ close: () => {} }),
  });
  assert.equal(ip.state, "error");
  assert.match(ip.message, /error sending request/);

  // IPv6 探测时去掉方括号
  let v6 = "";
  await testConnection(failWith(runtimeText("http://[::1]:8999")), "[::1]:8999", {
    setTimer: idle,
    connect: async (host: string) => { v6 = host; throw new Error("Connection refused"); },
  });
  assert.equal(v6, "::1");
});

test("testConnection：没有 TCP 探测可用时，按 fetch 的错误文本判断", async () => {
  const failWith = (message: string) => async (): Promise<ResponseLike> => { throw new Error(message); };
  const unknown = await testConnection(failWith("error sending request for url (x)"), "my-mac.tailnet.invalid", { setTimer: idle });
  assert.equal(unknown.state, "error");
  assert.equal(unknown.message, "连接失败：error sending request for url (x)");
  let probed = false;
  const dns = await testConnection(failWith("dns error: failed to lookup address information"), "my-mac.tailnet.invalid", {
    setTimer: idle,
    connect: async () => { probed = true; return { close: () => {} }; },
  });
  assert.equal(dns.state, "unresolved");
  assert.equal(probed, false);
});

test("pageQuery / wsStatusUrl：查询串与网页控制台的 pageQuery 相同（all 不带 status）；http 换成 ws、https 换成 wss", () => {
  assert.equal(pageQuery({}), "?page=1&pageSize=50&status=active");
  assert.equal(pageQuery({ filter: "all", page: 2 }), "?page=2&pageSize=50");
  assert.equal(wsStatusUrl("http://127.0.0.1:8901", {}), "ws://127.0.0.1:8901/api/ws?page=1&pageSize=50&status=active");
  assert.equal(wsStatusUrl("https://herdr.example.com", { filter: "all" }), "wss://herdr.example.com/api/ws?page=1&pageSize=50");
  assert.equal(wsStatusUrl("http://[::1]:8901", { filter: "mr_open", pageSize: 20 }), "ws://[::1]:8901/api/ws?page=1&pageSize=20&status=mr_open");
});

test("fetchStatus：按筛选和页码拼出接口地址，并校验返回的是状态快照", async () => {
  let called = "";
  const spy = async (url: string): Promise<ResponseLike> => {
    called = url;
    return respond(200, JSON.stringify({ bindings: [], counts: {} }))();
  };
  const snapshot = await fetchStatus(spy, "http://127.0.0.1:8901", { filter: "mr_open", pageSize: 20, setTimer });
  assert.equal(called, "http://127.0.0.1:8901/api/status?page=1&pageSize=20&status=mr_open");
  assert.deepEqual(snapshot.counts, {});
  const bad = (e: unknown) => e instanceof RequestError && e.reason === "bad";
  await assert.rejects(fetchStatus(respond(200, "not json"), "http://127.0.0.1:8901", { setTimer }), bad);
  await assert.rejects(fetchStatus(respond(200, '{"hello":1}'), "http://127.0.0.1:8901", { setTimer }), bad);
  await assert.rejects(fetchStatus(respond(503, "busy"), "http://127.0.0.1:8901", { setTimer }),
    (e: unknown) => e instanceof RequestError && e.reason === "status" && e.status === 503);
});

test("logText / reportsText：弹窗正文与网页控制台逐段相同", () => {
  assert.equal(logText({ id: 1, ident: "A-1", session: "t1", status: "working", source: "archived", code: 0, text: "line" }), "[已归档离线日志]\nline");
  assert.equal(logText({ id: 1, ident: "A-1", session: "t1", status: "merged", source: "hc", code: 0, text: "" }), "（无输出）");

  const text = reportsText({
    binding: { status: "mr_open", trunk: "main", needs_human: 1, worktree_path: "/w", fail_reason: null, mr_iid: 38, mr_url: "https://gitlab/x/-/merge_requests/38" },
    state: { phase: "delivered" },
    reviewNotes: [{ id: 7, author: "hubert", file_loc: "a.ts:1", note: "改一下", handled: 0 }],
    reports: [{ name: "accept-r1.md", content: "PASS" }],
  });
  const sections = text.split("\n\n");
  assert.equal(sections[0],
    "=== 工单信息 ===\n状态: mr_open | trunk: main | needs_human: 1\nworktree: /w\nfail_reason: -\nMR: !38 https://gitlab/x/-/merge_requests/38");
  assert.equal(sections[1], "=== 协议状态 (state.json) ===\n{\n  \"phase\": \"delivered\"\n}");
  assert.equal(sections[2], "=== MR 评论记录 (1) ===\n- #7 [待处理] @hubert (a.ts:1): 改一下");
  assert.equal(sections[3], "=== 报告: accept-r1.md ===\nPASS");
  // 没有报告时给出提示；空字段用 - 占位
  assert.match(reportsText({ binding: {} }), /=== 报告 ===\n（尚无验收报告）/);
  assert.match(reportsText({ binding: {} }), /状态: - \| trunk: - \| needs_human: 0/);
});

test("parseSnapshot：推送帧转成快照；心跳帧和不是快照的内容返回 null", () => {
  const frame = JSON.stringify({ serverNow: 1, bindings: [], counts: {} });
  assert.deepEqual(parseSnapshot(frame)?.counts, {});
  assert.equal(parseSnapshot(": ping"), null);       // 心跳，与 SSE 的注释行一致
  assert.equal(parseSnapshot("not json"), null);
  assert.equal(parseSnapshot('{"hello":1}'), null);   // 没有 bindings，不是状态快照
  assert.equal(parseSnapshot("null"), null);
});

test("withTimeout：到点按超时拒绝；正常结束或失败都取消定时器；不吞掉原来的错误", async () => {
  const cancelled: number[] = [];
  const firing: SetTimer = (fn) => {
    queueMicrotask(fn);
    return () => cancelled.push(1);
  };
  await assert.rejects(
    withTimeout(new Promise<string>(() => {}), 1000, firing),
    (e: unknown) => e instanceof RequestError && e.reason === "timeout" && e.message === "1 秒内没有响应",
  );
  assert.equal(cancelled.length, 1);
  assert.equal(await withTimeout(Promise.resolve("ok"), 1000, firing), "ok");
  assert.equal(cancelled.length, 2);
  await assert.rejects(
    withTimeout(Promise.reject(new Error("boom")), 1000, firing),
    (e: unknown) => e instanceof Error && e.message === "boom",
  );
  assert.equal(cancelled.length, 3);
});

test("messageOf：取出任何异常的文本", () => {
  assert.equal(messageOf(new Error("WebSocket handshake failed: HTTP error: 404 Not Found")), "WebSocket handshake failed: HTTP error: 404 Not Found");
  assert.equal(messageOf("plain"), "plain");
  assert.equal(messageOf(null), "未知错误");
});

test("timingOf / elapsedOf：处理中的工单和合并审核中的 MR 待审工单才计时，停摆的时间不计入", () => {
  const snap = { autoMergeEnabled: true, autoMergeReviewTimeoutSec: 900, maxWorkingSec: 7200 };
  assert.deepEqual(timingOf({ status: "working", working_started_at: 100 }, snap), { startedSec: 100, limitSec: 7200, pausedSec: 0, stallSinceSec: null });
  assert.deepEqual(timingOf({ status: "working", started_at: 50 }, snap), { startedSec: 50, limitSec: 7200, pausedSec: 0, stallSinceSec: null });
  assert.equal(timingOf({ status: "working" }, snap), null);
  assert.equal(timingOf({ status: "queued", working_started_at: 100 }, snap), null);
  assert.equal(timingOf({ status: "blocked", working_started_at: 100 }, snap), null);
  const reviewing = { status: "mr_open", loop_state: { auto_review: { status: "running", started_at: 300 } } };
  assert.deepEqual(timingOf(reviewing, snap), { startedSec: 300, limitSec: 900, pausedSec: 0, stallSinceSec: null });
  assert.equal(timingOf(reviewing, { ...snap, autoMergeEnabled: false }), null);
  assert.equal(timingOf({ status: "mr_open", loop_state: { auto_review: { status: "done", started_at: 300 } } }, snap), null);
  // 没有运行时限配置时沿用 Web 控制台的兜底值
  assert.deepEqual(timingOf({ status: "working", working_started_at: 1 }, { autoMergeEnabled: false }), { startedSec: 1, limitSec: 10800, pausedSec: 0, stallSinceSec: null });
  // 旧守护进程不下发停摆字段时按没有停摆处理
  assert.deepEqual(
    timingOf({ status: "working", working_started_at: 1000, stalled_seconds: 400, stall_since: 1600 }, snap),
    { startedSec: 1000, limitSec: 7200, pausedSec: 400, stallSinceSec: 1600 },
  );

  // 没有停摆：已运行就是墙钟时长
  assert.equal(elapsedOf(timingOf({ status: "working", working_started_at: 1000 }, snap)!, 1600), 600);
  // 已结束的停摆 400s 与进行中的停摆（1600 起）都不计：2000 - 1000 - 400 - 400
  const stalled = timingOf({ status: "working", working_started_at: 1000, stalled_seconds: 400, stall_since: 1600 }, snap)!;
  assert.equal(elapsedOf(stalled, 2000), 200);
  assert.equal(elapsedOf(stalled, 2400), 200);
  // 合并审核的计时没有暂停
  assert.equal(elapsedOf(timingOf(reviewing, snap)!, 450), 150);
});

test("时间格式化：与 Web 控制台一致", () => {
  assert.equal(formatDuration(0), "0:00");
  assert.equal(formatDuration(65.9), "1:05");
  assert.equal(formatDuration(3725), "1:02:05");
  assert.equal(formatDuration(-5), "0:00");
  assert.equal(formatDuration(Number.NaN), "0:00");
  assert.equal(formatRelative(996, 1000), "刚刚");
  assert.equal(formatRelative(995, 1000), "5 秒前");
  assert.equal(formatRelative(940, 1000), "1 分钟前");
  assert.equal(formatRelative(1000, 1000 + 86400 * 3), "3 天前");
});
