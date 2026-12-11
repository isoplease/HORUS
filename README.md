<img width="1125" height="998" alt="image" src="https://github.com/user-attachments/assets/e6b8c6b3-ad40-49f0-8b7c-34827b86d6b2" />


# HORUS Command Deck

HORUS is a real-time Windows telemetry and diagnostics dashboard built with Tauri, Rust, React and TypeScript. It presents native system data in a compact command-deck interface designed for an always-visible secondary display.

## Highlights

- Five metric cards: CPU (per-thread load, base speed), GPU (load, DirectX feature level, driver, VRAM), RAM (usage, swap, slots, type and speed), disk (physical read/write throughput, drive type and capacity) and network (receive, transmit, session peak)
- Local and public IP addresses, hidden by default and looked up only on request
- Live timeline (30 s / 60 s / 5 min) with per-series toggles, Hide all / Show all, per-range time grid and a fixed logarithmic disk and network scale
- Top-process CPU and memory activity
- Alerts panel: explanatory live incidents (before/after values, busiest processes, thread spread, VRAM, swap, free space) together with curated Windows Event Log records, filterable by category
- Automatic polling suspension while minimized or in the system tray
- Host hardware summary and persistent appearance settings (headings, window lines, cards)
- Optional frameless window with custom controls and an adjustable animated hieroglyph strip
- Windows autostart, single-instance behavior, tray controls and signed updater support

## Sampling schedule

| Channel | Interval |
| --- | ---: |
| CPU, RAM, GPU, network and physical disk I/O | 1 second |
| Top processes | 2 seconds |
| Disk capacity | 15 seconds |
| Windows Event Log | 60 seconds |

HORUS prevents overlapping requests. A stalled query is surfaced in the interface and Incident Stream instead of silently building a queue.

## Development

Requirements:

- Windows 10 or Windows 11
- Node.js 24+ and pnpm 11+
- Rust stable toolchain
- Microsoft WebView2 Runtime

```powershell
corepack enable   # once per machine, puts pnpm on PATH
pnpm install
pnpm run desktop:dev
```

Frontend-only development:

```powershell
pnpm run dev
```

The browser preview waits for the native Tauri runtime. A development-only presentation dataset is available at `http://127.0.0.1:1420/?demo=1`; production builds never use demo telemetry.

## Validation and packaging

```powershell
pnpm run build
cargo test --manifest-path src-tauri/Cargo.toml --locked
pnpm run desktop:build
```

The packaging script creates a versioned NSIS installer in `installer/`. Official updater releases also require the generated signature and `latest.json`:

- `HORUS_<version>_x64-setup.exe`
- `HORUS_<version>_x64-setup.exe.sig`
- `latest.json`

Updater signing credentials stay outside the repository in the Windows user's `.tauri` directory. To create a new key pair (only if the old key is lost), run:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/setup-signing-key.ps1
```

It stores the key and a DPAPI-protected password in `%USERPROFILE%\.tauri` and writes the public key to `tauri.conf.json`. Back up the `.key` file and its password outside the PC; installs signed with an earlier key must be updated manually once. Official files are published together in a GitHub Release tagged `v<version>`.

## Desktop behavior

Closing the window hides HORUS in the system tray. Double-click the tray icon or launch HORUS again to restore it. Use **Quit** from the tray menu to exit completely. Native telemetry pauses while the window is hidden or minimized and resumes with a fresh baseline when it becomes visible.

## Project layout

- `ui/` — React interface, charts and persisted UI preferences
- `src-tauri/` — Rust telemetry, Windows integration and desktop shell
- `scripts/` — Windows packaging and asset utilities
- `installer/` — local NSIS installer, signature and updater manifest (build output, not tracked in git)
- `docs/release-notes/` — per-version release notes, embedded in `latest.json` by the packaging script
- `src/Horus.App/` — preserved Avalonia prototype
- `tests/Horus.App.Tests/` — tests for the preserved prototype
