#!/bin/bash
# cmd/lib/gui.sh — WorkBuddy 桌面 GUI（noVNC 远程）运行时管理
# SPDX-License-Identifier: MIT
#
# 作用：在没有物理显示器的 NAS 上跑起 WorkBuddy **原生桌面客户端**，
#       默认用「原生 DOM 工作台」把对话/任务/状态投到网页（输入法、
#       复制粘贴全部浏览器原生），并保留 CDP 投屏与 noVNC 作兼容模式。
#       （可用积分、项目、专家技能连接器等桌面端独有功能。）
#
# 组成（自下而上）：
#   Xtigervnc :1        虚拟显示 + VNC 服务（仅监听 127.0.0.1）
#   openbox (DISPLAY=:1) 窗口管理器 —— 没有它 Electron 窗口不会映射（黑屏）
#   workbuddy (Electron) 官方桌面客户端，独立 HOME，与网关登录态互不影响
#   cdp-bridge :6081    连 Electron CDP：/app 走结构化数据（默认），
#                       /cast 走 JPEG 帧投屏（看积分/设置等原生面板）
#   websockify :6080    把 VNC 桥接成 WebSocket，并托管 noVNC 前端（最兜底）
# 本文件会被复制到 $APP_DATA/gui.sh 供运行时使用；
# 安装器侧（install_init / install_callback / main）通过 source 引用其中的函数。
#
# 依赖：Xtigervnc、openbox、python3（websockify）、ImageMagick import（看门狗判黑屏）
#
# 用法（运行时）：
#   gui.sh start | stop | restart | status | url | login | fix | password | prepare

# ---------------------------------------------------------------- 路径与端口

APPDIR="${WORKBUDDY_APP_DIR:-/vol1/1000/app_workbuddy}"
APPRUN="$APPDIR/opt/WorkBuddy"
GUI_HOME="$APPDIR/home-desktop"
VENDOR="$APPDIR/vendor"
RUNDIR="$APPDIR/gui"
LOGDIR="$RUNDIR/logs"

DISPLAY_NUM=1
VNC_PORT=5901
HTTP_PORT=6080
# CDP 投屏：Electron 调试端口只监听本机，网页服务另起一个端口。
# 端口会在每次启动桌面端时挑一个真正空闲的（旧进程刚被杀时 socket 可能还没释放），
# 实际端口写到 cdp.port，投屏桥与看门狗都从这里读，重启后也能自动跟上。
CDP_DEBUG_PORT="${WORKBUDDY_CDP_DEBUG_PORT:-9222}"
CDP_PORT_FILE="$RUNDIR/cdp.port"
CDP_HTTP_PORT="${WORKBUDDY_CDP_HTTP_PORT:-6081}"
# 无人访问时的降耗参数：NAS 无可用 GPU，桌面端全靠 CPU 软渲染。
# 关掉网页后超过 WORKBUDDY_IDLE_MS 毫秒，桥会停动画、停 DOM 观察。
# WORKBUDDY_IDLE_THROTTLE 默认 1（只停动画，不降 JS 频率，以免影响后台任务）。
CDP_IDLE_MS="${WORKBUDDY_IDLE_MS:-180000}"
CDP_IDLE_THROTTLE="${WORKBUDDY_IDLE_THROTTLE:-1}"
# 与 WB 桌面窗口默认尺寸一致 → noVNC 里 1:1 显示，无需缩放，手机上也看得清
SCREEN="1200x800"
DEPTH=24

# VNC 认证方式：none（默认，与 8090 网关一致）| password（启用 VNC 密码）
#
# 为什么默认 none：8090 网关默认就是无密码的（AUTH_MODE=none），
# 局域网内任何设备都能直接用。桌面 GUI 若单独设密码，反而会造成
# 「网页版不用输、桌面版要输」的不一致体验。
# 需要更严格的防护时，把这里改成 password 后 restart。
# 改这个值不影响网关侧。
#
# 改成 password 后，飞牛桌面图标仍会自动带上密码（见 gui_desktop_url），
# 双击即可进入，不必手输。
VNC_AUTH="${WORKBUDDY_VNC_AUTH:-none}"

PW_ENC="$RUNDIR/vnc.pass"       # vncpasswd 格式，给 Xtigervnc 用
PW_TXT="$RUNDIR/vnc_pass.txt"   # 明文，给用户查看 / noVNC URL 用

# 独立运行时用这套输出；被安装器 source 时不定义，
# 以免覆盖 common.sh 里会写日志文件的同名函数。
gui_log()  { printf '[gui] %s\n' "$*"; }
gui_info() { printf ':: %s\n' "$*"; }
gui_ok()   { printf 'OK %s\n' "$*"; }
gui_warn() { printf '!! %s\n' "$*" >&2; }

have_cmd() { command -v "$1" >/dev/null 2>&1; }

