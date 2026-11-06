#!/usr/bin/env node
/*
 * cdp-bridge.js — WorkBuddy 桌面端的网页桥
 * SPDX-License-Identifier: MIT
 *
 * 两种前端，共用同一个 CDP 连接：
 *
 *  1) /app  原生 DOM 工作台（默认入口，推荐）
 *     不投像素，只投数据。往 Electron renderer 注入一段观察脚本，
 *     把对话消息、任务列表、运行状态通过 Runtime binding 推回桥，
 *     浏览器端用真正的 DOM 渲染 —— 输入法、复制粘贴、选词、滚动
 *     全是浏览器原生的，没有一帧图片要来回传。
 *     发消息走 Input.insertText + 点击官方的 button.cr-send-button，
 *     执行仍发生在 NAS 桌面端（本地文件、专家、项目、账号积分都在）。
 *
 *  2) /  CDP 投屏（兼容模式）
 *     Page.startScreencast 抓 JPEG 帧给 canvas，输入用 Input.dispatch* 回传。
 *     用于查看积分面板、设置窗口等暂时无法数据化的原生界面。
 *
 * 链路：
 *   浏览器 <--WebSocket :6081/ws--> 本桥 <--WebSocket :9222--> Electron renderer
 *
 * 依赖：只用 Node 内置模块（http / crypto / fs）。Node >= 22 提供全局 fetch 与 WebSocket，
 *       WorkBuddy 自带 resources/runtime/node/bin/node 即 v22，无需 npm 安装任何包。
 *
 * 环境变量（由 gui.sh 传入）：
 *   CDP_PORT         Electron 调试端口，默认 9222（只监听 127.0.0.1）
 *   CDP_PORT_FILE    gui.sh 写入的「实际调试端口」文件；桌面重启换端口时桥会自动跟随
 *   CDP_HTTP_PORT    网页服务端口，默认 6081
 *   CDP_BIND_HOST    监听地址，默认 0.0.0.0
 *   CDP_VIEW         投屏页 HTML，默认同目录 cdp-view.html
 *   CDP_WORKBENCH    工作台 HTML，默认同目录 wb-workbench.html
 *   CDP_QUALITY / CDP_MAX_WIDTH / CDP_MAX_HEIGHT / CDP_MAX_FPS   投屏画质参数
 *   CDP_IDLE_MS / CDP_IDLE_THROTTLE   无人访问时的降耗参数（见下文「空闲降耗」）
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const CDP_PORT = Number(process.env.CDP_PORT || 9222);
// gui.sh 每次启动桌面端会挑一个真正空闲的调试端口并写进这个文件。
// 桌面重启后端口可能变化，桥每次重连都重读，无需重启桥进程。
const CDP_PORT_FILE = process.env.CDP_PORT_FILE || '';
const HTTP_PORT = Number(process.env.CDP_HTTP_PORT || 6081);
const BIND_HOST = process.env.CDP_BIND_HOST || '0.0.0.0';
const VIEW_FILE = process.env.CDP_VIEW || path.join(__dirname, 'cdp-view.html');
const WORKBENCH_FILE = process.env.CDP_WORKBENCH || path.join(__dirname, 'wb-workbench.html');
const QUALITY = Number(process.env.CDP_QUALITY || 70);
const MAX_W = Number(process.env.CDP_MAX_WIDTH || 1600);
const MAX_H = Number(process.env.CDP_MAX_HEIGHT || 1000);
const MAX_FPS = Number(process.env.CDP_MAX_FPS || 20);
// 无人访问时把渲染器降下来。NAS 上 Electron 的 GPU 进程起不来，全靠 CPU 软渲染，
// 官方界面里的 CSS 动画 + 观察脚本的重排会让 4 核小机器长时间空烧一整核。
//   CDP_IDLE_MS        无客户端多久后进入低功耗（默认 3 分钟）
//   CDP_IDLE_THROTTLE  低功耗时的 JS 降频倍率，默认 1 = 不降频。
//                      设 >1 会更凉，但关掉网页后正在跑的后台任务也会变慢，
//                      所以默认关闭，需要极致降温再显式打开。
const IDLE_MS = Math.max(30000, Number(process.env.CDP_IDLE_MS || 180000));
const IDLE_RATE = Math.max(1, Number(process.env.CDP_IDLE_THROTTLE || 1));
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const clients = new Set();
let cdpWs = null;
let cdpReady = false;
let cdpTarget = '';
let reconnectTimer = null;
let screencastOn = false;
let idleTimer = null;
let meta = { w: 0, h: 0 };
let lastBroadcast = 0;
let seq = 0;
const pending = new Map();
const stats = { frames: 0, sent: 0, bytes: 0, started: Date.now() };
// 原生工作台的状态缓存：只在上一次签名变化时才广播，避免 3 秒兜底轮询刷屏
let lastWbSig = '';
let lastWbState = null;
let wbInjected = false;
// 低功耗状态：无客户端时关掉动画、停掉 DOM 观察器、给 renderer 的 JS 降频
let rendererIdle = false;
let noClientSince = Date.now();

function log(...args) {
  console.log(new Date().toISOString().slice(11, 19), ...args);
}
function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}
function statusPayload() {
  return { t: 'status', cdp: cdpReady, target: cdpTarget,
           w: meta.w, h: meta.h, clients: clients.size };
}

/* ------------------------------------------------------------ WebSocket 服务端
 * Node 22 只有全局 WebSocket **客户端**（用来连 CDP），没有服务端实现。
 * 这里手写最小服务端帧协议：升级握手 + 收发帧（客户端帧必带 mask）。
 * 不引入 ws 这个 npm 包，fpk 里就不用多带 node_modules。
 */
