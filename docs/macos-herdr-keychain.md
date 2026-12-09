# macOS 后台启动 herdr-core 无钥匙串权限排查（-25308）

在 macOS 上部署 `plane-herdr` 时，如果目标机器曾通过 SSH（例如从另一台机器经由 Agent 或 `hc --on`）远程部署或连接，Agent 在执行 `git fetch` / `git push` 时可能遇到 macOS Keychain 拒绝访问：

```text
SecKeychainCopySettings .../login.keychain-db: User interaction is not allowed. (-25308)
```

或 `git` 命令无报错直接卡住（等待桌面 Keychain 授权弹窗或终端凭据输入）。

## 原因分析

`-25308` 对应 macOS Security 框架的 **`errSecInteractionNotAllowed`**（禁止用户交互），并非 Unix 文件权限问题。常见触发链路：

1. **`herdr-core` 被 SSH 首次拉起（最常见）**
   - `plane-herdr` 的 LaunchAgent（`src/launchd.ts`）已设置 `LimitLoadToSessionType=Aqua`，但真正拉起 Agent 终端的父进程是单实例常驻的 **`herdr-core`**。
   - 如果目标机桌面尚未启动 `herdr-core`，而另一台机器通过 SSH 运行了 `hc`，SSH 会话会自动拉起 `herdr-core serve`（进程树为 `sshd-session -> herdr-core connect -> herdr-core serve -> herdr-core hold`）。
   - 该 `herdr-core` 实例位于非图形（`Background`）安全会话，之后即使 `plane-herdr` 在 `Aqua` 中运行，也会一直复用这个实例，所有子终端访问 Keychain 均报 `-25308`。
2. **远程 Herdr 自动重连导致“抢跑”**
   - 在目标机执行 `hc server stop` 后，如果另一台机器的 Herdr / `hc` 仍保持着 SSH 连接，远端检测到断线会立刻自动重连 `herdr-core connect`，抢在本地启动之前再次于 SSH 会话里把 `herdr-core serve` 拉起来。
3. **`hc server restart` 不会切换会话**
   - `hc server restart` 的行为是 *Restart the core with its existing environment*，会继承原有的非图形会话上下文，无法用来切回 `Aqua`。
4. **钥匙串锁定或未授予「始终允许」**
   - 无人值守 Mac 锁屏/休眠后 `login.keychain-db` 自动锁定，或 `git-credential-osxkeychain` 条目未勾选「始终允许」，后台访问同样会报 `-25308` 或在桌面弹窗导致 `git` 卡住。

## 快速排查

在目标 Mac 上（或从控制端通过 `hc exec --on <machine>`）执行以下检查：

```bash
# 1. 查看 herdr-core 进程树：确认父进程是不是 herdr-core connect / sshd-session
ps -eo pid,ppid,command | grep -E 'herdr-core|herdr_mac_daemon|sshd-session' | grep -v grep

# 2. 在 hc 会话中测试钥匙串是否可访问
security show-keychain-info ~/Library/Keychains/login.keychain-db

# 3. 查看所有生效的 Git credential.helper（含系统级配置）
git config --show-origin --get-all credential.helper
```

**异常特征**：
- `herdr-core serve` 的父进程（`PPID`）是 `herdr-core connect`（其父进程为 `sshd-session`）。
- `security show-keychain-info` 输出 `User interaction is not allowed.`。

**正常特征**：
- `herdr-core` / `hc --hc-launchd` 的父进程为 `1`（由用户 `Aqua` 会话的 `launchd` 托管）。
- `security show-keychain-info` 正常输出（如 `Keychain ".../login.keychain-db" no-timeout`）。

## 解决方案

### 方案 A：将 `herdr-core` 重新在 `Aqua` 图形会话启动

> **不要使用 `hc server restart`**，必须先 `stop` 再在 `Aqua` 会话里 `start`。

1. **在目标 Mac 本地桌面终端（或屏幕共享 / VNC）执行**（把停和启串在一条命令中，避免给远程 SSH 抢跑窗口）：
   ```bash
   hc server stop && hc server start
   ```
   - 如果远端重连速度过快仍被 `herdr-core connect` 抢跑，先暂时退出/断开控制端的 Herdr 连接，等目标机桌面启动完成后再重新连接。
   - 也可以在 `hc server stop` 后直接打开目标机桌面的 Herdr App，App 会自动在 `Aqua` 会话拉起 core。

2. **或者在目标 Mac 桌面已登录的前提下，从 SSH 强切到 `Aqua` 启动**：
   ```bash
   hc server stop
   sudo launchctl asuser "$(id -u)" sudo -u "$(id -un)" "$(which hc)" server start
   ```

3. **验证切换结果**：
   ```bash
   ps -eo pid,ppid,command | grep -E 'herdr-core|hc --hc-launchd' | grep -v grep
   security show-keychain-info ~/Library/Keychains/login.keychain-db
   ```
   确认不再挂在 `herdr-core connect` / `sshd-session` 下，且钥匙串查询不再报 `User interaction is not allowed.`。

4. **防止后续锁屏/超时再次锁定钥匙串**：
   ```bash
   # 如当前已锁定先解锁
   security unlock-keychain ~/Library/Keychains/login.keychain-db
   # 取消超时锁定与休眠锁定
   security set-keychain-settings ~/Library/Keychains/login.keychain-db
   ```
   首次在 `Aqua` 会话触发 `git fetch` / `git push` 时，若桌面弹出 Keychain 授权框，点击**始终允许**。

### 方案 B：彻底绕开 Keychain（推荐用于无人值守机器）

即使切回 `Aqua`，目标机重启后若 SSH 比桌面更早连入，仍可能复发。无人值守的构建/Agent 机器建议让 Git 不再依赖 `osxkeychain`：

- **方式 1：HTTPS 改用 `credential.helper=store`**

  > **注意**：macOS 的 `/usr/local/etc/gitconfig` 等系统级配置常预设了 `credential.helper=osxkeychain`。如果只执行 `git config --global credential.helper store`，Git 仍会先调用系统级的 `osxkeychain`。**必须先用空值重置，再追加 `store`**。

  ```bash
  git config --global --replace-all credential.helper ""
  git config --global --add credential.helper store

  printf 'https://oauth2:<你的GITLAB_TOKEN>@<gitlab域名>\n' >> ~/.git-credentials
  chmod 600 ~/.git-credentials
  ```

- **方式 2：改用无密码 SSH Key**

  将仓库 remote 切换为 `git@<gitlab域名>:<group>/<repo>.git`，在 `~/.ssh/config` 中指定无 passphrase 的私钥，完全不经过 macOS Keychain。