# ---------------------------------------------------------------- 启用判定
#
# 桌面端是 Electron 应用，稳态占用约 1.8GB 内存（实测）。
# 内存不够的机器（如 2GB 的 ARM OEC）跑起来必然 OOM，
# 而且会拖累 NAS 上其它服务 —— 所以要先判断再决定是否启用。
#
# 可用环境变量强制：WORKBUDDY_GUI=0 关闭 / =1 开启
gui_supported() {
    [ "${WORKBUDDY_GUI:-auto}" = "0" ] && return 1
    [ "${WORKBUDDY_GUI:-auto}" = "1" ] && return 0

    # 依赖
    for _t in Xtigervnc openbox python3; do
        have_cmd "$_t" || return 1
    done

    # 内存：Electron 桌面端需要 ≥3GB 总内存。
    # 优先读 /proc/meminfo —— free -m 的输出会随 locale 变化：
    # 中文飞牛输出的是「内存：」而不是「Mem:」，awk '/^Mem:/' 会取到空值，
    # 把 16GB 的机器误判成内存不足，整个 GUI 被悄悄跳过（实测踩过）。
    _mb=$(awk '/^MemTotal:/{printf "%d", $2/1024}' /proc/meminfo 2>/dev/null)
    case "$_mb" in
        ''|*[!0-9]*) _mb=$(free -m 2>/dev/null | awk 'NR==2{print $2}') ;;
    esac
    case "$_mb" in ''|*[!0-9]*) return 1 ;; esac
    [ "$_mb" -ge 3072 ] || return 1

    # 架构：aarch64（如 ARM OEC）机型内存普遍偏小，再单独收一道门槛
    case "$(uname -m)" in
        x86_64|amd64) ;;
        aarch64|arm64) [ "$_mb" -ge 4096 ] || return 1 ;;
        *) return 1 ;;
    esac
    return 0
}

# 不支持时给用户的说明（写进安装日志）
gui_skip_reason() {
    _mb=$(awk '/^MemTotal:/{printf "%d", $2/1024}' /proc/meminfo 2>/dev/null)
    case "$_mb" in
        ''|*[!0-9]*) _mb=$(free -m 2>/dev/null | awk 'NR==2{print $2}') ;;
    esac
    case "$(uname -m)" in
        x86_64|amd64) ;;
        *)
            echo "当前架构 $(uname -m)，总内存约 ${_mb:-未知}MB。"
            echo "桌面 GUI 模式需要 ≥4GB 内存的 64 位 x86 机器（或 ARM 且 ≥4GB）。"
            return;;
    esac
    echo "总内存约 ${_mb:-未知}MB，桌面 GUI 模式需要 ≥3GB。2GB 机型请只使用网页版（8090）。"
}

# ---------------------------------------------------------------- PID 管理
#
# 所有子进程都记 PID 到文件，停止时按 PID 精确 kill。
# 不用 pkill 兜底 —— pkill -f openbox 会误杀 fnOS 自己的虚拟桌面窗口管理器。

pidfile() { echo "$RUNDIR/$1.pid"; }

is_alive() {
    _f="$1"
    [ -f "$_f" ] || return 1
    _p=$(cat "$_f" 2>/dev/null)
    [ -n "$_p" ] || return 1
    kill -0 "$_p" 2>/dev/null
}

# 校验 PID 确实还是我们的进程（防 PID 复用误杀）
pid_matches() {
    _f="$1"; _pat="$2"
    _p=$(cat "$_f" 2>/dev/null)
    [ -n "$_p" ] || return 1
    kill -0 "$_p" 2>/dev/null || return 1
    tr '\0' ' ' <"/proc/$_p/cmdline" 2>/dev/null | grep -q -- "$_pat"
}

save_pid() { echo "$2" >"$(pidfile "$1")"; }

kill_one() {
    _f="$(pidfile "$1")"; _pat="$2"
    if pid_matches "$_f" "$_pat"; then
        _p=$(cat "$_f")
        gui_log "停止 $1 (pid $_p)"
        kill -TERM "$_p" 2>/dev/null
        for _i in 1 2 3 4 5 6 7 8 9 10; do
            kill -0 "$_p" 2>/dev/null || break
            sleep 1
        done
        kill -0 "$_p" 2>/dev/null && kill -KILL "$_p" 2>/dev/null
    fi
    rm -f "$_f"
}

port_listening() {
    _p="$1"
    if have_cmd ss; then
        ss -lnt 2>/dev/null | grep -q ":${_p}[[:space:]]" && return 0
    fi
    if have_cmd netstat; then
        netstat -lnt 2>/dev/null | grep -q ":${_p}[[:space:]]" && return 0
    fi
    return 1
}

# 飞牛桌面入口用的 noVNC URL 片段
#
# noVNC 1.4 支持用 URL 参数预填密码（配合随包的 WB_NO_VNC_URL_PARAM_PATCH，
# URL 参数优先于 localStorage 缓存）。所以：
#   - 无密码模式：直接连，不用管
#   - 有密码模式：把密码带上 → 用户双击桌面图标即可进入，不必手输
#
# 注意：密码会以明文出现在应用注册目录的 ui/config 里（该文件本地可读），
# 这是为了换取「双击即进」的体验。介意的话保持 VNC_AUTH=none 即可。
gui_desktop_url() {
    _u="/vnc.html?autoconnect=true&resize=scale"
    if [ "$VNC_AUTH" = "password" ]; then
        _pw=$(vnc_password)
        [ -n "$_pw" ] && _u="${_u}&password=${_pw}"
    fi
    printf '%s' "$_u"
}

# 默认桌面入口：原生 DOM 工作台（/app），不是投屏。
# app=1 收起多余装饰，放进 fnOS 的 iframe 更像原生应用。
cdp_desktop_url() { printf '/app?app=1'; }

