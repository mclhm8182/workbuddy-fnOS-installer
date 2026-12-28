# Changelog

## 1.2.9 — 2026-12-28

### 修复：升级到官方 5.11.8 后「打开就报 Host not allowed」

用户从应用中心启用后打开 WorkBuddy，页面直接返回
`{"error":"Host not allowed","hint":"DNS rebinding protection: ..."}`。

- 新版 `codebuddy-lite-wb.mjs` 新增 `HostValidation`：允许列表为
  `localhost` / `127.0.0.1` / `::1`（含带端口形式）+ `getLocalNetworkIP()` 的本机 IP
  + 官方隧道 URL 的 host，**没有可注入自定义域名的配置项**。
  `isValidHost()` 另外放行 IP 字面量，其余一律 403。
- fnOS 桌面图标是 iframe，Host 头等于用户访问飞牛门户用的域名 / 主机名
  （FN Connect、Tailscale MagicDNS、自定义域名等），不是 IP 字面量 → 必被拦。
  5.6.2 时代没有这层中间件，属于**升级后的回归**。
- 官方只提供 `CODEBUDDY_DISABLE_HOST_VALIDATION=1`。生成的 `start.sh` 现在默认导出它，
  并支持 `instance.conf` 里 `HOST_VALIDATION=1`（或环境变量 `WORKBUDDY_HOST_VALIDATION=1`）
  恢复保护。网关自身的密码 / 扫码登录鉴权不受影响。

### 桌面只保留「WorkBuddy」一个图标

- `_write_desktop_entry` 恒按「无 GUI」写出，每次安装/升级重写 `ui/config` 时
  自动清掉旧版残留的 `.desktop`（6081 原生 DOM 工作台）与 `.vnc`（6080 noVNC）。
- **桌面图标真正的来源是 PostgreSQL `appcenter` 库 `app_service` 表**，
  只重写 `ui/config` 不够：实测两台都残留一行
  `fnwb.workbuddy.desktop | WorkBuddy 桌面`（指向 6080 VNC），桌面因此一直有两个图标。
  现已在 `_write_desktop_entry` 里按本应用专属 `service_name` 精确 DELETE
  （先 `pg_dump` 备份过），安装时自动幂等清理。
- `_deploy_gui_assets` 不再落 `gui.enabled` 标记：开头停旧栈并清标记，
  **结尾再清一次**（因为 `gui.sh prepare` 内部的 `gui_prepare()` 会无条件写该标记），
  `install_callback` 与 `cmd/main start` 因此都不会拉起 Electron 栈。
  GUI 资产仍随包部署，便于日后恢复；顺带避免无 GPU 软渲染空转发热（issue #1）。

### 两台 fnOS 实机验证（结果保留）

x86_64 `100.66.1.1` 与 aarch64 `100.66.1.2` 均重新跑过完整安装钩子到 1.2.9：

| 检查 | 结果 |
| --- | --- |
| 从 `5.6.2.40046327` 覆盖升级 | 自动取到 `5.11.8.45417984` 并解包成功 |
| 自定义域名 Host 访问 8090 | HTTP 200（修复前是 Host not allowed） |
| IP 访问 8090 | HTTP 200 |
| 官方包缺失的 web-ui | 895 个文件补齐，页面正常 |
| 桌面图标 | 仅 `WorkBuddy`（`ui/config` 与 `app_service` 一致） |
| `gui.enabled` / 6080/6081/5901/9222 | 已删 / 全无监听 |
| 网关进程 | 各 1 个 |

### 安全取舍（发布前必读）

- **默认认证改为 `password`**（1.2.8 引入）：全新安装时桌面图标 URL 自动带
  `?password=`，网关下发 `gateway_session` cookie 后**桌面点击仍免密直入**；
  浏览器/手机直接输地址才需要密码，输一次浏览器记住。
  老用户已有的 `AUTH_MODE` 不会被覆盖（不覆盖用户既有选择是既有约定）。
  本次两台验证机已手动切到 `password` 并实测：无密码调接口 **401**，
  桌面入口 302→200 拿到 cookie 后调接口 200。
- **关闭网关 DNS rebinding 保护**是兼容 fnOS 域名访问的必要代价。
  实测该网关 CORS 放行任意 Origin，所以这层 Host 校验确实是主要防线，
  关掉后**必须靠密码兜住**。相对 1.2.6（官方 5.6.2 无此中间件、默认也免密），
  整体安全水位不降低；开启密码后比 1.2.6 更安全。
  只用 IP 访问飞牛门户的用户可在 `instance.conf` 写 `HOST_VALIDATION=1` 恢复这层保护。
- 想回到完全免密：`echo none > /vol1/1000/app_workbuddy/AUTH_MODE` 后重启应用。

