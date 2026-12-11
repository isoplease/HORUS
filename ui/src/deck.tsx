import { useState, type CSSProperties, type ReactNode } from 'react';
import { formatBytes, formatRate, formatUptime, percent } from './format';
import { ALERT_FILTERS, type AlertFilter, type IncidentItem } from './model';
import { EmptyState, EyeIcon } from './panels';
import { getNetworkIdentity } from './telemetry';
import type { DiskSample, HardwareDetails, NetworkIdentity, SystemSnapshot, WindowsEventRecord } from './types';

/** Shared frame for every dashboard panel: a title row and the panel body. */
export function DeckPanel({ className = '', title, meta, children }: { className?: string; title: string; meta?: ReactNode; children: ReactNode }) {
  return <section className={`deck-panel ${className}`}>
    <header className="deck-panel-head"><h2>{title}</h2>{meta !== undefined && <span className="deck-panel-meta">{meta}</span>}</header>
    {children}
  </section>;
}

function UsageBar({ value, label }: { value: number; label: string }) {
  return <div className="usage-bar" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value)}><i style={{ width: `${Math.min(100, Math.max(0, value))}%` }} /></div>;
}

interface StatusStripProps {
  snapshot: SystemSnapshot | null;
  operatingSystem: string;
  pulseState: string;
  pulseDetail: string | null;
  telemetryOnline: boolean;
  manualPause: boolean;
  onTogglePause: () => void;
  specsVisible: boolean;
  onToggleSpecs: () => void;
}

export function StatusStrip({ snapshot, operatingSystem, pulseState, pulseDetail, telemetryOnline, manualPause, onTogglePause, specsVisible, onToggleSpecs }: StatusStripProps) {
  const specs = [
    operatingSystem,
    snapshot?.cpuModel,
    snapshot ? `RAM ${formatBytes(snapshot.totalMemoryBytes, 0)}` : null,
    snapshot?.gpuModel,
    snapshot?.gpuMemoryBytes ? `VRAM ${formatBytes(snapshot.gpuMemoryBytes, 0)}` : null,
  ].filter(Boolean).join(' · ');
  return <section className="deck-status">
    <div className={`deck-pulse pulse-title ${pulseState.toLowerCase()}`}>
      <button className={`pulse-beacon ${telemetryOnline ? 'online' : ''}`} type="button" onClick={onTogglePause} aria-label={manualPause ? 'Resume all telemetry queries' : 'Pause all telemetry queries'} aria-pressed={manualPause} title={manualPause ? 'Resume monitoring' : 'Pause monitoring'}><svg viewBox="0 0 12 12" aria-hidden="true">{manualPause ? <path d="M3 1.7 10 6 3 10.3Z" /> : <path d="M2.5 2h2.2v8H2.5zm4.8 0h2.2v8H7.3z" />}</svg></button>
      <div><span>SYSTEM PULSE</span><strong>{pulseState}</strong>{pulseDetail && <small>{pulseDetail}</small>}</div>
    </div>
    <div className="deck-status-item"><span>HOST</span><strong>{snapshot?.hostName ?? '—'}</strong></div>
    <div className="deck-specs">
      <button className="specs-visibility" onClick={onToggleSpecs} title={specsVisible ? 'Hide system specs' : 'Show system specs'} aria-label={specsVisible ? 'Hide system specs' : 'Show system specs'}><EyeIcon crossed={!specsVisible} /></button>
      <p title={specsVisible ? specs : undefined}>{specsVisible ? specs : 'System specs hidden'}</p>
    </div>
    <div className="deck-status-item align-end"><span>UPTIME</span><strong>{snapshot ? formatUptime(snapshot.uptimeSeconds) : '—'}</strong></div>
  </section>;
}