# ---------------------------------------------------------------- 密码
gen_password() {
    # 免密模式下根本用不到 vncpasswd 生成的认证文件。
    # 不短路的话，精简系统上没有 vncpasswd 会刷一句
    # 「chmod: 无法访问 vnc.pass」的无害但吓人的报错。
    [ "$VNC_AUTH" = "none" ] && return 0
    [ -s "$PW_TXT" ] && [ -s "$PW_ENC" ] && return 0
    _pw=$(head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 12)
    [ -n "$_pw" ] || _pw="wb$(date +%s | tail -c 7)"
    printf '%s' "$_pw" >"$PW_TXT"
    chmod 600 "$PW_TXT"
    # vncpasswd -f 从 stdin 读一次密码，写出 VNC 认证用的加密文件
    printf '%s\n' "$_pw" | vncpasswd -f "$PW_ENC" >/dev/null 2>&1 \
        || { warn "生成 VNC 密码失败"; return 1; }
    chmod 600 "$PW_ENC"
    gui_log "已生成新的 VNC 密码"
    return 0
}

vnc_password() { cat "$PW_TXT" 2>/dev/null; }

# ---------------------------------------------------------------- noVNC 补丁
#
# noVNC 1.4 的 getConfigVar 读取优先级是 **localStorage 缓存 > URL 参数**
#（app/webutil.js 的 readSetting 先读 localStorage）。
# 于是第一次打开时若没有 autoconnect 参数，它会把 autoconnect=false 写进缓存，
# 之后每次带 ?autoconnect=1 打开，参数都被缓存挡掉 → 页面永远停在「连接」按钮。
#
# 这里在 vnc.html 的 <head> 里注入一小段脚本：把 URL 里的参数同步进 localStorage，
# 让 URL 永远优先。只改我们自带的 vendor/noVNC 副本，不动 noVNC 原版安装。
patch_novnc() {
    _html="$VENDOR/noVNC/vnc.html"
    [ -f "$_html" ] || return 1
    if grep -q "WB_NO_VNC_URL_PARAM_PATCH" "$_html" 2>/dev/null; then
        return 0     # 已打过补丁
    fi
    python3 - "$_html" <<'PYEOF'
import sys
p = sys.argv[1]
s = open(p, encoding="utf-8").read()
marker = "WB_NO_VNC_URL_PARAM_PATCH"
patch = """<script>
/* %s
   让 URL 参数优先于 noVNC 的 localStorage 缓存。
   否则首次访问缓存下来的 autoconnect=false 会让后续的 ?autoconnect=1 永远失效，
   页面一直停在「连接」按钮。 */
(function () {
  try {
    var q = new URLSearchParams(location.search);
    var keys = ['autoconnect','resize','password','host','port','path','encrypt',
                'shared','bell','view_only','show_dot','quality','compress','repeaterID'];
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (q.has(k)) { localStorage.setItem(k, q.get(k)); }
    }
  } catch (e) {}
})();
</script>
""" % marker
if "<head>" in s:
    s = s.replace("<head>", "<head>\n" + patch, 1)
else:
    s = patch + s
open(p, "w", encoding="utf-8").write(s)
print("novnc patched")
PYEOF
    [ $? -eq 0 ] || { warn "noVNC 补丁失败"; return 1; }
    grep -q "$marker" "$_html" 2>/dev/null && return 0
    gui_warn "noVNC 补丁校验失败"
    return 1
}

# ---------------------------------------------------------------- openbox 配置
#
# 目的：**去掉窗口标题栏上的关闭按钮**，从根上避免「不小心点掉 X」。
#
# 背景：Electron 在 Linux 上关闭最后一个窗口不会退出进程 → 变成
# 「进程活着、屏幕全黑」，noVNC 里只剩黑屏，用户的 agent 任务也会被打断。
# 与其事后自动恢复（恢复要 30–60 秒，期间任务断掉），不如**根本不让它被关掉**。
#
# openbox 的 <decor> 段可指定保留哪些按钮：
#   <keep>menu</keep> 保留菜单按钮
#   <keep>maximize</keep> 保留最大化按钮
# 不写 <keep>close</keep> 即不显示关闭按钮。
setup_openbox_config() {
    _cfgdir="$GUI_HOME/.config/openbox"
    _src=""
    for _c in /etc/xdg/openbox/rc.xml /usr/share/openbox/rc.xml; do
        [ -f "$_c" ] && { _src="$_c"; break; }
    done
    if [ -z "$_src" ]; then
        gui_warn "找不到 openbox 默认配置，窗口可能仍带关闭按钮"
        return 1
    fi
    mkdir -p "$_cfgdir" || return 1
    python3 - "$_src" "$_cfgdir/rc.xml" <<'PYEOF'
import sys, re
src, dst = sys.argv[1], sys.argv[2]
s = open(src, encoding="utf-8", errors="replace").read()
new_decor = """<decor>
    <keep>menu</keep>
    <keep>maximize</keep>
  </decor>"""
if re.search(r"<decor>.*?</decor>", s, re.S):
    s = re.sub(r"<decor>.*?</decor>", new_decor, s, count=1, flags=re.S)
else:
    s = s.replace("</openbox_config>", new_decor + "\n</openbox_config>")
open(dst, "w", encoding="utf-8").write(s)
PYEOF
    [ $? -eq 0 ] || return 1
    if grep -q "<keep>close</keep>" "$_cfgdir/rc.xml" 2>/dev/null; then
        gui_warn "openbox 配置里仍有 close 按钮"
        return 1
    fi
    gui_ok "openbox 已去掉窗口关闭按钮"
    return 0
}

