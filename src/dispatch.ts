/** 由工单主控按已安装模板派发直属 Worker。续派由主控核实结果后直接 hc send。 */
import type { Database } from "bun:sqlite";
import protocol from "../templates/protocol/worker-protocol.md" with { type: "text" };
import { HC } from "./config";
import { hcGetInfo, hcLsAll } from "./hc";
import { freshTerminalName } from "./names";
import { sh } from "./sh";

const ROLES = { read: "analyze", write: "implement", verify: "verify" } as const;
type Mode = keyof typeof ROLES;
type WorkerTemplate = { name: string; modes: Mode[]; description: string };
type Binding = { branch: string; hc_session: string; worktree_path: string };
const usage = "用法: herdr-ctl dispatch list | children | run <template> <read|write|verify> --binding <id>";

function isMode(value: string): value is Mode {
  return Object.hasOwn(ROLES, value);
}

function listWorkers(): WorkerTemplate[] {
  const r = sh([HC, "templates", "--json"], 15000);
  if (r.code !== 0) throw new Error(`hc templates 失败: ${r.stderr.trim()}`);
  const { templates } = JSON.parse(r.stdout);
  if (!Array.isArray(templates)) throw new Error("hc templates 未返回模板列表");
  const workers: WorkerTemplate[] = [];
  for (const t of templates) {
    if (!t?.name || typeof t.name !== "string" || t.error) continue;
    if (typeof t.description !== "string") continue;
    const match = /^plane-worker\[([a-z,]+)\]\s+(.+)$/s.exec(t.description);
    if (!match) continue;
    const modes = match[1].split(",");
    if (modes.every(isMode)) workers.push({ name: t.name, modes, description: match[2] });
  }
  return workers;
}

function terminals() {
  // 判重只看真实名称，children 只补查调用者的直属终端。
  const items = hcLsAll(HC, false);
  if (!items) throw new Error("无法读取 hc 终端列表");
  return items;
}

function children(parent: string) {
  if (!parent) return [];
  return terminals().filter(t => t.parent === parent && t.state === "live").map(t => {
    // 人工启动的直属终端可能没有 w- 前缀，旧版 hc ls 未返回标签时单独补查。
    const labels = t.labels ?? hcGetInfo(t.address)?.labels;
    return {
      address: t.address, name: t.name ?? null, template: t.template ?? null,
      job: labels?.orch ?? null, access: labels?.orch_access ?? null,
      state: t.state, status: t.status ?? null,
    };
  });
}

async function runWorker(openDb: () => Database, parent: string, template: string, mode: Mode, id: number, draw?: () => string) {
  if (!parent) throw new Error("必须从工单主控终端派发，缺少 HC_TERMINAL_ID");
  if (!listWorkers().some(w => w.name === template && w.modes.includes(mode))) {
    throw new Error("模板不可用或不支持该模式，请执行 dispatch list 核对");
  }
  const db = openDb();
  const row = db.query<Binding, [number]>(
    "SELECT branch, hc_session, worktree_path FROM work_bindings WHERE id = ?",
  ).get(id);
  db.close();
  if (!row) throw new Error(`未找到绑定 ID: ${id}`);
  const caller = hcGetInfo(parent);
  if (!caller || !row.hc_session || (caller.labels?.plane_binding && caller.labels.plane_binding !== String(id))
    || (caller.name !== row.hc_session && caller.address !== row.hc_session)) {
    throw new Error(`调用者不是绑定 ${id} 的主控终端`);
  }
  const task = (await Bun.stdin.text()).trim();
  if (!task) throw new Error("请通过标准输入提供任务");

  const job = freshTerminalName(`w-${mode}`, row, terminals(), draw);
  const header = `job=${job} rev=1 parent=${parent} role=${ROLES[mode]} access=${mode} hc_delegate=no`;
  const message = `${header}\n${protocol}\n${task}`;
  const r = sh([
    HC, "run", "--bg", "--json", "--name", job, "--parent", parent, "--cwd", row.worktree_path,
    "--label", `plane_binding=${id}`, "--label", `orch=${job}`, "--label", `orch_access=${mode}`,
    ...(template.startsWith("-") ? ["--"] : []), template, message,
  ], 75000);
  if (r.code !== 0) throw new Error(`hc run 失败，请核实 ${job} 状态: ${r.stderr.trim()}`);
  const result = JSON.parse(r.stdout);
  const address = result.address ?? result.terminal?.address;
  if (!address) throw new Error(`hc run 未返回地址，请核实 ${job} 状态`);
  return { address, name: job, job, first_message: result.first_message ?? null };
}

export async function cmdDispatch(args: string[], openDb: () => Database, draw?: () => string): Promise<void> {
  const [sub, template, mode, flag, value] = args;
  const parent = Bun.env.HC_TERMINAL_ID?.trim() ?? "";
  if (!sub || sub === "-h" || sub === "--help") return console.log(usage);
  if (sub === "list" && args.length === 1) return console.log(JSON.stringify(listWorkers()));
  if (sub === "children" && args.length === 1) return console.log(JSON.stringify(children(parent)));
  if (sub !== "run" || args.length !== 5 || !isMode(mode) || flag !== "--binding"
    || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(usage);
  console.log(JSON.stringify(await runWorker(openDb, parent, template, mode, Number(value), draw)));
}