export function CpuCard({ snapshot, details }: { snapshot: SystemSnapshot | null; details: HardwareDetails | null }) {
  const cores = snapshot?.perCpuPercent ?? [];
  const columns = cores.length <= 8 ? Math.max(1, cores.length) : cores.length <= 16 ? 8 : 16;
  return <DeckPanel className="metric-card series-cpu cpu-card" title="CPU" meta={`${snapshot?.logicalCpuCount ?? 0} THREADS`}>
    <div className="cpu-card-body">
      <div className="metric-value"><strong>{snapshot ? `${snapshot.cpuPercent.toFixed(0)}%` : '—'}</strong><small>total load</small><span className="cpu-processes">{snapshot?.processCount ?? 0} processes</span><span className="cpu-base" title="Processor base speed">{details?.cpuBaseMhz ? `BASE ${(details.cpuBaseMhz / 1000).toFixed(2)} GHz` : 'BASE —'}</span></div>
      <div className="core-grid" style={{ '--core-columns': columns } as CSSProperties} aria-label="Per-thread load">
        {cores.map((value, index) => <i key={index} title={`Thread ${index + 1}: ${value.toFixed(0)}%`} style={{ '--core-load': `${value}%` } as CSSProperties} />)}
      </div>
    </div>
  </DeckPanel>;
}

export function GpuCard({ snapshot, details }: { snapshot: SystemSnapshot | null; details: HardwareDetails | null }) {
  const total = snapshot?.gpuMemoryBytes ?? 0;
  const used = snapshot?.gpuMemoryUsedBytes ?? 0;
  return <DeckPanel className="metric-card series-gpu" title="GPU" meta="LOAD">
    <div className="metric-value"><strong>{snapshot ? `${snapshot.gpuPercent.toFixed(0)}%` : '—'}</strong></div>
    <div className="metric-detail"><span>DIRECTX</span><b>{details?.gpuFeatureLevel ?? '—'}</b></div>
    <div className="metric-detail"><span>DRIVER</span><b>{details?.gpuDriverVersion ?? '—'}</b></div>
    <div className="metric-detail"><span>VRAM</span><b>{total ? `${formatBytes(used)} / ${formatBytes(total, 0)}` : '—'}</b></div>
    <UsageBar value={percent(used, total)} label="Dedicated GPU memory in use" />
  </DeckPanel>;
}

function memorySlots(details: HardwareDetails | null): string {
  if (!details) return '—';
  const slots = details.memorySlotsUsed ? `${details.memorySlotsUsed} / ${details.memorySlotsTotal ?? '?'}` : null;
  const kind = details.memoryType ? `${details.memoryType}${details.memorySpeedMts ? `-${details.memorySpeedMts}` : ''}` : null;
  return [slots, kind].filter(Boolean).join(' · ') || '—';
}

export function MemoryCard({ snapshot, memoryPercent, details }: { snapshot: SystemSnapshot | null; memoryPercent: number; details: HardwareDetails | null }) {
  return <DeckPanel className="metric-card series-memory" title="RAM" meta="PRESSURE">
    <div className="metric-value"><strong>{snapshot ? `${memoryPercent.toFixed(0)}%` : '—'}</strong></div>
    <div className="metric-detail"><span>USED</span><b>{snapshot ? `${formatBytes(snapshot.usedMemoryBytes)} / ${formatBytes(snapshot.totalMemoryBytes, 0)}` : '—'}</b></div>
    <UsageBar value={memoryPercent} label="Memory in use" />
    <div className="metric-detail"><span>SWAP</span><b>{snapshot ? formatBytes(snapshot.usedSwapBytes) : '—'}</b></div>
    <div className="metric-detail"><span>SLOTS</span><b title="Memory slots in use / total, memory type and speed (MT/s)">{memorySlots(details)}</b></div>
  </DeckPanel>;
}

function driveKind(details: HardwareDetails | null, mountPoint: string): string | null {
  const letter = mountPoint.replace(/[:\\/]+$/, '').toUpperCase();
  const drive = details?.drives.find((item) => item.letter === letter);
  if (!drive) return null;
  if (drive.mediaType && drive.busType) return `${drive.mediaType} (${drive.busType})`;
  return drive.mediaType ?? drive.busType;
}

