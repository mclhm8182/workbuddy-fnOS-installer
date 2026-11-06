#!/usr/bin/env node
/*
 * cdp-bridge.js — WorkBuddy 桌面端的「原生 App 式」投屏桥
 * SPDX-License-Identifier: MIT
 *
 * 为什么有这个东西：
 *   noVNC 抓的是整块 X 屏幕（含桌面背景、窗口标题栏、noVNC 自己的工具栏），
 *   手机上体验笨重。而 WorkBuddy 桌面端本质是 Electron —— 渲染进程就是网页。
 *   Chrome DevTools Protocol 可以直接拿到这个网页的 JPEG 帧（Page.startScreencast），
 *   也能把点击/键盘/输入法直接注入进去（Input.dispatch*）。
 *   于是浏览器里只需要一块 canvas：看起来、点起来都像原生 App，
 *   没有 VNC 那一层，也不需要在 NAS 上装任何额外依赖。
 *
 * 链路：
 *   浏览器 <--WebSocket :6081/ws--> 本桥 <--WebSocket :9222--> Electron renderer
 *   画面：Page.screencastFrame -> ack -> 二进制帧广播给所有浏览器
 *   输入：浏览器发结构化事件 -> 白名单校验 -> Input.dispatchMouseEvent / Key / insertText
 *
 * 依赖：只用 Node 内置模块（http / crypto / fs）。Node >= 22 提供全局 fetch 与 WebSocket，
 *       WorkBuddy 自带 resources/runtime/node/bin/node 即 v22，无需 npm 安装任何包。
 *
 * 环境变量（由 gui.sh 传入）：
 *   CDP_PORT         Electron 调试端口，默认 9222（只监听 127.0.0.1）
 *   CDP_PORT_FILE    gui.sh 写入的「实际调试端口」文件；桌面重启换端口时桥会自动跟随
 *   CDP_HTTP_PORT    网页服务端口，默认 6081
 *   CDP_BIND_HOST    监听地址，默认 0.0.0.0
 *   CDP_VIEW         前端 HTML 路径，默认同目录 cdp-view.html
 *   CDP_QUALITY      JPEG 质量，默认 70
 *   CDP_MAX_WIDTH / CDP_MAX_HEIGHT   投屏最大尺寸（不缩放时按原始 CSS 尺寸）
 *   CDP_MAX_FPS      广播上限，默认 20（CDP 本身只在画面变化时发帧）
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
const QUALITY = Number(process.env.CDP_QUALITY || 70);
const MAX_W = Number(process.env.CDP_MAX_WIDTH || 1600);
const MAX_H = Number(process.env.CDP_MAX_HEIGHT || 1000);
const MAX_FPS = Number(process.env.CDP_MAX_FPS || 20);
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
  if (!cdpReady) return;   // 桌面端还没起来，输入丢弃即可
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
    log('CDP 已连接:', cdpTarget, '|', String(target.url).slice(0, 80));
    broadcastText(statusPayload());
    cdpSend('Page.enable', {});
    if (clients.size) startScreencast();
  };
  ws.onmessage = ev => {
    let m;
    try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m.result || m.error);
      pending.delete(m.id);
    }
    if (m.method === 'Page.screencastFrame') onFrame(m.params);
  };
  const gone = () => {
    if (cdpWs !== ws) return;
    cdpReady = false; screencastOn = false; cdpWs = null;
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
  if (!clients.size) return;
  lastBroadcast = now;

  let buf;
  try { buf = Buffer.from(p.data, 'base64'); } catch (e) { return; }
  stats.sent++;
  stats.bytes += buf.length;
  for (const c of clients) sendWs(c, 0x2, buf);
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
  if (cdpReady && clients.size) startScreencast();
}

function clientGone(c) {
  if (!clients.delete(c)) return;
  log('客户端断开，剩余', clients.size);
  broadcastText(statusPayload());
  if (!clients.size && screencastOn) {
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!clients.size && screencastOn) {
        screencastOn = false;
        cdpSend('Page.stopScreencast', {});
        log('无客户端，暂停投屏');
      }
    }, 5000);
  }
}

function attachClient(socket, head, req) {
  const accept = crypto.createHash('sha1')
    .update(req.headers['sec-websocket-key'] + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.setNoDelay(true);
  const c = { socket, buf: Buffer.alloc(0), frag: [], fragOp: 0, alive: Date.now() };
  clients.add(c);
  if (head && head.length) feed(c, head);
  socket.on('data', d => feed(c, d));
  socket.on('close', () => clientGone(c));
  socket.on('error', () => clientGone(c));
  sendWs(c, 0x1, Buffer.from(JSON.stringify(statusPayload())));
  if (meta.w) sendWs(c, 0x1, Buffer.from(JSON.stringify({ t: 'meta', w: meta.w, h: meta.h })));
  log('客户端接入，共', clients.size);
  wantScreencast();
}

/* ------------------------------------------------------------ HTTP */
const server = http.createServer((req, res) => {
  let pathname;
  try { pathname = new URL(req.url, 'http://localhost').pathname; }
  catch (e) { pathname = '/'; }
  if (pathname === '/' || pathname === '/index.html') {
    fs.readFile(VIEW_FILE, (err, data) => {
      if (err) { res.writeHead(500); res.end('cdp-view.html missing'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
                           'Cache-Control': 'no-store' });
      res.end(data);
    });
    return;
  }
  if (pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true, cdp: cdpReady, target: cdpTarget, w: meta.w, h: meta.h,
      clients: clients.size, frames: stats.frames, sent: stats.sent,
      bytes: stats.bytes, uptime: Math.round((Date.now() - stats.started) / 1000)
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