### 发布产物

`fnwb.workbuddy_1.2.9_x86.fpk` / `fnwb.workbuddy_1.2.9_arm.fpk`，
以及按既有约定只包含**已正式发布版本**（1.2.2 / 1.2.4 / 1.2.6 / 1.2.9）
的 `SHA256SUMS`。不含未发布的 1.2.5、1.2.7、1.2.8 与测试包。

## 1.2.8 — 2026-12-28（本地测试中，尚未发布）

### 官方 5.11.8 适配验证

官方更新接口当前返回 `5.11.8.45417984`（x64 429MB / arm64 398MB，2026-12-02 发布）。
在 x86_64 与 aarch64 两台 fnOS 上各跑一次完整覆盖升级，安装器自动取到最新版并解包成功：

- 两台均从 `5.6.2.40046327` 升到 `5.11.8.45417984`，8090 返回 HTTP 200；
- 新版依旧不带 `cli/dist/web-ui/`，安装器的 5.5.6 前缀补齐路径仍然有效（895 个文件）；
- `cli/dist` 现在只有 `codebuddy-lite-wb.mjs` / `lazy-lite-wb` / `web-ui`，
  1.2.5 起按包结构选择 headless bundle 的兼容逻辑照常工作，**没有发现适配错误**。

### 合并 PR #9 第二个功能 commit（对应 issue #8 的需求侧）

- 安装前可在 `/vol1/1000/app_workbuddy.install.conf`（或 `/tmp`、`WORKBUDDY_INSTALL_CONF`）写
  `WORKSPACE=` / `PORT=`，也支持 `WORKBUDDY_WORKSPACE` / `WORKBUDDY_PORT`；
  解析结果落入 `$APP_DATA/instance.conf`，**重装与升级不覆盖**，`start.sh` 每次启动读取。
- 端口改为自动检测：未指定时 8090 空闲就用、被本应用占用（升级）沿用、被别的进程占用则
  在 8091–8199 里自动挑并提示；显式指定的端口被占则明确报错，不静默改动用户选择。
  `manifest` 的 `checkport` 改为 `false`，桌面入口 `ui/config` 按最终端口生成。
- `port_owner_of` / `port_owned_by_app` / `pick_free_port` 三个工具函数，判据为 PID 文件 + cwd + cmdline 三者任一。

### 修掉三个「装成功但用不了 / 装到一半卡住」的坑

- 安装结尾的成功判据从「端口 LISTEN 且 cmdline 含 `$APP_DATA`」升级为
  **`port_owned_by_app` + HTTP 200 探测**（5 次 ×3s）。issue #8 里「端口能连、HTTP 永不响应」
  不再被包装成 `=== 安装成功 ===`，而是明确报错并 `exit 1`。
- `du -sm` 只是展示用的数字：2GB 内存的 ARM 小机上遍历上万文件会卡进 D 状态近 4 分钟，
  现在加 `timeout 20`，拿不到就跳过，不阻塞安装钩子。
- `build.sh` 把 `APP_VERSION` 同步注入 `manifest` 的 `version`。此前只注入 `INSTALLER_VERSION`，
  fnOS 看到 manifest 版本没变会判定「同版本」而**跳过整个安装钩子**（本次实测踩到）。
- 顺带修掉端口日志里 `APP_PORT_IS_AUTO=0` 被 `:+` 误判成「自动选择」的显示问题。

### 文档：手机 App 不能「连接电脑」到 NAS

在 README 中英文补充说明：5.11.8 的 `system-platform` 只认 darwin / win32，设备连接面板的
远程遥控分支硬条件为 `darwin || win32`，headless 网关也没有设备连接 / 中继实现，
所以手机 App 目前连不上 NAS 上的 WorkBuddy。可用替代是手机浏览器访问 8090 网页版。

## 1.2.7 — 2026-11-03（本地开发中，尚未发布）

把 WorkBuddy **原生桌面端**跑进飞牛：桌面新增「WorkBuddy 桌面」图标，点开就是完整桌面客户端（含积分、项目、专家技能连接器）。最终默认入口定为**原生 DOM 工作台**——浏览器里是真正的网页控件，输入、复制粘贴、滚动全部原生，任务仍由 NAS 桌面端执行；CDP 投屏降级为「桌面画面」用来看积分/设置等原生面板，noVNC 保留为「VNC 兼容」入口。

### 修复：桌面端空转时长期占用一整核（NAS 发热）

