import { formatRate } from './format';
import { TIMELINE_RANGES, TIMELINE_SERIES, type TelemetryPoint, type TimelineRange, type TimelineSeries } from './model';

/** Lowest full-scale value for byte-rate series, so idle noise stays near the baseline. */
const DISK_SCALE_FLOOR = 1_000_000;
const NETWORK_SCALE_FLOOR = 100_000;

/** Largest value rounded up to the next 1, 2 or 5 × 10^n step, never below `floor`. */
function stableScale(values: number[], floor: number): number {
  const peak = Math.max(floor, ...values.filter(Number.isFinite));
  const magnitude = 10 ** Math.floor(Math.log10(peak));
  const step = [1, 2, 5, 10].find((multiplier) => peak <= multiplier * magnitude) ?? 10;
  return step * magnitude;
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
  // Byte-rate series are scaled against the whole stored history (not just the visible
  // window) and rounded up to a 1-2-5 step, so the scale stays put while the chart
  // scrolls and only changes when traffic crosses into a new step.
  const diskTotal = (sample: TelemetryPoint) => sample.diskRead + sample.diskWrite;
  const maxNetwork = stableScale(samples.map((sample) => Math.max(sample.received, sample.transmitted)), NETWORK_SCALE_FLOOR);
  const maxDisk = stableScale(samples.map(diskTotal), DISK_SCALE_FLOOR);
  const diskPoints = visible.map((sample, index) => `${xAt(index).toFixed(1)},${yAt((diskTotal(sample) / maxDisk) * 100).toFixed(1)}`).join(' ');
  const anySeriesVisible = TIMELINE_SERIES.some((series) => enabled[series.id]);
  const barStep = Math.max(1, Math.floor(range / 72));
  const barWidth = Math.max(1.2, Math.min(5, 720 / range));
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
        <g className="timeline-grid"><path d="M0 10H1000M0 38H1000M0 66H1000M0 73H1000M0 92H1000" />{[0, 250, 500, 750, 1000].map((x) => <path d={`M${x} 0V100`} key={x} />)}</g>
        {enabled.network && <g className="network-pulses">{visible.map((sample, index) => index % barStep === 0 ? <g key={sample.timestampMs}><rect className="receive" x={Math.min(998, xAt(index)) - barWidth} y={73 - (sample.received / maxNetwork) * 18} width={barWidth} height={(sample.received / maxNetwork) * 18} /><rect className="transmit" x={Math.min(998, xAt(index)) + .5} y="73" width={barWidth} height={(sample.transmitted / maxNetwork) * 17} /></g> : null)}</g>}
        {enabled.cpu && visible.length > 1 && <polyline className="timeline-line cpu" points={pointsFor('cpu')} />}
        {enabled.memory && visible.length > 1 && <polyline className="timeline-line memory" points={pointsFor('memory')} />}
        {enabled.gpu && visible.length > 1 && <polyline className="timeline-line gpu" points={pointsFor('gpu')} />}
        {enabled.disk && visible.length > 1 && <polyline className="timeline-line disk" points={diskPoints} />}
      </svg>
      <div className="timeline-y-axis" aria-hidden="true"><span>100%</span><span>50%</span><span>0%</span></div>
      {spikeLabels.map((spike) => <span className={`spike-label ${spike.series}`} key={`${spike.series}-${spike.timestampMs}`} style={{ left: `${spike.left}%`, top: `${spike.top}%` }}><b>{new Date(spike.timestampMs).toLocaleTimeString([], { minute: '2-digit', second: '2-digit' })}</b>{spike.value.toFixed(0)}%</span>)}
      {fault && <span className="query-fault-marker" title="Core telemetry query stalled">/</span>}
      {!visible.length && <span className="timeline-waiting">AWAITING TELEMETRY STREAM</span>}
      <div className="timeline-axis"><span>-{range === 300 ? '5m' : `${range}s`}</span><span>NOW</span></div>
    </div>
  </section>;
}


