import { formatRate } from './format';
import { TIMELINE_RANGES, TIMELINE_SERIES, type TelemetryPoint, type TimelineRange, type TimelineSeries } from './model';

/** Vertical time grid per range: a line every `step` seconds, labelled with `label`. */
const TIME_GRID: Record<TimelineRange, { step: number; label: (secondsAgo: number) => string }> = {
  30: { step: 5, label: (seconds) => `-${seconds}s` },
  60: { step: 10, label: (seconds) => `-${seconds}s` },
  300: { step: 60, label: (seconds) => `-${seconds / 60}m` },
};

/**
 * Fixed logarithmic scales for the byte-rate series. A rate always sits at the same
 * height, whatever range is selected, and small background I/O stays visible next to
 * large bursts. Disk: 10 KB/s at 0 %, 10 MB/s on the 50 % line, 10 GB/s at 100 %.
 */
const DISK_LOG_RANGE = { min: 10 * 1024, max: 10 * 1024 ** 3 };
const NETWORK_LOG_RANGE = { min: 1024, max: 1024 ** 3 };
const DISK_AXIS_LABELS = ['10 GB/s', '10 MB/s', '10 KB/s'];

/** Position of `value` on a log scale between `min` (0) and `max` (100). */
function logPercent(value: number, { min, max }: { min: number; max: number }): number {
  if (!(value > min)) return 0;
  return Math.min(100, (Math.log10(value / min) / Math.log10(max / min)) * 100);
}

interface TelemetryTimelineProps {
  samples: TelemetryPoint[];
  range: TimelineRange;
  setRange: (range: TimelineRange) => void;
  enabled: Record<TimelineSeries, boolean>;
  toggleSeries: (series: TimelineSeries) => void;
  /** Shows every series when `true`, hides every series when `false`. */
  setAllSeries: (visible: boolean) => void;
  fault: boolean;
  time: Date;
}