在 4 核 / 16GB 的飞牛上实测，桌面端连续跑 7 小时后三个 `workbuddy` 进程的
生命周期 CPU 均值分别是 42.5% / 34.8% / 30.6%，两个温度区都顶到 95°C。
日志里的根因是 `Exiting GPU process due to errors during initialization`——
虚拟显示没有可用 GPU，Chromium 反复初始化 GPU 进程失败，全部合成压在 CPU 上；
再叠加工作台观察脚本每 3 秒扫一次全 DOM（软渲染下每次 `innerText` 都会强制重排）。

- 启动参数加 `--disable-gpu`、`--force-device-scale-factor=1`；新版日志里
  GPU 相关报错归零，不再空转重试。
- 观察脚本增加 `active` 开关：MutationObserver 去抖 220ms → 400ms，兜底轮询
  3s → 5s 且只在有人看时跑；无客户端超过 3 分钟后桥主动关掉观察器并停掉
  CSS 动画，任一客户端接入立刻恢复并补一份完整状态。
- 新增 `WORKBUDDY_IDLE_MS` / `WORKBUDDY_IDLE_THROTTLE` 两个可调参数。
  降频默认关闭（设为 >1 会让关掉网页后仍在跑的后台任务变慢）。
- `/health` 增加 `idle` / `idleMs` 字段，方便确认降耗是否生效。

实测（同一台机器、同一桌面端）：空闲稳态 CPU 从约 93% 降到 **1–2%**，
有人在线时 2%，温度从 95°C 回落到 68–72°C。

### 新增：原生 DOM 工作台（默认桌面入口，6081 `/app`）

- **不投像素，只投数据**：`cdp-bridge.js` 用 `Runtime.addBinding` 往 Electron renderer 注入观察脚本，
  `MutationObserver` 把 `.cr-message-list__content` 里的用户消息（`.cr-self-message`）与
  WorkBuddy 回复（`.cr-agent__content`）、任务卡片、运行状态（`.cr-agent__completion-status`）
  结构化回传给桥，浏览器端 `wb-workbench.html` 用真正的 DOM 渲染。
  中文输入法、复制粘贴、选词、Ctrl/⌘+Enter 发送、每条消息一键复制都是浏览器原生能力，
  没有任何一帧图片要来回传，也就没有投屏的输入延迟与 IME/剪贴板不通的问题。
- **发送链路**：`Input.insertText` 写进 Slate 编辑器（`[contenteditable="true"]`），
  再调用官方 `button.cr-send-button` 上 React fiber 的 `onClick`。
  实测 `element.click()`、真实鼠标点击、Enter、Ctrl+Enter 都**不会**触发发送，
  只有 fiber 的 `onClick` 会走完整状态机并新建任务。
- **为什么不是「把官方网页版套在 NAS 上」**：官方网页版 `workbuddy.cn/app` 是纯云端 SPA，
  调的是云端 agents API，且没有「连接电脑」模式（只有手机 App / 小程序有）；
  NAS 8090 是 CLI 网关 `/api/v1/*`，两套协议不同，登录态与积分还在 `workbuddy.cn` 域的
  Cookie 上，跨域拿不到；把官方前端打包/改写进第三方 fpk 也不合规。
  桌面端 renderer 又深度耦合 Electron（app.asar 里 249 处 `ipcRenderer`、1359 处 `preload`、
  大量 PTY / fs 调用），搬不进浏览器。所以壳只能自己写薄的一层，用 CDP 做数据桥。
- **积分入口**：积分、Buddy 加油站等运营面板仍是桌面端自己的原生窗口，
  工作台里的「积分 / 桌面画面」按钮会打开 `/cast` 投屏并通过 CDP 展开头像菜单，
  不假装能在网页里原生复刻。
- **客户端分流**：工作台连 `/ws?mode=app`，只收发 JSON；投屏页连 `/ws`，
  桥只给投屏客户端广播 JPEG 帧，工作台不再被画面流拖累。

### 兼容模式：CDP 投屏（6081 `/cast`）

- **为什么不能像 marvis 那样直接把 WB 的 UI 嵌进飞牛**：WB 桌面端是 Electron 应用，
  renderer 依赖 Node / PTY / 本地 daemon，不是纯 Web UI，无法直接 iframe。
  CDP 方案绕开这个限制：Electron 仍在本机完整运行，只把**渲染出来的画面**
  和**输入事件**通过 Chrome DevTools Protocol 接到网页上。
- Electron 启动时带 `--remote-debugging-port`（只监听 127.0.0.1）；
  `cmd/vendor/cdp/cdp-bridge.js` 用 `Page.startScreencast` 取 JPEG 帧，
  经 WebSocket 广播给浏览器，并把点击 / 滚轮 / 按键 / 输入法文本转成
  `Input.dispatchMouseEvent` / `dispatchKeyEvent` / `insertText` 回传。
  中文输入走 `insertText`，不受键盘布局影响。