# ---------------------------------------------------------------- 桌面进程
#
# 单独抽出来，供 start / restart / 看门狗复用。

# 彻底干掉桌面端：主进程 + 它的所有子进程
#
# Electron 的子进程不会因为父进程被杀而退出，必须按**进程组**杀，
# 否则每次重启都留下一批孤儿（zygote/renderer/gpu/daemon/插件宿主），
# 实测残留两组、白占 1GB 多。
stop_desktop() {
    _pf=$(pidfile workbuddy)
    _pgid=$(cat "$RUNDIR/workbuddy_pgid" 2>/dev/null)
    if [ -n "$_pgid" ] && kill -0 "-$_pgid" 2>/dev/null; then
        gui_log "停止桌面进程组 (pgid $_pgid)"
        kill -TERM "-$_pgid" 2>/dev/null || true
    fi
    if pid_matches "$_pf" "workbuddy --no-sandbox"; then
        kill -TERM "$(cat "$_pf")" 2>/dev/null || true
    fi
    for _i in 1 2 3 4 5 6 7 8 9 10; do
        _left=$(pgrep -f "$APPRUN/workbuddy" 2>/dev/null | wc -l)
        [ "$_left" -le 1 ] && break
        sleep 1
    done
    # 兜底：扫掉所有属于本 appdir 的 Electron 进程
    # 主进程命令行是相对路径 `./workbuddy --no-sandbox`（cwd=APPRUN），
    # 子进程是绝对路径 $APPRUN/workbuddy —— 两种都要匹配。
    # 注意别误杀网关：网关的入口是 cli/bin/codebuddy，不含 workbuddy 这个串。
    for _p in $(pgrep -f "$APPRUN/workbuddy" 2>/dev/null) \
              $(pgrep -f "workbuddy --no-sandbox" 2>/dev/null); do
        kill -KILL "$_p" 2>/dev/null || true
    done
    rm -f "$_pf" "$RUNDIR/workbuddy_pgid"
}

# 调试端口是否真的可以 bind（只看 LISTEN 不够：刚被杀的进程可能还持有 socket）
cdp_port_free() {
    python3 - "$1" <<'PY' 2>/dev/null
import socket, sys
s = socket.socket()
try:
    s.bind(("127.0.0.1", int(sys.argv[1])))
    print("yes")
except Exception:
    print("no")
finally:
    s.close()
PY
}

# 选一个空闲端口，并把结果写到 cdp.port 供投屏桥 / 看门狗读取。
#
# 为什么不能写死 9222：看门狗或用户手动 restart_desktop 时，
# 旧 Electron 的子进程（zygote / sandbox-center / daemon）可能还没完全退出，
# 它持有的 9222 socket 尚未释放。新实例这时启动会报
#   "Cannot start http server for devtools."
# 而且 Chromium **不会重试**，调试端口就永久废了 —— 表现是 CDP 投屏一直连不上，
# 但 X 桌面（noVNC）看着完全正常，很难排查。
choose_cdp_port() {
    _base="${WORKBUDDY_CDP_DEBUG_PORT:-9222}"
    _p=$_base
    _try=0
    while [ "$_try" -lt 8 ]; do
        if [ "$(cdp_port_free "$_p")" != "yes" ]; then
            sleep 3      # 给旧进程一点时间释放 socket
        fi
        if [ "$(cdp_port_free "$_p")" = "yes" ]; then
            printf '%s\n' "$_p" >"$CDP_PORT_FILE" 2>/dev/null || true
            CDP_DEBUG_PORT="$_p"
            [ "$_p" != "$_base" ] && \
                gui_log "调试端口 $_base 被占用，改用 $_p（已写入 cdp.port）"
            return 0
        fi
        _p=$(( _p + 1 ))
        _try=$(( _try + 1 ))
    done
    gui_warn "找不到可用的 CDP 调试端口（从 $_base 起试了 8 个）"
    return 1
}

start_desktop() {
    gui_log "启动 WorkBuddy 桌面客户端（软件渲染，首次启动约需 30–60 秒）"
    cd "$APPRUN" || return 1
    choose_cdp_port || return 1
    # 注意：启动时刻**不落文件**。看门狗的宽限期基准由它自己记在内存里，
    # 落文件会被清理逻辑删掉，导致宽限期失效（实测踩过）。
    # 用 setsid 让桌面端**独立成一个进程组**，停止时一杀就是整组。
    #
    # CDP 调试端口给投屏桥用：只监听 127.0.0.1，外部无法直连；
    # --remote-allow-origins 允许本机桥的 WebSocket 接入。
    # 这些开关不影响桌面端正常功能，也不改变登录态。
    # NAS 的虚拟显示没有可用 GPU，Chromium 会反复尝试初始化 GPU 进程再失败退出；
    # 显式关掉 GPU、锁 1 倍缩放，避免额外进程和更大面积的软件光栅化。
    _cdp_args=(--remote-debugging-address=127.0.0.1
               --remote-debugging-port="$CDP_DEBUG_PORT"
               '--remote-allow-origins=*'
               --disable-gpu
               --force-device-scale-factor=1)
    if have_cmd setsid; then
        setsid env DISPLAY=":$DISPLAY_NUM" HOME="$GUI_HOME" \
            ./workbuddy --no-sandbox "${_cdp_args[@]}" >"$LOGDIR/workbuddy.log" 2>&1 &
    else
        env DISPLAY=":$DISPLAY_NUM" HOME="$GUI_HOME" \
            ./workbuddy --no-sandbox "${_cdp_args[@]}" >"$LOGDIR/workbuddy.log" 2>&1 &
    fi
    _dpid=$!
    save_pid workbuddy "$_dpid"
    echo "$_dpid" >"$RUNDIR/workbuddy_pgid" 2>/dev/null || true
    return 0
}

