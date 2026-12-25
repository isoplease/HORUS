
<img width="1277" height="1027" alt="Screenshot_3" src="https://github.com/user-attachments/assets/524e2432-d8fb-48bd-9324-c153b45812bd" />

# HORUS Command Deck

HORUS is a real-time Windows telemetry and diagnostics dashboard built with Tauri, Rust, React and TypeScript. It is designed for an always-visible secondary display: while you render, compile or play, it shows what the PC is doing at a glance, without slowing it down.

Current version: **1.0.3**

## Dashboard

The window is laid out top to bottom in order of importance, sized for a 3:2 screen (1260 × 840) and usable down to 760 × 560.

### Status strip

- **System Pulse**: monitoring state (NOMINAL, SYNCING, ABNORMAL, PAUSED, SUSPENDED). The button pauses or resumes every telemetry query.
- **Host** name.
- **System specs**: Windows version, CPU, RAM, GPU and VRAM. The eye button hides them.
- **Uptime**.

### Metric cards

Each card's accent color matches its series on the live timeline.

| Card | Shows |
| --- | --- |
| **CPU** | Total load, per-thread load cells, process count, base speed (e.g. `BASE 3.80 GHz`) |
| **GPU** | Load, DirectX feature level (e.g. `DX12 (FL 12.1)`), driver version, VRAM used / total |
| **RAM** | Load, used / total, swap, slots in use / total with type and speed (e.g. `1 / 2 · DDR5-5600`) |
| **Disk** | Physical write and read throughput; per drive: type (e.g. `SSD (NVMe)`), total capacity and fill level. More than two drives show a scrollbar. |
| **Network** | Received, sent, session peak; local and public IP (hidden by default, see [Privacy](#privacy)) |

### Live timeline

- Ranges: **30 s**, **60 s** and **5 min**, each with its own time grid (every 5 s, 10 s or 1 min) and labels.
- Series: CPU, GPU, RAM, DISK and NET. Each button toggles its series; **HIDE ALL / SHOW ALL** toggles every series at once. The buttons have fixed widths, so changing values never move them.
- CPU, GPU and RAM use the percent axis on the left.
- Disk (dashed line) and network (bars) use a **fixed logarithmic scale**, so a rate always sits at the same height in every range and small background I/O stays visible next to large bursts. The disk axis is labelled on the right: 10 KB/s, 10 MB/s (the 50 % line) and 10 GB/s. Network bars cover 1 KB/s to 1 GB/s.
- In the 5-minute view each network bar shows the peak of its group of seconds, so no burst is dropped.
- Spike labels mark sudden CPU, GPU and RAM jumps.

### Top processes and Alerts

- **Top processes**: the seven busiest processes by CPU, with memory and PID.
- **Alerts**: live HORUS incidents and curated Windows Event Log records in one feed, newest first. Filters: ALL, LIVE, CRITICAL, HARDWARE, OS and APP. Live incidents use round markers, Windows events use hollow neon squares. Hover a Windows event for its full details.

Live incidents explain themselves with a one-line message and short context chips:

| Incident | Reported when | Context |
| --- | --- | --- |
| CPU / GPU SATURATION | Load stays at 95 % or more for 5 s | Thread spread, busiest processes, VRAM |
| CPU / GPU / RAM DEVIATION | Load jumps 30+ points to 70 % or more | Before → after values, busiest or largest process |
| VRAM PRESSURE | Dedicated GPU memory 90 % or more full (critical at 97 %) | VRAM, GPU load |
| MEMORY PRESSURE | RAM 92 % or more | Free memory, swap, largest process |
| DISK WRITE BURST | Physical writes above 50 MB/s for 3 s | Read rate, free space on the fullest drive |
| NETWORK DEVIATION | Traffic jumps above 5 MB/s and 5× the previous rate | Receive, transmit, session peak |
| Query TIMEOUT / RECOVERED | A telemetry channel stops or resumes answering | Time limit, polling interval, downtime |

Windows does not report per-process GPU, disk or network usage through these counters, so GPU and disk incidents name the process with the highest CPU load as `BUSIEST APP`: a hint, not proof.

## Sampling schedule

| Channel | Interval |
| --- | ---: |
| CPU, RAM, GPU, network and physical disk I/O | 1 second |
| Top processes | 2 seconds |
| Disk capacity | 15 seconds |
| Windows Event Log | 60 seconds |
| Hardware details (driver, DirectX, RAM slots, drive types, base speed) | Once per run |
| Local and public IP | Only when revealed |

Requests never overlap. A stalled query is shown in the interface and in Alerts instead of silently building a queue. Native queries run on Tauri's blocking thread pool, never on the window's main thread, so a slow Windows query cannot freeze the dashboard.

## Measurement notes

- **Disk I/O** comes from the `PhysicalDisk(_Total)` performance counters, so it counts real storage reads and writes only. Network and device I/O never appear in it.
- **Network totals** exclude loopback, VPN / tunnel (Tailscale, WireGuard, …), Hyper-V, VirtualBox, VMware and filter-driver adapters, so the same traffic is not counted twice.
- **GPU load** is the busiest GPU engine; GPU name, VRAM, driver and DirectX level all refer to the adapter with the most dedicated memory.
- **DirectX feature level** is read from Direct3D 12 on that adapter (`FL 12.2` means DirectX 12 Ultimate).

## Privacy

- Hardware details are read locally from Windows.
- The local and public IP addresses are **hidden on every launch**. Pressing the eye button on the network card reads them once; the public address needs a single HTTPS request to `api.ipify.org`, sent only at that moment. Hiding them again forgets the values.
- Nothing else leaves the PC except the update check against this repository's GitHub releases.

## Desktop behavior

- HORUS starts **hidden in the system tray** and collects no telemetry until you open it (double-click the tray icon, or launch HORUS again). Minimizing or hiding the window pauses all polling; reopening starts a fresh baseline so paused time does not distort rates.
- **Compact mode** (button left of CONTROL MATRIX) shows a small floating bar that starts reading immediately, stays above the taskbar and reopens at the same position after a restart.
- **Taskbar lock** (padlock on the mini bar) places the bar on top of the taskbar of its own screen, sized to the taskbar height, so it uses space the taskbar already takes. Drag it along the taskbar; it snaps back when released. The lock stays off when the taskbar auto-hides or sits on a side of the screen.
- **PixelPerch's dock:** with **HORUS on the dock** switched on in [PixelPerch](https://github.com/isoplease/PixelPerch) (Settings, Dock widgets), the locked bar sits beside the clock of its dock and hides with it. The two apps tell each other where through two small files in `%LOCALAPPDATA%\PixelPerch-Horus`.
- **Hide button** (left of the padlock) sends the mini bar to the tray in one click, for example while watching something full screen. Double-click the tray icon, or choose **Open HORUS**, to bring it back in the same place.
- **Reset to full view** in the tray menu brings HORUS back as the full dashboard, centered and in front, from compact mode or from a position off screen.
- Closing the window hides HORUS in the tray. Use **Quit** from the tray menu to exit completely.
- Autostart with Windows is enabled on first launch and can be turned off in **CONTROL MATRIX**.
- Single instance, persistent window placement, optional frameless window with custom controls, and an animated hieroglyph strip with adjustable speed.

### Appearance

CONTROL MATRIX lets you change the heading color, window line color and card color, plus background transparency, card opacity, glow and corner radius. Transparency 0 is fully opaque. Defaults: frameless window, opaque background, white headings, mint window lines, dark cards, full glow, hieroglyph strip at 50 % speed. **Reset theme** returns to these defaults.

## Development

Requirements:

- Windows 10 or Windows 11
- Node.js 24+ and pnpm 11+
- Rust stable toolchain
- Microsoft WebView2 Runtime

```powershell
corepack enable          # once per machine, puts pnpm on PATH
pnpm install
pnpm run desktop:dev     # real window, live telemetry, hot reload for the UI
```

If `corepack` is not available (Node.js 25+ no longer ships it), install pnpm with `npm install -g pnpm@11.19.0`.

Frontend only:

```powershell
pnpm run dev
```

The browser preview has no native telemetry. A development-only demo dataset is available at `http://127.0.0.1:1420/?demo=1`; production builds never use demo data.

### Working on more than one PC

The `v1` branch is the source of truth. On another PC, clone it (`git clone -b v1 https://github.com/isoplease/HORUS.git`) or run `git fetch origin --tags`, `git switch v1` and `git pull`. If a copied project folder was renamed or moved and the Rust build complains about old paths, run `cargo clean --manifest-path src-tauri/Cargo.toml` once.

### Validation

```powershell
pnpm run build
cargo test --manifest-path src-tauri/Cargo.toml
```

## Releasing

1. Raise the version in `package.json`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json` and the `horus` entry in `src-tauri/Cargo.lock`.
2. Write the release notes in `docs/release-notes/v<version>.md`. The packaging script embeds them in `latest.json`, and the app's updater shows them.
3. Commit and push to `v1`.
4. Build on a PC that has the signing key (see below):

   ```powershell
   pnpm run desktop:build
   ```

   The script removes older installers from `installer/` and prints the three files to upload:

   - `HORUS_<version>_x64-setup.exe`
   - `HORUS_<version>_x64-setup.exe.sig`
   - `latest.json`

5. Tag the build and push the tag: `git tag v<version>` and `git push origin v<version>`.
6. On GitHub, create a release from that tag (target `v1`), paste the release notes, attach the three files, leave **pre-release unchecked** and tick **Set as the latest release**.
7. Check `https://github.com/isoplease/HORUS/releases/latest/download/latest.json` in a private window: it must show the new version. Installed copies then find the update by themselves.

`installer/` is build output and is not tracked in git.

### Updater signing key

The updater only accepts builds signed with the key whose public half is in `src-tauri/tauri.conf.json`.

- The private key lives outside the repository at `%USERPROFILE%\.tauri\horus-updater-v2.key`, next to a `.password` file that is DPAPI-protected and opens only for the Windows user that created it.
- **Back up the `.key` file and its password outside the PC** (for example in a password manager). Without them, future updates cannot be signed.
- To build on another PC, copy only `horus-updater-v2.key` and `.key.pub` to that PC's `%USERPROFILE%\.tauri`. Without a usable `.password` file, the packaging script asks for the password.
- If a build fails with *Wrong password for that key*, check that the `.key.pub` there matches `plugins.updater.pubkey` in `tauri.conf.json`. A mismatch means it is an older key that cannot sign current releases.
- Only if the key is truly lost: `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/setup-signing-key.ps1` creates a new pair and writes the public key to `tauri.conf.json`. Installs signed with the old key must then be updated manually once.

## Project layout

- `ui/src/` — React interface
  - `App.tsx` — state, polling and window integration
  - `deck.tsx` — status strip, metric cards, top processes and Alerts panel
  - `charts.tsx` — live timeline
  - `incidents.ts` — live anomaly detection and incident wording
  - `usePolledQuery.ts` — non-overlapping polling hook
  - `panels.tsx` — settings panel and shared controls
  - `model.ts`, `types.ts`, `format.ts`, `telemetry.ts` — constants, types, formatting and native command bindings
- `src-tauri/` — Rust telemetry, Windows integration and desktop shell
- `scripts/` — packaging (`package-windows.ps1`), signing key setup (`setup-signing-key.ps1`) and asset utilities
- `docs/` — architecture notes and per-version release notes
- `installer/` — local build output (not tracked)
- `src/Horus.App/`, `tests/Horus.App.Tests/` — the original Avalonia prototype, kept as history and not part of the build

## Version history

### 1.0.3

- Hide button on the mini bar; tray menu Reset to full view.
- A mini bar hidden to the tray no longer reappears by itself when switching windows.

### 1.0.2

- Compact mode stays above the Windows taskbar without taking focus; shell flyouts such as Start and search still open over it.
- Taskbar lock: the mini bar can sit on top of the taskbar (primary or secondary screen), sized to its height and snapped back after dragging.

### 1.0.1

- Hardware details on the cards: CPU base speed and process count, GPU DirectX feature level and driver version, RAM slots with type and speed, drive type and total capacity.
- Local and public IP on the network card, hidden by default and read only on request.
- Explanatory live alerts with context chips; sustained-saturation reporting; new VRAM PRESSURE and DISK WRITE BURST alerts.
- Fixed logarithmic disk and network scale, per-range time grid with labels, right-hand disk axis.
- 5-minute network bars show the peak of each group instead of skipping samples.
- Steady layout: the CPU value and the timeline buttons no longer shift.
- Visual fixes: panel glows no longer cut at the edges, hollow neon markers for Windows events, no fixed lines behind the hieroglyph strip, scrollable drive list.
- Packaging asks for the signing password when the stored one cannot be opened.

### 1.0.0

- Redesigned dashboard: status strip, five metric cards, wide live timeline, top processes and a single Alerts panel.
- Disk series, Hide all / Show all and fixed-width series buttons on the timeline.
- Simplified appearance settings (headings, window lines, cards) and new defaults.
- Telemetry queries moved off the window's main thread; Windows Event Log channels read in parallel.
- Physical disk counters for storage I/O; virtual and filter adapters excluded from network totals.
- Compact mode no longer drifts on restart; transparency 0 is fully opaque.
- New updater signing key.