- 前端 `cdp-view.html` 只有一块 canvas：等比自适应、手机触摸点击与滑动、
  隐藏输入层承接 IME 与粘贴、断线自动重连。放进 iframe（URL 带 `?app=1`）时
  收起工具栏，看起来就是飞牛里的原生 App。
- 桥**只用 Node 内置模块**，运行时调用 WorkBuddy 官方包自带的
  `resources/runtime/node/bin/node`（v22），不装 npm 包、不依赖系统 node。
- **动态调试端口**：每次启动桌面端挑一个真正空闲的端口写进
  `$APP_DATA/gui/cdp.port`，桥与看门狗都跟随该文件。避免旧 Electron 子进程
  还占着 9222 时新实例报 `Cannot start http server for devtools`，
  而 Chromium 不会重试、调试端口永久失效的坑。
- 桌面三个图标：**WorkBuddy**（网页版 8090）、
  **WorkBuddy 桌面**（原生工作台 6081 `/app`）、**WorkBuddy 桌面（VNC）**（noVNC 兼容 6080）。

### 修复：看门狗把「有画面」误判成黑屏，每 80 秒重启一次桌面

- `_screen_blank()` 的返回语义是「0 = 有画面，1 = 全黑」，
  但看门狗写成了 `if _screen_blank; then` —— **画面正常时反而累加黑屏计数**，
  于是每约 80 秒杀掉桌面端重启一次。这正是「运行中突然中断、
  每次只能重新发命令让它继续」的根因，也不断留下 Electron 孤儿进程吃内存。
- 现在改为 `if ! _screen_blank`，并**优先用 CDP 判断**：
  只要 `/json/list` 还能拿到 page，就认为主界面正常，
  X 根窗口截图黑不黑都不重启（CDP 抓的是 renderer，窗口没映射时照样有画面）。
- 另加重启闸门：10 分钟内最多 2 次，避免真陷入崩溃循环时把内存打满拖垮 NAS。

### 修复：升级用户拿不到随 fpk 分发的 GUI 资产

- 官方 WorkBuddy 版本未变时 `install_init` 会跳过解包（`INSTALL_SKIP=1`），
  而原先 noVNC / websockify / gui.sh 的部署整块写在解包分支里 ——
  从旧版升级的用户会永远停在旧桌面运行时，新增的 CDP 桥也部署不上。
- GUI 资产部署抽成 `_deploy_gui_assets()`，解包与跳过解包两条路径都会调用；
  部署前先停旧 GUI 栈（运行中的看门狗是已加载旧脚本的独立进程），
  由 `install_callback` 重新拉起整套新栈。

### 修复：免密模式下 VNC 桌面入口仍带密码参数

- `_write_desktop_entry` 在没加载 `gui.sh` 时会无条件把 `vnc_pass.txt`
  追加到 noVNC URL。默认 `VNC_AUTH=none` 根本用不到密码，反而会弹出密码框。
  现在只有显式 `WORKBUDDY_VNC_AUTH=password` 才带。
- 桌面入口配置顺手改成严格合法 JSON（原先最后一个条目带尾随逗号）。

### 桌面 GUI 基础栈（noVNC 兼容模式，端口 6080）

- NAS 没有显示器，但 WorkBuddy 桌面端是 Electron 应用（内嵌 Chromium），
  必须有图形栈才能跑。安装器现在会部署一套完整的桌面 GUI 栈：
  `Xtigervnc :1`（虚拟显示 + VNC，仅监听本机）→ `openbox`（窗口管理器）
  → 官方桌面客户端（独立 HOME，与网关登录态互不影响）→ `websockify :6080` + noVNC。
- 桌面端用**独立 HOME**（`home-desktop/`），登录态与 8090 网关不互相影响，
  需各自扫码登录一次。
- noVNC 与 websockify **随包分发**（`cmd/vendor/`，共约 1.5MB），
  安装时无需联网下载、不受网络环境影响。许可证与版权声明一并保留，
  详见 `cmd/vendor/THIRD_PARTY_NOTICES.md`（noVNC: MPL-2.0、websockify: LGPL-3.0）。
- **访问密码**：默认与 8090 网关一致**不设密码**（局域网内双击桌面图标即可进入，不必手输）。
  改成 `gui.sh` 里的 `VNC_AUTH=password` 后 restart 即启用 VNC 认证
  （密码随机生成、存 `$APP_DATA/gui/vnc_pass.txt`、权限 600），
  此时飞牛桌面入口的 url 会自动带上密码，双击仍然直接进。
