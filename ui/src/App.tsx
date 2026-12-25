import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from 'react';
import { getVersion } from '@tauri-apps/api/app';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { disable as disableAutostart, enable as enableAutostart, isEnabled as isAutostartEnabled } from '@tauri-apps/plugin-autostart';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { TelemetryTimeline } from './charts';
import { AlertsPanel, CpuCard, DiskCard, GpuCard, MemoryCard, NetworkCard, ProcessesPanel, StatusStrip } from './deck';
import { formatBytes, formatRate, loadJson, percent } from './format';
import { DEFAULT_THEME, POLL_INTERVALS, QUERY_DESCRIPTIONS, QUERY_LABELS, QUERY_TIMEOUTS, TIMELINE_SERIES, type AlertFilter, type EventTooltip, type IncidentItem, type IncidentLevel, type QueryIssue, type QueryKey, type TelemetryPoint, type TimelineRange, type TimelineSeries, type UpdatePhase } from './model';
import { SettingsPanel, WindowControlIcon } from './panels';
import { getCoreSnapshot, getDiskSnapshot, getHardwareDetails, getProcessSnapshot, getWindowsEvents, isTauriRuntime, setMonitoringActive as setNativeMonitoringActive } from './telemetry';
import type { CoreSnapshot, DiskSnapshot, HardwareDetails, ProcessSnapshot, SystemSnapshot, ThemeSettings, WindowsEventRecord } from './types';
import { detectAnomalies } from './incidents';
import { usePolledQuery } from './usePolledQuery';

const THEME_KEY = 'horus-theme-v1';
const FRAME_KEY = 'horus-window-frame-v1';
const AUTOSTART_INITIALIZED_KEY = 'horus-autostart-initialized-v1';
const COMPACT_LAYOUT_KEY = 'horus-compact-layout-v1';
const TASKBAR_DOCK_KEY = 'horus-compact-taskbar-dock-v1';
const HOST_SPECS_KEY = 'horus-host-specs-visible-v1';
const SETTINGS_BLUR_KEY = 'horus-settings-backdrop-blur-v1';
const HIEROGLYPH_MOTION_KEY = 'horus-hieroglyph-motion-v1';
const HIEROGLYPH_SPEED_KEY = 'horus-hieroglyph-speed-v1';
const DEMO_MODE = import.meta.env.DEV && new URLSearchParams(window.location.search).has('demo');

const RESIZE_HANDLES = [
  ['North', 'resize-edge resize-n'], ['South', 'resize-edge resize-s'], ['West', 'resize-edge resize-w'], ['East', 'resize-edge resize-e'],
  ['NorthWest', 'resize-edge resize-nw'], ['NorthEast', 'resize-edge resize-ne'], ['SouthWest', 'resize-edge resize-sw'], ['SouthEast', 'resize-edge resize-se'],
] as const;

