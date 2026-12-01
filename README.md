# codex-bypass

Keep the Codex desktop composer usable on a ChatGPT account whose usage window is exhausted, when model traffic is already routed to your own gateway.

The desktop app gates sending on the account's rate-limit state before any request leaves the machine. If you route Codex through a local gateway (for example magpie), the model call would succeed, yet the UI disables the send button and shows an upgrade banner. This tool removes that client-side gate.

It does not grant quota and it does not touch your account. It only stops the UI from blocking a send, so the request goes to whatever provider your Codex config points at.

## Requirements

- macOS
- Node.js 20 or newer
- Codex desktop app installed at `/Applications/ChatGPT.app`
- Codex already configured to route through your gateway

## Run

```
npx -y github:carleft/codex-bypass
```

or, if the repository is published to npm:

```
npx -y codex-bypass
```

Global install:

```
npm i -g github:carleft/codex-bypass
codex-bypass
```

## Commands

| Command | Purpose |
| --- | --- |
| `codex-bypass` | Launch with the debug port if needed, start the watcher |
| `codex-bypass status` | Show app, CDP and watcher state |
| `codex-bypass logs -f` | Follow the watcher log |
| `codex-bypass restart` | Restart the watcher only |
| `codex-bypass stop` | Stop the watcher, leave the app running |
| `codex-bypass quit` | Quit the app and stop the watcher |

Useful environment variables: `CODEX_CDP_PORT` (default `9333`), `CODEX_APP` (path to the binary), `CODEX_BYPASS_LOG`.

## How it works

1. The launcher starts Codex with `--remote-debugging-port` when the port is not already open.
2. It copies the watcher into `~/.codex/codex-bypass/` and starts it detached, so the npx cache can be cleared without breaking the running watcher.
3. The watcher connects over CDP, attaches to every `app://` page, and rewrites the React Query cache entry `rate-limit-status` so the UI no longer reports the limit. It also replaces that query's fetch function and hides the upgrade banner.
4. Reloads and app restarts are covered: the watcher reconnects, and a new-document script re-applies the patch on every navigation.

Runtime state lives in `~/.codex/.codex-bypass-watch.pid` and `/tmp/codex-bypass-watch.log`.

## Updating

Every run checks the latest GitHub release and updates the runtime in `~/.codex/codex-bypass/` before starting. When a newer version exists, the watcher is stopped and restarted with the new code. If the check fails (offline, API rate limit), the current version keeps running.

```
codex-bypass --version          # show the installed runtime version
CODEX_BYPASS_NO_UPDATE=1 codex-bypass   # skip the update check once
```

The bypass depends on Codex's internal React Query shape, so a Codex update can break it. When that happens this tool needs a matching release; the file that usually needs adjusting is `lib/inject.js`. The bootstrap itself rarely changes, which is why an old npx cache still pulls the newest runtime.

## Releasing

Maintenance is one command:

```
npm run release                      # patch bump, tag, push, create release
npm run release -- minor "notes"     # other bump or custom notes
```

It bumps `package.json` and `runtime-manifest.json`, commits, tags, pushes, and creates the GitHub release. Running clients pick it up on their next start.

## Caveats

- If the command is not found, confirm that `$(npm prefix -g)/bin` is on `PATH` (`which -a codex-bypass`); the install creates a symlink there. A freshly installed command executes without `rehash` in both zsh and bash. `rehash` only refreshes the shell's command cache used by tab completion, which is built at startup.
- On the first run the runtime is copied from the installed package into `~/.codex/codex-bypass/`, so the version matches the package immediately and no download is needed.
- Start Codex through `codex-bypass`. The debug port only exists if the process starts with it, so launching from the Dock gives an instance the watcher cannot attach to. If the app is already running without the port, the launcher offers to restart it.
- The bypass is UI level. If the gateway is down, the button is clickable but the request fails with a real error.
- The CDP port listens on localhost only. Any local process can attach to it while the app runs.

## Uninstall

```
codex-bypass quit
npm rm -g codex-bypass   # if installed globally
rm -rf ~/.codex/codex-bypass ~/.codex/.codex-bypass-watch.pid /tmp/codex-bypass-watch.log
```

## License

MIT

---

# 中文说明

当 ChatGPT 账号的用量窗口耗尽时，让 Codex 桌面端仍然可以发送消息。前提是你已经把 Codex 的模型流量指向自己的网关。