- **能力判定**：内存 <3GB、或缺少 Xtigervnc/openbox 的机型自动跳过桌面 GUI，
  仅保留网页版，并在安装日志里说明原因；ARM 机型额外要求 ≥4GB。
  可用 `WORKBUDDY_GUI=1` / `=0` 强制开启或关闭。

### 修复：桌面图标不出现 / 只对安装者可见

- **根因一**：桌面入口配置写在 `/usr/local/apps/@appcenter/<appid>/ui/config`，
  而该目录是 fnOS 解包 `app.tgz` **之后**才有的 —— `install_init`（安装前）跑的时候
  它还不存在，那次写入必然失败（日志里的「未找到桌面入口配置目录，跳过」）。
  现已挪到 **`install_callback`**（安装完成后）执行。
- **根因二**：入口配置里 `allUsers` 为 `false`，图标只对安装时那个用户的桌面可见，
  换个账号登录飞牛就找不到。已改为 `true`。
- 现在桌面上会有三个图标：**WorkBuddy**（网页版，8090）、
  **WorkBuddy 桌面**（CDP 投屏，6081）与 **WorkBuddy 桌面（VNC）**（noVNC 兼容，6080）。

### 修复：桌面端重启后 Electron 子进程残留

- Electron 的子进程（zygote / renderer / gpu / daemon / 插件宿主）**不会因主进程
  被杀而退出**，会被 reparent 给 init 继续占内存。实测重启几次后残留两组孤儿、
  白占 1GB 以上（16GB 机器 used 冲到 9.5GB）。
- 现在桌面端用 `setsid` 独立成进程组，停止时按**进程组整组杀**，
  并按路径兜底清扫（主进程是相对路径 `./workbuddy`、子进程是绝对路径，两种都匹配；
  不会误杀网关的 `cli/bin/codebuddy`）。

### 修复：桌面端被误关窗口后救不回来

- Electron 在 Linux 上关闭最后一个窗口**不会退出进程**，于是变成
  「进程活着、屏幕全黑」——noVNC 里只剩黑屏，刷新也没用，用户的 agent 任务同时被打断。
- 三处修复：
  1. **openbox 去掉标题栏的关闭按钮**（`<decor>` 只保留 menu + maximize），从根上点不到 X；
  2. 看门狗只对「进程真的死了」立即重启；「画面黑」需**连续 4 次（约 80 秒）**才判定，
     且启动后 180 秒内一律不判定（Electron 冷启动要 30–60 秒，那期间屏幕本来就是黑的）；
  3. 启用 CDP 后，看门狗优先看 9222 是否还有 page target —— 主界面还活着就不重启，
     彻底避开「X 截图黑但 renderer 正常」这类误判（详见上面看门狗修复一节）。

### 修复：noVNC 打开后停在「连接」按钮

- noVNC 1.4 的 `getConfigVar` 优先级是 **localStorage 缓存 > URL 参数**，
  首次访问缓存下来的 `autoconnect=false` 会让后续的 `?autoconnect=1` 永远失效。
  现随包打了一处补丁（`WB_NO_VNC_URL_PARAM_PATCH`），让 URL 参数优先。

### 修复：桌面端登录一直转圈

- 桌面端登录要调起系统浏览器跳腾讯 SSO，NAS 上没有浏览器 → 静默失败 → 一直等待。
  它生成的是**服务端会话式**链接（带 `loginSessionId`），
  在别的设备打开完成授权后，NAS 端轮询到结果即自动登录。
  新增 `gui.sh login` 子命令：打印当前有效的登录链接。

### 其它

- `cmd/main` 的 start/stop 纳入 GUI 栈：启动时后台拉起（不等待，避免应用中心转圈），
  停止时整组清理；`cmd/uninstall_init` 也会在卸载前清干净 Electron 进程树。
- 沿用 1.2.6 的 web-ui 补齐、目录冲突修复、函数提取，以及 1.2.5 的
  bundle 兼容修复、`setsid` 启动修正与 `build.sh` 的 `curl --retry 2` 笔误修正。

### 文档：补上 headless 网关的能力边界（回应 Issue #5）

中英文 README 新增「已知限制」章节：NAS 上跑的是官方 headless bundle
（`codebuddy --serve`），不含 Electron 主进程，因此不会启动 WBIPC 宿主服务、
也不会生成 `~/.workbuddy/wbipc/endpoint.json`。依赖宿主通道的技能
（`buddy-quests-helper` 等签到 / 积分运营类）会报
`E_NOT_WORKBUDDY: not running inside WorkBuddy`，这不是环境变量或技能部署问题，
补 `CODEBUDDY_BUILTIN_SKILLS_DIR` / `HOME` 也无效。这类操作请用桌面端 / 网页版 / 手机 App。
本项目不提供绕过方案，等官方在 headless 网关开放 WBIPC 宿主再跟进。