# 重启桌面（保留虚拟显示与 noVNC，用户的浏览器不用刷新）
restart_desktop() {
    gui_log "重启桌面客户端"
    stop_desktop
    sleep 2
    start_desktop
}

# ---------------------------------------------------------------- 看门狗
#
# 为什么需要：用户在使用中很容易「不小心点掉窗口的 X」。
# Electron 在 Linux 上关闭最后一个窗口**不会退出进程**，于是变成
# 「进程活着、但屏幕上什么都没有」——noVNC 里只剩一片黑，刷新也救不回来。
#
# 看门狗每 20 秒检查两条：
#   1) 桌面进程是否还在；
#   2) 屏幕上是否还有画面（截一张根窗口图，全黑 = 界面没了）。
# 任一不满足就自动重启桌面客户端，用户刷新一下页面就能继续用。
#
# 注意：画面短暂消失的常见原因有「用户切了 openbox workspace / 窗口被最小化 /
# noVNC 刚连上画面还没刷新」，所以「全黑」必须**连续 3 次（约 60 秒）**才判定，
# 且启动宽限期内一律跳过（Electron 启动要 30–60 秒，那期间屏幕本来就黑）。

# 屏幕是否全黑（返回 0 = 有画面，1 = 全黑/无界面）
_screen_blank() {
    _shot=/tmp/.wb_watchdog.$$.png
    DISPLAY=":$DISPLAY_NUM" import -window root "$_shot" 2>/dev/null || { rm -f "$_shot"; return 0; }
    _sz=$(wc -c <"$_shot" 2>/dev/null || echo 999999)
    rm -f "$_shot"
    # 实测：纯黑约 0.3KB，有画面约 70–100KB
    [ "$_sz" -lt 3000 ] 2>/dev/null && return 1
    return 0
}

# 桌面是否仍在启动宽限期内
#
# 注意：**不要用外部标记文件**记启动时刻 —— 清理逻辑（rm -rf $APP_DATA/gui）
# 会把它删掉，导致宽限期永远失效、看门狗把「正在启动」误判成「被误关」
# （实测踩过：文件不存在 → 宽限期形同虚设 → 60 秒后误重启一次）。
# 改为看门狗自己在内存里记基准时间：
#   - 看门狗启动时（桌面刚被 gui_start 拉起）给 180 秒宽限；
#   - 每次由看门狗主动重启桌面后，重新计时。
GRACE_SEC=180
_in_startup_grace() {
    _now=$(date +%s)
    [ "$_now" -lt "${_grace_until:-0}" ] && return 0
    return 1
}

# 桌面主界面是否真的还活着。
#
# CDP 是 6081 投屏画面的来源：只要 /json/list 还能拿到 page，
# 就说明 Electron 渲染进程在正常出画面。此时即便 X 根窗口截图是黑的
# （窗口没映射 / 最小化 / 切了 workspace），也**绝不能**重启桌面端 ——
# 重启一次要 30–60 秒，还会留下 Electron 孤儿进程吃内存。
_cdp_alive() {
    have_cmd curl || return 1
    _p=$(cat "$CDP_PORT_FILE" 2>/dev/null || echo "$CDP_DEBUG_PORT")
    curl -fsS -m 3 "http://127.0.0.1:${_p}/json/list" 2>/dev/null \
        | grep -q '"type"[[:space:]]*:[[:space:]]*"page"'
}

# 重启频率闸门：10 分钟内最多 2 次。
# 万一真的陷入崩溃/黑屏循环，宁可停下来报警，也不要把 16GB 内存打满拖垮 NAS。
RESTART_WINDOW=600
MAX_RESTARTS=2

