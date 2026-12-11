import type { EventCategory, ThemeSettings, WindowsEventRecord } from './types';

/** Polling cadence and response windows per native channel (milliseconds). */
export const POLL_INTERVALS = { core: 1_000, process: 2_000, disk: 15_000, events: 60_000 } as const;
export const QUERY_TIMEOUTS = { core: 2_500, process: 4_000, disk: 6_000, events: 10_000 } as const;

export const DEFAULT_THEME: ThemeSettings = {
  background: '#050c14', backgroundTransparency: 0, card: '#0b1119', line: '#a9fece', heading: '#ffffff', info: '#86a4b7', accent: '#20c9f4', chart: '#35e2c2', warning: '#ffbd59', critical: '#ff5577', cardOpacity: 100, glow: 100, radius: 10, gap: 10,
};

/** Alerts panel filters: live HORUS incidents plus curated Windows Event Log categories. */
export type AlertFilter = 'all' | 'live' | 'critical' | EventCategory;
export const ALERT_FILTERS: Array<{ id: AlertFilter; label: string }> = [
  { id: 'all', label: 'ALL' }, { id: 'live', label: 'LIVE' }, { id: 'critical', label: 'CRITICAL' }, { id: 'hardware', label: 'HARDWARE' }, { id: 'os', label: 'OS' }, { id: 'app', label: 'APP' },
];

export type UpdatePhase = 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'installing' | 'error';
export type TimelineRange = 30 | 60 | 300;
export type TimelineSeries = 'cpu' | 'memory' | 'gpu' | 'disk' | 'network';
export type QueryKey = keyof typeof POLL_INTERVALS;
export type QueryIssue = 'TIMEOUT' | 'ERROR';
export type IncidentLevel = 'info' | 'warning' | 'critical' | 'recovery';
export interface EventTooltip { record: WindowsEventRecord; top: number; left: number; width: number; above: boolean; }
/** One timeline sample. Percent series are 0-100; byte series are bytes per second. */
export interface TelemetryPoint { timestampMs: number; cpu: number; memory: number; gpu: number; received: number; transmitted: number; diskRead: number; diskWrite: number; }
/** A live HORUS incident. `details` are short context chips shown under the message. */
export interface IncidentItem { id: number; timestampMs: number; level: IncidentLevel; code: string; message: string; details?: string[]; }

export const TIMELINE_RANGES: Array<{ value: TimelineRange; label: string }> = [{ value: 30, label: '30S' }, { value: 60, label: '60S' }, { value: 300, label: '5M' }];
export const TIMELINE_SERIES: Array<{ id: TimelineSeries; label: string }> = [{ id: 'cpu', label: 'CPU' }, { id: 'gpu', label: 'GPU' }, { id: 'memory', label: 'RAM' }, { id: 'disk', label: 'DISK' }, { id: 'network', label: 'NET' }];
export const QUERY_LABELS: Record<QueryKey, string> = { core: 'CORE', process: 'PROCESS', disk: 'DISK', events: 'EVENT LOG' };
export const QUERY_DESCRIPTIONS: Record<QueryKey, string> = { core: 'Live CPU, RAM, GPU, network or disk I/O sample', process: 'Process activity sample', disk: 'Disk capacity sample', events: 'Windows Event Log sample' };
