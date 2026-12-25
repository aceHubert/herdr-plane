/** systemd unit 渲染（Linux）：由 scripts/gen-service.ts 生成，业务配置只引用 .env 路径。
 * 使用系统服务加 User=，不用用户服务：CentOS 7 等发行版没有 user@.service。
 * unit 文件放在用户目录，再由 `systemctl link` 链接到 /etc/systemd/system/，生成时不需要 root。 */
import os from "node:os";
import path from "node:path";

export const SYSTEMD_UNIT = "plane-herdr.service";
export const SYSTEMD_UNIT_PATH = path.join(os.homedir(), ".config", "plane-herdr", SYSTEMD_UNIT);

/** 双引号内的值：转义反斜杠与双引号，% 写成 %%（systemd 的说明符前缀）。 */
function quote(value: string, opts: { dollar?: boolean } = {}): string {
  if (/[\r\n]/.test(value)) throw new Error(`systemd unit 的值不能包含换行: ${JSON.stringify(value)}`);
  let v = value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"").replaceAll("%", "%%");
  // ExecStart 会展开 $VAR，字面 $ 写成 $$；Environment= 不展开，原样保留。
  if (opts.dollar) v = v.replaceAll("$", "$$$$");
  return `"${v}"`;
}

export interface SystemdUnitOptions {
  bunPath: string;
  daemonPath: string;
  envFile: string;
  xdgConfigHome?: string;
  pathEnv: string;
  home: string;
  user: string;
}

export function renderSystemdUnit(o: SystemdUnitOptions, envKey = "HERDR_ENV_FILE"): string {
  const env: [string, string][] = [["PATH", o.pathEnv], ["HOME", o.home], [envKey, o.envFile]];
  if (o.xdgConfigHome) env.push(["XDG_CONFIG_HOME", o.xdgConfigHome]);
  return `# 由 scripts/gen-service.ts 生成，请勿手改。业务配置见 HERDR_ENV_FILE 指向的 .env。
[Unit]
Description=plane-herdr 调度守护进程
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${o.user.replaceAll("%", "%%")}
${env.map(([k, v]) => `Environment=${quote(`${k}=${v}`)}`).join("\n")}
ExecStart=${quote(o.bunPath, { dollar: true })} --no-env-file ${quote(o.daemonPath, { dollar: true })}
Restart=always
RestartSec=5
# 没有 systemd 用户实例时，守护进程拉起的 hc core 与 Agent 终端会留在本服务的 cgroup。
# 只结束主进程，重启服务不影响正在运行的 Agent（与 macOS 上 launchd 的行为一致）。
KillMode=process
SyslogIdentifier=plane-herdr

[Install]
WantedBy=multi-user.target
`;
}

/** 从 unit 文本读取 Environment="KEY=..." 的值，供终端里运行的 herdr-ctl 定位同一份 .env。 */
export function parseSystemdEnv(unit: string, key: string): string {
  for (const line of unit.split("\n")) {
    const m = line.trim().match(/^Environment="((?:[^"\\]|\\.)*)"$/);
    if (!m) continue;
    const kv = m[1].replace(/\\(.)/g, "$1").replaceAll("%%", "%");
    if (kv.startsWith(`${key}=`)) return kv.slice(key.length + 1);
  }
  return "";
}
