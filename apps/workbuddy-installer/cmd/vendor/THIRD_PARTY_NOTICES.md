# 第三方组件声明

本项目（workbuddy-fnOS-installer）自身脚本以 MIT License 发布。
安装包内含以下第三方开源组件，均在 `cmd/vendor/` 下原样分发，
各自的许可证文件一并保留在对应目录中。

---

## noVNC 1.4.0

- 用途：浏览器端的 VNC 客户端（把 NAS 上的虚拟桌面渲染到浏览器）
- 上游：https://github.com/novnc/noVNC
- 许可证：MPL 2.0（The noVNC core library files are licensed under the MPL 2.0）
- 许可证全文：`cmd/vendor/noVNC/LICENSE.txt`
- 版权声明：`cmd/vendor/noVNC/AUTHORS`
- 说明：仅保留运行必需的 app / core / vendor 与入口页面，
  去除了 docs / tests / po / snap 等非运行时内容。
  安装器会在 `vnc.html` 的 `<head>` 中注入一小段脚本（标记
  `WB_NO_VNC_URL_PARAM_PATCH`），用于让 URL 参数优先于 localStorage 缓存，
  修复「autoconnect 参数被缓存挡掉、页面停在连接按钮」的问题。
  该修改 MPL 2.0 要求保留被修改文件的许可证声明 —— 原 LICENSE.txt 已随包分发。

## websockify 0.12.0

- 用途：把 VNC 的 TCP 流量桥接为 WebSocket，供 noVNC 在浏览器中连接
- 上游：https://github.com/novnc/websockify
- 许可证：GNU Lesser General Public License v3.0（LGPL-3.0）
- 许可证全文：`cmd/vendor/websockify/COPYING`
- 说明：仅保留 `websockify/` 包目录与许可证、说明文件。
  以独立模块方式调用（`python3 -m websockify`），未修改其源码。

## CDP 网页桥（本项目自研，非第三方组件）

- 文件：`cmd/vendor/cdp/cdp-bridge.js`（Node 服务）、
  `cmd/vendor/cdp/wb-workbench.html`（原生 DOM 工作台）、
  `cmd/vendor/cdp/cdp-view.html`（投屏兼容页）
- 许可证：MIT（与本项目脚本相同）
- 依赖：仅 Node.js 内置模块（http / crypto / fs / path），
  以及 Node >= 22 自带的全局 `fetch` 与 `WebSocket`；**不含任何 npm 包**，
  运行时使用 WorkBuddy 官方包自带的 `resources/runtime/node/bin/node`。
- 用途：连接 Electron 的 Chrome DevTools Protocol。
  工作台把渲染进程里的对话/任务/状态通过 `Runtime` binding 结构化回传，
  浏览器用真正的 DOM 渲染；投屏页用 `Page.startScreencast` 取渲染帧。
  输入用 `Input.dispatchMouseEvent` / `dispatchKeyEvent` / `insertText` 回传。
  放在 `vendor/` 下只是沿用「随 fpk 分发的运行时资产」这一目录约定，
  它并不是第三方代码。

---

## 关于 WorkBuddy

本项目**不包含 WorkBuddy 的任何二进制、源码或商标图形**。
安装时仅从腾讯官方公开渠道获取官方 .deb 并原样解包，不修改、不重新打包。
WorkBuddy 需用户自行注册账号并遵守其服务条款。

`cmd/vendor/` 下的 noVNC 与 websockify 是第三方组件，CDP 网页桥为本项目自研；
它们仅用于在无显示器的 NAS 上把官方桌面客户端的画面转发到浏览器。