function sendWs(c, opcode, payload) {
  const s = c.socket;
  if (!s || s.destroyed || !s.writable) return;
  // 视频帧对慢客户端直接丢弃，不能让写缓冲无限堆积拖垮 NAS 内存
  if (opcode === 0x2 && s.writableLength > 1536 * 1024) return;
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode; header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode; header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode; header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  try { s.write(Buffer.concat([header, payload])); } catch (e) { /* 断开中 */ }
}

function broadcastText(obj) {
  const buf = Buffer.from(JSON.stringify(obj));
  for (const c of clients) sendWs(c, 0x1, buf);
}

// 只有投屏页需要 JPEG 帧；工作台走 JSON 数据，不该被画面流拖累。
// 客户端用 /ws?mode=app 声明自己，未声明的按投屏页处理（兼容旧页面）。
function castCount() {
  let n = 0;
  for (const c of clients) if (c.mode !== 'app') n++;
  return n;
}

function feed(c, chunk) {
  c.buf = Buffer.concat([c.buf, chunk]);
  if (c.buf.length > 4 * 1024 * 1024) { c.socket.destroy(); return; }
  let off = 0;
  for (;;) {
    const b = c.buf;
    if (off + 2 > b.length) break;
    const b0 = b[off], b1 = b[off + 1];
    const fin = !!(b0 & 0x80);
    const opcode = b0 & 0x0f;
    const masked = !!(b1 & 0x80);
    let len = b1 & 0x7f, hlen = 2;
    if (len === 126) {
      if (off + 4 > b.length) break;
      len = b.readUInt16BE(off + 2); hlen = 4;
    } else if (len === 127) {
      if (off + 10 > b.length) break;
      len = Number(b.readBigUInt64BE(off + 2)); hlen = 10;
    }
    const mlen = masked ? 4 : 0;
    const total = hlen + mlen + len;
    if (off + total > b.length) break;
    let payload = b.subarray(off + hlen + mlen, off + total);
    if (masked) {
      const mask = b.subarray(off + hlen, off + hlen + 4);
      payload = Buffer.from(payload);
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    }
    off += total;
    handleFrame(c, fin, opcode, payload);
  }
  c.buf = c.buf.subarray(off);
}

