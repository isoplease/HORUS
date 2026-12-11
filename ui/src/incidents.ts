import { formatBytes, formatRate, percent } from './format';
import type { IncidentLevel } from './model';
import type { CoreSnapshot, DiskSample, ProcessSample } from './types';

/** A live anomaly ready for the Alerts panel: a one-line message plus short context chips. */
export interface DetectedIncident {
  level: IncidentLevel;
  code: string;
  message: string;
  details: string[];
  fingerprint: string;
  cooldownMs: number;
}

export interface AnomalyContext {
  next: CoreSnapshot;
  previous: CoreSnapshot | null;
  /** Top processes by CPU from the latest process sample (refreshed every 2 s). */
  processes: ProcessSample[];
  disks: DiskSample[];
  /** Current network rates in bytes per second, when a previous sample exists. */
  network: { received: number; transmitted: number; previousTotal: number; peak: number } | null;
  /** Consecutive-sample counters, kept by the caller between samples. */
  sustained: Record<string, number>;
}

const CPU_SATURATION = 95;
const GPU_SATURATION = 95;
const MEMORY_PRESSURE = 92;
const VRAM_PRESSURE = 90;
const DISK_WRITE_BURST = 50 * 1024 * 1024;
/** Seconds a saturation must last before it is reported, so a single spike stays quiet. */
const SUSTAIN_SECONDS = 5;
const DISK_SUSTAIN_SECONDS = 3;

const pct = (value: number) => `${value.toFixed(0)}%`;

function busiestApps(processes: ProcessSample[], count = 2): string[] {
  return processes.filter((process) => process.cpuPercent >= 1).slice(0, count).map((process, index) => `${index === 0 ? 'TOP' : 'NEXT'} ${process.name} ${pct(process.cpuPercent)}`);
}

function largestApp(processes: ProcessSample[]): string[] {
  const largest = [...processes].sort((left, right) => right.memoryBytes - left.memoryBytes)[0];
  return largest ? [`LARGEST ${largest.name} ${formatBytes(largest.memoryBytes)}`] : [];
}

function hotThreads(snapshot: CoreSnapshot, threshold: number): string {
  const hot = snapshot.perCpuPercent.filter((value) => value >= threshold).length;
  return `THREADS ≥${threshold}% ${hot}/${snapshot.perCpuPercent.length}`;
}

function vramChip(snapshot: CoreSnapshot): string[] {
  if (!snapshot.gpuMemoryBytes) return [];
  return [`VRAM ${formatBytes(snapshot.gpuMemoryUsedBytes)} / ${formatBytes(snapshot.gpuMemoryBytes, 0)} (${pct(percent(snapshot.gpuMemoryUsedBytes, snapshot.gpuMemoryBytes))})`];
}

/** Counts consecutive samples where `active` holds; returns the current streak. */
function streak(sustained: Record<string, number>, key: string, active: boolean): number {
  sustained[key] = active ? (sustained[key] ?? 0) + 1 : 0;
  return sustained[key];
}

/**
 * Turns one core telemetry sample into explanatory incidents. Saturations are reported
 * only after they last a few seconds; sudden jumps are reported with the before/after
 * values; every incident carries the context that helps explain it (busiest processes,
 * thread spread, VRAM, swap, free space).
 */
