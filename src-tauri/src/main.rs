#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::{
    collections::HashMap,
    path::PathBuf,
    process::Command,
    sync::{
        atomic::{AtomicBool, AtomicIsize, AtomicU32, AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use sysinfo::{Disks, Networks, ProcessRefreshKind, ProcessesToUpdate, System};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, WindowEvent,
};

#[cfg(windows)]
mod pixelperch;

struct TelemetryState {
    core_system: Mutex<System>,
    process_system: Mutex<System>,
    networks: Mutex<Networks>,
    disks: Mutex<Disks>,
    hardware: HardwareInfo,
    counters: Arc<CounterSamples>,
    monitoring_active: Arc<AtomicBool>,
}

/// Values produced by the background PDH sampler (GPU load, GPU memory and
/// physical-disk throughput). Updated once per second while monitoring is active.
#[derive(Default)]
struct CounterSamples {
    gpu_percent: AtomicU32,
    gpu_memory_used_bytes: AtomicU64,
    disk_read_bytes_per_sec: AtomicU64,
    disk_write_bytes_per_sec: AtomicU64,
}

impl CounterSamples {
    fn reset(&self) {
        self.gpu_percent.store(0f32.to_bits(), Ordering::Relaxed);
        self.gpu_memory_used_bytes.store(0, Ordering::Relaxed);
        self.disk_read_bytes_per_sec.store(0, Ordering::Relaxed);
        self.disk_write_bytes_per_sec.store(0, Ordering::Relaxed);
    }
}

/// Runs a telemetry job on Tauri's blocking thread pool so native queries never
/// stall the window's main thread.
async fn run_telemetry_job<T, F>(app: tauri::AppHandle, job: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&TelemetryState) -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<TelemetryState>();
        if !state.monitoring_active.load(Ordering::Relaxed) {
            return Err("MONITORING_PAUSED".to_string());
        }
        job(state.inner())
    })
    .await
    .map_err(|error| format!("Telemetry worker failed: {error}"))?
}

fn now_millis() -> Result<u128, String> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_millis())
}

/// Returns false for loopback, virtual, tunnel and filter-driver interfaces so
/// that the same traffic is not counted more than once.
fn is_counted_network_interface(name: &str) -> bool {
    const EXCLUDED: [&str; 24] = [
        "loopback",
        "pseudo-interface",
        "vethernet",
        "hyper-v",
        "virtualbox",
        "vmware",
        "vmnet",
        "docker",
        "wsl",
        "tailscale",
        "wireguard",
        "wintun",
        "zerotier",
        "openvpn",
        "tap-windows",
        "nordlynx",
        "isatap",
        "teredo",
        "6to4",
        "lightweight filter",
        "packet scheduler",
        "native mac",
        "npcap",
        "kernel debug",
    ];
    let lower = name.to_ascii_lowercase();
    if EXCLUDED.iter().any(|needle| lower.contains(needle)) {
        return false;
    }
    // Filter-driver bindings are exposed as "<adapter>-<driver>-0000".
    !lower
        .rsplit_once('-')
        .is_some_and(|(_, tail)| tail.len() == 4 && tail.bytes().all(|byte| byte.is_ascii_digit()))
}

static COMPACT_LAYOUT_ENABLED: AtomicBool = AtomicBool::new(false);
/// Native handle of the HORUS window while it is in compact mode (0 otherwise).
static COMPACT_WINDOW: AtomicIsize = AtomicIsize::new(0);
/// True while the compact bar sits on top of the Windows taskbar.
static TASKBAR_DOCKED: AtomicBool = AtomicBool::new(false);
/// True while that place is the room PixelPerch's dock keeps (see `pixelperch.rs`).
static IN_PIXELPERCH: AtomicBool = AtomicBool::new(false);
/// True while the bar is hidden because PixelPerch's dock is tucked away.
static TUCKED_WITH_DOCK: AtomicBool = AtomicBool::new(false);
/// The bar's height in that room, as `set_compact_layout` last set it.
static HEIGHT_IN_PIXELPERCH: AtomicU32 = AtomicU32::new(0);
/// Bumped on every window move while docked; lets a pending snap notice newer moves.
static DOCK_MOVE_GENERATION: AtomicU64 = AtomicU64::new(0);

/// Screen rectangle in physical pixels.
#[derive(Clone, Copy, Debug, PartialEq)]
struct ScreenRect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

/// Where a docked compact bar of `width` goes on `taskbar`: inset by `inset` on every
/// side, as tall as the taskbar allows, and kept inside it horizontally near `preferred_x`.
fn docked_bar_frame(taskbar: ScreenRect, preferred_x: i32, width: i32, inset: i32) -> (i32, i32, u32) {
    let height = ((taskbar.bottom - taskbar.top) - inset * 2).max(24);
    let min_x = taskbar.left + inset;
    let max_x = (taskbar.right - width - inset).max(min_x);
    (preferred_x.clamp(min_x, max_x), taskbar.top + inset, height as u32)
}