function handleFrame(c, fin, opcode, payload) {
  switch (opcode) {
    case 0x0: // continuation
      c.frag.push(payload);
      if (fin) {
        const all = Buffer.concat(c.frag);
        c.frag = [];
        handleMessage(c, c.fragOp, all);
      }
      break;
    case 0x1:
    case 0x2:
      if (!fin) { c.fragOp = opcode; c.frag = [payload]; }
      else handleMessage(c, opcode, payload);
      break;
    case 0x8:
      sendWs(c, 0x8, Buffer.alloc(0));
      c.socket.end();
      break;
    case 0x9:
      sendWs(c, 0xA, payload); // pong
      break;
    case 0xA:
      c.alive = Date.now();
      break;
    default:
      break;
  }
}

function handleMessage(c, opcode, payload) {
  if (opcode !== 0x1) return;
  let m;
  try { m = JSON.parse(payload.toString('utf8')); } catch (e) { return; }
  c.alive = Date.now();
  markActivity();
  // 工作台刚连上时先要一份当前状态（哪怕 CDP 还没就绪，也把缓存回给它）
  if (m.t === 'wbsync') {
    const snap = lastWbState || { t: 'wbstate', msgs: [], tasks: [], status: '', ready: false };
    sendWs(c, 0x1, Buffer.from(JSON.stringify(snap)));
    return;
  }
  if (!cdpReady) return;   // 桌面端还没起来，输入丢弃即可
  if (m.t === 'wbsend' || m.t === 'wbtask' || m.t === 'wbnew' || m.t === 'wbmenu') {
    handleWbCommand(m);
    return;
  }
  forwardInput(m);
}

/* ------------------------------------------------------------ 输入转发
 * 只接受结构化的四类事件，由桥自己拼 CDP 命令。
 * 绝不把浏览器发来的内容当成任意 CDP 方法执行 —— 调试端口权限很大，
 * 暴露出去等于把 NAS 上的桌面会话交出去。
 */
function forwardInput(m) {
  let method = null, params = null;
  switch (m.t) {
    case 'mouse': {
      const allowed = ['mousePressed', 'mouseReleased', 'mouseMoved', 'mouseWheel'];
      if (!allowed.includes(m.type)) return;
      method = 'Input.dispatchMouseEvent';
      params = {
        type: m.type,
        x: Math.max(0, Math.min(10000, num(m.x))),
        y: Math.max(0, Math.min(10000, num(m.y))),
        button: m.button || 'none',
        buttons: num(m.buttons) || 0,
        clickCount: num(m.clickCount) || 0,
        modifiers: num(m.modifiers) || 0
      };
      if (m.type === 'mouseWheel') {
        params.deltaX = num(m.deltaX);
        params.deltaY = num(m.deltaY);
      }
      break;
    }
    case 'key': {
      const allowed = ['keyDown', 'keyUp', 'rawKeyDown', 'char'];
      if (!allowed.includes(m.type)) return;
      method = 'Input.dispatchKeyEvent';
      params = {
        type: m.type,
        key: String(m.key || ''),
        code: String(m.code || ''),
        windowsVirtualKeyCode: num(m.windowsVirtualKeyCode) || 0,
        nativeVirtualKeyCode: num(m.nativeVirtualKeyCode) || 0,
        modifiers: num(m.modifiers) || 0
      };
      if (typeof m.text === 'string' && m.text) params.text = m.text;
      break;
    }
    case 'text':
      if (typeof m.text !== 'string' || !m.text) return;
      // 输入法（中文等）走 insertText，不受键盘布局影响
      method = 'Input.insertText';
      params = { text: m.text.slice(0, 4096) };
      break;
    case 'ping':
    default:
      return;
  }
  cdpSend(method, params);
}

/* ------------------------------------------------------------ 原生工作台数据通道
 *
 * 关键区别：这里不抓画面，只把 renderer 里的**数据**搬出来。
 * 注入的观察脚本用 Runtime.addBinding 建了一条「页面 -> 桥」的回传通道，
 * MutationObserver 负责在对话/任务/状态变化时推送结构化 JSON。
 * 浏览器端因此可以用真正的 DOM 渲染：IME、复制粘贴、选词、滚动全部原生。
 *
 * 只依赖 cr-* 这一层组件库 class（不带构建 hash），比内部 SDK 稳定；
 * 发送消息则走官方的 button.cr-send-button，保证 React 状态机完整走一遍。
 */