export function detectAnomalies({ next, previous, processes, disks, network, sustained }: AnomalyContext): DetectedIncident[] {
  const incidents: DetectedIncident[] = [];
  const memory = percent(next.usedMemoryBytes, next.totalMemoryBytes);
  const vram = percent(next.gpuMemoryUsedBytes, next.gpuMemoryBytes);

  const cpuStreak = streak(sustained, 'cpu', next.cpuPercent >= CPU_SATURATION);
  if (cpuStreak === SUSTAIN_SECONDS) incidents.push({
    level: 'warning', code: 'CPU SATURATION',
    message: `Processor pinned at ${pct(next.cpuPercent)} for ${SUSTAIN_SECONDS}s or more.`,
    details: [hotThreads(next, 90), ...busiestApps(processes)],
    fingerprint: 'anomaly-cpu-high', cooldownMs: 60_000,
  });

  const gpuStreak = streak(sustained, 'gpu', next.gpuPercent >= GPU_SATURATION);
  if (gpuStreak === SUSTAIN_SECONDS) incidents.push({
    level: 'warning', code: 'GPU SATURATION',
    message: `Graphics engine pinned at ${pct(next.gpuPercent)} for ${SUSTAIN_SECONDS}s or more.`,
    details: [...vramChip(next), `CPU ${pct(next.cpuPercent)}`, ...busiestApps(processes, 1).map((chip) => chip.replace('TOP', 'BUSIEST APP'))],
    fingerprint: 'anomaly-gpu-high', cooldownMs: 60_000,
  });

  const vramStreak = streak(sustained, 'vram', next.gpuMemoryBytes > 0 && vram >= VRAM_PRESSURE);
  if (vramStreak === 2) incidents.push({
    level: vram >= 97 ? 'critical' : 'warning', code: 'VRAM PRESSURE',
    message: `Dedicated GPU memory is ${pct(vram)} full — large scenes may spill into system RAM or fail.`,
    details: [...vramChip(next), `GPU ${pct(next.gpuPercent)}`],
    fingerprint: 'anomaly-vram-high', cooldownMs: 60_000,
  });

  const memoryStreak = streak(sustained, 'memory', memory >= MEMORY_PRESSURE);
  if (memoryStreak === 2) incidents.push({
    level: 'critical', code: 'MEMORY PRESSURE',
    message: `RAM at ${pct(memory)} — ${formatBytes(next.usedMemoryBytes)} of ${formatBytes(next.totalMemoryBytes, 0)} in use.`,
    details: [`FREE ${formatBytes(Math.max(0, next.totalMemoryBytes - next.usedMemoryBytes))}`, `SWAP ${formatBytes(next.usedSwapBytes)}`, ...largestApp(processes)],
    fingerprint: 'anomaly-memory-high', cooldownMs: 60_000,
  });

  const writeStreak = streak(sustained, 'disk-write', next.diskWriteBytesPerSec >= DISK_WRITE_BURST);
  if (writeStreak === DISK_SUSTAIN_SECONDS) {
    const fullest = [...disks].sort((left, right) => left.availableBytes / Math.max(1, left.totalBytes) - right.availableBytes / Math.max(1, right.totalBytes))[0];
    incidents.push({
      level: 'info', code: 'DISK WRITE BURST',
      message: `Physical disks writing at ${formatRate(next.diskWriteBytesPerSec)} for ${DISK_SUSTAIN_SECONDS}s or more.`,
      details: [`READ ${formatRate(next.diskReadBytesPerSec)}`, ...(fullest ? [`${fullest.mountPoint || fullest.name} ${formatBytes(fullest.availableBytes)} FREE`] : []), ...busiestApps(processes, 1).map((chip) => chip.replace('TOP', 'BUSIEST APP'))],
      fingerprint: 'anomaly-disk-write', cooldownMs: 60_000,
    });
  }

  if (previous) {
    const previousMemory = percent(previous.usedMemoryBytes, previous.totalMemoryBytes);
    if (next.cpuPercent >= 70 && next.cpuPercent - previous.cpuPercent >= 30) incidents.push({
      level: 'warning', code: 'CPU DEVIATION',
      message: `Load jumped ${pct(next.cpuPercent - previous.cpuPercent).replace('%', '')} points: ${pct(previous.cpuPercent)} → ${pct(next.cpuPercent)}.`,
      details: [hotThreads(next, 80), ...busiestApps(processes)],
      fingerprint: 'anomaly-cpu-jump', cooldownMs: 45_000,
    });
    if (next.gpuPercent >= 70 && next.gpuPercent - previous.gpuPercent >= 30) incidents.push({
      level: 'warning', code: 'GPU DEVIATION',
      message: `Load jumped ${pct(next.gpuPercent - previous.gpuPercent).replace('%', '')} points: ${pct(previous.gpuPercent)} → ${pct(next.gpuPercent)}.`,
      details: [...vramChip(next), `CPU ${pct(next.cpuPercent)}`, ...busiestApps(processes, 1).map((chip) => chip.replace('TOP', 'BUSIEST APP'))],
      fingerprint: 'anomaly-gpu-jump', cooldownMs: 45_000,
    });
    const memoryDelta = next.usedMemoryBytes - previous.usedMemoryBytes;
    if (memory >= 70 && memory - previousMemory >= 30) incidents.push({
      level: 'warning', code: 'RAM DEVIATION',
      message: `Memory grew by ${formatBytes(memoryDelta)} in one second: ${pct(previousMemory)} → ${pct(memory)}.`,
      details: [`FREE ${formatBytes(Math.max(0, next.totalMemoryBytes - next.usedMemoryBytes))}`, ...largestApp(processes)],
      fingerprint: 'anomaly-ram-jump', cooldownMs: 45_000,
    });
  }

  if (network) {
    const total = network.received + network.transmitted;
    if (total > 5 * 1024 * 1024 && total > Math.max(network.previousTotal * 5, 1)) incidents.push({
      level: 'warning', code: 'NETWORK DEVIATION',
      message: `Traffic spiked to ${formatRate(total)} (was ${formatRate(network.previousTotal)}).`,
      details: [`↓ ${formatRate(network.received)}`, `↑ ${formatRate(network.transmitted)}`, `SESSION PEAK ${formatRate(Math.max(network.peak, network.received, network.transmitted))}`],
      fingerprint: 'anomaly-network-jump', cooldownMs: 45_000,
    });
  }

  return incidents;
}