function App() {
  const [coreSnapshot, setCoreSnapshot] = useState<CoreSnapshot | null>(null);
  const [processSnapshot, setProcessSnapshot] = useState<ProcessSnapshot | null>(null);
  const [diskSnapshot, setDiskSnapshot] = useState<DiskSnapshot | null>(null);
  const [telemetryError, setTelemetryError] = useState<string | null>(null);
  const [timeline, setTimeline] = useState<TelemetryPoint[]>([]);
  const [networkRates, setNetworkRates] = useState({ received: 0, transmitted: 0, peak: 0 });
  const [timelineRange, setTimelineRange] = useState<TimelineRange>(60);
  const [timelineSeries, setTimelineSeries] = useState<Record<TimelineSeries, boolean>>({ cpu: true, memory: true, gpu: true, disk: true, network: true });
  const [theme, setTheme] = useState<ThemeSettings>(() => loadJson(THEME_KEY, DEFAULT_THEME));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [compactLayout, setCompactLayout] = useState(() => isTauriRuntime() && localStorage.getItem(COMPACT_LAYOUT_KEY) === 'true');
  /** User preference: keep the compact bar locked onto the Windows taskbar. */
  const [dockToTaskbar, setDockToTaskbar] = useState(() => localStorage.getItem(TASKBAR_DOCK_KEY) === 'true');
  /** Whether the bar actually docked (false when the taskbar auto-hides or sits on a side). */
  const [taskbarDocked, setTaskbarDocked] = useState(false);
  /** Counts how often PixelPerch's dock made or took back the bar's room. */
  const [lockRevision, setLockRevision] = useState(0);
  const [decorations, setDecorations] = useState(() => localStorage.getItem(FRAME_KEY) === 'true');
  const [settingsBlur, setSettingsBlur] = useState(() => localStorage.getItem(SETTINGS_BLUR_KEY) === 'true');
  const [hieroglyphMotion, setHieroglyphMotion] = useState(() => localStorage.getItem(HIEROGLYPH_MOTION_KEY) !== 'false');
  const [hieroglyphSpeed, setHieroglyphSpeed] = useState(() => { const stored = Number(localStorage.getItem(HIEROGLYPH_SPEED_KEY)); return Number.isFinite(stored) && stored >= 25 && stored <= 200 ? stored : 50; });
  const [windowDragging, setWindowDragging] = useState(false);
  const [autostart, setAutostart] = useState(false);
  const [autostartBusy, setAutostartBusy] = useState(false);
  const [alertFilter, setAlertFilter] = useState<AlertFilter>('all');
  const [events, setEvents] = useState<WindowsEventRecord[]>([]);
  const [clockTime, setClockTime] = useState(() => new Date());
  const [appVersion, setAppVersion] = useState('DEV');
  const [availableUpdate, setAvailableUpdate] = useState<Update | null>(null);
  const [updatePhase, setUpdatePhase] = useState<UpdatePhase>('idle');
  const [updateProgress, setUpdateProgress] = useState(0);
  const [eventTooltip, setEventTooltip] = useState<EventTooltip | null>(null);
  const [hostSpecsVisible, setHostSpecsVisible] = useState(() => localStorage.getItem(HOST_SPECS_KEY) !== 'false');
  const [windowMonitoringActive, setWindowMonitoringActive] = useState(() => !isTauriRuntime());
  const [manualPause, setManualPause] = useState(false);
  const [coreReady, setCoreReady] = useState(() => !isTauriRuntime());
  const [queryIssues, setQueryIssues] = useState<Partial<Record<QueryKey, QueryIssue>>>({});
  const [incidents, setIncidents] = useState<IncidentItem[]>([]);
  const coreNeedsWarmup = useRef(true);
  const processNeedsWarmup = useRef(true);
  const incidentCounter = useRef(0);
  const incidentCooldowns = useRef(new Map<string, number>());
  const queryIssuesRef = useRef<Partial<Record<QueryKey, QueryIssue>>>({});
  const previousCoreSample = useRef<CoreSnapshot | null>(null);
  const networkRateRef = useRef(0);
  const [hardwareDetails, setHardwareDetails] = useState<HardwareDetails | null>(null);
  /** Consecutive-sample counters used by detectAnomalies for sustained saturations. */
  const sustainedRef = useRef<Record<string, number>>({});
  const queryIssueSince = useRef<Partial<Record<QueryKey, number>>>({});
  const seenCriticalEvents = useRef(new Set<string>());
  const criticalEventsInitialized = useRef(false);
  const previousPulseState = useRef<string | null>(null);
  const monitoringActive = windowMonitoringActive && !manualPause;

  const pushIncident = useCallback((level: IncidentLevel, code: string, message: string, fingerprint = `${code}:${message}`, cooldownMs = 30_000, details?: string[]) => {
    const now = Date.now();
    const previous = incidentCooldowns.current.get(fingerprint) ?? 0;
    if (now - previous < cooldownMs) return;
    incidentCooldowns.current.set(fingerprint, now);
    if (incidentCooldowns.current.size > 80) {
      const oldest = [...incidentCooldowns.current.entries()].sort((left, right) => left[1] - right[1]).slice(0, 20);
      oldest.forEach(([key]) => incidentCooldowns.current.delete(key));
    }
    const incident: IncidentItem = { id: ++incidentCounter.current, timestampMs: now, level, code, message, details };
    setIncidents((current) => [incident, ...current].slice(0, 24));
  }, []);

  const raiseQueryIssue = useCallback((key: QueryKey, issue: QueryIssue) => {
    if (queryIssuesRef.current[key] === issue) return;
    queryIssuesRef.current = { ...queryIssuesRef.current, [key]: issue };
    setQueryIssues(queryIssuesRef.current);
    queryIssueSince.current[key] ??= Date.now();
    pushIncident('critical', `${QUERY_LABELS[key]} ${issue}`, `${QUERY_DESCRIPTIONS[key]} ${issue === 'TIMEOUT' ? 'has not answered within its response window' : 'failed'}.`, `query-${key}-${issue}`, 0, [`LIMIT ${QUERY_TIMEOUTS[key] / 1_000}s`, `POLLS EVERY ${POLL_INTERVALS[key] / 1_000}s`]);
  }, [pushIncident]);

  const clearQueryIssue = useCallback((key: QueryKey) => {
    if (!queryIssuesRef.current[key]) return;
    const next = { ...queryIssuesRef.current };
    delete next[key];
    queryIssuesRef.current = next;
    setQueryIssues(next);
    const since = queryIssueSince.current[key];
    delete queryIssueSince.current[key];
    pushIncident('recovery', `${QUERY_LABELS[key]} RECOVERED`, `${QUERY_DESCRIPTIONS[key]} is answering again.`, `query-${key}-recovered`, 0, since ? [`DOWN FOR ${Math.max(1, Math.round((Date.now() - since) / 1_000))}s`] : undefined);
  }, [pushIncident]);

  const snapshot = useMemo<SystemSnapshot | null>(() => coreSnapshot ? {
    ...coreSnapshot,
    processCount: processSnapshot?.processCount ?? 0,
    topProcesses: processSnapshot?.topProcesses ?? [],
    disks: diskSnapshot?.disks ?? [],
  } : null, [coreSnapshot, diskSnapshot, processSnapshot]);

  useEffect(() => {
    if (!DEMO_MODE) return;
    const now = Date.now();
    const samples = Array.from({ length: 60 }, (_, index) => ({
      timestampMs: now - (59 - index) * 1_000,
      cpu: Math.max(8, Math.min(96, 42 + Math.sin(index / 4) * 18 + (index === 48 ? 38 : 0))),
      memory: 62 + Math.sin(index / 9) * 4,
      gpu: Math.max(4, Math.min(92, 28 + Math.sin(index / 5) * 22 + (index === 53 ? 45 : 0))),
      received: 420_000 + Math.abs(Math.sin(index / 3)) * 3_800_000,
      transmitted: 180_000 + Math.abs(Math.cos(index / 4)) * 1_200_000,
      diskRead: 8_000_000 + Math.abs(Math.sin(index / 4)) * 42_000_000,
      diskWrite: 3_000_000 + Math.abs(Math.cos(index / 5)) * 18_000_000 + (index === 51 ? 90_000_000 : 0),
    }));
    setCoreSnapshot({ timestampMs: now, hostName: 'HORUS-TEST-RIG', operatingSystem: 'Windows 11 Pro 24H2', uptimeSeconds: 284_440, cpuPercent: 47.6, logicalCpuCount: 16, perCpuPercent: [32, 58, 41, 69, 24, 51, 36, 63, 44, 71, 29, 55, 38, 61, 34, 49], cpuModel: 'AMD Ryzen 7 5700X3D 8-Core Processor', gpuModel: 'NVIDIA GeForce RTX 5070', gpuMemoryBytes: 12 * 1024 ** 3, gpuMemoryUsedBytes: 5.5 * 1024 ** 3, gpuPercent: 54.2, totalMemoryBytes: 32 * 1024 ** 3, usedMemoryBytes: 20.4 * 1024 ** 3, totalSwapBytes: 8 * 1024 ** 3, usedSwapBytes: 1.7 * 1024 ** 3, receivedBytes: 3_820_000, transmittedBytes: 860_000, diskReadBytesPerSec: 38_400_000, diskWriteBytesPerSec: 12_700_000 });
    setNetworkRates({ received: 3_820_000, transmitted: 860_000, peak: 7_460_000 });
    setProcessSnapshot({ timestampMs: now, processCount: 187, topProcesses: [
      { pid: 8420, name: 'Cyberpunk2077.exe', cpuPercent: 18.7, memoryBytes: 6.8 * 1024 ** 3 },
      { pid: 2216, name: 'chrome.exe', cpuPercent: 7.4, memoryBytes: 2.1 * 1024 ** 3 },
      { pid: 10932, name: 'Discord.exe', cpuPercent: 3.2, memoryBytes: 730 * 1024 ** 2 },
      { pid: 4664, name: 'explorer.exe', cpuPercent: 1.1, memoryBytes: 288 * 1024 ** 2 },
    ] });
    setDiskSnapshot({ timestampMs: now, disks: [
      { name: 'NVMe System', mountPoint: 'C:\\', totalBytes: 953.9 * 1024 ** 3, availableBytes: 341.2 * 1024 ** 3 },
      { name: 'Game Array', mountPoint: 'D:\\', totalBytes: 1.81 * 1024 ** 4, availableBytes: 722.5 * 1024 ** 3 },
    ] });
    setTimeline(samples);
    setEvents([
      { id: 'demo-warning', kind: 'warning', category: 'hardware', eventId: '4101', channel: 'System', source: 'Display', summary: 'Display driver stopped responding and recovered.', message: 'Display driver response briefly exceeded the expected interval.', timestamp: new Date(now - 92_000).toISOString(), count: 2 },
      { id: 'demo-critical', kind: 'critical', category: 'os', eventId: '41', channel: 'System', source: 'Kernel-Power', summary: 'The system restarted without a clean shutdown.', message: 'Test critical event generated for the HORUS diagnostics preview.', timestamp: new Date(now - 420_000).toISOString(), count: 1 },
      { id: 'demo-application', kind: 'warning', category: 'app', eventId: '1000', channel: 'Application', source: 'HORUS', summary: 'Application warning reported by HORUS.', message: 'Native telemetry channels initialized successfully.', timestamp: new Date(now - 18_000).toISOString(), count: 1 },
    ]);
    incidentCounter.current = 3;
    setIncidents([
      { id: 3, timestampMs: now - 31_000, level: 'critical', code: 'CORE TIMEOUT', message: 'Live telemetry sample exceeded its response window.' },
      { id: 2, timestampMs: now - 44_000, level: 'warning', code: 'GPU DEVIATION', message: 'Load jumped 34 points to 87%.' },
      { id: 1, timestampMs: now - 58_000, level: 'info', code: 'SYNCING', message: 'Telemetry baselines are being synchronized.' },
    ]);
    setCoreReady(true);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    const hexToRgb = (hex: string) => { const normalized = hex.replace('#', ''); return `${parseInt(normalized.slice(0, 2), 16)}, ${parseInt(normalized.slice(2, 4), 16)}, ${parseInt(normalized.slice(4, 6), 16)}`; };
    root.style.setProperty('--background', DEFAULT_THEME.background); root.style.setProperty('--background-rgb', hexToRgb(DEFAULT_THEME.background)); root.style.setProperty('--background-alpha', String(decorations ? 1 : 1 - theme.backgroundTransparency / 100)); root.style.setProperty('--surface-rgb', hexToRgb(theme.card)); root.style.setProperty('--line-color', theme.line ?? DEFAULT_THEME.line); root.style.setProperty('--surface-opacity', String(theme.cardOpacity / 100)); root.style.setProperty('--heading', theme.heading); root.style.setProperty('--info', DEFAULT_THEME.info); root.style.setProperty('--accent', DEFAULT_THEME.accent); root.style.setProperty('--chart', DEFAULT_THEME.chart); root.style.setProperty('--warning', DEFAULT_THEME.warning); root.style.setProperty('--critical', DEFAULT_THEME.critical); root.style.setProperty('--glow-alpha', String(theme.glow / 100)); root.style.setProperty('--radius', `${theme.radius}px`);
    localStorage.setItem(THEME_KEY, JSON.stringify(theme));
  }, [decorations, theme]);

  useEffect(() => { localStorage.setItem(FRAME_KEY, String(decorations)); if (isTauriRuntime()) void invoke('set_window_frame', { decorations }).catch((error) => console.error('Window frame could not be updated:', error)); }, [decorations]);
  useEffect(() => { localStorage.setItem(SETTINGS_BLUR_KEY, String(settingsBlur)); }, [settingsBlur]);
  useEffect(() => { localStorage.setItem(HIEROGLYPH_MOTION_KEY, String(hieroglyphMotion)); }, [hieroglyphMotion]);
  useEffect(() => { localStorage.setItem(HIEROGLYPH_SPEED_KEY, String(hieroglyphSpeed)); }, [hieroglyphSpeed]);
  useEffect(() => { localStorage.setItem(HOST_SPECS_KEY, String(hostSpecsVisible)); }, [hostSpecsVisible]);
  useEffect(() => {
    if (!isTauriRuntime()) return;
    void isAutostartEnabled().then(async (enabled) => {
      if (!enabled && localStorage.getItem(AUTOSTART_INITIALIZED_KEY) !== 'true') {
        await enableAutostart();
        enabled = true;
      }
      localStorage.setItem(AUTOSTART_INITIALIZED_KEY, 'true');
      setAutostart(enabled);
    }).catch((error) => console.error('Autostart state could not be read:', error));
  }, []);
  useEffect(() => {
    const timer = window.setInterval(() => setClockTime(new Date()), 1_000);
    if (isTauriRuntime()) void getVersion().then(setAppVersion).catch((error) => console.error('App version could not be read:', error));
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    const timer = window.setTimeout(() => {
      setUpdatePhase('checking');
      void check().then((update) => {
        if (disposed) return;
        setAvailableUpdate(update);
        setUpdatePhase(update ? 'available' : 'current');
      }).catch((error) => {
        if (!disposed) setUpdatePhase('error');
        console.error('Update check failed:', error);
      });
    }, 2_500);
    return () => { disposed = true; window.clearTimeout(timer); };
  }, []);
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];
    const appWindow = getCurrentWindow();
    const applyState = (active: boolean) => { if (!disposed) setWindowMonitoringActive(active); };
    const syncWindowState = async () => applyState(await appWindow.isVisible() && !await appWindow.isMinimized());
    void listen<boolean>('monitoring-state', (event) => applyState(event.payload)).then((unlisten) => disposed ? unlisten() : unlisteners.push(unlisten));
    void appWindow.onResized(() => { void syncWindowState(); }).then((unlisten) => disposed ? unlisten() : unlisteners.push(unlisten));
    void syncWindowState();
    return () => { disposed = true; unlisteners.forEach((unlisten) => unlisten()); };
  }, []);
  useEffect(() => {
    coreNeedsWarmup.current = true;
    processNeedsWarmup.current = true;
    previousCoreSample.current = null;
    networkRateRef.current = 0;
    if (!DEMO_MODE) setNetworkRates({ received: 0, transmitted: 0, peak: 0 });
    setCoreReady(!isTauriRuntime());
    if (monitoringActive && isTauriRuntime()) {
      setCoreSnapshot(null);
      setProcessSnapshot(null);
      setTimeline([]);
    }
    void setNativeMonitoringActive(monitoringActive).catch((error) => console.error('Monitoring state could not be updated:', error));
  }, [monitoringActive]);
  // Static hardware facts are read once, the first time the dashboard is shown.
  useEffect(() => {
    if (!monitoringActive || hardwareDetails) return;
    if (DEMO_MODE) {
      setHardwareDetails({ cpuBaseMhz: 3800, gpuDriverVersion: '32.0.15.6614', gpuFeatureLevel: 'DX12 (FL 12.2)', memorySlotsUsed: 2, memorySlotsTotal: 4, memoryType: 'DDR5', memorySpeedMts: 6000, drives: [{ letter: 'C', mediaType: 'SSD', busType: 'NVMe' }, { letter: 'D', mediaType: 'HDD', busType: 'SATA' }] });
      return;
    }
    let cancelled = false;
    getHardwareDetails().then((details) => { if (!cancelled && details) setHardwareDetails(details); }).catch((error) => console.error('Hardware details could not be read:', error));
    return () => { cancelled = true; };
  }, [hardwareDetails, monitoringActive]);

  const pollingEnabled = monitoringActive && !DEMO_MODE;
  usePolledQuery({
    enabled: pollingEnabled,
    intervalMs: POLL_INTERVALS.core,
    timeoutMs: QUERY_TIMEOUTS.core,
    fetch: getCoreSnapshot,
    onTimeout: () => raiseQueryIssue('core', 'TIMEOUT'),
    onError: (error) => {
      setTelemetryError(error instanceof Error ? error.message : String(error));
      raiseQueryIssue('core', 'ERROR');
    },
    onData: (next) => {
      clearQueryIssue('core');
      setTelemetryError(next ? null : 'Browser preview — native telemetry waits for the desktop runtime');
      if (next) {
        if (coreNeedsWarmup.current) {
          coreNeedsWarmup.current = false;
        } else {
          const previous = previousCoreSample.current;
          let network: { received: number; transmitted: number; previousTotal: number; peak: number } | null = null;
          if (previous) {
            const elapsedSeconds = Math.max(0.25, (next.timestampMs - previous.timestampMs) / 1_000);
            const received = next.receivedBytes / elapsedSeconds;
            const transmitted = next.transmittedBytes / elapsedSeconds;
            setNetworkRates((current) => ({ received, transmitted, peak: Math.max(current.peak, received, transmitted) }));
            network = { received, transmitted, previousTotal: networkRateRef.current, peak: networkRates.peak };
            networkRateRef.current = received + transmitted;
          }
          detectAnomalies({ next, previous, processes: processSnapshot?.topProcesses ?? [], disks: diskSnapshot?.disks ?? [], network, sustained: sustainedRef.current })
            .forEach((incident) => pushIncident(incident.level, incident.code, incident.message, incident.fingerprint, incident.cooldownMs, incident.details));
          setCoreSnapshot(next);
          setCoreReady(true);
          const elapsed = previous ? Math.max(0.25, (next.timestampMs - previous.timestampMs) / 1_000) : 1;
          setTimeline((current) => [...current.slice(-299), { timestampMs: next.timestampMs, cpu: next.cpuPercent, memory: percent(next.usedMemoryBytes, next.totalMemoryBytes), gpu: next.gpuPercent, received: next.receivedBytes / elapsed, transmitted: next.transmittedBytes / elapsed, diskRead: next.diskReadBytesPerSec, diskWrite: next.diskWriteBytesPerSec }]);
        }
        previousCoreSample.current = next;
      }
    },
  });
  usePolledQuery({
    enabled: pollingEnabled,
    intervalMs: POLL_INTERVALS.process,
    timeoutMs: QUERY_TIMEOUTS.process,
    fetch: getProcessSnapshot,
    onTimeout: () => raiseQueryIssue('process', 'TIMEOUT'),
    onError: () => raiseQueryIssue('process', 'ERROR'),
    onData: (next) => {
      clearQueryIssue('process');
      if (next) {
        if (processNeedsWarmup.current) {
          processNeedsWarmup.current = false;
        } else {
          setProcessSnapshot(next);
        }
      }
    },
  });
  usePolledQuery({
    enabled: pollingEnabled,
    intervalMs: POLL_INTERVALS.disk,
    timeoutMs: QUERY_TIMEOUTS.disk,
    fetch: getDiskSnapshot,
    onTimeout: () => raiseQueryIssue('disk', 'TIMEOUT'),
    onError: () => raiseQueryIssue('disk', 'ERROR'),
    onData: (next) => {
      clearQueryIssue('disk');
      if (next) setDiskSnapshot(next);
    },
  });
  usePolledQuery({
    enabled: pollingEnabled,
    intervalMs: POLL_INTERVALS.events,
    timeoutMs: QUERY_TIMEOUTS.events,
    fetch: getWindowsEvents,
    onTimeout: () => raiseQueryIssue('events', 'TIMEOUT'),
    onError: (error) => {
      console.error('Windows events could not be read:', error);
      raiseQueryIssue('events', 'ERROR');
    },
    onData: (next) => {
      setEvents(next);
      clearQueryIssue('events');
      const critical = next.filter((record) => record.kind === 'critical');
      if (criticalEventsInitialized.current) {
        critical.filter((record) => !seenCriticalEvents.current.has(record.id)).slice(0, 4).forEach((record) => {
          const summary = record.message.replace(/\s+/g, ' ').trim();
          pushIncident('critical', 'WINDOWS CRITICAL', `${record.source}: ${summary.slice(0, 96)}${summary.length > 96 ? '…' : ''}`, `event-${record.id}`, 0);
        });
      }
      critical.forEach((record) => seenCriticalEvents.current.add(record.id));
      criticalEventsInitialized.current = true;
    },
  });

  const memoryPercent = percent(snapshot?.usedMemoryBytes, snapshot?.totalMemoryBytes);
  const sortedDisks = useMemo(() => [...(snapshot?.disks ?? [])].sort((left, right) => (left.mountPoint || left.name).localeCompare(right.mountPoint || right.name)), [snapshot?.disks]);
  // Without a sample yet (just back from the tray) the bar keeps the width it had.
  const lastCompactWidth = useRef(372);
  if (snapshot) lastCompactWidth.current = 372 + sortedDisks.length * 56 + (snapshot.gpuMemoryBytes ? 96 : 0);
  const compactWidth = lastCompactWidth.current;
  const latestGpuSample = timeline.at(-1);
  const compactGpuPercent = latestGpuSample && latestGpuSample.timestampMs === snapshot?.timestampMs
    ? latestGpuSample.gpu
    : snapshot?.gpuPercent;
  const toggleCompactLayout = async (compact: boolean) => {
    if (!isTauriRuntime()) return;
    try {
      const docked = await invoke<boolean>('set_compact_layout', { compact, width: compactWidth, decorations, dockToTaskbar });
      setTaskbarDocked(compact && docked);
      localStorage.setItem(COMPACT_LAYOUT_KEY, String(compact));
      setCompactLayout(compact);
    } catch (error) { console.error('Window layout could not be changed:', error); }
  };
  useEffect(() => {
    if (!compactLayout || !isTauriRuntime()) return;
    void invoke<boolean>('set_compact_layout', { compact: true, width: compactWidth, decorations, dockToTaskbar })
      .then((docked) => setTaskbarDocked(docked))
      .catch((error) => console.error('Compact layout width could not be updated:', error));
  }, [compactLayout, compactWidth, decorations, dockToTaskbar, lockRevision]);
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    void listen('taskbar-lock-changed', () => setLockRevision((revision) => revision + 1)).then((stop) => { if (disposed) stop(); else unlisten = stop; });
    return () => { disposed = true; unlisten?.(); };
  }, []);
  // Tray "Reset to full view": leave compact mode and re-center the full dashboard.
  const toggleCompactLayoutRef = useRef(toggleCompactLayout);
  toggleCompactLayoutRef.current = toggleCompactLayout;
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    void listen('reset-layout', () => void toggleCompactLayoutRef.current(false)).then((stop) => { if (disposed) stop(); else unlisten = stop; });
    return () => { disposed = true; unlisten?.(); };
  }, []);
  const toggleTaskbarDock = () => setDockToTaskbar((current) => {
    localStorage.setItem(TASKBAR_DOCK_KEY, String(!current));
    return !current;
  });
  const dockTitle = !dockToTaskbar ? 'Lock onto the taskbar'
    : taskbarDocked ? 'Unlock from the taskbar'
      : 'Taskbar lock is on but unavailable here (taskbar auto-hides or sits on a side). With PixelPerch, switch on "HORUS on the dock" in its settings. Click to turn it off.';
  const updateLabel = updatePhase === 'available' && availableUpdate ? `UPDATE v${availableUpdate.version}`
    : updatePhase === 'downloading' ? `DOWNLOADING ${updateProgress}%`
      : updatePhase === 'installing' ? 'INSTALLING UPDATE'
        : updatePhase === 'checking' ? 'CHECKING UPDATE'
          : `VERSION v${appVersion}`;
  const activeIssue = (Object.entries(queryIssues) as Array<[QueryKey, QueryIssue]>)[0];
  const pulseState = manualPause ? 'PAUSED' : !windowMonitoringActive ? 'SUSPENDED' : !coreReady ? 'SYNCING' : activeIssue ? 'ABNORMAL' : snapshot ? 'NOMINAL' : 'STANDBY';
  const pulseDetail = manualPause ? 'MANUAL CONTROL' : !windowMonitoringActive ? 'TRAY / MINIMIZED' : activeIssue ? `${QUERY_LABELS[activeIssue[0]]} ${activeIssue[1]}` : null;
  const telemetryOnline = pulseState === 'NOMINAL';
  const topbarStatus = !monitoringActive ? 'MONITORING PAUSED' : pulseState === 'SYNCING' ? 'TELEMETRY SYNCING' : pulseState === 'ABNORMAL' ? 'TELEMETRY ABNORMAL' : snapshot ? 'TELEMETRY ONLINE' : 'TELEMETRY STANDBY';

  useEffect(() => {
    if (previousPulseState.current === null) {
      previousPulseState.current = pulseState;
      return;
    }
    if (previousPulseState.current === pulseState) return;
    previousPulseState.current = pulseState;
    if (pulseState === 'SYNCING') pushIncident('info', 'SYNCING', 'Telemetry baselines are being synchronized.', 'pulse-syncing', 0);
    if (pulseState === 'ABNORMAL') pushIncident('critical', 'ABNORMAL', pulseDetail ? `${pulseDetail} requires attention.` : 'A monitoring channel requires attention.', 'pulse-abnormal', 0);
    if (pulseState === 'NOMINAL') pushIncident('recovery', 'NOMINAL', 'All active monitoring channels are responding.', 'pulse-nominal', 0);
    if (pulseState === 'PAUSED') pushIncident('info', 'PAUSED', 'All telemetry queries were paused from System Pulse.', 'pulse-paused', 0);
    if (pulseState === 'SUSPENDED') pushIncident('info', 'SUSPENDED', 'Polling paused while HORUS is minimized or in the tray.', 'pulse-suspended', 0);
  }, [pulseDetail, pulseState, pushIncident]);

  const handleUpdate = async () => {
    if (!isTauriRuntime() || updatePhase === 'downloading' || updatePhase === 'installing' || updatePhase === 'checking') return;
    try {
      let update = availableUpdate;
      if (!update) {
        setUpdatePhase('checking');
        update = await check();
        setAvailableUpdate(update);
        if (!update) { setUpdatePhase('current'); return; }
        setUpdatePhase('available');
        return;
      }
      let downloaded = 0;
      let contentLength = 0;
      setUpdateProgress(0);
      setUpdatePhase('downloading');
      await update.downloadAndInstall((event) => {
        if (event.event === 'Started') contentLength = event.data.contentLength ?? 0;
        if (event.event === 'Progress') {
          downloaded += event.data.chunkLength;
          setUpdateProgress(contentLength > 0 ? Math.min(100, Math.round((downloaded / contentLength) * 100)) : 0);
        }
        if (event.event === 'Finished') setUpdatePhase('installing');
      });
    } catch (error) {
      setUpdatePhase('error');
      console.error('Update installation failed:', error);
    }
  };

  const handleAutostartChange = async (enabled: boolean) => {
    if (!isTauriRuntime() || autostartBusy) return;
    setAutostartBusy(true);
    try {
      if (enabled) await enableAutostart();
      else await disableAutostart();
      localStorage.setItem(AUTOSTART_INITIALIZED_KEY, 'true');
      setAutostart(await isAutostartEnabled());
    } catch (error) {
      console.error('Autostart setting could not be updated:', error);
      setAutostart(await isAutostartEnabled().catch(() => autostart));
    } finally {
      setAutostartBusy(false);
    }
  };

  const showEventTooltip = (target: HTMLElement, record: WindowsEventRecord) => {
    const rect = target.getBoundingClientRect();
    const width = Math.min(440, window.innerWidth - 24);
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
    const above = window.innerHeight - rect.bottom < 190;
    setEventTooltip({ record, top: above ? rect.top - 8 : rect.bottom + 8, left, width, above });
  };

  const handleWindowDrag = async (event: MouseEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || !isTauriRuntime()) return;
    setWindowDragging(true);
    try { await getCurrentWindow().startDragging(); }
    finally { setWindowDragging(false); }
  };

  if (compactLayout) return <div className={`compact-layout ${taskbarDocked ? 'taskbar-docked' : ''}`} role="region" aria-label="HORUS system summary">
    <button className={`compact-move ${windowDragging ? 'is-dragging' : ''}`} onMouseDown={(event) => void handleWindowDrag(event)} aria-label="Move mini window" title="Drag to move"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5v13M1.5 8h13M8 1.5 5.5 4M8 1.5 10.5 4M8 14.5 5.5 12M8 14.5 10.5 12M1.5 8 4 5.5M1.5 8 4 10.5M14.5 8 12 5.5M14.5 8 12 10.5" /></svg></button>
    <div className="compact-metric"><span>CPU</span><strong>{snapshot ? `${snapshot.cpuPercent.toFixed(0)}%` : '—'}</strong></div>
    <div className="compact-metric gpu" title="Latest GPU sample from Telemetry Timeline"><span>GPU</span><strong>{compactGpuPercent === undefined ? '—' : `${compactGpuPercent.toFixed(0)}%`}</strong></div>
    {snapshot?.gpuMemoryBytes ? <div className="compact-metric compact-vram" title="Dedicated GPU memory in use / total capacity"><span>VRAM</span><strong>{formatBytes(snapshot.gpuMemoryUsedBytes, 1)} / {formatBytes(snapshot.gpuMemoryBytes, 1)}</strong></div> : null}
    <div className="compact-metric ram"><span>RAM</span><strong>{snapshot ? `${memoryPercent.toFixed(0)}%` : '—'}</strong></div>
    <div className="compact-disks" aria-label="Storage usage">{sortedDisks.map((disk) => <div className="compact-metric compact-disk" key={`${disk.name}-${disk.mountPoint}`} title={`${disk.mountPoint || disk.name}: ${formatBytes(disk.totalBytes - disk.availableBytes)} / ${formatBytes(disk.totalBytes)}`}><span>{disk.mountPoint || disk.name}</span><strong>{percent(disk.totalBytes - disk.availableBytes, disk.totalBytes).toFixed(0)}%</strong></div>)}</div>
    <button className="compact-hide" onClick={() => void invoke('hide_to_tray').catch((error) => console.error('HORUS could not be hidden:', error))} aria-label="Hide to tray. Open HORUS from the tray icon to bring the mini bar back." title="Hide to tray (open again from the tray icon)"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.8 8s2.3-4 6.2-4 6.2 4 6.2 4-2.3 4-6.2 4-6.2-4-6.2-4Z" /><circle cx="8" cy="8" r="1.9" /><path d="m2.5 13.5 11-11" /></svg></button>
    <button className={`compact-dock ${dockToTaskbar ? 'active' : ''} ${dockToTaskbar && !taskbarDocked ? 'unavailable' : ''}`} onClick={toggleTaskbarDock} aria-pressed={dockToTaskbar} aria-label={dockTitle} title={dockTitle}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 7.5h7a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1Z" /><path d="M8 10.3v1.6" />{dockToTaskbar ? <path d="M5.5 7.5V5a2.5 2.5 0 0 1 5 0v2.5" /> : <path d="M5.5 7.5V5a2.5 2.5 0 0 1 4.9-.7" />}</svg></button>
    <button className="compact-restore" onClick={() => void toggleCompactLayout(false)} aria-label="Restore HORUS window" title="Restore"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3 10 5-5 5 5" /></svg></button>
  </div>;

  return <div className={`app-shell ${decorations ? '' : 'frameless'}`}>
    {!decorations && <>{RESIZE_HANDLES.map(([direction, className]) => <div key={direction} className={className} onMouseDown={(event) => { if (event.button === 0 && isTauriRuntime()) void getCurrentWindow().startResizeDragging(direction); }} />)}<div className="window-chrome"><button className={`drag-zone ${windowDragging ? 'is-dragging' : ''}`} aria-label="Move window" onMouseDown={(event) => void handleWindowDrag(event)}><span className={`hieroglyph-track ${!hieroglyphMotion || windowDragging ? 'is-paused' : ''}`} style={{ '--hieroglyph-duration': `${48 * 100 / hieroglyphSpeed}s` } as CSSProperties} aria-hidden="true"><img src="/hieroglyphics.png" alt="" /><img src="/hieroglyphics.png" alt="" /></span></button><div className="window-controls"><button className="chrome-action minimize-window" onClick={() => { setWindowMonitoringActive(false); if (isTauriRuntime()) void getCurrentWindow().minimize(); }} aria-label="Minimize window" title="Minimize"><WindowControlIcon type="minimize" /></button><button className="chrome-action maximize-window" onClick={() => isTauriRuntime() && void getCurrentWindow().toggleMaximize()} aria-label="Maximize window" title="Maximize"><WindowControlIcon type="maximize" /></button><button className="chrome-action close-window" onClick={() => { setWindowMonitoringActive(false); if (isTauriRuntime()) void getCurrentWindow().hide(); }} aria-label="Close window" title="Close"><WindowControlIcon type="close" /></button></div></div></>}
    <div className="ambient-grid" />
    <header className="topbar"><div className="brand-block"><div className="brand-mark" tabIndex={0} aria-describedby="brand-origin"><img className="brand-icon" src="/teoh-alt02-transparent.png" alt="HORUS emblem" /><div className="brand-popover" id="brand-origin" role="tooltip"><img src="/teoh-alt02-transparent.png" alt="" /><p>It was made on Earth by two entitiy named İsmail and Codex</p></div></div><div className="brand-copy"><h1>HORUS</h1><span className="eyebrow">REAL-TIME SYSTEM OBSERVATORY</span></div></div><div className="topbar-status"><div className="topbar-actions"><button className="layout-switch" onClick={() => void toggleCompactLayout(true)} aria-label="Switch to mini layout" title="Compact floating layout"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 4h14v12H3zM6 7h8M6 10h5M6 13h8" /></svg></button><button className="settings-trigger" onClick={() => setSettingsOpen(true)}>CONTROL MATRIX</button></div><div className="topbar-telemetry"><span className={`live-dot ${telemetryOnline ? 'online' : ''} ${pulseState === 'ABNORMAL' ? 'abnormal' : ''}`} />{topbarStatus}</div></div></header>
    <main className="deck">
      <StatusStrip snapshot={snapshot} operatingSystem={snapshot?.operatingSystem ?? telemetryError ?? 'Awaiting native runtime'} pulseState={pulseState} pulseDetail={pulseDetail} telemetryOnline={telemetryOnline} manualPause={manualPause} onTogglePause={() => setManualPause((paused) => !paused)} specsVisible={hostSpecsVisible} onToggleSpecs={() => setHostSpecsVisible((visible) => !visible)} />
      <div className="deck-metrics">
        <CpuCard snapshot={snapshot} details={hardwareDetails} />
        <GpuCard snapshot={snapshot} details={hardwareDetails} />
        <MemoryCard snapshot={snapshot} memoryPercent={memoryPercent} details={hardwareDetails} />
        <DiskCard snapshot={snapshot} disks={sortedDisks} details={hardwareDetails} />
        <NetworkCard snapshot={snapshot} rates={networkRates} />
      </div>
      <TelemetryTimeline samples={timeline} range={timelineRange} setRange={setTimelineRange} enabled={timelineSeries} toggleSeries={(series) => setTimelineSeries((current) => ({ ...current, [series]: !current[series] }))} setAllSeries={(visible) => setTimelineSeries(Object.fromEntries(TIMELINE_SERIES.map((series) => [series.id, visible])) as Record<TimelineSeries, boolean>)} fault={Boolean(queryIssues.core)} time={clockTime} />
      <div className="deck-bottom">
        <ProcessesPanel snapshot={snapshot} />
        <AlertsPanel incidents={incidents} events={events} filter={alertFilter} onFilterChange={setAlertFilter} onShowEvent={showEventTooltip} onHideEvent={() => setEventTooltip(null)} />
      </div>
    </main>
    <footer><span>HORUS NATIVE TELEMETRY BUS</span><div className="footer-status"><button className={`update-trigger ${updatePhase === 'available' ? 'has-update' : ''}`} onClick={() => void handleUpdate()} disabled={updatePhase === 'checking' || updatePhase === 'downloading' || updatePhase === 'installing'}>{updateLabel}</button><span>{snapshot ? `LAST SAMPLE ${new Date(snapshot.timestampMs).toLocaleTimeString()}` : 'NO NATIVE SAMPLE'}</span></div></footer>
    {eventTooltip && <aside className={`event-tooltip ${eventTooltip.above ? 'above' : ''}`} style={{ top: eventTooltip.top, left: eventTooltip.left, width: eventTooltip.width }} role="tooltip"><div><span>{eventTooltip.record.kind.toUpperCase()} · {eventTooltip.record.category.toUpperCase()} · ID {eventTooltip.record.eventId}</span><time>{new Date(eventTooltip.record.timestamp).toLocaleString()}</time></div><strong>{eventTooltip.record.summary}</strong><small>{eventTooltip.record.source} · {eventTooltip.record.channel}{eventTooltip.record.count > 1 ? ` · ×${eventTooltip.record.count}` : ''}</small><p>{eventTooltip.record.message}</p></aside>}
    {settingsOpen && <button className={`settings-backdrop ${settingsBlur ? 'is-blurred' : ''}`} aria-label="Close settings" onClick={() => setSettingsOpen(false)} />}
    <SettingsPanel open={settingsOpen} onClose={() => setSettingsOpen(false)} theme={theme} setTheme={setTheme} decorations={decorations} setDecorations={setDecorations} settingsBlur={settingsBlur} setSettingsBlur={setSettingsBlur} hieroglyphMotion={hieroglyphMotion} setHieroglyphMotion={setHieroglyphMotion} hieroglyphSpeed={hieroglyphSpeed} setHieroglyphSpeed={setHieroglyphSpeed} autostart={autostart} autostartBusy={autostartBusy} onAutostartChange={(enabled) => void handleAutostartChange(enabled)} />
  </div>;
}

export default App;