const WB_INJECT = `
(function(){
  if (window.__wbBridgeInstalled) {
    if (window.__wbBridgeCollect) window.__wbBridgeCollect();
    return;
  }
  window.__wbBridgeInstalled = true;
  function clean(s){
    return String(s || '').replace(/[\\u200b\\ufeff]/g, '').replace(/\\r/g, '').trim();
  }
  function post(o){
    try { window.__wbBridgePost(JSON.stringify(o)); } catch (e) {}
  }
  // 没有网页客户端时桥会把观察器关掉。NAS 的 Electron 走软件渲染，
  // 一次 innerText 全量扫描就要强制重排并重新光栅化整屏，空转时不能一直扫。
  var active = true;
  function collect(){
    if (!active) return;
    var root = document.querySelector('.cr-message-list__content');
    var msgs = [];
    if (root) {
      var nodes = root.querySelectorAll('.cr-self-message, .cr-agent__content');
      for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i];
        var t = clean(n.innerText || n.textContent || '');
        if (!t) continue;
        msgs.push({
          role: n.classList.contains('cr-self-message') ? 'user' : 'assistant',
          text: t.slice(0, 12000)
        });
      }
    }
    var tasks = [];
    var seen = {};
    var cards = document.querySelectorAll('._card_1ufy3_1, .conversation-item');
    for (var j = 0; j < cards.length && j < 40; j++) {
      var ct = clean(cards[j].innerText || '').replace(/\\s+/g, ' ');
      // 两个兜底选择器可能命中同一张卡片的内外层，按文案去重；
      // i 仍保留原始 DOM 下标，点开任务时用得上
      if (ct && !seen[ct]) { seen[ct] = 1; tasks.push({ i: j, text: ct.slice(0, 120) }); }
    }
    var status = '';
    var st = document.querySelector('.cr-agent__completion-status');
    if (st) status = clean(st.innerText || '');
    var title = '';
    var th = document.querySelector('.cr-conversation-header__title, .conversation-title');
    if (th) title = clean(th.innerText || '');
    var sendBtn = document.querySelector('button.cr-send-button');
    post({
      t: 'wbstate', ready: true, msgs: msgs, tasks: tasks, status: status, title: title,
      welcome: !root, editor: !!document.querySelector('[contenteditable="true"]'),
      sendEnabled: !!sendBtn && !sendBtn.disabled &&
        sendBtn.getAttribute('aria-disabled') !== 'true', ts: Date.now()
    });
  }
  var timer = null;
  var mo = new MutationObserver(function(){
    if (!active) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(collect, 400);
  });
  mo.observe(document.body, { childList: true, subtree: true, characterData: true });
  window.__wbBridgeCollect = collect;
  window.__wbBridgeSetActive = function(on){
    active = !!on;
    if (timer) { clearTimeout(timer); timer = null; }
    // 重新有人看的时候立刻补一份完整状态，不靠轮询慢慢恢复
    if (active) collect();
  };
  collect();
  // 兜底轮询只在有人看的时候跑，虚拟列表/状态文字变化不一定触发 MutationObserver
  setInterval(function(){ if (active) collect(); }, 5000);
})();
`;

// 官方发送按钮把处理函数挂在 React fiber 的 props.onClick 上；
// 实测 b.click()、真实鼠标点击、Enter、Ctrl+Enter 都不会触发发送，
// 只有直接调用 fiber onClick 才会走完整的 React 状态机并新建任务。
// 这是工作台能发消息的关键一步。
const WB_CLICK_SEND = [
  '(function(){',
  "  var b=document.querySelector('button.cr-send-button');",
  "  if(!b)return 'missing';",
  "  if(b.disabled || b.getAttribute('aria-disabled')==='true')return 'disabled';",
  "  var pk=Object.keys(b).filter(function(k){return k.indexOf('__reactProps')===0})[0];",
  "  if(!pk || typeof b[pk].onClick!=='function')return 'no-handler';",
  '  try{',
  "    b[pk].onClick({type:'click',button:0,currentTarget:b,target:b,",
  '      preventDefault:function(){},stopPropagation:function(){},',
  "      nativeEvent:new MouseEvent('click',{bubbles:true})});",
  "    return 'sent';",
  "  }catch(e){return 'error'}",
  '})()'
].join('\n');

