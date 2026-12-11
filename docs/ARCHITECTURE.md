# HORUS architecture

## Runtime split

HORUS uses a narrow Tauri boundary. Rust collects native Windows telemetry and exposes typed commands; React renders the dashboard and owns transient visualization state and persisted interface preferences.

Native data is split by cost and cadence:

- Core telemetry: CPU, per-core load, memory, GPU, network and physical disk throughput
- Process telemetry: top-process CPU and memory activity
- Capacity telemetry: mounted disk usage
- Event telemetry: bounded, curated Windows Event Log records grouped by channel, provider and event ID
- Hardware details: GPU driver version and Direct3D 12 feature level, CPU base speed, memory slots/type/speed and drive media/bus type. Read once per run on a background thread, the first time the dashboard is shown
- Network identity: local and public IPv4 address. Read only when the user reveals them; the public address needs one HTTPS request to api.ipify.org

Each channel has its own interval, timeout and in-flight guard. Native queries run on Tauri's blocking thread pool, never on the window's main thread. Network totals exclude loopback, virtual, tunnel and filter-driver adapters so traffic is not double counted; disk throughput comes from the `PhysicalDisk(_Total)` performance counters, so network and device I/O never appear in the storage stream. Minimized or tray-hidden windows stop polling and GPU sampling. Restoring the window starts a fresh baseline so paused time does not distort rate calculations.

## Diagnostics model

Query failures, timeouts, recoveries, telemetry deviations and critical Windows events become live incidents in the Alerts panel (`ui/src/incidents.ts`). Each incident carries a one-line message and short context chips: before/after values, the busiest processes, thread spread, VRAM, swap or free space. Saturations are reported only after they last a few seconds; sudden jumps are reported immediately. Source-specific incidents reuse the CPU, RAM, GPU, disk and network colors from the timeline; system-wide severity states retain their nominal, warning and critical colors.

## Interface model

The dashboard is optimized for a secondary display and uses a fixed information hierarchy rather than a configurable card grid. Appearance settings, frame mode, host-spec visibility, backdrop blur and hieroglyph animation preferences are stored locally.

The browser can render a development-only demo dataset when `?demo=1` is present. This path is removed by the production-mode guard and cannot replace native telemetry in packaged builds.

## Windows integration

The desktop shell provides single-instance restore behavior, system tray controls, optional autostart, persistent window placement, a custom frameless title bar and signed updater support. A restrictive content security policy limits webview resources to application assets and Tauri IPC.

## Legacy prototype

The original Avalonia implementation remains under `src/Horus.App/` with its tests under `tests/Horus.App.Tests/`. It is retained only as migration history and is not part of the active Tauri build.
