# WorkBuddy 第三方 fnOS 安装器

面向飞牛 fnOS 的 **WorkBuddy 第三方安装器** —— 一个 fpk 包，**不含 WorkBuddy 任何二进制**，安装时从官方源获取官方 `.deb` 并解包为 fnOS 应用。

> [!IMPORTANT]
> 本项目是独立社区工具，与 WorkBuddy 官方无任何隶属、背书或合作关系；不包含官方二进制，安装时仅从官方公开渠道获取官方 deb，不修改、不重新打包。

简体中文 | [English](README_EN.md)

## 下载

从 [GitHub Releases](https://github.com/mclhm8182/workbuddy-fnOS-installer/releases/latest) 下载对应架构的安装包：

| 架构 | 安装包 |
| --- | --- |
| x86_64 | `fnwb.workbuddy_1.2.6_x86.fpk` |
| ARM64 / aarch64 | `fnwb.workbuddy_1.2.6_arm.fpk` |

对照 Release 的 `SHA256SUMS` 校验文件，不一致时重新下载：

```bash
sha256sum fnwb.workbuddy_1.2.6_x86.fpk
```

应用详情显示 `v1.2`，应用内显示完整版本 `v1.2.6`。各版本更新说明见 [GitHub Releases](https://github.com/mclhm8182/workbuddy-fnOS-installer/releases/latest) 附带的说明。

## 1.2.9 更新了什么（尚未发布，本地试用中）

**桌面只保留一个「WorkBuddy」图标**。之前「WorkBuddy 桌面」（6081 原生 DOM 工作台）和「WorkBuddy 桌面（VNC）」（6080）是把完整版 WorkBuddy 移植进飞牛的调试实验，现已暂时下线：资产仍随包部署方便日后恢复，但不再写 `gui.enabled` 标记，Electron 桌面栈不会被拉起（也避免了无 GPU 软渲染空转发热）。下面 1.2.7 章节里对三个图标的描述仅作历史记录。

**修掉升级到官方 5.11.8 后「打开就报 Host not allowed」**。新版网关加了 DNS rebinding 保护，只允许 `localhost`、本机局域网 IP 和官方隧道 URL；fnOS 桌面图标是 iframe，Host 取决于你访问飞牛门户用的域名/主机名，不是 IP 字面量，于是被 403 拦成 `{"error":"Host not allowed"}`。官方没有 `allowedHosts` 配置项，只有 `CODEBUDDY_DISABLE_HOST_VALIDATION=1`，安装器生成的 `start.sh` 现在默认带上它；网关自身的 `AUTH_MODE` 密码 / 扫码登录鉴权不受影响。若你只用 IP 访问、想恢复这层保护，在 `/vol1/1000/app_workbuddy/instance.conf` 写 `HOST_VALIDATION=1` 后重启应用即可。

另外沿用 1.2.8 的安装期配置、端口自动避让、HTTP 200 就绪判据，并已在 x86_64 与 aarch64 两台 fnOS 上完整覆盖升级到官方 `5.11.8.45417984` 验证。

## 1.2.7 更新了什么（尚未发布，本地试用中）

把 WorkBuddy **原生桌面端**跑进飞牛，并给它配了一个**原生 DOM 工作台**作为默认入口：点「WorkBuddy 桌面」，浏览器里是真正的网页控件——输入框用系统输入法、能直接复制粘贴和选词、滚动零延迟，任务仍由 NAS 上的桌面端执行，本地文件、专家、项目、账号积分都在。CDP 投屏降级成「桌面画面」（查看积分面板、设置窗口等仍是桌面端原生窗口的界面），noVNC 保留作最兜底的「WorkBuddy 桌面（VNC）」。

- **不投像素，只投数据**：CDP 往 Electron renderer 注入一段观察脚本，把对话消息、任务列表、运行状态通过 `Runtime` binding 推回桥，浏览器端用真正的 DOM 渲染。发消息走 `Input.insertText` + 调用官方发送按钮的 React `onClick`。这也回答了「为什么不像 marvis 那样直接 iframe 官方前端」——WB 的 renderer 依赖 Node / PTY / 本地 daemon，官方网页版又只连云端、没有「连接电脑」模式，所以壳得由我们自己写薄的一层，而不是把官方页面套过来。
- **三个桌面图标**：WorkBuddy（网页版 8090）、WorkBuddy 桌面（原生工作台 6081 `/app`）、WorkBuddy 桌面（VNC）（noVNC 兼容 6080）。工作台里的「积分 / 桌面画面」按钮会打开投屏并展开头像菜单，用来处理积分这类仍是桌面端原生窗口的运营面板。
- **输入体验全是浏览器原生的**：中文输入法、复制粘贴、选中文字、Ctrl / ⌘ + Enter 发送，长文本也不卡；每条消息可一键复制。投屏保留在 `/cast`。
- **零额外依赖**：网页桥只用 Node 内置模块，运行时调用 WorkBuddy 官方包自带的 Node（v22），不装 npm 包、不依赖系统 node。
- **默认免密**：与 8090 网关一致，局域网内双击即进。需要密码时把 `gui.sh` 的 `VNC_AUTH` 改成 `password` 再 `restart`，桌面图标会自动带上密码。
- **低内存机型自动跳过**：内存 <3GB 或依赖缺失时不启用桌面 GUI，仅保留网页版；ARM 机型额外要求 ≥4GB（2GB 的 OEC 会被跳过）。可用 `WORKBUDDY_GUI=1` / `=0` 强制开关。
- **修掉频繁中断**：看门狗此前把「有画面」误判成黑屏，每约 80 秒重启一次桌面端，用户的任务因此反复被打断，还不断留下 Electron 孤儿进程。现在优先用 CDP 判断主界面是否存活，并限制 10 分钟内最多重启 2 次。
- **升级也能拿到新界面**：官方 WB 版本不变时安装器会跳过解包，此前会漏掉随 fpk 分发的 GUI 资产；现在解包与跳过解包两条路径都会刷新。顺带修掉中文系统下内存检测误判、以及免密模式 VNC 入口仍带密码参数两个问题。
- 沿用 1.2.6 的 web-ui 自动补齐与升级冲突修复、1.2.5 的 bundle 兼容修复；桌面图标在安装完成后的 `install_callback` 写入、`allUsers=true`、Electron 子进程按进程组清理等修复也保留。

完整清单见 [CHANGELOG.md](CHANGELOG.md)。

## 快速开始

1. 在 fnOS“应用中心”点击 **手动安装**。
2. 上传对应架构的 fpk，确认安装位置为「系统分区」。
3. 装完后桌面出现 WorkBuddy 图标，点击访问。

安装过程无需任何输入。**默认不需要在装之前做任何配置**，装完直接点图标即可。

### 安装前指定工作区 / 端口（可选）

fnOS 应用中心是无人值守安装，没有输入框，所以想自定义就用预置文件。安装**前**在下面任一位置放一个 `KEY=VALUE` 文件：

```
/vol1/1000/app_workbuddy.install.conf    ← 推荐
/tmp/app_workbuddy.install.conf
```

内容示例：

```
WORKSPACE=/vol1/1000/myproject
PORT=8092
```

也可以用环境变量 `WORKBUDDY_WORKSPACE` / `WORKBUDDY_PORT`（优先级最高），或用 `WORKBUDDY_INSTALL_CONF` 指向别的预置文件。

解析结果写入 `/vol1/1000/app_workbuddy/instance.conf`，**重装与升级都不覆盖**——换新版 fpk 重装只换程序本体，工作区和端口会被继承。安装后想改，直接编辑这个文件再重启应用即可。

端口规则：未指定时 8090 空闲就用、被本应用占用（升级）就沿用、被别的进程占用则自动在 8091–8199 里挑一个并提示；**显式指定**的端口若被占用会明确报错并给出改法，不会偷偷改掉你的选择。桌面图标的端口、访问地址都按最终端口生成。

> 工作区就是网关进程的 cwd，也是 Agent 默认能读写的目录。不要设成 `/`——首屏索引会递归扫整盘（媒体库、云盘 FUSE 挂载），把网关卡死。安装器会直接拒绝 `/`。

## 访问与登录

**默认：桌面点开免密，浏览器访问要密码**（`AUTH_MODE=password`）。

- **从飞牛桌面点 WorkBuddy 图标**：图标 URL 自动带上访问密码，网关据此写入登录 Cookie，**免密直接进入**。
- **在浏览器手动输入 `http://<NAS地址>:8090`**：会被网关要求登录，需在页面上输入访问密码。密码就是桌面图标免密用的那一个。

查看 / 切换认证模式（改完需重启应用）：

```bash
sudo cat /vol1/1000/app_workbuddy/ACCESS_PASS                     # 查看浏览器登录密码
sudo sh -c 'echo none > /vol1/1000/app_workbuddy/AUTH_MODE'       # 改成完全免密（局域网随便开）
sudo sh -c 'echo password > /vol1/1000/app_workbuddy/AUTH_MODE'   # 恢复默认（桌面免密/浏览器要密码）
sudo pkill -f 'app_workbuddy.*codebuddy'
sudo sh -c 'cd /vol1/1000/app_workbuddy && setsid ./start.sh > run.log 2>&1 < /dev/null &'
```

> 说明：`AUTH_MODE` 文件已存在时不会被安装器覆盖——升级不会重置你选过的模式，只有全新安装才写入默认值 `password`。
>
> **安全提醒**：切成 `none` 后，局域网 / Tailnet 内任何设备都能直接使用你的 WorkBuddy（含读写文件、消耗 AI 额度）。默认保持 `password` 可防止"浏览器随手输地址就用"。

**登录与历史**：打开后点击登录，用手机 App 扫码绑定 CodeBuddy 账号即可。绑定后对话历史随账号持久化，**跨窗口 / 设备不丢失**。该登录不依赖公网回跳，NAS 能出网即可完成。

## 工作目录（workspace）

网关把**进程的工作目录**当作 workspace：网页打开时会据 workspace 建文件监听、跑 git status 与 file-changes checkpoint 扫描。若这个目录是 `/` 或包含超大目录（fnOS 的 `/fs/<uid>` 媒体库、云盘 FUSE 挂载等），扫描会同步阻塞事件循环 —— 端口仍在 LISTEN、TCP 能连上，但**页面永久无响应**。

安装器生成的 `start.sh` 因此把 cwd 固定到 `$APP_DATA/home/workspace`（小而干净）。需要让 Agent 直接读写某个项目目录时，按优先级从高到低：

```bash
# 1) 环境变量（临时）
WORKBUDDY_WORKSPACE=/vol1/1000/myproject ./start.sh

# 2) 实例配置（推荐；也可在「安装前指定」里预先设好，升级/重装不覆盖）
echo WORKSPACE=/vol1/1000/myproject >> /vol1/1000/app_workbuddy/instance.conf

# 3) 旧版兼容：单行路径文件
echo /vol1/1000/myproject > /vol1/1000/app_workbuddy/WORKSPACE_DIR
```

改完重启应用生效。`/` 会被拒绝并回退到默认目录。

## 卸载

在应用中心直接卸载即可 —— 默认保留程序数据（`/vol1/1000/app_workbuddy`），便于重新启用。彻底清理（不可逆）：

```bash
sudo pkill -f 'app_workbuddy.*codebuddy'
sudo rm -rf /vol1/1000/app_workbuddy
```

## 故障排查

**桌面点击无反应 / 一直转圈**

```bash
ss -lntp | grep 8090                              # 端口是否在监听
sudo tail -40 /var/log/apps/fnwb.workbuddy.log     # 应用日志
sudo tail -40 /vol1/1000/app_workbuddy/run.log     # 服务运行日志
```

**打开报 `{"error":"Host not allowed"}`**：官方 5.11.8+ 网关的 DNS rebinding 保护，只放行 IP / `localhost` 访问；用域名或主机名打开飞牛桌面时会命中。1.2.9 起安装器已在 `start.sh` 里设 `CODEBUDDY_DISABLE_HOST_VALIDATION=1`，重新安装或重启应用即可恢复。手工排查：`grep CODEBUDDY_DISABLE_HOST_VALIDATION /vol1/1000/app_workbuddy/start.sh`。

**“8090 端口被占用”**：停掉占用进程，或在 `instance.conf` 里改 `PORT`（安装器会自动避开被占用的端口）。

**“系统缺少 ar”**：安装器有两条解包路径 —— 有 `ar` 时只取官方包前缀约 96MB；没有 `ar`（fnOS 精简系统默认不装 `binutils`）时自动改用 `dpkg-deb` 解完整包（多下约 330MB）。两条路径最终校验一致（895 个文件 + `index.html`）。若两条都不可用才会退化为占位页，此时 `apt-get install -y binutils` 后重装一次即可。

**下载失败**：先在电脑下载官方 deb 拷到 NAS，再设 `DEB_FILE=/tmp/wb.deb` 后于应用中心重新安装（绕过官方接口查询）。

**重启后服务没了**：fnOS 上服务靠 `setsid` 拉起而非 systemd unit，重启后重新执行上面的启动命令即可。

## 已知限制：无头网关不提供 WBIPC 宿主通道

安装器在 NAS 上跑的是官方 **headless bundle**（`codebuddy --serve`，8090 端口），定位是「远程 CLI 网关 + 本地文件能力」，**不包含 WorkBuddy 的 Electron 主进程**。

桌面客户端会在 Electron 主进程里启动一个 **WBIPC** 宿主服务（`wbipc/broker-server.ts`、`wbipc/wbipc-service.ts` 等），并把连接信息写入 `~/.workbuddy/wbipc/endpoint.json`；一部分技能通过 `workbuddy_ipc` 模块读这个文件，向宿主请求**带账号态**的能力（签到、积分、OAuth 等）。无头网关里没有这套实现，也不会生成 endpoint.json。因此：

- 依赖宿主通道的技能（`buddy-quests-helper` 等 Buddy 加油站 / 积分运营类）在 NAS 部署上**无法运行**，典型报错是 `E_NOT_WORKBUDDY: not running inside WorkBuddy`；
- 手动设置 `CODEBUDDY_BUILTIN_SKILLS_DIR`、`HOME` 只能让模块加载成功，补不出宿主进程；伪造 endpoint.json 也不可行（没有 broker 可连，且涉及账号凭据）。

这类操作请改用**桌面客户端 / 网页版 / 手机 App**。本项目不提供绕过方案；若官方日后在 headless 网关中开放 WBIPC 宿主或提供可选开关，安装器会跟进适配。

> 1.2.7 的「WorkBuddy 桌面」入口确实会启动 Electron 桌面端，但它与 8090 网关是两套独立进程、各自不同的 HOME，技能默认仍跑在网关侧。为了让签到类技能常驻桌面端并不划算。

## 已知限制：手机 App 无法「连接电脑」到 NAS

手机 App 的「🖥 连接电脑 / 多端协同 / 远程控制」是**桌面客户端**的能力，不是网关的能力：

- 官方要求桌面端为 **macOS ≥5.9.3 或 Windows ≥5.11.0**、手机 App ≥v2.7.0、两端登录同一账号；桌面端要在「设置 → 设备连接」里打开「允许移动设备远程连接」，远程遥控还得额外装组件并授予系统权限。
- 5.11.8 的 `app.asar` 里 `system-platform` 只识别 `darwin` / `win32`（Linux 落到 `other`），设备连接面板的远程遥控分支硬条件是 `darwin || win32`；`preload` 的相关能力也只在 macOS / Windows 暴露。功能还受云端 `RemoteDesktop` 产品开关控制。
- NAS 上跑的 `codebuddy --serve`（8090）是 headless CLI 网关，`cli/dist` 里没有任何设备连接 / 中继实现，也不会启动 WBIPC 宿主。

所以**手机 App 目前连不上 NAS 上的 WorkBuddy**，也不能远程操控它的任务或本地文件；即便把 Electron 桌面端跑起来，Linux 平台同样拿不到这套功能。可用的替代是**手机浏览器打开 `http://<NAS>:8090`**（网页版网关，登录后可读写 NAS 本地文件），或手机 App 的「☁️ 云端工作」（跑云端沙箱，碰不到 NAS 文件）。若腾讯后续对 Linux 桌面端开放设备连接，安装器会跟进。

## 架构与体积

| | x86_64 | aarch64 |
| --- | --- | --- |
| 安装包 | `fnwb.workbuddy_1.2.6_x86.fpk` | `fnwb.workbuddy_1.2.6_arm.fpk` |
| NAS 机型 | 多数 Intel / AMD 飞牛 | 飞牛 OEC 等 ARM 机型 |
| 解包后占用 | 约 950 MB | 约 2.7 GB |

用 `uname -m` 查看架构：`x86_64` 选 x86，`aarch64` 选 arm。安装期磁盘需求约 2.6 GB（含 deb），装完自动删除 deb，稳定占用位于存储池。

### 机型自适应

- **小 `/tmp` 的 ARM 机型**：OEC 的 `/tmp` 是 977 MB tmpfs，装不下 400 MB deb，安装器把下载暂存到存储池，空间检查跟随实际安装卷。
- **小内存机型**：V8 堆上限按总内存分档（2GB→768MB，<12GB→1024MB，更大→1536MB），2GB 的 OEC 实测 RSS 约 270MB，不触发 OOM。

## 路径布局

| | 位置 | 说明 |
| --- | --- | --- |
| 应用注册 | `/usr/local/apps/@appcenter/fnwb.workbuddy/` | 系统分区 |
| 程序本体 | `/vol1/1000/app_workbuddy/` | 存储池，避免撑爆系统分区 |

`dpkg -x` 解包不注册进 dpkg 数据库，不会与官方 deb 互相破坏。若你已有手工安装的 WorkBuddy（在 `/vol1/1000/workbuddy`），本安装器不会动它，两者共存。

## 从源码构建

```bash
git clone https://github.com/mclhm8182/workbuddy-fnOS-installer
cd workbuddy-fnOS-installer
./build.sh
```

产物在 `dist/`：`fnwb.workbuddy_1.2.6_x86.fpk`、`fnwb.workbuddy_1.2.6_arm.fpk`、`SHA256SUMS`。`build.sh` 自动从 fnOS 官方 CDN 获取 fnpack 1.2.3。

## 合规与许可

- 本仓库不包含 WorkBuddy 任何二进制 / 源码 / 商标图形；安装时仅获取官方 deb，不修改不重新打包。
- 图标为自绘中性图形，未使用官方 logo。
- 脚本以 [MIT License](LICENSE) 发布。使用 WorkBuddy 需自行注册账号并遵守其服务条款。

## 致谢

fpk 打包模式参考社区项目 [DockFN](https://github.com/lviaa/dockfn)。
