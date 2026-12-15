/**
 * Bounded local performance metrics & percentile calculation (G3).
 * Zero external dependencies, no hidden telemetry, no credentials/env capture.
 */

/**
 * Compute linear-interpolated percentile from a sorted numeric array.
 * @param {number[]} sorted
 * @param {number} p - Percentile in [0, 100]
 * @returns {number|null}
 */
export function percentile(sorted, p) {
  if (!Array.isArray(sorted) || sorted.length === 0) return null;
  if (sorted.length === 1) return roundMs(sorted[0]);
  const rank = (p / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  if (low === high) return roundMs(sorted[low]);
  const weight = rank - low;
  return roundMs(sorted[low] * (1 - weight) + sorted[high] * weight);
}

function roundMs(value) {
  return Number(Number(value).toFixed(2));
}

/**
 * Summarize an array of millisecond durations into bounded stats.
 * @param {number[]} samples
 */
export function summarizeDurations(samples) {
  const valid = (Array.isArray(samples) ? samples : [])
    .filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  if (valid.length === 0) {
    return {
      samples: 0,
      minMs: null,
      p50Ms: null,
      p95Ms: null,
      p99Ms: null,
      maxMs: null,
      totalMs: 0,
    };
  }
  const totalMs = roundMs(valid.reduce((acc, v) => acc + v, 0));
  return {
    samples: valid.length,
    minMs: roundMs(valid[0]),
    p50Ms: percentile(valid, 50),
    p95Ms: percentile(valid, 95),
    p99Ms: percentile(valid, 99),
    maxMs: roundMs(valid[valid.length - 1]),
    totalMs,
  };
}

/**
 * Bounded in-memory ring collector for runtime hotspots (never persists secrets/argv).
 */
export class BoundedPerfCollector {
  constructor(maxSamplesPerKey = 200) {
    this.maxSamplesPerKey = Math.max(1, maxSamplesPerKey);
    this.buckets = new Map();
  }

  record(category, durationMs) {
    if (typeof category !== 'string' || !category) return;
    if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return;
    let list = this.buckets.get(category);
    if (!list) {
      list = [];
      this.buckets.set(category, list);
    }
    if (list.length >= this.maxSamplesPerKey) {
      list.shift();
    }
    list.push(durationMs);
  }

  snapshot() {
    const out = {};
    for (const [key, list] of this.buckets.entries()) {
      out[key] = summarizeDurations(list);
    }
    return out;
  }

  clear() {
    this.buckets.clear();
  }
}