export function DiskCard({ snapshot, disks, details }: { snapshot: SystemSnapshot | null; disks: DiskSample[]; details: HardwareDetails | null }) {
  return <DeckPanel className="metric-card series-disk" title="DISK" meta="PHYSICAL I/O">
    <div className="io-pair">
      <div><span>WRITE</span><strong>{snapshot ? formatRate(snapshot.diskWriteBytesPerSec) : '—'}</strong></div>
      <div><span>READ</span><strong>{snapshot ? formatRate(snapshot.diskReadBytesPerSec) : '—'}</strong></div>
    </div>
    <div className={`drive-list ${disks.length > 2 ? 'is-scrollable' : ''}`}>{disks.length ? disks.map((disk) => {
      const used = percent(disk.totalBytes - disk.availableBytes, disk.totalBytes);
      const name = disk.mountPoint || disk.name;
      const kind = driveKind(details, name);
      return <div className="drive-row" key={`${disk.name}-${disk.mountPoint}`} title={`${name} ${formatBytes(disk.totalBytes - disk.availableBytes)} used of ${formatBytes(disk.totalBytes)}`}>
        <div className="drive-meta"><span>{name}</span>{kind && <em>{kind}</em>}<b>{formatBytes(disk.totalBytes)}</b></div>
        <div className="drive-usage"><UsageBar value={used} label={`${name} capacity used`} /><b>{used.toFixed(0)}%</b></div>
      </div>;
    }) : <span className="drive-empty">Awaiting drives</span>}</div>
  </DeckPanel>;
}

/**
 * Local and public IP, hidden by default on every launch. Revealing them runs one
 * lookup (the public address needs an HTTPS request); hiding them forgets the values.
 */
function NetworkAddresses() {
  const [identity, setIdentity] = useState<NetworkIdentity | null>(null);
  const [state, setState] = useState<'hidden' | 'loading' | 'shown'>('hidden');
  const reveal = async () => {
    if (state !== 'hidden') { setState('hidden'); setIdentity(null); return; }
    setState('loading');
    try { setIdentity(await getNetworkIdentity()); } catch { setIdentity(null); }
    setState((current) => current === 'loading' ? 'shown' : current);
  };
  const value = (address: string | null | undefined) => state === 'hidden' ? '••••••••' : state === 'loading' ? 'resolving…' : address ?? 'unavailable';
  return <div className={`net-addresses ${state}`}>
    <button className="specs-visibility" onClick={() => void reveal()} title={state === 'hidden' ? 'Show IP addresses' : 'Hide IP addresses'} aria-label={state === 'hidden' ? 'Show IP addresses' : 'Hide IP addresses'}><EyeIcon crossed={state === 'hidden'} /></button>
    <div className="metric-detail"><span>LOCAL IP</span><b>{value(identity?.localIp)}</b></div>
    <div className="metric-detail"><span>PUBLIC IP</span><b>{value(identity?.publicIp)}</b></div>
  </div>;
}

export function NetworkCard({ snapshot, rates }: { snapshot: SystemSnapshot | null; rates: { received: number; transmitted: number; peak: number } }) {
  return <DeckPanel className="metric-card series-network" title="NETWORK" meta="LIVE">
    <div className="io-pair">
      <div><span>↓ RECEIVED</span><strong>{snapshot ? formatRate(rates.received) : '—'}</strong></div>
      <div><span>↑ SENT</span><strong>{snapshot ? formatRate(rates.transmitted) : '—'}</strong></div>
    </div>
    <NetworkAddresses />
    <div className="metric-detail"><span>◆ SESSION PEAK</span><b>{snapshot ? formatRate(rates.peak) : '—'}</b></div>
  </DeckPanel>;
}

export function ProcessesPanel({ snapshot }: { snapshot: SystemSnapshot | null }) {
  return <DeckPanel className="processes-panel" title="Top processes" meta={`${snapshot?.processCount ?? 0} ACTIVE`}>
    <div className="process-list">
      <div className="list-head"><span>PROCESS</span><span>CPU</span><span>MEMORY</span><span>PID</span></div>
      {snapshot?.topProcesses.length ? snapshot.topProcesses.map((process) => <div className="process-row" key={process.pid}><span><i />{process.name}</span><strong>{process.cpuPercent.toFixed(1)}%</strong><strong>{formatBytes(process.memoryBytes)}</strong><code>{process.pid}</code></div>) : <EmptyState text="Native process stream is waiting for the desktop runtime." />}
    </div>
  </DeckPanel>;
}