/// The horizontal taskbar (primary or secondary) whose center lies on the given monitor.
#[cfg(windows)]
fn taskbar_rect_within(monitor: ScreenRect) -> Option<ScreenRect> {
    use windows::{
        core::{w, PCWSTR},
        Win32::{
            Foundation::{HWND, RECT},
            UI::WindowsAndMessaging::{FindWindowExW, GetWindowRect},
        },
    };

    unsafe {
        for class in [w!("Shell_TrayWnd"), w!("Shell_SecondaryTrayWnd")] {
            let mut after: Option<HWND> = None;
            while let Ok(hwnd) = FindWindowExW(None, after, class, PCWSTR::null()) {
                if hwnd.is_invalid() {
                    break;
                }
                after = Some(hwnd);
                let mut rect = RECT::default();
                if GetWindowRect(hwnd, &mut rect).is_err() {
                    continue;
                }
                let center_x = (rect.left + rect.right) / 2;
                let center_y = (rect.top + rect.bottom) / 2;
                let horizontal = rect.right - rect.left > rect.bottom - rect.top;
                if horizontal
                    && (monitor.left..monitor.right).contains(&center_x)
                    && (monitor.top..monitor.bottom).contains(&center_y)
                {
                    return Some(ScreenRect { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
                }
            }
        }
    }
    None
}

/// Docking is skipped when the taskbar auto-hides: the bar would float over an empty edge.
#[cfg(windows)]
fn taskbar_auto_hides() -> bool {
    use windows::Win32::UI::Shell::{SHAppBarMessage, ABM_GETSTATE, APPBARDATA};
    let mut data = APPBARDATA {
        cbSize: std::mem::size_of::<APPBARDATA>() as u32,
        ..Default::default()
    };
    // ABS_AUTOHIDE = 1
    unsafe { SHAppBarMessage(ABM_GETSTATE, &mut data) & 1 != 0 }
}

/// Shell surfaces that open over the taskbar (Start, search, tray overflow, previews,
/// task view). The compact bar must stay below them, so they never trigger a re-raise.
#[cfg(windows)]
fn is_shell_flyout(hwnd: windows::Win32::Foundation::HWND) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::GetClassNameW;
    const FLYOUTS: [&str; 9] = [
        "Windows.UI.Core.CoreWindow",
        "Xaml_WindowedPopupClass",
        "TopLevelWindowForOverflowXamlIsland",
        "NotifyIconOverflowWindow",
        "TaskListThumbnailWnd",
        "XamlExplorerHostIslandWindow",
        "Shell_InputSwitchTopLevelWindow",
        "MultitaskingViewFrame",
        "ForegroundStaging",
    ];
    let mut buffer = [0u16; 128];
    let length = unsafe { GetClassNameW(hwnd, &mut buffer) };
    if length <= 0 {
        return false;
    }
    let class = String::from_utf16_lossy(&buffer[..length as usize]);
    FLYOUTS.contains(&class.as_str())
}

/// Puts the compact bar back on top unless a shell flyout is in front.
#[cfg(windows)]
fn raise_compact_window(foreground: windows::Win32::Foundation::HWND) {
    if !COMPACT_LAYOUT_ENABLED.load(Ordering::Acquire) || is_shell_flyout(foreground) {
        return;
    }
    let raw = COMPACT_WINDOW.load(Ordering::Acquire);
    if raw != 0 {
        let _ = keep_compact_window_above_taskbar(raw as *mut std::ffi::c_void);
    }
}

#[cfg(windows)]
unsafe extern "system" fn on_foreground_change(
    _hook: windows::Win32::UI::Accessibility::HWINEVENTHOOK,
    _event: u32,
    hwnd: windows::Win32::Foundation::HWND,
    _object: i32,
    _child: i32,
    _thread: u32,
    _time: u32,
) {
    raise_compact_window(hwnd);
}

/// Watches foreground changes system-wide (the taskbar raises itself whenever it is
/// clicked) and re-raises the compact bar without taking focus. While docked, a slow
/// timer also covers the taskbar coming forward on hover without a foreground change.
#[cfg(windows)]
fn start_taskbar_guard() {
    std::thread::spawn(|| unsafe {
        use windows::Win32::UI::{
            Accessibility::SetWinEventHook,
            WindowsAndMessaging::{
                DispatchMessageW, GetForegroundWindow, GetMessageW, SetTimer, TranslateMessage,
                EVENT_SYSTEM_FOREGROUND, MSG, WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS,
                WM_TIMER,
            },
        };

        let _hook = SetWinEventHook(
            EVENT_SYSTEM_FOREGROUND,
            EVENT_SYSTEM_FOREGROUND,
            None,
            Some(on_foreground_change),
            0,
            0,
            WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
        );
        let _timer = SetTimer(None, 0, 1_500, None);
        let mut message = MSG::default();
        while GetMessageW(&mut message, None, 0, 0).as_bool() {
            if message.message == WM_TIMER && TASKBAR_DOCKED.load(Ordering::Acquire) {
                raise_compact_window(GetForegroundWindow());
            }
            let _ = TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    });
}

#[cfg(windows)]
fn left_mouse_button_down() -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
    unsafe { (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16) & 0x8000 != 0 }
}

/// After the user lets go of a docked bar, put it back onto the taskbar.
#[cfg(windows)]
fn snap_docked_window(window: &tauri::Window, generation: u64) {
    let still_current = || {
        DOCK_MOVE_GENERATION.load(Ordering::Acquire) == generation && TASKBAR_DOCKED.load(Ordering::Acquire)
    };
    std::thread::sleep(Duration::from_millis(150));
    while still_current() && left_mouse_button_down() {
        std::thread::sleep(Duration::from_millis(60));
    }
    if !still_current() {
        return;
    }
    let (Ok(Some(monitor)), Ok(position), Ok(size)) = (window.current_monitor(), window.outer_position(), window.outer_size()) else {
        return;
    };
    let monitor_rect = monitor_rect(&monitor);
    if IN_PIXELPERCH.load(Ordering::Acquire) {
        pixelperch::move_to(monitor_rect);
        follow_pixelperch(window.app_handle());
        return;
    }
    let Some(taskbar) = taskbar_rect_within(monitor_rect) else {
        return;
    };
    let inset = (3.0 * monitor.scale_factor()).round() as i32;
    let (x, y, height) = docked_bar_frame(taskbar, position.x, size.width as i32, inset);
    if (x, y) != (position.x, position.y) {
        let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
    }
    if height != size.height {
        let _ = window.set_size(tauri::PhysicalSize::new(size.width, height));
    }
}

fn monitor_rect(monitor: &tauri::Monitor) -> ScreenRect {
    let (position, size) = (monitor.position(), monitor.size());
    ScreenRect {
        left: position.x,
        top: position.y,
        right: position.x + size.width as i32,
        bottom: position.y + size.height as i32,
    }
}

/// Space around the docked bar, in physical pixels.
fn dock_inset(scale: f64) -> i32 {
    (3.0 * scale).round() as i32
}

/// Hides the bar with PixelPerch's dock, or shows it again, without taking focus.
#[cfg(windows)]
fn tuck_with_dock(hwnd: *mut std::ffi::c_void, tucked: bool) {
    use windows::Win32::{
        Foundation::HWND,
        UI::WindowsAndMessaging::{ShowWindow, SW_HIDE, SW_SHOWNA},
    };
    if TUCKED_WITH_DOCK.swap(tucked, Ordering::AcqRel) != tucked {
        let _ = unsafe { ShowWindow(HWND(hwnd), if tucked { SW_HIDE } else { SW_SHOWNA }) };
    }
}

/// Keeps the locked bar in the room PixelPerch's dock has for it. Getting into that room
/// or out of it goes through `set_compact_layout`, which the frontend calls again.
#[cfg(windows)]
fn follow_pixelperch(app: &tauri::AppHandle) {
    static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
    let _guard = ONE_AT_A_TIME.lock();
    if !COMPACT_LAYOUT_ENABLED.load(Ordering::Acquire) {
        return;
    }
    let Some(window) = app.get_webview_window("main") else { return };
    // Hidden by the user: it stays in the tray.
    if !TUCKED_WITH_DOCK.load(Ordering::Acquire) && !window.is_visible().unwrap_or(false) {
        return;
    }
    let (Ok(hwnd), Ok(Some(monitor)), Ok(position), Ok(size)) =
        (window.hwnd(), window.current_monitor(), window.outer_position(), window.inner_size())
    else {
        return;
    };
    let was_in = IN_PIXELPERCH.load(Ordering::Acquire);
    let Some(slot) = pixelperch::slot_on(monitor_rect(&monitor)) else {
        if was_in && !pixelperch::waiting() && !left_mouse_button_down() {
            let _ = app.emit("taskbar-lock-changed", ());
        }
        return;
    };
    let rect = slot.rect();
    let inset = dock_inset(monitor.scale_factor());
    let width = rect.right - rect.left - inset * 2;
    let (x, y, height) = docked_bar_frame(rect, rect.left, width, inset);
    // The smallest height the window may have is set there too.
    if !was_in || height != HEIGHT_IN_PIXELPERCH.load(Ordering::Acquire) {
        let _ = app.emit("taskbar-lock-changed", ());
        return;
    }
    if !slot.shown {
        tuck_with_dock(hwnd.0, true);
        return;
    }
    // While it is dragged, its place is found on release.
    if !left_mouse_button_down() && (x, y) != (position.x, position.y) {
        let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
    }
    if TUCKED_WITH_DOCK.load(Ordering::Acquire) {
        tuck_with_dock(hwnd.0, false);
        publish_monitoring_state(app, true);
    }
    if (width as u32, height) != (size.width, size.height) {
        let _ = window.set_size(tauri::PhysicalSize::new(width as u32, height));
    }
    raise_compact_window(unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() });
}

