import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const REPO_ROOT = path.resolve(import.meta.dir, "..");

let sharedSafeDir: string | null = null;

/** 为同进程动态导入提供最小安全环境，避免读取 ~/Library/LaunchAgents、~/.config/plane-herdr 或读写 ~/.local/share/herdr-queue。 */
export function ensureSafeProcessEnv(): string {
  if (!sharedSafeDir) {
    sharedSafeDir = fs.mkdtempSync(path.join(os.tmpdir(), "plane-herdr-safe-"));
    const emptyEnv = path.join(sharedSafeDir, ".env");
    fs.writeFileSync(emptyEnv, "", "utf8");
    process.env.HERDR_ENV_FILE = emptyEnv;
    process.env.QUEUE_DB = ":memory:";
    process.env.ARTIFACTS_ROOT = path.join(sharedSafeDir, "artifacts");
    process.env.WORKSPACE_ROOT = path.join(sharedSafeDir, "workspace");
    process.env.PLANE_URL = "";
    process.env.PLANE_WORKSPACES = "";
    process.env.PLANE_WORKSPACE = "";
    process.env.GITLAB_URL = "";
    process.env.GITLAB_TOKEN = "";
    process.env.GITLAB_WEBHOOK_TOKEN = "";
    process.once("exit", () => {
      if (sharedSafeDir) {
        try {
          fs.rmSync(sharedSafeDir, { recursive: true, force: true });
        } catch {
          // 忽略清理失败
        }
      }
    });
  }
  return sharedSafeDir;
}

export function withTempDir<T>(prefix: string, fn: (dir: string) => T | Promise<T>): T | Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cleanup = () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略清理失败
    }
  };
  try {
    const res = fn(dir);
    if (res && typeof (res as Promise<T>).then === "function") {
      return (res as Promise<T>).finally(cleanup);
    }
    cleanup();
    return res;
  } catch (err) {
    cleanup();
    throw err;
  }
}

export type IsolatedResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
  json<T = any>(): T;
};

/** 在隔离的 Bun 子进程中执行代码片段，默认使用临时 HOME，绝不继承宿主机业务环境变量。 */
export function runIsolated(
  script: string,
  envOverrides: Record<string, string | undefined> = {},
): IsolatedResult {
  const autoHome = envOverrides.HOME ? null : fs.mkdtempSync(path.join(os.tmpdir(), "plane-herdr-home-"));
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    TMPDIR: os.tmpdir(),
    HOME: envOverrides.HOME ?? autoHome!,
  };
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  // QUEUE_DB=":memory:" 时 config 的默认 ARTIFACTS_ROOT 会退化成相对路径 artifacts/，
  // 而子进程以仓库根为 cwd，测试就会写进仓库目录；未显式指定时一律放到临时 HOME 下。
  if (env.QUEUE_DB === ":memory:" && !("ARTIFACTS_ROOT" in envOverrides)) {
    env.ARTIFACTS_ROOT = path.join(env.HOME ?? os.tmpdir(), "artifacts");
  }
  try {
    const proc = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
      cwd: REPO_ROOT,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = proc.stdout.toString("utf8");
    const stderr = proc.stderr.toString("utf8");
    return {
      exitCode: proc.exitCode ?? -1,
      stdout,
      stderr,
      json<T = any>(): T {
        const lines = stdout.trim().split("\n").filter(Boolean);
        return JSON.parse(lines[lines.length - 1] ?? "") as T;
      },
    };
  } finally {
    if (autoHome) {
      try {
        fs.rmSync(autoHome, { recursive: true, force: true });
      } catch {
        // 忽略清理失败
      }
    }
  }
}

/** 在指定目录创建一个可执行脚本，供模拟外部 CLI（如 hc、bun）使用。 */
export function writeExecutableScript(dir: string, name: string, body: string): string {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { encoding: "utf8", mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

/** 执行本地 git 命令，失败时抛出带 stderr 的错误。 */
export function gitSync(args: string[], cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test Bot",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test Bot",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} 失败: ${proc.stderr.toString("utf8")}`);
  }
  return proc.stdout.toString("utf8").trim();
}