watchdog_loop() {
    gui_log "看门狗启动（每 20 秒检查一次，启动后 ${GRACE_SEC}s 内不判定）"
    # 宽限基准存在看门狗自己的内存里，不依赖任何标记文件
    _grace_until=$(( $(date +%s) + GRACE_SEC ))
    _window_start=$(date +%s)
    _restarts=0
    _blank=0
    while true; do
        sleep 20
        _now=$(date +%s)
        if [ $(( _now - _window_start )) -ge "$RESTART_WINDOW" ]; then
            _window_start=$_now
            _restarts=0
        fi

        # 0) 投屏桥自己退出了就拉起，不影响桌面端
        if [ -f "$CDP_DIR/cdp-bridge.js" ] && \
           ! pid_matches "$(pidfile cdp)" "cdp-bridge.js"; then
            gui_log "看门狗：CDP 投屏桥已退出 → 拉起"
            start_cdp_bridge || true
        fi

        # 1) 进程没了 —— 这才是真崩溃
        if ! pid_matches "$(pidfile workbuddy)" "workbuddy --no-sandbox"; then
            if [ "$_restarts" -ge "$MAX_RESTARTS" ]; then
                gui_warn "看门狗：桌面进程已退出，但 ${RESTART_WINDOW}s 内已重启 ${_restarts} 次，暂停自动重启以免拖垮内存"
                continue
            fi
            gui_log "看门狗：桌面进程已退出 → 自动重启"
            restart_desktop
            _restarts=$(( _restarts + 1 ))
            _grace_until=$(( $(date +%s) + GRACE_SEC ))
            _blank=0
            sleep 30
            continue
        fi

        # 2) CDP 还活着 = 主界面正常。X 截图黑不黑都不重启。
        #    这一条很关键：CDP 抓的是 renderer，窗口即使没映射照样有画面；
        #    过去正是把「X 截图黑」当成故障，导致每隔约 80 秒就重启一次，
        #    用户表现为「运行中突然中断」，孤儿进程还会把内存吃满。
        if _cdp_alive; then
            _blank=0
            continue
        fi

        # 3) CDP 也拿不到，才按老办法看 X 屏幕（兼容未启用 CDP 的旧部署）
        _in_startup_grace && { _blank=0; continue; }
        # 注意 _screen_blank 的返回值：0 = 有画面，1 = 全黑
        if ! _screen_blank; then
            _blank=$(( _blank + 1 ))
            if [ "$_blank" -ge 4 ]; then
                if [ "$_restarts" -ge "$MAX_RESTARTS" ]; then
                    gui_warn "看门狗：屏幕持续无画面，但 ${RESTART_WINDOW}s 内已重启 ${_restarts} 次，暂停自动重启"
                    _blank=0
                    continue
                fi
                gui_log "看门狗：屏幕持续无画面 ${_blank} 次（约 80 秒）→ 重启桌面"
                restart_desktop
                _restarts=$(( _restarts + 1 ))
                _grace_until=$(( $(date +%s) + GRACE_SEC ))
                _blank=0
                sleep 30
            fi
        else
            _blank=0
        fi
    done
}

start_watchdog() {
    stop_watchdog
    nohup bash "$0" __watchdog_loop >>"$LOGDIR/watchdog.log" 2>&1 &
    save_pid watchdog $!
    gui_log "看门狗已启动"
}

stop_watchdog() {
    kill_one watchdog "watchdog_loop"
}

# ---------------------------------------------------------------- CDP 投屏桥
#
# 与 noVNC 并存：6080 保留 VNC 兼容模式，6081 是新的原生 App 式界面。
# 桥本身只用 Node 内置模块，用 WorkBuddy **自带的** Node 运行即可
# （系统里往往没有 node，也没必要为此装一个）。
CDP_NODE="$APPRUN/resources/runtime/node/bin/node"
CDP_DIR="$VENDOR/cdp"

start_cdp_bridge() {
    [ -x "$CDP_NODE" ] || {
        gui_warn "缺少内置 Node 运行时，跳过 CDP 投屏：$CDP_NODE"; return 1; }
    [ -f "$CDP_DIR/cdp-bridge.js" ] && [ -f "$CDP_DIR/cdp-view.html" ] && \
      [ -f "$CDP_DIR/wb-workbench.html" ] || {
        gui_warn "缺少 CDP 投屏资源：$CDP_DIR"; return 1; }

    if is_alive "$(pidfile cdp)"; then
        gui_log "CDP 投屏桥已在运行"
        return 0
    fi
    gui_log "启动 CDP 投屏桥（网页 $CDP_HTTP_PORT → CDP 127.0.0.1:$(cat "$CDP_PORT_FILE" 2>/dev/null || echo "$CDP_DEBUG_PORT")）"
    setsid env CDP_PORT="$CDP_DEBUG_PORT" CDP_PORT_FILE="$CDP_PORT_FILE" \
        CDP_HTTP_PORT="$CDP_HTTP_PORT" \
        CDP_IDLE_MS="$CDP_IDLE_MS" CDP_IDLE_THROTTLE="$CDP_IDLE_THROTTLE" \
        "$CDP_NODE" "$CDP_DIR/cdp-bridge.js" \
        >"$LOGDIR/cdp-bridge.log" 2>&1 &
    save_pid cdp $!

    for _i in $(seq 1 10); do
        port_listening "$CDP_HTTP_PORT" && break
        sleep 1
    done
    if ! port_listening "$CDP_HTTP_PORT"; then
        gui_warn "CDP 投屏桥未能在 $CDP_HTTP_PORT 监听，见 $LOGDIR/cdp-bridge.log"
        return 1
    fi
    gui_log "CDP 投屏桥已就绪"
    return 0
}

stop_cdp_bridge() {
    kill_one cdp "cdp-bridge.js"
}

# ---------------------------------------------------------------- 启停

# 部署（不启动）：复制资产不在这里做，由安装器负责；这里只做补丁与密码
gui_prepare() {
    mkdir -p "$RUNDIR" "$LOGDIR" "$GUI_HOME" 2>/dev/null
    patch_novnc || warn "noVNC 补丁未成功，URL 里的 autoconnect 可能被缓存挡住"
    gen_password || return 1
    printf 'enabled\n' >"$RUNDIR/gui.enabled" 2>/dev/null || true
    return 0
}

