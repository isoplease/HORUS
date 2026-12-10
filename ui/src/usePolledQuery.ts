import { useEffect, useRef } from 'react';

/** How often a blocked poll re-checks whether the previous request finished. */
const BUSY_RETRY_MS = 250;

export interface PolledQueryOptions<T> {
  /** Polling runs only while this is true. */
  enabled: boolean;
  intervalMs: number;
  /** After this long without a response, onTimeout fires once (the request keeps running). */
  timeoutMs: number;
  fetch: () => Promise<T>;
  onData: (data: T) => void;
  onError: (error: unknown) => void;
  onTimeout: () => void;
}

/**
 * Polls a native telemetry query on a fixed cadence without overlapping requests.
 * The next request starts `intervalMs` after the previous one started (or as soon as it
 * finishes, if it took longer). `MONITORING_PAUSED` rejections are ignored. Callbacks are
 * read through a ref, so passing new closures on every render never restarts the loop.
 */
export function usePolledQuery<T>(options: PolledQueryOptions<T>): void {
  const latest = useRef(options);
  latest.current = options;
  const inFlight = useRef(false);
  const { enabled, intervalMs, timeoutMs } = options;

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let timer: number | undefined;
    const run = async () => {
      if (inFlight.current) { timer = window.setTimeout(run, BUSY_RETRY_MS); return; }
      inFlight.current = true;
      const started = performance.now();
      const timeout = window.setTimeout(() => { if (!cancelled) latest.current.onTimeout(); }, timeoutMs);
      try {
        const data = await latest.current.fetch();
        if (cancelled) return;
        latest.current.onData(data);
      } catch (error) {
        if (!cancelled && String(error) !== 'MONITORING_PAUSED') latest.current.onError(error);
      } finally {
        window.clearTimeout(timeout);
        inFlight.current = false;
        if (!cancelled) timer = window.setTimeout(run, Math.max(0, intervalMs - (performance.now() - started)));
      }
    };
    void run();
    return () => { cancelled = true; if (timer !== undefined) window.clearTimeout(timer); };
  }, [enabled, intervalMs, timeoutMs]);
}
