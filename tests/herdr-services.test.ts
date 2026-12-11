import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_URL } from "../src/mod/api.ts";
import { readServices, withActiveService, withSavedService, withoutService } from "../src/mod/services.ts";

const local = { name: "本机", url: DEFAULT_URL };
const remote = { name: "测试", url: "https://test.example.org" };
const both = { items: [local, remote], activeUrl: remote.url };

test("首次打开使用本机，旧版地址在升级后保留", () => {
  assert.deepEqual(readServices(undefined, undefined), { items: [local], activeUrl: local.url });
  const old = { name: "test.example.org", url: remote.url };
  assert.deepEqual(readServices(null, "https://TEST.example.org/"), { items: [old], activeUrl: old.url });
  assert.deepEqual(readServices(both, DEFAULT_URL), both);
});

test("读取时跳过损坏与重复条目，选择失效时回退到首项", () => {
  const items = [remote, null, { name: "损坏", url: 42 }, { url: "ftp://server" }, { url: remote.url + "/" }, local];
  assert.deepEqual(readServices({ items, activeUrl: "https://missing" }, undefined), {
    items: [remote, local], activeUrl: remote.url,
  });
  assert.deepEqual(readServices({ items: [] }, false), { items: [local], activeUrl: DEFAULT_URL });
});

test("保存新服务后启用，切换后重新读取仍保留两项和所选服务", () => {
  const initial = readServices(null, null);
  const added = withSavedService(initial, null, " 测试 ", remote.url + "/");
  assert.deepEqual(added, both);
  assert.ok(typeof added !== "string");
  const switched = withActiveService(added, DEFAULT_URL);
  assert.deepEqual(readServices(switched, remote.url), { ...both, activeUrl: DEFAULT_URL });
  assert.equal(withActiveService(switched, "https://missing"), switched);
  assert.deepEqual(initial.items, [local]);
});

test("编辑时更新原位置，重复和无效地址无法覆盖已有服务", () => {
  const changed = { name: "验收", url: "https://qa.example.org" };
  assert.deepEqual(withSavedService(both, remote.url, changed.name, changed.url), {
    items: [local, changed], activeUrl: changed.url,
  });
  assert.deepEqual(withSavedService(both, remote.url, "测试二", remote.url), {
    items: [local, { ...remote, name: "测试二" }], activeUrl: remote.url,
  });
  assert.equal(withSavedService(both, null, "重复", remote.url + "/"), "该服务地址已存在");
  assert.equal(withSavedService(both, DEFAULT_URL, "", remote.url), "该服务地址已存在");
  assert.equal(typeof withSavedService(both, remote.url, "", "ftp://example.org"), "string");
  assert.equal(typeof withSavedService(both, "https://removed", "过期", remote.url), "string");
  assert.equal(typeof withSavedService(both, remote.url, "过期", remote.url, "已被改名"), "string");
  assert.deepEqual(withSavedService(both, remote.url, "", changed.url), {
    items: [local, { ...changed, name: "qa.example.org" }], activeUrl: changed.url,
  });
});

test("删除当前服务后回退，其余服务可单独删除，最后一项保留", () => {
  const last = withoutService(both, remote.url);
  assert.deepEqual(last, { items: [local], activeUrl: DEFAULT_URL });
  assert.deepEqual(withoutService(both, DEFAULT_URL), { items: [remote], activeUrl: remote.url });
  assert.equal(withoutService(both, "https://missing"), both);
  assert.equal(withoutService(last, DEFAULT_URL), last);
});