gui_start() {
    mkdir -p "$RUNDIR" "$LOGDIR" "$GUI_HOME" 2>/dev/null

    if is_alive "$(pidfile ws)"; then
        gui_log "桌面 GUI 已在运行"
        gui_status
        return 0
    fi

    [ -x "$APPRUN/workbuddy" ] || { warn "找不到桌面主程序：$APPRUN/workbuddy"; return 1; }
    [ -d "$VENDOR/noVNC" ] || { warn "缺少 noVNC 资源：$VENDOR/noVNC"; return 1; }
    have_cmd Xtigervnc || { warn "系统缺少 Xtigervnc"; return 1; }
    have_cmd openbox || { warn "系统缺少 openbox"; return 1; }

    gen_password || return 1

    # --- 1) 虚拟显示 + VNC ---
    gui_log "启动虚拟显示 :$DISPLAY_NUM（VNC $VNC_PORT，仅本机，认证：$VNC_AUTH）"
    rm -f "/tmp/.X${DISPLAY_NUM}-lock"
    if [ "$VNC_AUTH" = "password" ]; then
        _sec="-SecurityTypes VncAuth -PasswordFile $PW_ENC"
    else
        _sec="-SecurityTypes None"
    fi
    Xtigervnc ":$DISPLAY_NUM" \
        -geometry "$SCREEN" -depth "$DEPTH" \
        -rfbport "$VNC_PORT" -localhost \
        $_sec \
        -AlwaysShared -desktop "WorkBuddy" \
        >"$LOGDIR/xtigervnc.log" 2>&1 &
    save_pid xtigervnc $!

    for _i in $(seq 1 15); do
        port_listening "$VNC_PORT" && break
        sleep 1
    done
    if ! port_listening "$VNC_PORT"; then
        gui_warn "VNC 未能在 $VNC_PORT 端口监听，见 $LOGDIR/xtigervnc.log"
        gui_stop
        return 1
    fi
    gui_log "VNC 就绪：127.0.0.1:$VNC_PORT"

    # --- 2) 窗口管理器（没有它 Electron 窗口不映射 → 黑屏）---
    gui_log "启动窗口管理器 openbox"
    setup_openbox_config || warn "openbox 配置准备失败，窗口可能仍带关闭按钮"
    DISPLAY=":$DISPLAY_NUM" HOME="$GUI_HOME" nohup openbox >"$LOGDIR/openbox.log" 2>&1 &
    save_pid openbox $!
    sleep 2

    # --- 3) WorkBuddy 桌面客户端 ---
    start_desktop

    # --- 4) websockify + noVNC ---
    gui_log "启动 noVNC 网页服务（端口 $HTTP_PORT）"
    PYTHONPATH="$VENDOR/websockify" nohup python3 -m websockify \
        --web "$VENDOR/noVNC" "$HTTP_PORT" "127.0.0.1:$VNC_PORT" \
        >"$LOGDIR/websockify.log" 2>&1 &
    save_pid ws $!

    for _i in $(seq 1 20); do
        port_listening "$HTTP_PORT" && break
        sleep 1
    done
    if ! port_listening "$HTTP_PORT"; then
        gui_warn "noVNC 未能在 $HTTP_PORT 端口监听，见 $LOGDIR/websockify.log"
        return 1
    fi

    sleep 3
    # --- 5) CDP 投屏桥（原生 App 式界面，6081）---
    # 放在最后：它会自己去连 9222，桌面端还在冷启动时会自行重试，
    # 不会拖慢整个 GUI 栈的启动；失败也只影响新界面，noVNC 仍可用。
    start_cdp_bridge || gui_warn "CDP 投屏不可用，可继续使用 6080 的 noVNC 兼容模式"
    start_watchdog
    gui_log "桌面 GUI 已就绪"
    gui_url
    return 0
}

gui_stop() {
    stop_watchdog
    stop_cdp_bridge
    kill_one ws "websockify"
    stop_desktop
    kill_one openbox "openbox"
    kill_one xtigervnc "Xtigervnc :$DISPLAY_NUM"
    rm -f "/tmp/.X${DISPLAY_NUM}-lock"
    gui_log "已停止"
    return 0
}

# ---------------------------------------------------------------- 状态与信息

_gui_check() {
    _f="$1"; _pat="$2"; _desc="$3"
    _pf=$(pidfile "$_f")
    if pid_matches "$_pf" "$_pat"; then
        _p=$(cat "$_pf" 2>/dev/null)
        printf '  ✔ %-26s %s\n' "$_desc" "运行中 (pid ${_p})"
    else
        printf '  ✘ %-26s %s\n' "$_desc" "未运行"
    fi
}