#[cfg(windows)]
fn keep_compact_window_above_taskbar(hwnd: *mut std::ffi::c_void) -> Result<(), String> {
    use windows::Win32::{
        Foundation::HWND,
        UI::WindowsAndMessaging::{
            IsWindowVisible, SetWindowPos, HWND_TOPMOST, SWP_NOMOVE, SWP_NOSIZE, SWP_NOACTIVATE,
            SWP_SHOWWINDOW,
        },
    };

    // A bar the user sent to the tray stays there; SWP_SHOWWINDOW would bring it back.
    if !unsafe { IsWindowVisible(HWND(hwnd)) }.as_bool() {
        return Ok(());
    }
    unsafe {
        SetWindowPos(
            HWND(hwnd),
            Some(HWND_TOPMOST),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
        )
        .map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[derive(Clone)]
struct HardwareInfo {
    cpu_model: String,
    gpu_model: String,
    gpu_memory_bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProcessSample {
    pid: u32,
    name: String,
    cpu_percent: f32,
    memory_bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DiskSample {
    name: String,
    mount_point: String,
    total_bytes: u64,
    available_bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowsEventRecord {
    id: String,
    kind: String,
    category: String,
    event_id: String,
    channel: String,
    source: String,
    summary: String,
    message: String,
    timestamp: String,
    count: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CoreSnapshot {
    timestamp_ms: u128,
    host_name: String,
    operating_system: String,
    uptime_seconds: u64,
    cpu_percent: f32,
    logical_cpu_count: usize,
    per_cpu_percent: Vec<f32>,
    cpu_model: String,
    gpu_model: String,
    gpu_memory_bytes: u64,
    gpu_memory_used_bytes: u64,
    gpu_percent: f32,
    total_memory_bytes: u64,
    used_memory_bytes: u64,
    total_swap_bytes: u64,
    used_swap_bytes: u64,
    received_bytes: u64,
    transmitted_bytes: u64,
    disk_read_bytes_per_sec: u64,
    disk_write_bytes_per_sec: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProcessSnapshot {
    timestamp_ms: u128,
    process_count: usize,
    top_processes: Vec<ProcessSample>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DiskSnapshot {
    timestamp_ms: u128,
    disks: Vec<DiskSample>,
}

fn collect_core_snapshot(state: &TelemetryState) -> Result<CoreSnapshot, String> {
    let mut system = state
        .core_system
        .lock()
        .map_err(|_| "Telemetry state is unavailable".to_string())?;
    system.refresh_cpu_usage();
    system.refresh_memory();

    let logical_cpu_count = system.cpus().len();
    let mut networks = state
        .networks
        .lock()
        .map_err(|_| "Network telemetry state is unavailable".to_string())?;
    networks.refresh(true);
    let sum_traffic = |counted: &dyn Fn(&str) -> bool| {
        networks
            .iter()
            .filter(|(name, _)| counted(name.as_str()))
            .fold((0u64, 0u64), |(received, transmitted), (_, network)| {
                (
                    received.saturating_add(network.received()),
                    transmitted.saturating_add(network.transmitted()),
                )
            })
    };
    let has_counted_interface = networks
        .keys()
        .any(|name| is_counted_network_interface(name));
    // If every adapter looks virtual (unusual naming), fall back to all of them
    // rather than reporting a silent zero.
    let (received_bytes, transmitted_bytes) = if has_counted_interface {
        sum_traffic(&is_counted_network_interface)
    } else {
        sum_traffic(&|_| true)
    };
    let counters = &state.counters;

    Ok(CoreSnapshot {
        timestamp_ms: now_millis()?,
        host_name: System::host_name().unwrap_or_else(|| "Unknown host".to_string()),
        operating_system: System::long_os_version()
            .unwrap_or_else(|| "Unknown Windows version".to_string()),
        uptime_seconds: System::uptime(),
        cpu_percent: system.global_cpu_usage().clamp(0.0, 100.0),
        logical_cpu_count,
        per_cpu_percent: system.cpus().iter().map(|cpu| cpu.cpu_usage()).collect(),
        cpu_model: state.hardware.cpu_model.clone(),
        gpu_model: state.hardware.gpu_model.clone(),
        gpu_memory_bytes: state.hardware.gpu_memory_bytes,
        gpu_memory_used_bytes: counters
            .gpu_memory_used_bytes
            .load(Ordering::Relaxed)
            .min(state.hardware.gpu_memory_bytes),
        gpu_percent: f32::from_bits(counters.gpu_percent.load(Ordering::Relaxed)),
        total_memory_bytes: system.total_memory(),
        used_memory_bytes: system.used_memory(),
        total_swap_bytes: system.total_swap(),
        used_swap_bytes: system.used_swap(),
        received_bytes,
        transmitted_bytes,
        disk_read_bytes_per_sec: counters.disk_read_bytes_per_sec.load(Ordering::Relaxed),
        disk_write_bytes_per_sec: counters.disk_write_bytes_per_sec.load(Ordering::Relaxed),
    })
}

#[tauri::command]
async fn get_core_snapshot(app: tauri::AppHandle) -> Result<CoreSnapshot, String> {
    run_telemetry_job(app, collect_core_snapshot).await
}

fn collect_process_snapshot(state: &TelemetryState) -> Result<ProcessSnapshot, String> {
    let mut system = state
        .process_system
        .lock()
        .map_err(|_| "Process telemetry state is unavailable".to_string())?;
    // Only CPU and memory are displayed, so skip disk counters, executable
    // paths and command lines on every refresh.
    system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing().with_cpu().with_memory(),
    );
    let cpu_divisor = system.cpus().len().max(1) as f32;
    let mut top_processes = system
        .processes()
        .iter()
        .map(|(pid, process)| ProcessSample {
            pid: pid.as_u32(),
            name: process.name().to_string_lossy().into_owned(),
            cpu_percent: (process.cpu_usage() / cpu_divisor).clamp(0.0, 100.0),
            memory_bytes: process.memory(),
        })
        .collect::<Vec<_>>();
    top_processes.sort_by(|left, right| {
        right
            .cpu_percent
            .total_cmp(&left.cpu_percent)
            .then_with(|| right.memory_bytes.cmp(&left.memory_bytes))
    });
    top_processes.truncate(7);

    Ok(ProcessSnapshot {
        timestamp_ms: now_millis()?,
        process_count: system.processes().len(),
        top_processes,
    })
}

#[tauri::command]
async fn get_process_snapshot(app: tauri::AppHandle) -> Result<ProcessSnapshot, String> {
    run_telemetry_job(app, collect_process_snapshot).await
}

fn collect_disk_snapshot(state: &TelemetryState) -> Result<DiskSnapshot, String> {
    let mut disks = state
        .disks
        .lock()
        .map_err(|_| "Storage telemetry state is unavailable".to_string())?;
    disks.refresh(true);
    let disk_samples = disks
        .iter()
        .map(|disk| DiskSample {
            name: disk.name().to_string_lossy().into_owned(),
            mount_point: disk.mount_point().to_string_lossy().into_owned(),
            total_bytes: disk.total_space(),
            available_bytes: disk.available_space(),
        })
        .collect();

    Ok(DiskSnapshot {
        timestamp_ms: now_millis()?,
        disks: disk_samples,
    })
}

#[tauri::command]
async fn get_disk_snapshot(app: tauri::AppHandle) -> Result<DiskSnapshot, String> {
    run_telemetry_job(app, collect_disk_snapshot).await
}

/// Hardware facts that do not change while HORUS runs. Collected once, on first request,
/// on a background thread.
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct HardwareDetails {
    /// Processor base clock in MHz (Task Manager's "Base speed").
    cpu_base_mhz: Option<u32>,
    gpu_driver_version: Option<String>,
    /// e.g. "DX12 (FL 12.1)"
    gpu_feature_level: Option<String>,
    memory_slots_used: Option<u32>,
    memory_slots_total: Option<u32>,
    /// e.g. "DDR5"
    memory_type: Option<String>,
    memory_speed_mts: Option<u32>,
    drives: Vec<DriveDetails>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DriveDetails {
    /// Drive letter only, e.g. "C".
    letter: String,
    /// "SSD" or "HDD" when Windows knows it.
    media_type: Option<String>,
    /// "NVMe", "SATA", "USB", ...
    bus_type: Option<String>,
}

/// Local and public IPv4 address, read only when the user reveals them.
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct NetworkIdentity {
    local_ip: Option<String>,
    public_ip: Option<String>,
}

static HARDWARE_DETAILS: OnceLock<HardwareDetails> = OnceLock::new();

fn memory_type_name(smbios_type: u64) -> Option<&'static str> {
    match smbios_type {
        20 => Some("DDR"),
        21 => Some("DDR2"),
        24 => Some("DDR3"),
        26 => Some("DDR4"),
        27 => Some("LPDDR"),
        28 => Some("LPDDR2"),
        29 => Some("LPDDR3"),
        30 => Some("LPDDR4"),
        34 => Some("DDR5"),
        35 => Some("LPDDR5"),
        _ => None,
    }
}

/// D3D_FEATURE_LEVEL values encode major/minor in nibbles (0xc100 = 12.1).
fn format_feature_level(level: i32) -> String {
    format!("DX12 (FL {}.{})", (level >> 12) & 0xf, (level >> 8) & 0xf)
}

fn json_text(value: &serde_json::Value, key: &str) -> Option<String> {
    value
        .get(key)?
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty() && *text != "Unspecified")
        .map(str::to_string)
}

fn json_count(value: &serde_json::Value, key: &str) -> Option<u32> {
    value
        .get(key)?
        .as_u64()
        .filter(|count| *count > 0)
        .and_then(|count| u32::try_from(count).ok())
}

/// Parses the JSON written by the hardware PowerShell probe. Missing or odd fields
/// simply stay `None`, so one failing query never hides the others.
fn parse_hardware_details(json: &str) -> HardwareDetails {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(json.trim()) else {
        return HardwareDetails::default();
    };
    let drives = match value.get("drives") {
        Some(serde_json::Value::Array(items)) => items.iter().collect::<Vec<_>>(),
        Some(item @ serde_json::Value::Object(_)) => vec![item],
        _ => Vec::new(),
    };
    HardwareDetails {
        cpu_base_mhz: json_count(&value, "cpuBaseMhz"),
        gpu_driver_version: json_text(&value, "driver"),
        gpu_feature_level: None,
        memory_slots_used: json_count(&value, "slotsUsed"),
        memory_slots_total: json_count(&value, "slotsTotal"),
        memory_type: value
            .get("memoryType")
            .and_then(serde_json::Value::as_u64)
            .and_then(memory_type_name)
            .map(str::to_string),
        memory_speed_mts: json_count(&value, "speed"),
        drives: drives
            .into_iter()
            .filter_map(|drive| {
                let letter = json_text(drive, "letter")?;
                Some(DriveDetails {
                    letter: letter.trim_end_matches([':', '\\']).to_uppercase(),
                    media_type: json_text(drive, "media"),
                    bus_type: json_text(drive, "bus"),
                })
            })
            .collect(),
    }
}

fn parse_network_identity(json: &str) -> NetworkIdentity {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(json.trim()) else {
        return NetworkIdentity::default();
    };
    let address = |key: &str| {
        json_text(&value, key).filter(|text| text.parse::<std::net::IpAddr>().is_ok())
    };
    NetworkIdentity {
        local_ip: address("local"),
        public_ip: address("public"),
    }
}

#[cfg(windows)]
fn run_powershell(script: &str) -> Option<String> {
    let system_root = std::env::var_os("SystemRoot").map(PathBuf::from)?;
    let executable = system_root
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    let mut command = Command::new(executable);
    command.args(["-NoProfile", "-NonInteractive", "-Command", script]);
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    command
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| String::from_utf8_lossy(&output.stdout).into_owned())
}

#[cfg(windows)]
const HARDWARE_PROBE: &str = r#"$OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $r=[ordered]@{}
try { $gpu=Get-ChildItem -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}' -ErrorAction Stop | ForEach-Object { $p=Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue; $m=$p.PSObject.Properties['HardwareInformation.qwMemorySize']; if($p.DriverDesc){ [PSCustomObject]@{Version=[string]$p.DriverVersion; Memory=if($m){[uint64]$m.Value}else{[uint64]0}} } } | Sort-Object Memory -Descending | Select-Object -First 1; $r.driver=$gpu.Version } catch {}
try { $r.cpuBaseMhz=[int](Get-CimInstance Win32_Processor -ErrorAction Stop | Select-Object -First 1).MaxClockSpeed } catch {}
try { $mods=@(Get-CimInstance Win32_PhysicalMemory -ErrorAction Stop); $r.slotsUsed=$mods.Count; $r.memoryType=[int]($mods | Select-Object -First 1).SMBIOSMemoryType; $r.speed=[int](($mods | Measure-Object ConfiguredClockSpeed -Maximum).Maximum); $r.slotsTotal=[int]((Get-CimInstance Win32_PhysicalMemoryArray -ErrorAction Stop | Where-Object Use -eq 3 | Measure-Object MemoryDevices -Sum).Sum) } catch {}
try { $disks=@{}; Get-PhysicalDisk -ErrorAction Stop | ForEach-Object { $disks[[string]$_.DeviceId]=$_ }; $r.drives=@(Get-Partition -ErrorAction Stop | Where-Object { [string]$_.DriveLetter -match '^[A-Za-z]$' } | ForEach-Object { $d=$disks[[string]$_.DiskNumber]; [ordered]@{ letter=[string]$_.DriveLetter; media=[string]$d.MediaType; bus=[string]$d.BusType } }) } catch {}
$r | ConvertTo-Json -Compress -Depth 4"#;

#[cfg(windows)]
const NETWORK_PROBE: &str = r#"$OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $r=[ordered]@{}
try { $c=Get-NetIPConfiguration -ErrorAction Stop | Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.Status -eq 'Up' } | Select-Object -First 1; $r.local=[string](@($c.IPv4Address)[0].IPAddress) } catch {}
try { [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; $r.public=([string](Invoke-RestMethod -Uri 'https://api.ipify.org' -TimeoutSec 6 -UseBasicParsing)).Trim() } catch {}
$r | ConvertTo-Json -Compress"#;

/// Highest Direct3D 12 feature level of the hardware adapter with the most dedicated
/// memory (the same GPU HORUS names in the dashboard).
#[cfg(windows)]
fn query_gpu_feature_level() -> Option<String> {
    use windows::Win32::Graphics::{
        Direct3D::{
            D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_12_0,
            D3D_FEATURE_LEVEL_12_1, D3D_FEATURE_LEVEL_12_2,
        },
        Direct3D12::{
            D3D12CreateDevice, ID3D12Device, D3D12_FEATURE_DATA_FEATURE_LEVELS,
            D3D12_FEATURE_FEATURE_LEVELS,
        },
        Dxgi::{CreateDXGIFactory1, IDXGIAdapter1, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE},
    };

    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1().ok()?;
        let mut best: Option<(IDXGIAdapter1, usize)> = None;
        let mut index = 0u32;
        while let Ok(adapter) = factory.EnumAdapters1(index) {
            index += 1;
            let Ok(description) = adapter.GetDesc1() else {
                continue;
            };
            if description.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0 {
                continue;
            }
            if best
                .as_ref()
                .is_none_or(|(_, memory)| description.DedicatedVideoMemory > *memory)
            {
                best = Some((adapter, description.DedicatedVideoMemory));
            }
        }
        let (adapter, _) = best?;
        let mut device: Option<ID3D12Device> = None;
        D3D12CreateDevice(&adapter, D3D_FEATURE_LEVEL_11_0, &mut device).ok()?;
        let device = device?;
        let requested = [
            D3D_FEATURE_LEVEL_12_2,
            D3D_FEATURE_LEVEL_12_1,
            D3D_FEATURE_LEVEL_12_0,
            D3D_FEATURE_LEVEL_11_1,
            D3D_FEATURE_LEVEL_11_0,
        ];
        let mut levels = D3D12_FEATURE_DATA_FEATURE_LEVELS {
            NumFeatureLevels: requested.len() as u32,
            pFeatureLevelsRequested: requested.as_ptr(),
            MaxSupportedFeatureLevel: D3D_FEATURE_LEVEL_11_0,
        };
        device
            .CheckFeatureSupport(
                D3D12_FEATURE_FEATURE_LEVELS,
                (&mut levels as *mut D3D12_FEATURE_DATA_FEATURE_LEVELS).cast(),
                std::mem::size_of::<D3D12_FEATURE_DATA_FEATURE_LEVELS>() as u32,
            )
            .ok()?;
        Some(format_feature_level(levels.MaxSupportedFeatureLevel.0))
    }
}

#[cfg(windows)]
fn collect_hardware_details() -> HardwareDetails {
    let mut details = run_powershell(HARDWARE_PROBE)
        .map(|output| parse_hardware_details(&output))
        .unwrap_or_default();
    details.gpu_feature_level = query_gpu_feature_level();
    details
}

#[cfg(not(windows))]
fn collect_hardware_details() -> HardwareDetails {
    HardwareDetails::default()
}

#[cfg(windows)]
fn query_network_identity() -> NetworkIdentity {
    run_powershell(NETWORK_PROBE)
        .map(|output| parse_network_identity(&output))
        .unwrap_or_default()
}

#[cfg(not(windows))]
fn query_network_identity() -> NetworkIdentity {
    NetworkIdentity::default()
}

#[tauri::command]
async fn get_hardware_details() -> Result<HardwareDetails, String> {
    tauri::async_runtime::spawn_blocking(|| HARDWARE_DETAILS.get_or_init(collect_hardware_details).clone())
        .await
        .map_err(|error| format!("Hardware probe failed: {error}"))
}

/// Reads the addresses on demand only: the public address needs one HTTPS request
/// to api.ipify.org, which is sent only when the user reveals the addresses.
#[tauri::command]
async fn get_network_identity() -> Result<NetworkIdentity, String> {
    tauri::async_runtime::spawn_blocking(query_network_identity)
        .await
        .map_err(|error| format!("Network identity probe failed: {error}"))
}

fn parse_gpu_info(value: &str) -> Option<(String, u64)> {
    let mut fields = value.trim().splitn(2, '\t');
    let name = fields.next()?.trim();
    let memory = fields.next()?.trim().parse::<u64>().ok()?;
    (!name.is_empty()).then(|| (name.to_string(), memory))
}

#[cfg(windows)]
fn query_windows_gpu() -> (String, u64) {
    let Some(system_root) = std::env::var_os("SystemRoot").map(PathBuf::from) else {
        return ("Unknown GPU".to_string(), 0);
    };
    let executable = system_root
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    let script = r#"$OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $items=Get-ChildItem -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}' -ErrorAction SilentlyContinue | ForEach-Object { $p=Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue; $m=$p.PSObject.Properties['HardwareInformation.qwMemorySize']; if($p.DriverDesc){ [PSCustomObject]@{Name=[string]$p.DriverDesc; Memory=if($m){[uint64]$m.Value}else{[uint64]0}} } }; $gpu=$items | Sort-Object Memory -Descending | Select-Object -First 1; if($gpu){ Write-Output ($gpu.Name + [char]9 + $gpu.Memory) }"#;
    let mut command = Command::new(executable);
    command.args(["-NoProfile", "-NonInteractive", "-Command", script]);
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    command
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| parse_gpu_info(&String::from_utf8_lossy(&output.stdout)))
        .unwrap_or_else(|| ("Unknown GPU".to_string(), 0))
}

/// Reads every instance of a PDH counter as (instance name, value) pairs.
/// Instances whose value is not valid yet (e.g. the first sample of a rate
/// counter) are skipped.
#[cfg(windows)]
unsafe fn read_counter_items(
    counter: windows::Win32::System::Performance::PDH_HCOUNTER,
) -> Vec<(String, f64)> {
    use windows::Win32::{
        Foundation::ERROR_SUCCESS,
        System::Performance::{
            PdhGetFormattedCounterArrayW, PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE,
            PDH_MORE_DATA,
        },
    };

    if counter.0.is_null() {
        return Vec::new();
    }
    let mut buffer_size = 0u32;
    let mut item_count = 0u32;
    let status = PdhGetFormattedCounterArrayW(
        counter,
        PDH_FMT_DOUBLE,
        &mut buffer_size,
        &mut item_count,
        None,
    );
    if status != PDH_MORE_DATA || buffer_size == 0 || item_count == 0 {
        return Vec::new();
    }
    let word_size = std::mem::size_of::<usize>();
    let mut storage = vec![0usize; (buffer_size as usize).div_ceil(word_size)];
    let items = storage.as_mut_ptr().cast::<PDH_FMT_COUNTERVALUE_ITEM_W>();
    if PdhGetFormattedCounterArrayW(
        counter,
        PDH_FMT_DOUBLE,
        &mut buffer_size,
        &mut item_count,
        Some(items),
    ) != ERROR_SUCCESS.0
    {
        return Vec::new();
    }
    std::slice::from_raw_parts(items, item_count as usize)
        .iter()
        .filter_map(|item| {
            let value = item.FmtValue.Anonymous.doubleValue;
            (item.FmtValue.CStatus == ERROR_SUCCESS.0 && value.is_finite() && value >= 0.0)
                .then(|| (item.szName.to_string().unwrap_or_default(), value))
        })
        .collect()
}

/// Background sampler for Windows performance counters:
/// - GPU engine utilization (busiest engine) and dedicated GPU memory
/// - Physical disk read/write throughput (`PhysicalDisk(_Total)`), which only
///   counts real storage I/O, unlike per-process I/O counters that also include
///   network and device traffic.
#[cfg(windows)]
fn start_counter_sampler(samples: Arc<CounterSamples>, monitoring_active: Arc<AtomicBool>) {
    std::thread::spawn(move || unsafe {
        use windows::{
            core::PCWSTR,
            Win32::{
                Foundation::ERROR_SUCCESS,
                System::Performance::{
                    PdhAddEnglishCounterW, PdhCollectQueryData, PdhOpenQueryW, PDH_HCOUNTER,
                    PDH_HQUERY,
                },
            },
        };

        let mut query = PDH_HQUERY::default();
        if PdhOpenQueryW(PCWSTR::null(), 0, &mut query) != ERROR_SUCCESS.0 {
            return;
        }
        let add_counter = |path: &str| {
            let wide = path
                .encode_utf16()
                .chain(std::iter::once(0))
                .collect::<Vec<_>>();
            let mut counter = PDH_HCOUNTER::default();
            if PdhAddEnglishCounterW(query, PCWSTR(wide.as_ptr()), 0, &mut counter)
                != ERROR_SUCCESS.0
            {
                return PDH_HCOUNTER::default();
            }
            counter
        };
        let gpu_engine_counter = add_counter("\\GPU Engine(*)\\Utilization Percentage");
        let gpu_memory_counter = add_counter("\\GPU Adapter Memory(*)\\Dedicated Usage");
        let disk_read_counter = add_counter("\\PhysicalDisk(_Total)\\Disk Read Bytes/sec");
        let disk_write_counter = add_counter("\\PhysicalDisk(_Total)\\Disk Write Bytes/sec");

        let mut baseline_ready = false;
        loop {
            if !monitoring_active.load(Ordering::Relaxed) {
                samples.reset();
                baseline_ready = false;
                std::thread::sleep(Duration::from_millis(250));
                continue;
            }
            if PdhCollectQueryData(query) != ERROR_SUCCESS.0 {
                std::thread::sleep(Duration::from_secs(1));
                continue;
            }
            if !baseline_ready {
                // Rate counters need two collections; take a fresh baseline after
                // a pause so paused time is not averaged into the first value.
                baseline_ready = true;
                std::thread::sleep(Duration::from_secs(1));
                continue;
            }

            let gpu_memory_used = read_counter_items(gpu_memory_counter)
                .into_iter()
                .fold(0u64, |total, (_, value)| total.saturating_add(value as u64));
            samples
                .gpu_memory_used_bytes
                .store(gpu_memory_used, Ordering::Relaxed);

            let mut engines = HashMap::<String, f64>::new();
            for (name, value) in read_counter_items(gpu_engine_counter) {
                let engine = name
                    .find("_luid_")
                    .map(|start| name[start + 1..].to_string())
                    .unwrap_or(name);
                *engines.entry(engine).or_default() += value;
            }
            let busiest_engine = engines
                .into_values()
                .fold(0.0_f64, f64::max)
                .clamp(0.0, 100.0) as f32;
            samples
                .gpu_percent
                .store(busiest_engine.to_bits(), Ordering::Relaxed);

            let sum_rate = |counter| {
                read_counter_items(counter)
                    .into_iter()
                    .fold(0u64, |total, (_, value)| total.saturating_add(value.round() as u64))
            };
            samples
                .disk_read_bytes_per_sec
                .store(sum_rate(disk_read_counter), Ordering::Relaxed);
            samples
                .disk_write_bytes_per_sec
                .store(sum_rate(disk_write_counter), Ordering::Relaxed);

            std::thread::sleep(Duration::from_secs(1));
        }
    });
}

#[cfg(not(windows))]
fn start_counter_sampler(_samples: Arc<CounterSamples>, _monitoring_active: Arc<AtomicBool>) {}

#[cfg(not(windows))]
fn query_windows_gpu() -> (String, u64) {
    ("Unknown GPU".to_string(), 0)
}

fn decode_utf16_le(bytes: &[u8]) -> Result<String, String> {
    if !bytes.len().is_multiple_of(2) {
        return Err("Windows Event Log returned malformed Unicode output".to_string());
    }
    let words = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|chunk| u16::from_le_bytes(*chunk))
        .collect::<Vec<_>>();
    String::from_utf16(&words)
        .map(|value| value.trim_start_matches('\u{feff}').to_string())
        .map_err(|error| format!("Windows Event Log output could not be decoded: {error}"))
}

fn extract_tag_text(source: &str, tag: &str) -> Option<String> {
    let opening = format!("<{tag}");
    let start = source.find(&opening)?;
    let content_start = source[start..].find('>')? + start + 1;
    let closing = format!("</{tag}>");
    let content_end = source[content_start..].find(&closing)? + content_start;
    Some(source[content_start..content_end].to_string())
}

fn extract_attribute(source: &str, tag: &str, attribute: &str) -> Option<String> {
    let opening = format!("<{tag} ");
    let start = source.find(&opening)?;
    let tag_end = source[start..].find('>')? + start;
    let element = &source[start..tag_end];
    for quote in ['\'', '"'] {
        let needle = format!("{attribute}={quote}");
        if let Some(value_start) = element.find(&needle) {
            let value_start = value_start + needle.len();
            let value_end = element[value_start..].find(quote)? + value_start;
            return Some(element[value_start..value_end].to_string());
        }
    }
    None
}

fn clean_event_message(value: &str) -> String {
    let decoded = value
        .replace("&#13;", " ")
        .replace("&#10;", " ")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&");
    let normalized = decoded.split_whitespace().collect::<Vec<_>>().join(" ");
    if normalized.chars().count() > 260 {
        format!("{}…", normalized.chars().take(259).collect::<String>())
    } else {
        normalized
    }
}

fn event_category(channel: &str, source: &str) -> &'static str {
    if channel == "Application" {
        return "app";
    }
    let source = source.to_ascii_lowercase();
    if [
        "whea", "disk", "ntfs", "storahci", "stornvme", "nvme", "display", "dxgkrnl",
    ]
    .iter()
    .any(|needle| source.contains(needle))
    {
        "hardware"
    } else {
        "os"
    }
}

fn is_curated_event(channel: &str, source: &str, event_id: &str, kind: &str) -> bool {
    if channel != "System" {
        return true;
    }
    if kind == "critical" {
        return true;
    }
    let source = source.to_ascii_lowercase();
    let event_id = event_id.trim();
    source.contains("whea")
        || source == "disk"
        || source.contains("storahci")
        || source.contains("stornvme")
        || source.contains("ntfs")
        || source.contains("display")
        || source.contains("resource-exhaustion")
        || (source.contains("kernel-power") && event_id == "41")
        || (source == "eventlog" && event_id == "6008")
        || (source.contains("systemerrorreporting") && event_id == "1001")
        || (source.contains("service control manager")
            && matches!(
                event_id,
                "7000" | "7001" | "7009" | "7011" | "7022" | "7023" | "7024" | "7031" | "7034"
            ))
}

fn event_summary(channel: &str, source: &str, event_id: &str, kind: &str) -> String {
    let provider = source.to_ascii_lowercase();
    match event_id.trim() {
        "41" if provider.contains("kernel-power") => {
            "The system restarted without a clean shutdown.".to_string()
        }
        "6008" if provider == "eventlog" => {
            "The previous system shutdown was unexpected.".to_string()
        }
        "1001" if provider.contains("systemerrorreporting") => {
            "Windows recorded a system bug check.".to_string()
        }
        "17" | "18" | "19" | "20" | "46" | "47" if provider.contains("whea") => {
            "Windows detected a hardware reliability fault.".to_string()
        }
        "7" if provider == "disk" => "A storage device reported a bad block.".to_string(),
        "51" if provider == "disk" => "A storage paging operation failed.".to_string(),
        "129" if provider.contains("stor") => {
            "A storage request timed out and was reset.".to_string()
        }
        "153" if provider == "disk" => "A storage I/O operation had to be retried.".to_string(),
        "55" | "98" | "140" if provider.contains("ntfs") => {
            "Windows detected a file-system integrity problem.".to_string()
        }
        "4101" if provider.contains("display") => {
            "The display driver stopped responding and recovered.".to_string()
        }
        "2004" if provider.contains("resource-exhaustion") => {
            "Windows detected resource or memory exhaustion.".to_string()
        }
        "7000" | "7001" | "7009" | "7011" | "7022" | "7023" | "7024"
            if provider.contains("service control manager") =>
        {
            "A Windows service could not start or respond.".to_string()
        }
        "7031" | "7034" if provider.contains("service control manager") => {
            "A Windows service terminated unexpectedly.".to_string()
        }
        "20" | "25" | "31" | "34" if provider.contains("windowsupdate") => {
            "A Windows Update operation failed.".to_string()
        }
        _ if provider.contains("diagnostics-performance")
            && event_id
                .trim()
                .parse::<u16>()
                .is_ok_and(|id| (100..=199).contains(&id)) =>
        {
            "Windows detected degraded startup or shutdown performance.".to_string()
        }
        "1000" if channel == "Application" => {
            "An application stopped working unexpectedly.".to_string()
        }
        "1026" if channel == "Application" => {
            "A .NET application ended with an unhandled exception.".to_string()
        }
        _ => format!("{source} reported a {kind} event."),
    }
}

fn parse_windows_events(xml: &str, channel: &str) -> Vec<WindowsEventRecord> {
    xml.split("<Event ")
        .skip(1)
        .filter_map(|event| {
            let level = extract_tag_text(event, "Level")?;
            let event_id = extract_tag_text(event, "EventID").unwrap_or_else(|| "0".to_string());
            let record_id =
                extract_tag_text(event, "EventRecordID").unwrap_or_else(|| event_id.clone());
            let source =
                extract_attribute(event, "Provider", "Name").unwrap_or_else(|| channel.to_string());
            let timestamp = extract_attribute(event, "TimeCreated", "SystemTime")?;
            let message = extract_tag_text(event, "Message")
                .map(|value| clean_event_message(&value))
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| format!("Windows event {event_id}"));
            let kind = match level.trim() {
                "1" => "critical",
                "2" => "error",
                "3" => "warning",
                _ => return None,
            };
            if !is_curated_event(channel, &source, &event_id, kind) {
                return None;
            }
            Some(WindowsEventRecord {
                id: format!("{channel}-{record_id}"),
                kind: kind.to_string(),
                category: event_category(channel, &source).to_string(),
                event_id: event_id.clone(),
                channel: channel.to_string(),
                summary: event_summary(channel, &source, &event_id, kind),
                source,
                message,
                timestamp,
                count: 1,
            })
        })
        .collect()
}

