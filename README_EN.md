# WorkBuddy third-party fnOS installer

A **third-party installer for WorkBuddy on fnOS (FeiNiu NAS)** — shipped as a single fpk that **contains none of WorkBuddy's binary files**. At install time it fetches the official `.deb` from Tencent's official channel and unpacks it into an fnOS app.

> [!IMPORTANT]
> This project is an independent community tool with no affiliation, endorsement, or partnership with WorkBuddy's official team. It contains no official binaries; at install time it only fetches the official deb from public official channels, unmodified and un-repackaged.

[简体中文](README.md) | English

## Download

Download the package for your architecture from [GitHub Releases](https://github.com/mclhm8182/workbuddy-fnOS-installer/releases/latest):

| Architecture | Package |
| --- | --- |
| x86_64 | `fnwb.workbuddy_1.2.6_x86.fpk` |
| ARM64 / aarch64 | `fnwb.workbuddy_1.2.6_arm.fpk` |

Verify against the `SHA256SUMS` file included in the Release; re-download if it doesn't match:

```bash
sha256sum fnwb.workbuddy_1.2.6_x86.fpk
```

The App Center shows `v1.2`; inside the app the full version `v1.2.6` is displayed. Release notes for each version are in the [GitHub Releases](https://github.com/mclhm8182/workbuddy-fnOS-installer/releases/latest) description.

## What's new in 1.2.9 (not released yet, in local testing)

**Only one "WorkBuddy" desktop icon remains.** The "WorkBuddy 桌面" (6081 native DOM workbench) and "WorkBuddy 桌面（VNC）" (6080) entries were part of an experiment to port the full desktop client into fnOS and are now temporarily retired. Assets are still shipped for easy restoration, but the `gui.enabled` marker is no longer written, so the Electron stack never starts (which also avoids the no-GPU software-rendering CPU burn). The three-icon description in the 1.2.7 section below is historical.

**Fixed "Host not allowed" after upgrading to official 5.11.8.** The new gateway adds DNS rebinding protection that only permits `localhost`, the machine's LAN IP and the official tunnel URL. The fnOS desktop icon is an iframe whose Host header is whatever domain/hostname you used to reach the fnOS portal — not an IP literal — so it was rejected with a 403. The official build has no `allowedHosts` config, only `CODEBUDDY_DISABLE_HOST_VALIDATION=1`, which the generated `start.sh` now sets by default; `AUTH_MODE` password / QR login authentication is unaffected. To restore the protection (IP-only access), add `HOST_VALIDATION=1` to `instance.conf` and restart the app.

## What's new in 1.2.7 (not released yet, in local testing)

WorkBuddy's **native desktop client** now runs on fnOS, with a **native DOM workbench** as the default desktop entry: clicking "WorkBuddy 桌面" gives you real web controls — system IME, copy/paste, text selection, zero-lag scrolling — while tasks still execute on the NAS desktop client, so local files, experts, projects and account credits all stay available. CDP screencasting is now the "desktop view" for native-only panels (credits, settings), and noVNC remains as the last fallback.

- **Data, not pixels**: a script injected via CDP reads conversations, task list and run status from the Electron renderer and pushes them back through a `Runtime` binding; the browser renders them with real DOM. Sending uses `Input.insertText` plus the official send button's React `onClick`. This also answers why we cannot simply iframe the official web app like marvis: WB's renderer depends on Node / PTY / local daemons, and the official web version is cloud-only with no "connect to computer" mode — so the shell has to be a thin one of our own.
- **Three desktop icons**: WorkBuddy (web, 8090), WorkBuddy 桌面 (native workbench, 6081 `/app`), WorkBuddy 桌面（VNC） (noVNC fallback, 6080). The "积分 / 桌面画面" button in the workbench opens the cast view and expands the avatar menu for credit panels that are still native windows.
- **Fully native input**: Chinese IME, copy/paste, text selection, Ctrl / ⌘ + Enter to send, no lag on long threads, one-click copy per message. The cast view stays at `/cast`.
- **No extra dependencies**: the bridge uses only Node built-ins and runs on the Node shipped inside the official WorkBuddy package (v22) — no npm packages, no system Node required.
- **No password by default**, same as the 8090 gateway. Set `VNC_AUTH=password` in `gui.sh` and `restart` for stricter access; the desktop icon then carries the password automatically.
- **Skipped on low-memory machines**: under 3 GB RAM (or missing dependencies) only the web version is offered; ARM machines additionally require ≥4 GB (a 2 GB OEC is skipped). Force with `WORKBUDDY_GUI=1` / `=0`.
- **Fixes the repeated interruptions**: the watchdog used to treat "picture is fine" as "black screen" and restarted the desktop about every 80 seconds, interrupting running tasks and leaving orphan Electron processes behind. It now checks CDP first and caps restarts at 2 per 10 minutes.
- **Upgrades get the new UI too**: when the official WorkBuddy version is unchanged, the installer skips unpacking — which used to leave bundled GUI assets stale. Both paths now refresh them. Also fixes memory detection on Chinese-locale systems and a stray password parameter on the password-free VNC entry.
- Carries over 1.2.6's web-UI backfill / upgrade fixes, 1.2.5's bundle compatibility fix, plus the `install_callback` desktop entry, `allUsers=true` and process-group cleanup fixes.

See [CHANGELOG.md](CHANGELOG.md) for the full list.

## Quick start

1. In the fnOS **App Center**, click **Manual Install**.
2. Upload the fpk for your architecture, and confirm the install location is the **system partition**.
3. After install, a WorkBuddy icon appears on the desktop — click it to open.

No input is required during install.

## Access & login

**Default: no password when opened from the fnOS desktop, password required in a browser** (`AUTH_MODE=password`).

- **Clicking the WorkBuddy icon on the fnOS desktop**: the desktop icon URL carries the access password automatically; the gateway sets a login cookie from it, so you go straight in **without typing a password**.
- **Typing `http://<NAS-IP>:8090` in a browser**: the gateway asks you to log in with the access password (the same one the desktop icon uses silently).

View / switch the auth mode (restart the app after changing):

```bash
sudo cat /vol1/1000/app_workbuddy/ACCESS_PASS                     # view browser login password
sudo sh -c 'echo none > /vol1/1000/app_workbuddy/AUTH_MODE'       # fully passwordless
sudo sh -c 'echo password > /vol1/1000/app_workbuddy/AUTH_MODE'   # restore default
sudo pkill -f 'app_workbuddy.*codebuddy'
sudo sh -c 'cd /vol1/1000/app_workbuddy && setsid ./start.sh > run.log 2>&1 < /dev/null &'
```

> Note: an existing `AUTH_MODE` file is never overwritten — upgrades keep your choice; only fresh installs write the default `password`.
>
> **Security note**: once set to `none`, any device on your LAN / Tailnet can use your WorkBuddy directly (including reading/writing files and consuming your AI quota). Keeping the default `password` prevents "just type the address and use it".

**Login & history**: open the app, click login, and scan the QR with the mobile App to bind your CodeBuddy account. After binding, chat history persists with your account and **is not lost across windows / devices**. This login does not depend on a public-IP callback — it completes as long as the NAS has outbound access.

## Uninstall

Just uninstall from the App Center — by default the program data (`/vol1/1000/app_workbuddy`) is **kept** for easy re-enable. For a full cleanup (irreversible):

```bash
sudo pkill -f 'app_workbuddy.*codebuddy'
sudo rm -rf /vol1/1000/app_workbuddy
```

## Troubleshooting

**Desktop icon does nothing / keeps spinning**

```bash
ss -lntp | grep 8090                              # is the port listening?
sudo tail -40 /var/log/apps/fnwb.workbuddy.log     # app log
sudo tail -40 /vol1/1000/app_workbuddy/run.log     # service runtime log
```

**"Port 8090 already in use"**: stop the occupying process, or change `APP_PORT` in `cmd/lib/common.sh` and `service_port` in `manifest`.

**Download failed**: download the official deb on your computer, copy it to the NAS, set `DEB_FILE=/tmp/wb.deb`, then reinstall from the App Center (bypasses the official endpoint query).

**Service gone after reboot**: on fnOS the service is started via `setsid` rather than a systemd unit; just re-run the start command above after a reboot.

## Known limitation: no WBIPC host channel in headless mode

The installer runs the official **headless bundle** (`codebuddy --serve`, port 8090) on the NAS. It is a remote CLI gateway with local file access and **does not include WorkBuddy's Electron main process**.

The desktop client starts a **WBIPC** host service inside the Electron main process (`wbipc/broker-server.ts`, `wbipc/wbipc-service.ts`, ...) and writes its connection info to `~/.workbuddy/wbipc/endpoint.json`. Some skills use the `workbuddy_ipc` module to read that endpoint and ask the host for **account-scoped** capabilities (check-in, points, OAuth, ...). None of that exists in the headless bundle, and no endpoint.json is produced. Consequently:

- Skills that depend on the host channel (e.g. `buddy-quests-helper` and other Buddy rewards / points skills) **cannot run** on the NAS deployment; the usual error is `E_NOT_WORKBUDDY: not running inside WorkBuddy`;
- Setting `CODEBUDDY_BUILTIN_SKILLS_DIR` and `HOME` only makes the module load — it cannot create the host process. Faking endpoint.json does not work either (there is no broker to connect to, and account credentials are involved).

Use the **desktop client / web app / mobile app** for those actions. This project does not provide a workaround; if the official headless gateway ever exposes a WBIPC host (or an opt-in flag), the installer will follow up.

> The 1.2.7 "WorkBuddy Desktop" entry does launch the Electron client, but it is a separate process with its own HOME, separate from the 8090 gateway where skills run. Keeping the desktop client running just for check-in skills is not worth it.

## Known limitation: the mobile app cannot "Connect to computer" to the NAS

The mobile app's "Connect to computer" / multi-device collaboration / remote control is a **desktop client** capability, not a gateway capability:

- Official requirements: desktop client on **macOS >= 5.9.3 or Windows >= 5.11.0**, mobile app >= v2.7.0, both signed in with the same account; enable "Allow mobile devices to connect remotely" under Settings -> Device Connections. Remote control also requires installing a separate component and granting OS permissions.
- In 5.11.8's `app.asar`, `system-platform` only recognizes `darwin` / `win32` (Linux falls through to `other`), and the device-connections panel's remote-control branch hard-requires `darwin || win32`. The preload bridge exposes the related capability on macOS / Windows only. The feature is additionally gated by a cloud-side `RemoteDesktop` product flag.
- The `codebuddy --serve` process on the NAS (8090) is a headless CLI gateway; `cli/dist` contains no device-connection / relay implementation and never starts a WBIPC host.

Therefore **the mobile app cannot currently connect to or remotely control the WorkBuddy instance on the NAS**, even if the Electron desktop client is running there — Linux is excluded by the platform gate. Workable alternatives: open `http://<NAS>:8090` in the mobile browser (the web gateway, with access to local NAS files after login), or the app's "Cloud work" mode (cloud sandbox, no access to NAS files).

## Architecture & size

| | x86_64 | aarch64 |
| --- | --- | --- |
| Package | `fnwb.workbuddy_1.2.6_x86.fpk` | `fnwb.workbuddy_1.2.6_arm.fpk` |
| NAS models | Most Intel / AMD fnOS devices | ARM models such as fnOS OEC |
| Unpacked size | ~950 MB | ~2.7 GB |

Check your architecture with `uname -m`: `x86_64` → x86, `aarch64` → arm. Disk needed during install is ~2.6 GB (deb included); after install the deb is deleted and steady-state usage sits in the storage pool.

### Device-specific adaptations

- **ARM models with a small `/tmp`**: on the OEC, `/tmp` is a 977 MB tmpfs too small for the ~400 MB deb. The installer stages the download on the storage pool, and its space check follows the actual install volume.
- **Low-memory models**: the V8 heap cap scales with total RAM (2 GB → 768 MB, <12 GB → 1024 MB, larger → 1536 MB). The 2 GB OEC measures ~270 MB RSS in practice, avoiding OOM.

## Path layout

| | Location | Notes |
| --- | --- | --- |
| App registration | `/usr/local/apps/@appcenter/fnwb.workbuddy/` | System partition |
| Program body | `/vol1/1000/app_workbuddy/` | Storage pool, keeps the system partition small |

`dpkg -x` unpacking does **not** register into the dpkg database, so it cannot conflict with the official deb. If you already have a manually installed WorkBuddy (in `/vol1/1000/workbuddy`), this installer leaves it untouched — the two coexist.

## Build from source

```bash
git clone https://github.com/mclhm8182/workbuddy-fnOS-installer
cd workbuddy-fnOS-installer
./build.sh
```

Artifacts land in `dist/`: `fnwb.workbuddy_1.2.6_x86.fpk`, `fnwb.workbuddy_1.2.6_arm.fpk`, `SHA256SUMS`. `build.sh` automatically fetches fnpack 1.2.3 from fnOS's official CDN.

## Compliance & license

- This repository contains none of WorkBuddy's binaries / source code / trademark graphics; at install time it only fetches the official deb, unmodified and un-repackaged.
- Icons are original neutral artwork; no official logo is used.
- Scripts are released under the [MIT License](LICENSE). Using WorkBuddy requires registering your own account and agreeing to its terms of service.

## Acknowledgements

The fpk packaging approach follows the community project [DockFN](https://github.com/lviaa/dockfn).
