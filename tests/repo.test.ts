import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ensureSafeProcessEnv, runIsolated, withTempDir } from "./_helpers.ts";

ensureSafeProcessEnv();
const { repoCandidateFrom } = await import("../src/repo.ts");

function makeFakeGitRepo(dir: string, remoteConfig?: string): void {
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  if (remoteConfig !== undefined) {
    fs.writeFileSync(path.join(dir, ".git", "config"), remoteConfig, "utf8");
  }
}

test("repoCandidateFrom：提取 repo 末段并去除空白", () => {
  assert.equal(repoCandidateFrom("my-repo"), "my-repo");
  assert.equal(repoCandidateFrom("group/my-repo"), "my-repo");
  assert.equal(repoCandidateFrom("  a/b/c/my_repo.js  "), "my_repo.js");
  assert.equal(repoCandidateFrom(""), "");
});

test("repoNameFromLabels：优先级为 repo: 标签 > 项目 description 声明 > 项目名，且过滤非法名", () => {
  const res = runIsolated(
    `
    import { repoNameFromLabels } from "./src/repo.ts";
    const responses = {
      p1: { name: "proj-name", description: "说明 repo: team/from-desc" },
      p2: { name: "proj-name", description: "中文全角 repo：group/cn-desc-repo" },
      p3: { name: "valid_proj.name", description: "没有声明" },
      p4: { name: "invalid name with spaces", description: "repo: bad/" },
    };
    globalThis.fetch = async (url) => {
      const m = String(url).match(/projects\\/([^/]+)\\//);
      const body = responses[m?.[1] ?? ""];
      if (!body) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify(body), { status: 200 });
    };
    console.log(JSON.stringify({
      fromLabel: await repoNameFromLabels("ws", new Set(["agent-ready", "repo:org/from-label"]), "p1"),
      fromInvalidLabelFallbackDesc: await repoNameFromLabels("ws", new Set(["repo:org/bad name"]), "p1"),
      fromCnDesc: await repoNameFromLabels("ws", new Set(["agent-ready"]), "p2"),
      fromProjectName: await repoNameFromLabels("ws", new Set(["agent-ready"]), "p3"),
      allInvalid: await repoNameFromLabels("ws", new Set(["agent-ready"]), "p4"),
      missingProject: await repoNameFromLabels("ws", new Set(["agent-ready"]), "p404"),
    }));
    `,
    {
      QUEUE_DB: ":memory:",
      PLANE_URL: "https://plane.example.invalid",
      PLANE_WORKSPACE: "ws",
      PLANE_API_KEY: "test-key",
    },
  );
  assert.equal(res.exitCode, 0, res.stderr);
  const d = res.json();
  assert.equal(d.fromLabel, "from-label");
  assert.equal(d.fromInvalidLabelFallbackDesc, "from-desc");
  assert.equal(d.fromCnDesc, "cn-desc-repo");
  assert.equal(d.fromProjectName, "valid_proj.name");
  assert.equal(d.allInvalid, null);
  assert.equal(d.missingProject, null);
});