fn query_windows_event_log(channel: &str, count: usize) -> Result<Vec<WindowsEventRecord>, String> {
    let system_root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .ok_or_else(|| "Windows system directory is unavailable".to_string())?;
    let executable = system_root.join("System32").join("wevtutil.exe");
    let count_arg = format!("/c:{count}");
    let mut command = Command::new(executable);
    command.args([
        "qe",
        channel,
        "/q:*[System[(Level=1 or Level=2 or Level=3)]]",
        count_arg.as_str(),
        "/rd:true",
        "/f:RenderedXml",
        "/uni:true",
    ]);
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    let output = command
        .output()
        .map_err(|error| format!("Windows Event Log could not be queried: {error}"))?;
    if !output.status.success() {
        return Err(format!(
            "Windows Event Log query failed for {channel}: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(parse_windows_events(
        &decode_utf16_le(&output.stdout)?,
        channel,
    ))
}

fn group_windows_events(events: Vec<WindowsEventRecord>) -> Vec<WindowsEventRecord> {
    let mut grouped = Vec::<WindowsEventRecord>::new();
    let mut group_indexes = HashMap::<String, usize>::new();
    for event in events {
        let key = format!(
            "{}\u{1f}{}\u{1f}{}",
            event.channel.to_ascii_lowercase(),
            event.source.to_ascii_lowercase(),
            event.event_id
        );
        if let Some(index) = group_indexes.get(&key).copied() {
            grouped[index].count += 1;
        } else {
            group_indexes.insert(key, grouped.len());
            grouped.push(event);
        }
    }
    grouped
}

fn collect_windows_events(_state: &TelemetryState) -> Result<Vec<WindowsEventRecord>, String> {
    // Query all channels in parallel; the slowest channel bounds the total time.
    let (system_events, optional_events) = std::thread::scope(|scope| {
        let optional = [
            ("Application", 60),
            ("Microsoft-Windows-WindowsUpdateClient/Operational", 30),
            ("Microsoft-Windows-Diagnostics-Performance/Operational", 20),
        ]
        .map(|(channel, count)| scope.spawn(move || query_windows_event_log(channel, count)));
        let system = query_windows_event_log("System", 120);
        let optional = optional
            .into_iter()
            .filter_map(|handle| handle.join().ok().and_then(Result::ok))
            .flatten()
            .collect::<Vec<_>>();
        (system, optional)
    });
    let mut events = system_events?;
    events.extend(optional_events);
    events.sort_by(|left, right| right.timestamp.cmp(&left.timestamp));
    let mut grouped = group_windows_events(events);
    grouped.truncate(80);
    Ok(grouped)
}

#[tauri::command]
async fn get_windows_events(app: tauri::AppHandle) -> Result<Vec<WindowsEventRecord>, String> {
    run_telemetry_job(app, collect_windows_events).await
}

#[tauri::command]
fn set_monitoring_active(state: tauri::State<'_, TelemetryState>, active: bool) {
    state.monitoring_active.store(active, Ordering::Relaxed);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_rendered_windows_event_xml() {
        let xml = "<Event xmlns='event'><System><Provider Name='Disk'/><EventID>7</EventID><Level>3</Level><TimeCreated SystemTime='2026-09-17T08:15:00Z'/><EventRecordID>42</EventRecordID></System><RenderingInfo><Message>Disk warning&#13;&#10;Check cable &amp; retry.</Message></RenderingInfo></Event>";
        let events = parse_windows_events(xml, "System");

        assert_eq!(events.len(), 1);
        assert_eq!(events[0].id, "System-42");
        assert_eq!(events[0].kind, "warning");
        assert_eq!(events[0].category, "hardware");
        assert_eq!(events[0].event_id, "7");
        assert_eq!(events[0].channel, "System");
        assert_eq!(events[0].source, "Disk");
        assert_eq!(events[0].summary, "A storage device reported a bad block.");
        assert_eq!(events[0].message, "Disk warning Check cable & retry.");
        assert_eq!(events[0].timestamp, "2026-09-17T08:15:00Z");
        assert_eq!(events[0].count, 1);
    }

    #[test]
    fn groups_repeated_windows_events_by_channel_provider_and_event_id() {
        let xml = "<Event xmlns='event'><System><Provider Name='Disk'/><EventID>153</EventID><Level>3</Level><TimeCreated SystemTime='2026-09-17T08:16:00Z'/><EventRecordID>43</EventRecordID></System><RenderingInfo><Message>Retry one.</Message></RenderingInfo></Event><Event xmlns='event'><System><Provider Name='Disk'/><EventID>153</EventID><Level>3</Level><TimeCreated SystemTime='2026-09-17T08:15:00Z'/><EventRecordID>42</EventRecordID></System><RenderingInfo><Message>Retry two.</Message></RenderingInfo></Event>";
        let grouped = group_windows_events(parse_windows_events(xml, "System"));

        assert_eq!(grouped.len(), 1);
        assert_eq!(grouped[0].id, "System-43");
        assert_eq!(grouped[0].count, 2);
    }

    #[test]
    fn decodes_utf16_event_output() {
        let input = "\u{feff}<Event>ok</Event>";
        let bytes = input
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>();

        assert_eq!(decode_utf16_le(&bytes).unwrap(), "<Event>ok</Event>");
    }

    #[test]
    fn docks_compact_bar_inside_the_taskbar() {
        let taskbar = ScreenRect { left: 0, top: 1032, right: 1920, bottom: 1080 };
        assert_eq!(docked_bar_frame(taskbar, 600, 500, 3), (600, 1035, 42));
        // Dragged past either end: kept on the taskbar.
        assert_eq!(docked_bar_frame(taskbar, -200, 500, 3), (3, 1035, 42));
        assert_eq!(docked_bar_frame(taskbar, 1800, 500, 3), (1417, 1035, 42));
        // Secondary monitor to the right of the primary one.
        let secondary = ScreenRect { left: 1920, top: 1392, right: 4480, bottom: 1440 };
        assert_eq!(docked_bar_frame(secondary, 100, 400, 3).0, 1923);
    }

    #[test]
    fn parses_hardware_probe_output() {
        let details = parse_hardware_details(
            r#"{"cpuBaseMhz":3801,"driver":"32.0.101.7077","slotsUsed":1,"memoryType":34,"speed":5600,"slotsTotal":2,"drives":[{"letter":"C","media":"SSD","bus":"NVMe"},{"letter":"D","media":"Unspecified","bus":"USB"}]}"#,
        );
        assert_eq!(details.cpu_base_mhz, Some(3801));
        assert_eq!(details.gpu_driver_version.as_deref(), Some("32.0.101.7077"));
        assert_eq!(details.memory_slots_used, Some(1));
        assert_eq!(details.memory_slots_total, Some(2));
        assert_eq!(details.memory_type.as_deref(), Some("DDR5"));
        assert_eq!(details.memory_speed_mts, Some(5600));
        assert_eq!(details.drives.len(), 2);
        assert_eq!(details.drives[0].bus_type.as_deref(), Some("NVMe"));
        assert_eq!(details.drives[1].media_type, None);
        // A single drive may be serialized as an object instead of an array.
        let single = parse_hardware_details(r#"{"drives":{"letter":"C","media":"HDD","bus":"SATA"}}"#);
        assert_eq!(single.drives.len(), 1);
        assert!(parse_hardware_details("not json").drives.is_empty());
    }

    #[test]
    fn formats_feature_levels_and_ip_addresses() {
        assert_eq!(format_feature_level(0xc100), "DX12 (FL 12.1)");
        assert_eq!(format_feature_level(0xc200), "DX12 (FL 12.2)");
        let identity = parse_network_identity(r#"{"local":"192.168.1.24","public":"<html>"}"#);
        assert_eq!(identity.local_ip.as_deref(), Some("192.168.1.24"));
        assert_eq!(identity.public_ip, None);
    }

    #[test]
    fn excludes_virtual_and_filter_network_interfaces() {
        for counted in ["Ethernet", "Ethernet 2", "Wi-Fi", "Wi-Fi 2"] {
            assert!(is_counted_network_interface(counted), "{counted} should be counted");
        }
        for excluded in [
            "Loopback Pseudo-Interface 1",
            "vEthernet (Default Switch)",
            "Tailscale",
            "Ethernet-WFP Native MAC Layer LightWeight Filter-0000",
            "Ethernet-QoS Packet Scheduler-0000",
            "Wi-Fi-Npcap Packet Driver (NPCAP)-0000",
            "VirtualBox Host-Only Network",
        ] {
            assert!(!is_counted_network_interface(excluded), "{excluded} should be excluded");
        }
    }

    #[test]
    fn parses_gpu_hardware_output() {
        assert_eq!(
            parse_gpu_info("NVIDIA GeForce RTX 3080\t10737418240\r\n"),
            Some(("NVIDIA GeForce RTX 3080".to_string(), 10_737_418_240))
        );
    }
}

fn publish_monitoring_state(app: &tauri::AppHandle, active: bool) {
    if let Some(state) = app.try_state::<TelemetryState>() {
        state.monitoring_active.store(active, Ordering::Relaxed);
    }
    let _ = app.emit("monitoring-state", active);
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        publish_monitoring_state(app, true);
        #[cfg(windows)]
        pixelperch::set_in_tray(false);
    }
}

/// Tray "Reset": brings HORUS back as the full dashboard, centered and focused, from
/// compact mode or from a position off screen. The frontend owns the layout settings
/// (frame mode, compact preference), so it performs the switch on this event.
fn reset_main_window(app: &tauri::AppHandle) {
    show_main_window(app);
    let _ = app.emit("reset-layout", ());
}

/// Mini bar "hide" button: sends HORUS to the tray (telemetry pauses). Opening it again
/// from the tray brings the mini bar back at the same place, on top.
#[tauri::command]
fn hide_to_tray(app: tauri::AppHandle) {
    hide_main_window(&app);
}

fn hide_main_window(app: &tauri::AppHandle) {
    publish_monitoring_state(app, false);
    #[cfg(windows)]
    {
        TUCKED_WITH_DOCK.store(false, Ordering::Release);
        pixelperch::set_in_tray(true);
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
}

#[tauri::command]
fn set_window_frame(window: tauri::WebviewWindow, decorations: bool) -> Result<(), String> {
    window
        .set_decorations(decorations)
        .map_err(|error| error.to_string())?;
    window
        .set_shadow(decorations)
        .map_err(|error| error.to_string())?;
    window
        .set_resizable(true)
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[tauri::command]
fn set_compact_layout(
    window: tauri::WebviewWindow,
    compact: bool,
    width: u32,
    decorations: bool,
    dock_to_taskbar: Option<bool>,
) -> Result<bool, String> {
    if compact {
        let monitor = window
            .current_monitor()
            .map_err(|error| error.to_string())?
            .or(window
                .primary_monitor()
                .map_err(|error| error.to_string())?)
            .ok_or_else(|| "Display monitor is unavailable".to_string())?;
        let scale = monitor.scale_factor();
        let monitor_size = monitor.size();
        let logical_width = (width as f64)
            .min(monitor_size.width as f64 / scale - 24.0)
            .max(300.0);
        let physical_height = (52.0 * scale).round() as u32;
        let physical_width = (logical_width * scale) as u32;
        let old_position = window
            .outer_position()
            .map_err(|error| error.to_string())?;
        let old_size = window
            .outer_size()
            .map_err(|error| error.to_string())?;
        // Keep the left/top edge when the window is already a compact bar: either
        // compact mode is active, or window-state restored the compact bar at
        // startup. Only a switch from the full dashboard re-centers the bar.
        let already_compact = COMPACT_LAYOUT_ENABLED.load(Ordering::Acquire)
            || old_size.height <= physical_height + (4.0 * scale).round() as u32;
        let monitor_position = monitor.position();
        let monitor_right = monitor_position.x + monitor_size.width as i32;
        let monitor_bottom = monitor_position.y + monitor_size.height as i32;
        let x = if already_compact {
            old_position.x
        } else {
            old_position.x + (old_size.width as i32 - physical_width as i32) / 2
        }
        .clamp(monitor_position.x, (monitor_right - physical_width as i32).max(monitor_position.x));
        let y = if already_compact {
            old_position.y
        } else {
            old_position.y + (old_size.height as i32 - physical_height as i32) / 2
        }
        .clamp(monitor_position.y, (monitor_bottom - physical_height as i32).max(monitor_position.y));
        let monitor_rect = monitor_rect(&monitor);
        let inset = dock_inset(scale);
        // PixelPerch's dock comes first: it replaces the Windows taskbar.
        #[cfg(windows)]
        let slot = if dock_to_taskbar.unwrap_or(false) {
            pixelperch::lock((physical_width as f64 / scale).ceil() as u32 + 6, monitor_rect);
            pixelperch::slot_on(monitor_rect)
        } else {
            pixelperch::unlock();
            None
        };
        #[cfg(windows)]
        let dock = match slot {
            Some(slot) => Some(slot.rect()),
            None if dock_to_taskbar.unwrap_or(false) && !taskbar_auto_hides() => taskbar_rect_within(monitor_rect),
            None => None,
        };
        #[cfg(windows)]
        let (x, physical_width) = match slot.map(|slot| slot.rect()) {
            Some(rect) => (rect.left, (rect.right - rect.left - inset * 2).max(1) as u32),
            None => (x, physical_width),
        };
        #[cfg(not(windows))]
        let dock: Option<ScreenRect> = {
            let _ = (dock_to_taskbar, monitor_rect);
            None
        };
        let (x, y, physical_height) = match dock {
            Some(taskbar) => docked_bar_frame(taskbar, x, physical_width as i32, inset),
            None => (x, y, physical_height),
        };
        window
            .set_min_size(Some(tauri::PhysicalSize::new(
                (300.0 * scale).round() as u32,
                physical_height,
            )))
            .map_err(|error| error.to_string())?;
        window
            .set_skip_taskbar(true)
            .map_err(|error| error.to_string())?;
        window
            .set_decorations(false)
            .map_err(|error| error.to_string())?;
        window
            .set_resizable(false)
            .map_err(|error| error.to_string())?;
        window
            .set_always_on_top(true)
            .map_err(|error| error.to_string())?;
        #[cfg(windows)]
        {
            let hwnd = window.hwnd().map_err(|error| error.to_string())?.0;
            COMPACT_WINDOW.store(hwnd as isize, Ordering::Release);
            keep_compact_window_above_taskbar(hwnd)?;
        }
        window
            .set_size(tauri::PhysicalSize::new(physical_width, physical_height))
            .map_err(|error| error.to_string())?;
        window
            .set_position(tauri::PhysicalPosition::new(x, y))
            .map_err(|error| error.to_string())?;
        COMPACT_LAYOUT_ENABLED.store(true, Ordering::Release);
        TASKBAR_DOCKED.store(dock.is_some(), Ordering::Release);
        window.show().map_err(|error| error.to_string())?;
        #[cfg(windows)]
        {
            HEIGHT_IN_PIXELPERCH.store(physical_height, Ordering::Release);
            IN_PIXELPERCH.store(slot.is_some(), Ordering::Release);
            let hwnd = window.hwnd().map_err(|error| error.to_string())?;
            tuck_with_dock(hwnd.0, slot.is_some_and(|slot| !slot.shown));
        }
        return Ok(dock.is_some());
    } else {
        COMPACT_LAYOUT_ENABLED.store(false, Ordering::Release);
        TASKBAR_DOCKED.store(false, Ordering::Release);
        COMPACT_WINDOW.store(0, Ordering::Release);
        #[cfg(windows)]
        {
            IN_PIXELPERCH.store(false, Ordering::Release);
            pixelperch::unlock();
            tuck_with_dock(window.hwnd().map_err(|error| error.to_string())?.0, false);
        }
        window
            .set_always_on_top(false)
            .map_err(|error| error.to_string())?;
        window
            .set_skip_taskbar(true)
            .map_err(|error| error.to_string())?;
        window
            .set_resizable(true)
            .map_err(|error| error.to_string())?;
        window
            .set_min_size(Some(tauri::LogicalSize::new(760.0, 560.0)))
            .map_err(|error| error.to_string())?;
        window
            .set_decorations(decorations)
            .map_err(|error| error.to_string())?;
        window
            .set_size(tauri::LogicalSize::new(1260.0, 840.0))
            .map_err(|error| error.to_string())?;
        window.center().map_err(|error| error.to_string())?;
        window.show().map_err(|error| error.to_string())?;
        window.set_focus().map_err(|error| error.to_string())?;
    }
    Ok(false)
}

fn main() {
    let mut core_system = System::new_all();
    std::thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL);
    core_system.refresh_cpu_usage();
    let cpu_model = core_system
        .cpus()
        .first()
        .map(|cpu| cpu.brand().trim().to_string())
        .filter(|model| !model.is_empty())
        .unwrap_or_else(|| "Unknown CPU".to_string());
    let (gpu_model, gpu_memory_bytes) = query_windows_gpu();
    let counters = Arc::new(CounterSamples::default());
    let monitoring_active = Arc::new(AtomicBool::new(false));
    start_counter_sampler(Arc::clone(&counters), Arc::clone(&monitoring_active));
    #[cfg(windows)]
    start_taskbar_guard();

    tauri::Builder::default()
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                )
                .build(),
        )
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(TelemetryState {
            core_system: Mutex::new(core_system),
            process_system: Mutex::new(System::new_all()),
            networks: Mutex::new(Networks::new_with_refreshed_list()),
            disks: Mutex::new(Disks::new_with_refreshed_list()),
            hardware: HardwareInfo {
                cpu_model,
                gpu_model,
                gpu_memory_bytes,
            },
            counters,
            monitoring_active,
        })
        .invoke_handler(tauri::generate_handler![
            get_core_snapshot,
            get_process_snapshot,
            get_disk_snapshot,
            get_windows_events,
            get_hardware_details,
            get_network_identity,
            set_monitoring_active,
            set_window_frame,
            set_compact_layout,
            hide_to_tray
        ])
        .setup(|app| {
            let show_item = MenuItem::with_id(app, "show", "Open HORUS", true, None::<&str>)?;
            let hide_item = MenuItem::with_id(app, "hide", "Hide", true, None::<&str>)?;
            let reset_item = MenuItem::with_id(app, "reset", "Reset to full view", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let tray_menu = Menu::with_items(app, &[&show_item, &hide_item, &reset_item, &quit_item])?;

            TrayIconBuilder::new()
                .icon(app.default_window_icon().expect("application icon").clone())
                .tooltip("HORUS Command Deck")
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "show" => show_main_window(app),
                    "hide" => hide_main_window(app),
                    "reset" => reset_main_window(app),
                    "quit" => {
                        #[cfg(windows)]
                        pixelperch::unlock();
                        app.exit(0)
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if matches!(
                        event,
                        TrayIconEvent::DoubleClick {
                            button: MouseButton::Left,
                            ..
                        }
                    ) {
                        show_main_window(tray.app_handle());
                    }
                })
                .build(app)?;
            #[cfg(windows)]
            {
                let app = app.handle().clone();
                pixelperch::follow(move || follow_pixelperch(&app));
            }
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                hide_main_window(window.app_handle());
            }
            WindowEvent::Resized(_) => {
                let active =
                    window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false);
                publish_monitoring_state(window.app_handle(), active);
            }
            #[cfg(windows)]
            WindowEvent::Moved(_) if TASKBAR_DOCKED.load(Ordering::Acquire) => {
                let generation = DOCK_MOVE_GENERATION.fetch_add(1, Ordering::AcqRel) + 1;
                let window = window.clone();
                std::thread::spawn(move || snap_docked_window(&window, generation));
            }
            #[cfg(windows)]
            WindowEvent::Focused(true) if COMPACT_LAYOUT_ENABLED.load(Ordering::Acquire) => {
                if let Ok(hwnd) = window.hwnd() {
                    let _ = keep_compact_window_above_taskbar(hwnd.0);
                }
            }
            #[cfg(windows)]
            WindowEvent::Focused(false) if COMPACT_LAYOUT_ENABLED.load(Ordering::Acquire) => {
                let window = window.clone();
                std::thread::spawn(move || {
                    for delay in [60, 180, 420] {
                        std::thread::sleep(Duration::from_millis(delay));
                        if !COMPACT_LAYOUT_ENABLED.load(Ordering::Acquire) {
                            break;
                        }
                        if let Ok(hwnd) = window.hwnd() {
                            let _ = keep_compact_window_above_taskbar(hwnd.0);
                        }
                    }
                });
            }
            _ => {}
        })
        .run(tauri::generate_context!())
        .expect("error while running HORUS");
}