async function injectWorkbench() {
  if (wbInjected || !cdpReady) return;
  await cdpSend('Runtime.enable', {});
  await cdpSend('Runtime.addBinding', { name: '__wbBridgePost' });
  const r = await cdpSend('Runtime.evaluate',
    { expression: WB_INJECT, returnByValue: false }, true);
  if (r && r.exceptionDetails) {
    log('工作台脚本注入异常:', r.exceptionDetails.text || '');
    return;
  }
  wbInjected = true;
  log('原生工作台观察脚本已注入');
}

function onWbBinding(payload) {
  let s;
  try { s = JSON.parse(payload); } catch (e) { return; }
  if (!s || s.t !== 'wbstate') return;
  const sig = JSON.stringify([s.msgs, s.tasks, s.status, s.title,
                              s.welcome, s.editor, s.sendEnabled]);
  if (sig === lastWbSig) return;   // 3 秒兜底轮询不该刷屏
  lastWbSig = sig;
  lastWbState = s;
  broadcastText(s);
}

async function wbEval(expression) {
  const r = await cdpSend('Runtime.evaluate',
    { expression, returnByValue: true }, true);
  return r && r.result && r.result.value;
}

/* ------------------------------------------------------------ 空闲降耗
 * 桌面端在 Xtigervnc 里没有 GPU（日志里是 Exiting GPU process due to errors
 * during initialization），所有合成都压在 CPU 上。没有人打开网页时，让
 * renderer 继续以满帧跑官方界面的动画没有意义，实测能空烧一整核 7 小时。
 *
 * 低功耗做三件事，全部可逆、不改动官方代码：
 *   1) 注入一段 CSS 关掉 animation/transition，止住持续重绘
 *   2) 关掉工作台的 MutationObserver 与兜底轮询，止住强制重排
 *   3) 可选：Emulation.setCPUThrottlingRate 给 JS 降频（默认不启用）
 * 任一客户端接入就立刻全部恢复，并补一份完整状态。
 */
const IDLE_CSS_ON =
  "(function(){var s=document.getElementById('__wbIdleStyle');" +
  "if(!s){s=document.createElement('style');s.id='__wbIdleStyle';" +
  "s.textContent='*,*::before,*::after{animation:none!important;transition:none!important}';" +
  "(document.head||document.documentElement).appendChild(s)}return 1})()";
const IDLE_CSS_OFF =
  "(function(){var s=document.getElementById('__wbIdleStyle');if(s)s.remove();return 1})()";

async function setRendererIdle(on) {
  if (!cdpReady || rendererIdle === on) return;
  rendererIdle = on;
  // rate=1 时连这条命令都不发：Chromium 会专门起一个 CPUThrottling 线程，
  // 空载时反而是额外的常驻开销。
  if (IDLE_RATE > 1) {
    cdpSend('Emulation.setCPUThrottlingRate', { rate: on ? IDLE_RATE : 1 });
  }
  cdpSend('Runtime.evaluate',
    { expression: on ? IDLE_CSS_ON : IDLE_CSS_OFF, returnByValue: true });
  cdpSend('Runtime.evaluate', {
    expression: 'window.__wbBridgeSetActive&&window.__wbBridgeSetActive(' +
                (on ? 'false' : 'true') + ')',
    returnByValue: true
  });
  if (on) {
    log(`无客户端 ${Math.round(IDLE_MS / 60000)} 分钟，渲染器进入低功耗`);
  } else {
    log('渲染器恢复全速');
  }
}