桌面端会在请求发出之前，根据账号的额度状态禁用发送按钮并显示升级横幅。如果你通过本地网关（例如 magpie）路由，模型调用本身是通的，但界面先把发送拦住了。这个工具只移除客户端这层拦截。

它不提供额度，也不改动你的账号，只是让界面不再阻止发送，请求会照常发到你配置的提供方。

## 依赖

- macOS
- Node.js 20 及以上
- 已安装 Codex 桌面端（`/Applications/ChatGPT.app`）
- Codex 已配置好指向你的网关

## 运行

```
npx -y github:carleft/codex-bypass
```

或发布到 npm 之后：

```
npx -y codex-bypass
```

全局安装：

```
npm i -g github:carleft/codex-bypass
codex-bypass
```

## 命令

| 命令 | 作用 |
| --- | --- |
| `codex-bypass` | 需要时带调试端口启动，并启动 watcher |
| `codex-bypass status` | 查看 app、CDP、watcher 状态 |
| `codex-bypass logs -f` | 跟踪 watcher 日志 |
| `codex-bypass restart` | 只重启 watcher |
| `codex-bypass stop` | 停止 watcher，app 保持运行 |
| `codex-bypass quit` | 退出 app 并停止 watcher |

可用环境变量：`CODEX_CDP_PORT`（默认 `9333`）、`CODEX_APP`（可执行文件路径）、`CODEX_BYPASS_LOG`。

## 原理

1. 启动器在调试端口未打开时，带 `--remote-debugging-port` 启动 Codex。
2. 启动器把 watcher 复制到 `~/.codex/codex-bypass/` 后在后台拉起，因此清空 npx 缓存不会影响正在运行的 watcher。
3. watcher 通过 CDP 连接，附加到每个 `app://` 页面，改写 React Query 里 `rate-limit-status` 的缓存，让界面不再报告额度耗尽。同时替换该 query 的拉取函数并隐藏升级横幅。
4. 页面重载和 app 重启都能覆盖：watcher 会重连，新文档脚本会在每次导航时重新打补丁。

运行状态在 `~/.codex/.codex-bypass-watch.pid` 和 `/tmp/codex-bypass-watch.log`。

## 更新

每次运行都会先检查 GitHub 最新 release，把 `~/.codex/codex-bypass/` 里的运行时更新到最新，再执行命令。发现新版本时会停掉 watcher，并用新代码重新拉起。检查失败（离线、API 限流）时继续用当前版本。

```
codex-bypass --version          # 查看当前运行时版本
CODEX_BYPASS_NO_UPDATE=1 codex-bypass   # 跳过本次更新检查
```

这个绕过依赖 Codex 内部的 React Query 结构，所以 Codex 升级后可能失效，需要配套发布新版；通常只需要改 `lib/inject.js`。引导脚本几乎不变，因此 npx 缓存了旧版也能拉到最新运行时。

## 发布

维护只需一条命令：

```
npm run release                      # patch 版本号、打 tag、推送、建 release
npm run release -- minor "说明"      # 换 bump 类型或自定义说明
```

它会同时提升 `package.json` 和 `runtime-manifest.json` 的版本号，提交、打 tag、推送并创建 GitHub release。正在使用的客户端下次启动时自动升级。

## 注意

- 如果提示找不到命令，先确认 `$(npm prefix -g)/bin` 在 `PATH` 里（`which -a codex-bypass`），安装会在这里建软链。新装的命令在 zsh 和 bash 里都能直接执行，不需要 `rehash`；`rehash` 只刷新补全用的命令缓存，那份缓存是 shell 启动时建立的。
- 第一次运行时会把运行时从已安装的包里复制到 `~/.codex/codex-bypass/`，版本号立刻与包一致，不需要再下载。
- 请通过 `codex-bypass` 启动 Codex。调试端口只在进程启动时存在，从 Dock 图标启动的实例 watcher 连不上。如果 app 已经在跑且没有端口，启动器会提示并重启它。
- 这是界面层绕过。网关不可用时按钮能点，但请求会返回真实错误。
- CDP 端口只监听本机，但 app 运行期间本机任意进程都可以连上去。

## 卸载

```
codex-bypass quit
npm rm -g codex-bypass   # 如果做过全局安装
rm -rf ~/.codex/codex-bypass ~/.codex/.codex-bypass-watch.pid /tmp/codex-bypass-watch.log
```

## 许可

MIT