gui_status() {
    printf '\n  WorkBuddy 桌面 GUI 状态\n  ─────────────────────────\n'
    _gui_check xtigervnc "Xtigervnc"     "虚拟显示+VNC (:1 / 5901)"
    _gui_check openbox   "openbox"       "窗口管理器 openbox"
    _gui_check workbuddy "workbuddy --no-sandbox" "桌面客户端 workbuddy"
    _gui_check ws        "websockify"    "noVNC 兼容模式 (:6080)"
    _gui_check cdp       "cdp-bridge.js" "网页桥 (:6081，工作台/投屏)"
    _gui_check watchdog  "watchdog_loop" "看门狗（自动恢复误关窗口）"
    printf '  ─────────────────────────\n'
    printf '  VNC 5901 监听: %s\n' "$(port_listening 5901 && echo 是 || echo 否)"
    printf '  noVNC 6080 监听: %s\n' "$(port_listening 6080 && echo 是 || echo 否)"
    printf '  CDP 网页 6081 监听: %s\n' "$(port_listening "$CDP_HTTP_PORT" && echo 是 || echo 否)"
    _cp=$(cat "$CDP_PORT_FILE" 2>/dev/null || echo "$CDP_DEBUG_PORT")
    printf '  Electron 调试 %s 监听: %s\n' "$_cp" "$(port_listening "$_cp" && echo 是 || echo 否)"
    printf '  内存占用: %s\n' "$(ps -eo rss,args 2>/dev/null | grep -E 'workbuddy --no-sandbox|Xtigervnc :1' | grep -v grep | awk '{s+=$1} END {printf "%.0f MB", s/1024}')"
    echo
}

gui_url() {
    _pw=$(vnc_password)
    _host=$(hostname -I 2>/dev/null | awk '{print $1}')
    [ -n "$_host" ] || _host="<NAS-IP>"
    echo "  ★ 推荐：原生 DOM 工作台（输入法 / 复制粘贴 / 零延迟）"
    echo "    http://${_host}:${CDP_HTTP_PORT}/app"
    echo
    echo "  兼容模式：CDP 投屏（看积分面板、设置窗口等原生界面）"
    echo "    http://${_host}:${CDP_HTTP_PORT}/cast"
    echo
    echo "  noVNC（整块虚拟桌面，最兜底）"
    if [ "$VNC_AUTH" = "password" ]; then
        echo "  在浏览器打开（会自动填好密码）："
        echo "    http://${_host}:${HTTP_PORT}/vnc.html?autoconnect=true&resize=scale&password=${_pw}"
        echo
        echo "  手动打开并输入密码："
        echo "    http://${_host}:${HTTP_PORT}/vnc.html"
        echo "    密码：${_pw}"
    else
        echo "  在浏览器打开（当前未设密码）："
        echo "    http://${_host}:${HTTP_PORT}/vnc.html?autoconnect=true&resize=scale"
    fi
    echo
    echo "  ⚠ 参数说明：noVNC 的 autoconnect 只认 true（写 1 无效，会停在『连接』按钮）。"
    echo "  ⚠ 若页面能打开但一直转圈/提示无法连接：多半是本机代理软件拦了 WebSocket，"
    echo "    把 ${_host} 或 192.168.0.0/16 加入代理的『直连/绕过』列表即可。"
    echo
}

# 打印当前的 SSO 登录链接
#
# 背景：WorkBuddy 桌面端的登录要调起系统浏览器完成腾讯 SSO，
# NAS 上没有浏览器 → shell.openExternal 静默失败 → 界面一直转圈。
# 但它生成的是**服务端会话式**链接（带 loginSessionId），
# 在别的设备上打开完成授权后，桌面端轮询到结果即登录成功。
gui_login() {
    _lg=$(grep -ho "https://www\.workbuddy\.cn/login?[^ ]*" \
          "$LOGDIR/workbuddy.log" 2>/dev/null | tail -1)
    if [ -z "$_lg" ]; then
        _lg=$(grep -ho "https://www\.workbuddy\.cn/login?[^ ]*" \
              "$GUI_HOME/.workbuddy/logs/main.log" 2>/dev/null | tail -1)
    fi
    if [ -z "$_lg" ]; then
        echo "  未找到登录链接：请先在桌面界面点一次『登录』/『重新发起登录』，再运行本命令"
        return 1
    fi
    echo "  在任意浏览器（电脑或手机）打开下面这个链接完成腾讯 SSO 登录："
    echo
    echo "    $_lg"
    echo
    echo "  授权完成后，桌面端会自动登录（无需再操作）。"
    echo "  注意：桌面端重启后该链接失效，需重新点『登录』再取一次。"
    return 0
}

# ---------------------------------------------------------------- 命令入口
#
# 供运行时直接执行（安装器侧用 source 引用函数，不走这里）

if [ "${GUI_LIB_ONLY:-0}" != "1" ]; then
log()   { gui_log "$@"; }
info()  { gui_info "$@"; }
ok()    { gui_ok "$@"; }
warn()  { gui_warn "$@"; }
case "${1:-status}" in
    start)   gui_start ;;
    stop)    gui_stop ;;
    restart) gui_stop; sleep 2; gui_start ;;
    status)  gui_status ;;
    url)     gui_url ;;
    login)   gui_login ;;
    prepare) gui_prepare ;;
    fix)
        gui_log "手动恢复：重启桌面客户端"
        restart_desktop
        echo "  已重启，约 30–60 秒后界面恢复；刷新一下 noVNC 页面即可"
        ;;
    password) vnc_password; echo ;;
    cdp-start) start_cdp_bridge ;;
    cdp-stop)  stop_cdp_bridge ;;
    cdp-url)   cdp_desktop_url; echo ;;
    __watchdog_loop) watchdog_loop ;;
    *) echo "用法: $0 {start|stop|restart|status|url|login|fix|prepare|password|cdp-start|cdp-stop}"; exit 1 ;;
esac
fi