export function TelemetryTimeline({ samples, range, setRange, enabled, toggleSeries, setAllSeries, fault, time }: TelemetryTimelineProps) {
  const visible = samples.slice(-range);
  const offset = Math.max(0, range - visible.length);
  const xAt = (index: number) => ((offset + index) / Math.max(1, range - 1)) * 1000;
  const yAt = (value: number) => 66 - Math.min(100, Math.max(0, value)) * .56;
  const pointsFor = (key: 'cpu' | 'memory' | 'gpu') => visible.map((sample, index) => `${xAt(index).toFixed(1)},${yAt(sample[key]).toFixed(1)}`).join(' ');
  const diskTotal = (sample: TelemetryPoint) => sample.diskRead + sample.diskWrite;
  const networkHeight = (value: number, band: number) => (logPercent(value, NETWORK_LOG_RANGE) / 100) * band;
  const grid = TIME_GRID[range];
  const gridTicks = Array.from({ length: Math.floor(range / grid.step) + 1 }, (_, index) => index * grid.step);
  const tickX = (secondsAgo: number) => ((range - secondsAgo) / range) * 1000;
  const diskPoints = visible.map((sample, index) => `${xAt(index).toFixed(1)},${yAt(logPercent(diskTotal(sample), DISK_LOG_RANGE)).toFixed(1)}`).join(' ');
  const anySeriesVisible = TIMELINE_SERIES.some((series) => enabled[series.id]);
  const barStep = Math.max(1, Math.floor(range / 72));
  const barWidth = Math.max(1.2, Math.min(5, 720 / range));
  // When the range holds more samples than bars fit, each bar shows the peak of its
  // own group of `barStep` seconds. Groups are anchored to the clock (not to the
  // window edge), so bars keep their height while the chart scrolls and no burst
  // between drawn bars is dropped.
  const networkBars: Array<{ key: number; x: number; received: number; transmitted: number }> = [];
  visible.forEach((sample, index) => {
    const key = Math.floor(sample.timestampMs / 1_000 / barStep);
    const last = networkBars.at(-1);
    if (last && last.key === key) {
      last.x = xAt(index);
      last.received = Math.max(last.received, sample.received);
      last.transmitted = Math.max(last.transmitted, sample.transmitted);
    } else {
      networkBars.push({ key, x: xAt(index), received: sample.received, transmitted: sample.transmitted });
    }
  });
  const spikes = visible.flatMap((sample, index) => {
    if (index === 0) return [];
    return (['cpu', 'memory', 'gpu'] as const).flatMap((series) => {
      if (!enabled[series]) return [];
      const change = sample[series] - visible[index - 1][series];
      return sample[series] >= 65 && change >= 18 ? [{ series, value: sample[series], timestampMs: sample.timestampMs, x: xAt(index), y: yAt(sample[series]) }] : [];
    });
  }).slice(-3);
  const spikeLabels = spikes.map((spike) => ({ ...spike, left: Math.min(94, Math.max(4, spike.x / 10)), top: Math.max(32, spike.y - 2) })).sort((left, right) => left.left - right.left);
  for (let start = 0; start < spikeLabels.length;) {
    let end = start + 1;
    while (end < spikeLabels.length && spikeLabels[end].left - spikeLabels[end - 1].left < 10) end += 1;
    const count = end - start;
    if (count > 1) {
      const group = spikeLabels.slice(start, end);
      const spacing = 9;
      const center = group.reduce((total, spike) => total + spike.left, 0) / count;
      let first = center - spacing * (count - 1) / 2;
      first = Math.max(4, Math.min(first, 94 - spacing * (count - 1)));
      const alignedTop = Math.max(...group.map((spike) => spike.top));
      group.forEach((spike, index) => { spike.left = first + index * spacing; spike.top = alignedTop; });
    }
    start = end;
  }
  const latest = visible.at(-1);
  const seriesReading = (series: TimelineSeries) => {
    if (series === 'network') return formatRate(Math.max(latest?.received ?? 0, latest?.transmitted ?? 0));
    if (series === 'disk') return formatRate(latest ? diskTotal(latest) : 0);
    return `${(latest?.[series] ?? 0).toFixed(0)}%`;
  };

  return <section className="deck-panel telemetry-module">
    <header className="timeline-header"><div className="deck-panel-head"><h2>Live timeline</h2></div><div className="timeline-ranges" aria-label="Telemetry time range">{TIMELINE_RANGES.map((option) => <button key={option.value} className={range === option.value ? 'active' : ''} onClick={() => setRange(option.value)} aria-pressed={range === option.value}>{option.label}</button>)}</div></header>
    <div className="timeline-series" aria-label="Visible telemetry series"><button className="series-all" onClick={() => setAllSeries(!anySeriesVisible)} title={anySeriesVisible ? 'Hide every series' : 'Show every series'}>{anySeriesVisible ? 'HIDE ALL' : 'SHOW ALL'}</button>{TIMELINE_SERIES.map((series) => <button key={series.id} className={`series-toggle ${series.id} ${enabled[series.id] ? 'active' : ''}`} onClick={() => toggleSeries(series.id)} aria-pressed={enabled[series.id]}><i />{series.label}<small>{seriesReading(series.id)}</small></button>)}<time className="timeline-clock">{time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time></div>
    <div className="timeline-chart" role="img" aria-label={`CPU, GPU, memory, disk and network activity for the last ${range} seconds`}>
      <svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
        <defs><filter id="timeline-glow"><feGaussianBlur stdDeviation="2.2" result="blur" /><feMerge><feMergeNode in="blur" /><feMergeNode in="SourceGraphic" /></feMerge></filter></defs>
        <g className="timeline-grid"><path d="M0 10H1000M0 38H1000M0 66H1000M0 73H1000M0 92H1000" />{gridTicks.map((seconds) => <path d={`M${tickX(seconds).toFixed(1)} 0V100`} key={seconds} />)}</g>
        {enabled.network && <g className="network-pulses">{networkBars.map((bar) => <g key={bar.key}><rect className="receive" x={Math.min(998, bar.x) - barWidth} y={73 - networkHeight(bar.received, 18)} width={barWidth} height={networkHeight(bar.received, 18)} /><rect className="transmit" x={Math.min(998, bar.x) + .5} y="73" width={barWidth} height={networkHeight(bar.transmitted, 17)} /></g>)}</g>}
        {enabled.cpu && visible.length > 1 && <polyline className="timeline-line cpu" points={pointsFor('cpu')} />}
        {enabled.memory && visible.length > 1 && <polyline className="timeline-line memory" points={pointsFor('memory')} />}
        {enabled.gpu && visible.length > 1 && <polyline className="timeline-line gpu" points={pointsFor('gpu')} />}
        {enabled.disk && visible.length > 1 && <polyline className="timeline-line disk" points={diskPoints} />}
      </svg>
      <div className="timeline-y-axis" aria-hidden="true"><span>100%</span><span>50%</span><span>0%</span></div>
      {spikeLabels.map((spike) => <span className={`spike-label ${spike.series}`} key={`${spike.series}-${spike.timestampMs}`} style={{ left: `${spike.left}%`, top: `${spike.top}%` }}><b>{new Date(spike.timestampMs).toLocaleTimeString([], { minute: '2-digit', second: '2-digit' })}</b>{spike.value.toFixed(0)}%</span>)}
      {fault && <span className="query-fault-marker" title="Core telemetry query stalled">/</span>}
      {!visible.length && <span className="timeline-waiting">AWAITING TELEMETRY STREAM</span>}
      {enabled.disk && <div className="timeline-disk-axis" aria-label="Disk throughput scale (logarithmic)">{DISK_AXIS_LABELS.map((label) => <span key={label}>{label}</span>)}</div>}
      <div className="timeline-axis">{gridTicks.map((seconds) => <span key={seconds} style={{ left: `${tickX(seconds) / 10}%` }}>{seconds === 0 ? 'NOW' : grid.label(seconds)}</span>)}</div>
    </div>
  </section>;
}