## 1.2.6 — 2026-11-03

修复 WorkBuddy 5.6.x 装好后**网页端只有一段 API 文档占位页**、点不动的问题。

### 根因：官方新包不再随包提供网页界面
- WB **5.6.x** 起，官方 deb 不再包含网关的网页界面静态资源
  `resources/app.asar.unpacked/cli/dist/web-ui/`（5.5.6 时存在，13MB / 895 个文件）。
- 网关启动时按 `dist/web-ui/index.html` 查找该目录，找不到就退化成占位页：

  ```
  CodeBuddy Gateway
  Web UI is not built. Use the API endpoints directly, or build the Web UI:
  ```

- 表现：8090 端口能连上、HTTP 200，但网页里只有一串 API 端点说明，
  **没有任何可操作的界面** —— 与 issue #2 的「打不开」是同一批升级用户遇到的
  第二道门槛（前者是进程崩溃，这个是进程活着但没界面）。
- 已在官方 5.6.2 的 x64 / arm64 deb 上确认：`app.asar` 内 20388 个条目、
  整个 WorkBuddy 目录树下**均无任何 web-ui 资产**；官方 CDN 也没有单独发布
  web-ui 构件（其它平台包 URL 全部 404），官方更新接口只提供最新版、无法回溯指定版本。

### 修复：从官方 5.5.6 包中抽取 web-ui 静态资源补齐
- 5.5.6 是最后一个仍带 web-ui 的官方版本（5.6.0 起移除）。安装器在检测到
  当前安装树缺少 `dist/web-ui/index.html` 时，自动从官方 5.5.6 的 deb 中
  **只抽取 web-ui 目录**补进去。
- **只下包头，不下整包**：web-ui 在 deb 的 data.tar 中排第 88 位（很靠前），
  实测约 84MB 压缩数据即可抽全，故用 HTTP Range 只取前 96MB
  （CDN 已确认 `accept-ranges: bytes`），比下满 429MB 少传约 78%，
  实测 10 秒完成。
- **完整性校验**：以「文件数 ≥ 100 且存在 index.html」为准，
  并在抽完后逐文件与参照物比对（895 个文件 sha256 全部一致）。
- **兼容性已实测**：5.5.6 的 web-ui 与 5.6.2 后端完全兼容 ——
  把 SPA 实际调用的 67 个 `/api` 端点逐一对比
  「5.5.6 自带后端」与「5.6.2 后端」，响应状态与内容 **SAME=67 / DIFF=0**；
  另在 5.5.6 原装包与 5.6.2+移植包之间做同组对比，结果一致。
- **架构无关**：web-ui 是纯前端静态资源，官方 x64 与 arm64 两个包内的该目录
  逐字节相同（哈希一致），故两架构共用同一个 donor 源。
- 生成的 `start.sh` 额外显式 `export CODEBUDDY_WEB_UI_ROOT=<dist>/web-ui`
  （官方支持该环境变量），与包内目录查找双保险。
- **自愈**：仅升级安装器、WorkBuddy 本体版本未变（跳过解包）时也会补齐；
  官方未来若恢复该目录，检测到自带即跳过补齐逻辑，零副作用。

### 其它
- 沿用 1.2.5 的 bundle 兼容修复（`CODEBUDDY_FORCE_HEADLESS_BUNDLE`）、
  `setsid` 启动修正与 `build.sh` 的 `curl --retry 2` 笔误修正。

## 1.2.5 — 2026-11-03

修复 WorkBuddy 升级到 5.6.2 后「安装完打不开」，并修掉两个长期存在的启动/构建缺陷。

### 根因：官方新包结构移除了完整 bundle
- WB **5.6.2** 起，官方 deb 不再随包提供完整桌面 bundle
  `resources/app.asar.unpacked/cli/dist/codebuddy.js`（5.5.6 时有，23MB）。
- 但 CLI 入口 `cli/bin/codebuddy` 默认仍执行 `require('../dist/codebuddy')`，
  于是启动即抛 `MODULE_NOT_FOUND` 崩溃：

  ```
  Error: Cannot find module '../dist/codebuddy'
  Require stack:
  - .../resources/app.asar.unpacked/cli/bin/codebuddy
      at .../cli/bin/codebuddy:205:13
  ```

- 表现就是 issue #2「打开闪退、自动变成未启用、反复重复」与 issue #4「启用打开就退出」。
- 5.6.2 的新结构改为随包提供 `cli/dist/codebuddy-headless.js`（12MB）与
  `cli/dist/codebuddy-lite-wb.mjs`（11MB）+ 各自的 `lazy-*` 分块目录。