function markActivity() {
  noClientSince = Date.now();
  if (rendererIdle) setRendererIdle(false).catch(() => {});
}

async function wbSend(text) {
  if (typeof text !== 'string' || !text.trim()) return;
  const safe = text.slice(0, 8000);
  // 先点一下真实输入框（Slate 编辑器需要焦点），再 insertText。
  // 已实测这条链路能把中文写进 WB 的输入框并正确删除。
  const pos = await wbEval(
    "(function(){var e=document.querySelector('[contenteditable=\"true\"]');" +
    "if(!e)return null;var r=e.getBoundingClientRect();" +
    "return JSON.stringify({x:Math.round(r.x+r.width/2),y:Math.round(r.y+Math.min(r.height/2,20))})})()");
  if (!pos) { log('工作台发送失败：当前页面没有输入框'); return; }
  try {
    const p = JSON.parse(pos);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdpSend('Input.dispatchMouseEvent', {
        type, x: p.x, y: p.y, button: 'left',
        buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1
      });
    }
  } catch (e) { /* 坐标解析失败仍继续尝试 insertText */ }
  await cdpSend('Input.insertText', { text: safe });

  // React 把输入框内容同步到状态、解除 aria-disabled 需要一点时间，
  // 轮询到按钮就绪再调用 fiber 上的 onClick（见 WB_CLICK_SEND 注释）
  for (let i = 0; i < 10; i++) {
    await new Promise(r => setTimeout(r, 120));
    const v = await wbEval(WB_CLICK_SEND);
    if (v === 'sent') {
      log('工作台已发送消息', safe.length, '字');
      setTimeout(() => wbEval(
        '(function(){window.__wbBridgeCollect&&window.__wbBridgeCollect();return 1})()'), 600);
      return;
    }
    if (v === 'missing' || v === 'no-handler' || v === 'error') break;
  }
  log('工作台发送失败：发送按钮未就绪或结构已变化');
}

async function handleWbCommand(m) {
  switch (m.t) {
    case 'wbsend':
      await wbSend(m.text);
      break;
    case 'wbtask': {
      const i = Math.max(0, Math.min(39, parseInt(m.index, 10) || 0));
      await wbEval("(function(){var a=document.querySelectorAll('._card_1ufy3_1, .conversation-item');" +
        'var e=a[' + i + '];if(!e)return 0;e.click();return 1})()');
      break;
    }
    case 'wbnew':
      await wbEval("(function(){var b=[].slice.call(document.querySelectorAll('button'))" +
        ".filter(function(x){return (x.innerText||'').trim()==='新建任务'})[0];" +
        "if(!b)return 'none';b.click();return 'ok'})()");
      break;
    case 'wbmenu':
      await wbEval("(function(){var b=document.querySelector('.user-menu-trigger');" +
        "if(!b)return 'none';b.click();return 'ok'})()");
      break;
    default:
      break;
  }
}

/* ------------------------------------------------------------ CDP 侧 */
function cdpSend(method, params, wantResult) {
  if (!cdpReady || !cdpWs) return Promise.resolve(null);
  return new Promise(resolve => {
    const id = ++seq;
    if (wantResult) pending.set(id, resolve);
    else resolve(null);
    try {
      cdpWs.send(JSON.stringify({ id, method, params }));
    } catch (e) {
      if (wantResult) { pending.delete(id); resolve(null); }
    }
    if (wantResult) {
      setTimeout(() => {
        if (pending.has(id)) { pending.delete(id); resolve(null); }
      }, 3000);
    }
  });
}

function currentCdpPort() {
  if (CDP_PORT_FILE) {
    try {
      const v = Number(fs.readFileSync(CDP_PORT_FILE, 'utf8').trim());
      if (Number.isInteger(v) && v > 0 && v < 65536) return v;
    } catch (e) { /* 桌面端还没写文件，用默认端口 */ }
  }
  return CDP_PORT;
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connectCdp(); }, 1500);
}

