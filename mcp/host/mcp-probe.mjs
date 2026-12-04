// MCP stdio 探测：mcp-probe.mjs [--call <tool> '<json args>'] -- <command> [args...]
import { spawn } from "node:child_process";
const argv = process.argv.slice(2);
let call = null, callArgs = {};
const i = argv.indexOf("--call");
if (i >= 0) { call = argv[i + 1]; callArgs = JSON.parse(argv[i + 2]); argv.splice(i, 3); }
const sep = argv.indexOf("--");
const [cmd, ...args] = argv.slice(sep + 1);
const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], env: { HOME: process.env.HOME, PATH: "/usr/local/bin:/usr/local/bin:/usr/bin:/bin" } });
let buf = "", pending = new Map(), nextId = 1;
const stderr = [];
p.stderr.on("data", d => stderr.push(d));
p.stdout.on("data", d => {
  buf += d.toString();
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.id != null && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  }
});
const request = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++; pending.set(id, resolve);
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error("timeout: " + method)); } }, 60000);
});
const timer = setTimeout(() => { console.log("probe timeout"); p.kill(); process.exit(2); }, 90000);
try {
  const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mcp-probe", version: "0" } });
  if (init.error) { console.log("initialize ERROR:", JSON.stringify(init.error).slice(0, 300)); process.exit(1); }
  console.log("server:", JSON.stringify(init.result.serverInfo), "| protocol:", init.result.protocolVersion);
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const tools = await request("tools/list", {});
  if (tools.error) { console.log("tools/list ERROR:", JSON.stringify(tools.error).slice(0, 300)); process.exit(1); }
  const names = tools.result.tools.map(t => t.name);
  console.log("tools (" + names.length + "):", names.join(", "));
  if (call) {
    const r = await request("tools/call", { name: call, arguments: callArgs });
    const text = r.error ? "ERROR " + JSON.stringify(r.error).slice(0, 400) : JSON.stringify(r.result).slice(0, 600);
    console.log("call " + call + " -> isError=" + (r.result && r.result.isError) + " | " + text);
  }
} catch (e) { console.log("probe failed:", e.message); }
clearTimeout(timer);
p.kill();
const err = Buffer.concat(stderr).toString().split("\n").filter(l => /error|Traceback|Exception/i.test(l)).slice(0, 5);
if (err.length) console.log("stderr (errors):", err.join(" | ").slice(0, 500));
process.exit(0);