### 修复 1：运行时按需选择 bundle
- 生成的 `start.sh` 增加检测：若 `cli/dist/codebuddy.js`（完整 bundle）不存在、
  而 `codebuddy-headless.js` 存在，则 `export CODEBUDDY_FORCE_HEADLESS_BUNDLE=1`
  （官方提供的开关，注释即「在 spawn cbc 前设置」）。
- 若将来 headless bundle 也移除，则退到 `CODEBUDDY_FORCE_LITE_WB_BUNDLE=1`。
- **旧版本（5.5.6 等）不存在该分支，行为完全不变**；NAS 网关本就是 headless 场景，
  且 headless bundle 体积更小（12MB vs 20MB），更适合小内存机型。
- 已实测（x86 NAS 上解包 5.6.2 官方 deb）：
  - 不加开关 → 复现一模一样的 `Cannot find module '../dist/codebuddy'`；
  - 加开关 → 服务正常启动，Web UI 返回 HTTP 200，`CODEBUDDY_GATEWAY_AUTH=none` 依旧生效
    （日志显示 "Authentication is DISABLED"）。

### 修复 2：启动被 SIGHUP 误杀（应用中心一直转圈）
- `cmd/main` 的 `start_process` 原先只用 `nohup ... &`。fnOS 结束启动会话的瞬间，
  子进程会收到 SIGHUP 被杀掉 → 8090 永不监听 → 应用中心一直转圈。
- 改为 `setsid nohup ... </dev/null &`（无 setsid 时退回 nohup），彻底脱离启动会话。

### 修复 3：端口检测回退
- 新增 `port_listening()`：`ss` → `netstat` → `/proc/net/tcp`（十六进制端口 + 状态 0A）三级回退，
  精简系统没有 `ss` 时不再永远判定"未运行"。
- `status()` 改用该函数；`start_process` 等待上限 40s → 60s，且端口未监听时**明确返回失败**
  （原先返回 0 会让应用中心误判为已运行而一直转圈）。

### 修复 4：build.sh 的 curl 参数笔误
- 下载 fnpack 时写成 `--retry2`（curl 无此选项，会直接报错导致构建失败），改为 `--retry 2`。

## 1.2.4 — 2026-10-10

移除 1.2.3 误注入的 `CODEBUDDY_BASE_URL` 逻辑，纠正对登录机制的误解，并澄清「跨窗口历史丢失」的真实根因与解法。

### 关键澄清（1.2.3 的改法为什么不对）
- WorkBuddy 网关的网页登录用的是**腾讯 SSO 扫码**：`POST /api/v1/auth/account/login` 返回 `authUrl = https://copilot.tencent.com/login?platform=workbuddy&state=...&version=...`。
- 登录完成依赖**网关主动向外轮询腾讯 SSO**（`tencent.sso.copilot.tencent.com`）来确认该 `state` 已授权。**整个代码里不存在 `/api/v1/auth/callback` 这类需要公网回跳的入口**，因此：
  - 登录**不需要公网 IP / 隧道 / 反向代理**；
  - 登录**不依赖 `localUrl`**（即 `getLocalNetworkIP()` 选到 `172.17.0.1` / `10.222.222.1` 不影响登录）；
  - 登录**不依赖 `CODEBUDDY_BASE_URL`**。
- `CODEBUDDY_BASE_URL` 实际是**模型与 Remote Control 的 API 地址**。若把它设成局域网地址（如 `http://192.168.x.x:8090`），模型 / API 调用会打到网关自身而失效。1.2.3 的注入基于「它是对外回跳地址」的错误假设，已在 1.2.4 移除。

### 跨窗口历史丢失的真正根因
- 网关**未绑定 CodeBuddy 账号**时，每个窗口 / 会话都是隔离的匿名会话，对话历史无法跨窗口保留。
- 只要成功完成一次扫码登录（绑定账号），历史即随账号持久化。因此「历史丢失」与「登录转圈」是同一件事的两面：**让扫码登录成功即可**。

### 1.2.4 实际改动
- 删除 `install_init` 里错误的 `CODEBUDDY_BASE_URL` 注入块，`start.sh` 恢复为干净、默认的配置。
- 增加「安装器版本感知」的 `start.sh` 刷新机制：安装器把自身版本写入 `$APP_DATA/.installer_version`；
  当**仅升级了安装器、WorkBuddy 本体版本未变**（此时 fnOS 会跳过下载与解包）时，
  仍会按当前安装器模板重新生成 `start.sh`，确保登录 / 认证修复能落到已安装的 NAS 上。
  此前该场景下 `start.sh` 不会被刷新，是修复无法生效的主要盲区。