async function connectCdp() {
  if (cdpWs) return;
  const port = currentCdpPort();
  let list;
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 3000);
    const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: ctl.signal });
    clearTimeout(timer);
    list = await r.json();
  } catch (e) {
    scheduleReconnect();
    return;
  }
  // 桌面端通常只有一个 page；若未来多窗口，优先认主界面 renderer/index.html
  const pages = (list || []).filter(x =>
    x.type === 'page' && !String(x.url || '').startsWith('devtools://'));
  const target = pages.find(x => /renderer\/index\.html/.test(x.url || '')) || pages[0];
  if (!target || !target.webSocketDebuggerUrl) { scheduleReconnect(); return; }

  cdpTarget = target.title || '';
  let ws;
  try { ws = new WebSocket(target.webSocketDebuggerUrl); }
  catch (e) { scheduleReconnect(); return; }
  cdpWs = ws;

  ws.onopen = () => {
    cdpReady = true;
    rendererIdle = false;   // 新连接是全速的，空闲计时器会按需重新降下来
    noClientSince = Date.now();
    log('CDP 已连接:', cdpTarget, '|', String(target.url).slice(0, 80));
    broadcastText(statusPayload());
    cdpSend('Page.enable', {});
    injectWorkbench().catch(e => log('工作台注入失败:', e.message));
    if (castCount()) startScreencast();
  };
  ws.onmessage = ev => {
    let m;
    try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m.result || m.error);
      pending.delete(m.id);
    }
    if (m.method === 'Page.screencastFrame') onFrame(m.params);
    if (m.method === 'Runtime.bindingCalled' && m.params &&
        m.params.name === '__wbBridgePost') onWbBinding(m.params.payload);
  };
  const gone = () => {
    if (cdpWs !== ws) return;
    cdpReady = false; screencastOn = false; cdpWs = null;
    rendererIdle = false;
    wbInjected = false; lastWbSig = ''; lastWbState = null;
    broadcastText({ t: 'wbstate', ready: false, msgs: [], tasks: [], status: '' });
    log('CDP 断开，准备重连');
    broadcastText(statusPayload());
    scheduleReconnect();
  };
  ws.onclose = gone;
  ws.onerror = () => { try { ws.close(); } catch (e) { /* noop */ } gone(); };
}

function onFrame(p) {
  stats.frames++;
  // 每一帧都必须 ack，否则 CDP 不会再推下一帧（这是最容易踩的坑）
  cdpSend('Page.screencastFrameAck', { sessionId: p.sessionId });

  const md = p.metadata || {};
  const w = Number(md.deviceWidth) || meta.w;
  const h = Number(md.deviceHeight) || meta.h;
  if (w !== meta.w || h !== meta.h) {
    meta = { w, h };
    broadcastText({ t: 'meta', w, h });
    broadcastText(statusPayload());
  }

  const now = Date.now();
  if (now - lastBroadcast < 1000 / MAX_FPS) return;
  const ncast = castCount();
  if (!ncast) return;
  lastBroadcast = now;

  let buf;
  try { buf = Buffer.from(p.data, 'base64'); } catch (e) { return; }
  stats.sent++;
  stats.bytes += buf.length;
  for (const c of clients) if (c.mode !== 'app') sendWs(c, 0x2, buf);
}

function startScreencast() {
  if (screencastOn || !cdpReady) return;
  screencastOn = true;
  cdpSend('Page.startScreencast', {
    format: 'jpeg', quality: QUALITY,
    maxWidth: MAX_W, maxHeight: MAX_H, everyNthFrame: 1
  });
  log('开始投屏');
}

function wantScreencast() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  if (cdpReady && castCount()) startScreencast();
}

function clientGone(c) {
  if (!clients.delete(c)) return;
  log('客户端断开，剩余', clients.size);
  broadcastText(statusPayload());
  if (!clients.size) noClientSince = Date.now();
  if (!castCount() && screencastOn) {
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!castCount() && screencastOn) {
        screencastOn = false;
        cdpSend('Page.stopScreencast', {});
        log('无投屏客户端，暂停投屏');
      }
    }, 5000);
  }
}