test("ensureBindingRepo：本地平铺命中、SEARCH_ROOTS BFS remote 匹配、浅层优先与平台检测", () => {
  withTempDir("herdr-repo-search-", (root) => {
    const wsRoot = path.join(root, "ws");
    const searchRoot = path.join(root, "legacy");
    fs.mkdirSync(wsRoot, { recursive: true });
    fs.mkdirSync(searchRoot, { recursive: true });

    // 1. WORKSPACE_ROOT 平铺命中 + iOS + Android 平台
    const flatDir = path.join(wsRoot, "flat-app");
    makeFakeGitRepo(flatDir, `[remote "origin"]\n\turl = git@gitlab.invalid:grp/flat-app.git\n`);
    fs.mkdirSync(path.join(flatDir, "ios"), { recursive: true });
    fs.writeFileSync(path.join(flatDir, "gradlew"), "", "utf8");

    // 2. SEARCH_ROOTS 浅层 remote 匹配（本地目录名不同，且 origin 优先于 upstream），遇 .git 停止不下钻
    const shallowDir = path.join(searchRoot, "team", "alias-dir");
    makeFakeGitRepo(
      shallowDir,
      `[remote "upstream"]\n\turl = https://gl.invalid/other/wrong.git\n[remote "origin"]\n\turl = https://user:pw@gl.invalid:8443/grp/target-srv.git/\n`,
    );
    fs.writeFileSync(path.join(shallowDir, "oh-package.json5"), "{}", "utf8");
    const deepDir = path.join(searchRoot, "team", "sub", "deep-alias");
    makeFakeGitRepo(deepDir, `[remote "origin"]\n\turl = git@gl.invalid:grp/target-srv.git\n`);

    // 3. 嵌套在父仓库内的子仓库不应被搜到（遇父仓 .git 即停）
    const parentRepo = path.join(searchRoot, "outer-repo");
    makeFakeGitRepo(parentRepo, `[remote "origin"]\n\turl = git@gl.invalid:grp/outer-repo.git\n`);
    makeFakeGitRepo(path.join(parentRepo, "nested-repo"), `[remote "origin"]\n\turl = git@gl.invalid:grp/nested-repo.git\n`);

    // 4. 无 remote 的本地仓库回退目录名匹配 + 仅 pubspec.yaml -> Flutter-App
    const flutterDir = path.join(searchRoot, "flutter-only");
    makeFakeGitRepo(flutterDir);
    fs.writeFileSync(path.join(flutterDir, "pubspec.yaml"), "name: demo\n", "utf8");

    // 5. 普通仓库 -> General
    const genDir = path.join(wsRoot, "web-service");
    makeFakeGitRepo(genDir, `[remote "origin"]\n\turl = git@gl.invalid:grp/web-service.git\n`);

    const res = runIsolated(
      `
      import { initDb, dbRun, dbGet } from "./src/db.ts";
      import { ensureBindingRepo } from "./src/repo.ts";
      initDb();
      function insert(repoName) {
        const r = dbRun(
          "INSERT INTO work_bindings (work_item_id, plane_project_id, ident, repo_name, repo_dir, worktree_path, branch, hc_session, template, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
          "wi-" + repoName, "p1", repoName + "-1", repoName, "/nonexistent/" + repoName, "/tmp/wt", "feat/1", "plane-1", "custom-orchestrator", 1
        );
        return dbGet("SELECT * FROM work_bindings WHERE id = ?", Number(r.lastInsertRowid));
      }
      const rows = {
        flat: insert("flat-app"),
        shallow: insert("target-srv"),
        nested: insert("nested-repo"),
        flutter: insert("flutter-only"),
        general: insert("web-service"),
        missing: insert("not-exists"),
      };
      const out = {};
      for (const [k, row] of Object.entries(rows)) {
        const ok = await ensureBindingRepo(row);
        out[k] = { ok, row: dbGet("SELECT repo_dir, is_app, template, platform_hint FROM work_bindings WHERE id = ?", row.id) };
      }
      console.log(JSON.stringify(out));
      `,
      {
        QUEUE_DB: ":memory:",
        WORKSPACE_ROOT: wsRoot,
        SEARCH_ROOTS: searchRoot,
        SEARCH_MAX_DEPTH: "4",
      },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const out = res.json();

    assert.equal(out.flat.ok, true);
    assert.equal(out.flat.row.repo_dir, flatDir);
    assert.equal(out.flat.row.is_app, null);
    assert.equal(out.flat.row.template, "custom-orchestrator");
    assert.equal(out.flat.row.platform_hint, "iOS/Android");

    assert.equal(out.shallow.ok, true);
    assert.equal(out.shallow.row.repo_dir, shallowDir);
    assert.equal(out.shallow.row.is_app, null);
    assert.equal(out.shallow.row.platform_hint, "HarmonyOS");

    assert.equal(out.nested.ok, false);

    assert.equal(out.flutter.ok, true);
    assert.equal(out.flutter.row.repo_dir, flutterDir);
    assert.equal(out.flutter.row.is_app, null);
    assert.equal(out.flutter.row.platform_hint, "Flutter-App");

    assert.equal(out.general.ok, true);
    assert.equal(out.general.row.repo_dir, genDir);
    assert.equal(out.general.row.is_app, null);
    assert.equal(out.general.row.template, "custom-orchestrator");
    assert.equal(out.general.row.platform_hint, "General");

    assert.equal(out.missing.ok, false);
  });
});