function incidentSourceClass(code: string): string {
  if (/^(CPU)\b/.test(code)) return 'source-cpu';
  if (/^(RAM|MEMORY)\b/.test(code)) return 'source-memory';
  if (/^(GPU|VRAM)\b/.test(code)) return 'source-gpu';
  if (/^DISK\b/.test(code)) return 'source-disk';
  if (/^(NET|NETWORK)\b/.test(code)) return 'source-network';
  return '';
}

type AlertEntry = { key: string; timeMs: number; incident: IncidentItem; record?: undefined } | { key: string; timeMs: number; record: WindowsEventRecord; incident?: undefined };

function alertMatches(entry: AlertEntry, filter: AlertFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'live') return Boolean(entry.incident);
  if (filter === 'critical') return entry.incident ? entry.incident.level === 'critical' : entry.record.kind === 'critical';
  return entry.record?.category === filter;
}

interface AlertsPanelProps {
  incidents: IncidentItem[];
  events: WindowsEventRecord[];
  filter: AlertFilter;
  onFilterChange: (filter: AlertFilter) => void;
  onShowEvent: (target: HTMLElement, record: WindowsEventRecord) => void;
  onHideEvent: () => void;
}

/** Live HORUS incidents and curated Windows Event Log records in one feed, newest first. */
export function AlertsPanel({ incidents, events, filter, onFilterChange, onShowEvent, onHideEvent }: AlertsPanelProps) {
  const entries: AlertEntry[] = [
    ...incidents.map((incident) => ({ key: `incident-${incident.id}`, timeMs: incident.timestampMs, incident })),
    ...events.map((record) => ({ key: `event-${record.id}`, timeMs: Date.parse(record.timestamp) || 0, record })),
  ].sort((left, right) => right.timeMs - left.timeMs);
  const countFor = (id: AlertFilter) => entries.reduce((total, entry) => total + (alertMatches(entry, id) ? entry.record?.count ?? 1 : 0), 0);
  const visible = entries.filter((entry) => alertMatches(entry, filter));

  return <DeckPanel className="alerts-panel" title="Alerts" meta="INCIDENTS + WINDOWS EVENTS">
    <div className="event-filters alert-filters" role="tablist" aria-label="Alert category">
      {ALERT_FILTERS.map((option) => <button key={option.id} className={`${option.id} ${filter === option.id ? 'active' : ''}`} onClick={() => { onFilterChange(option.id); onHideEvent(); }} role="tab" aria-selected={filter === option.id}><span>{option.label}</span><strong>{countFor(option.id)}</strong></button>)}
    </div>
    <div className="event-list" onScroll={onHideEvent}>
      {visible.length ? visible.map((entry) => entry.incident
        ? <article className={`incident-packet ${entry.incident.level} ${incidentSourceClass(entry.incident.code)}`} key={entry.key}>
            <i />
            <time>{new Date(entry.incident.timestampMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time>
            <b>{entry.incident.code}</b>
            <div className="incident-copy">
              <p title={entry.incident.message}>{entry.incident.message}</p>
              {entry.incident.details?.length ? <div className="incident-details">{entry.incident.details.map((detail) => <span key={detail}>{detail}</span>)}</div> : null}
            </div>
          </article>
        : <article className={`event-row ${entry.record.kind} ${entry.record.category}`} key={entry.key} tabIndex={0} onMouseEnter={(event) => onShowEvent(event.currentTarget, entry.record)} onMouseLeave={onHideEvent} onFocus={(event) => onShowEvent(event.currentTarget, entry.record)} onBlur={onHideEvent}>
            <i />
            <div className="event-copy"><div className="event-identity"><strong>{entry.record.summary}</strong><span>{entry.record.category.toUpperCase()} · ID {entry.record.eventId}</span></div><p>{entry.record.source}</p></div>
            <div className="event-trailing">{entry.record.count > 1 && <b>×{entry.record.count}</b>}<time>{new Date(entry.record.timestamp).toLocaleString()}</time></div>
          </article>)
        : <div className="event-empty"><span>CHANNEL CLEAR</span><strong>No {ALERT_FILTERS.find((option) => option.id === filter)?.label.toLowerCase()} alerts</strong><p>Timeouts, telemetry deviations and curated Windows events appear here automatically.</p></div>}
    </div>
  </DeckPanel>;
}