function attachClient(socket, head, req) {
  let mode = 'cast';
  try { mode = new URL(req.url, 'http://localhost').searchParams.get('mode') || 'cast'; }
  catch (e) { /* 用默认 */ }
  const accept = crypto.createHash('sha1')
    .update(req.headers['sec-websocket-key'] + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.setNoDelay(true);
  const c = { socket, buf: Buffer.alloc(0), frag: [], fragOp: 0, alive: Date.now(), mode: mode };
  clients.add(c);
  markActivity();
  if (head && head.length) feed(c, head);
  socket.on('data', d => feed(c, d));
  socket.on('close', () => clientGone(c));
  socket.on('error', () => clientGone(c));
  sendWs(c, 0x1, Buffer.from(JSON.stringify(statusPayload())));
  if (meta.w) sendWs(c, 0x1, Buffer.from(JSON.stringify({ t: 'meta', w: meta.w, h: meta.h })));
  if (lastWbState) sendWs(c, 0x1, Buffer.from(JSON.stringify(lastWbState)));
  log('客户端接入，共', clients.size);
  wantScreencast();
}

/* ------------------------------------------------------------ HTTP */
function serveHtml(res, file) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(500); res.end('html missing: ' + path.basename(file)); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
                         'Cache-Control': 'no-store' });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  let pathname;
  try { pathname = new URL(req.url, 'http://localhost').pathname; }
  catch (e) { pathname = '/'; }
  if (pathname === '/app' || pathname === '/workbench.html') {
    serveHtml(res, WORKBENCH_FILE);
    return;
  }
  if (pathname === '/' || pathname === '/index.html' || pathname === '/cast') {
    serveHtml(res, VIEW_FILE);
    return;
  }
  if (pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true, cdp: cdpReady, target: cdpTarget, w: meta.w, h: meta.h,
      clients: clients.size, frames: stats.frames, sent: stats.sent,
      bytes: stats.bytes, idle: rendererIdle,
      idleMs: Math.max(0, Date.now() - noClientSince),
      uptime: Math.round((Date.now() - stats.started) / 1000)
    }));
    return;
  }
  if (pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  res.writeHead(404); res.end('not found');
});

server.on('upgrade', (req, socket, head) => {
  let pathname;
  try { pathname = new URL(req.url, 'http://localhost').pathname; }
  catch (e) { pathname = ''; }
  if (pathname !== '/ws' ||
      String(req.headers.upgrade || '').toLowerCase() !== 'websocket' ||
      !req.headers['sec-websocket-key']) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }
  attachClient(socket, head, req);
});

setInterval(() => {
  const now = Date.now();
  for (const c of clients) {
    if (now - c.alive > 60000) { c.socket.destroy(); continue; }
    sendWs(c, 0x9, Buffer.alloc(0));
  }
  // 没有任何网页客户端时，让 renderer 进入低功耗；有人连上会立刻由
  // markActivity() 恢复。CDP 断了就跳过，重连后 ws.onopen 会重置状态。
  if (cdpReady && !clients.size && !rendererIdle &&
      now - noClientSince >= IDLE_MS) {
    setRendererIdle(true).catch(() => {});
  }
}, 30000).unref();

setInterval(() => {
  if (stats.frames) {
    log(`累计帧 ${stats.frames}，广播 ${stats.sent}，平均 ` +
        `${Math.round(stats.bytes / Math.max(stats.sent, 1) / 1024)}KB/帧，客户端 ${clients.size}`);
  }
}, 60000).unref();

server.listen(HTTP_PORT, BIND_HOST, () => {
  log(`投屏服务就绪 http://${BIND_HOST}:${HTTP_PORT} → CDP 127.0.0.1:${currentCdpPort()}` +
      (CDP_PORT_FILE ? `（跟随 ${CDP_PORT_FILE}）` : ''));
  connectCdp();
});

function shutdown() {
  try { if (cdpWs) cdpWs.close(); } catch (e) { /* noop */ }
  for (const c of clients) { try { c.socket.end(); } catch (e) { /* noop */ } }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