- `_write_fallback_scripts` 改为「仅在 `AUTH_MODE` 未设置时才写入 `none`」，
  避免重复刷新时覆盖用户已启用的密码模式。
- 保留 `AUTH_MODE`（默认 `none`；写 `$BASE/AUTH_MODE=password` 可启用密码）等既有逻辑。

### 若重装后仍「扫码转圈」——极可能是 NAS 出网可达性问题
登录能否完成，取决于 **NAS 上网关进程能否访问外网** `copilot.tencent.com` 与 `tencent.sso.copilot.tencent.com`。可在 NAS 终端执行自测：
```
curl -sS -m 8 -o /dev/null -w 'copilot:%{http_code}\n' https://copilot.tencent.com/login
curl -sS -m 8 -o /dev/null -w 'sso:%{http_code}\n' https://tencent.sso.copilot.tencent.com
```
返回非 2xx/3xx 即说明 NAS 出网被限制（DNS / 代理 / 防火墙），需放行上述域名后再试。OEC 实测可正常绑定（`/api/v1/auth/account/status` 返回 `authenticated:true, userName:"Ming"`），证明该机制在能出网的 NAS 上可用。

> 部署说明：本版修复**随 fpk 重新安装 / 升级即可生效**。安装器会记录自身版本，升级时若发现安装器版本变化，
> 即使 WorkBuddy 本体版本未变也会自动刷新 `start.sh`；因此**不必卸载旧版，直接升级即可**。
> （若升级后仍有异常，可卸载后重装作为兜底。）此前的在线补丁（直接改 NAS 上的 `start.sh`）会在重装 / 重启后被覆盖，
> 且曾把 OEC 的 `start.sh` 改坏，请勿继续依赖。

## 1.2.3 — 2026-10-10

修复 start.sh 内存检测在打包期被错误展开的 bug。

### 修复
- **根因**：`install_init` 里生成 `start.sh` 的 heredoc 未转义 `$`，打包时 `$_t`/`$_total`/`$2` 等被提前展开成空，
  生成的脚本里总内存为空，启动报 `[: : integer expression expected`，且 V8 堆上限恒为 1536MB。
  这意味着 1.2.2 宣传的"OEC 2GB 机型按 768MB 限制堆"从未真正生效——所有机器都跑 1536MB。
- **方案**：内存函数改为多来源探测（`/proc/meminfo` → `free -m` → `vmstat -s`），并用 `case` 强制正整数兜底（非数字一律回退 1536）。
- **效果**：OEC 2GB 机型实测 `机器内存 1953MB，V8 堆上限 768MB`；大内存机型按 1024/1536 自适应，无 integer 报错。
- deb 落存储池而非 `/tmp`；空间检查跟随实际安装卷。

## 1.2.2 — 2026-10-08

### 新增
- start.sh 按机器实际内存自适应 V8 堆上限（<3GB→768MB，<12GB→1024MB，否则 1536MB），缓解小内存机型 OOM。
- 安装日志输出内存与堆上限信息，便于排查。

> 注意：1.2.2 的上述自适应逻辑存在打包期变量展开 bug，实际未生效，已在 1.2.3 修复。

## 1.0.0 — 2026-10-06

首个版本。

### 新增
- 纯安装器 fpk，包体约 2MB，不含 WorkBuddy 任何二进制
- `uname -m` 架构自适应，支持 x86_64 与 aarch64
- 双安装源：默认走国内官方镜像，失败自动回退到 cdn；
  亦可 `--url` 完全自定义
- 本地 deb 安装（`--deb`），0 流量，适合大带宽敏感用户
- `dpkg -x` 解包至独立目录，不注册进 dpkg 数据库，
  避免与官方 deb 的安装/升级/卸载互相破坏
- 幂等：重复执行不报错，已是目标版本自动跳过（`--force` 可强制重装）
- 升级场景自动停服务，安装后重新拉起
- 安装完默认删除 deb（`--keep-deb` 可保留），省367MB
- 访问密码由用户在 WorkBuddy 首次打开时自行设置，
  安装器不预置、不硬编码任何密码
- `status` 子命令：查看安装版本、占用空间、端口状态、HTTP 探测
- `uninstall`：默认保留数据；`--purge` 才删除，且需交互确认
- 自绘中性图标（64/256 两档），不使用官方商标图形
- 安装前磁盘空间预检（需约 2GB）

### 安全
- 不接管官方程序：解包目录独立，不写入 dpkg 数据库
- `uninstall --purge` 为不可逆操作，强制二次确认
- 安装器不写死任何访问密码，避免"所有人共用一个默认密码"

### 已知限制
- WorkBuddy 内部密码存储机制尚未实测验证，装机测试时确认
- arm64 架构的 deb 未实测体积