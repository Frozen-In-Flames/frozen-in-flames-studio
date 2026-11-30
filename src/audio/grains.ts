/**
 * grains.ts — granular playback for the Statistical Catalog Sampler.
 *
 * A selection of catalog items is rendered as a grain cloud: short
 * windowed slices of the source buffers, scheduled at a set density.
 * Each grain reads from a position inside one of the selected items,
 * at a playback rate near the user's rate setting, through a Hann
 * window envelope, panned across the stereo field.
 *
 * The planning half is pure and deterministic: planGrains turns a
 * selection, parameters, a duration, and a seed into an exact list of
 * grain events, so the schedule itself is unit-testable. GrainPlayer
 * then realizes a plan with Web Audio nodes on a lookahead timer,
 * the same scheduling pattern as the Studio's sequencer, and loops
 * the plan window until stopped.
 */

import type { AudioHost } from './engine.js';
import { mulberry32 } from './sampling.js';

export interface GrainSource {
  id: string;
  durationSec: number;
}

export interface GrainParams {
  /** Grain length in milliseconds, 10-250. */
  grainMs: number;
  /** Grains per second, 1-40. */
  densityPerSec: number;
  /** Read-position jitter in milliseconds, 0-250. */
  sprayMs: number;
  /** Center playback rate, 0.25-2. */
  rate: number;
  /** Random rate deviation, 0-0.9 (fraction of the center rate). */
  rateSpread: number;
}

export const DEFAULT_GRAIN_PARAMS: GrainParams = {
  grainMs: 90,
  densityPerSec: 12,
  sprayMs: 60,
  rate: 1,
  rateSpread: 0.25,
};

export interface GrainEvent {
  itemId: string;
  /** Offset from the start of the plan window, seconds. */
  atSec: number;
  /** Read position inside the source buffer, seconds. */
  positionSec: number;
  /** Grain length, seconds. */
  durationSec: number;
  playbackRate: number;
  /** Peak gain of the grain envelope, 0-1. */
  gain: number;
  /** Stereo pan, -1 (left) to 1 (right). */
  pan: number;
}

/** Hann window: 0 at both ends, 1 at the center. The grain envelope shape. */
export function grainEnvelope(t01: number): number {
  const t = Math.max(0, Math.min(1, t01));
  return 0.5 - 0.5 * Math.cos(2 * Math.PI * t);
}

function clampParams(p: GrainParams): GrainParams {
  return {
    grainMs: Math.max(10, Math.min(250, p.grainMs)),
    densityPerSec: Math.max(1, Math.min(40, p.densityPerSec)),
    sprayMs: Math.max(0, Math.min(250, p.sprayMs)),
    rate: Math.max(0.25, Math.min(2, p.rate)),
    rateSpread: Math.max(0, Math.min(0.9, p.rateSpread)),
  };
}

/**
 * Plan a grain cloud over `durationSec` seconds. Deterministic in
 * (sources, params, durationSec, seed): the same inputs always yield
 * the same event list. Grains are returned in time order.
 */
export function planGrains(
  sources: readonly GrainSource[],
  params: GrainParams,
  durationSec: number,
  seed: number,
): GrainEvent[] {
  if (sources.length === 0) return [];
  const p = clampParams(params);
  const rng = mulberry32(seed);
  const grainSec = p.grainMs / 1000;
  const spraySec = p.sprayMs / 1000;
  const count = Math.max(1, Math.round(p.densityPerSec * durationSec));
  const events: GrainEvent[] = [];
  for (let i = 0; i < count; i++) {
    const source = sources[Math.floor(rng() * sources.length)];
    const baseAt = (i + 0.5) / p.densityPerSec;
    const atSec = Math.max(0, baseAt + (rng() * 2 - 1) * (0.5 / p.densityPerSec));
    const maxPos = Math.max(0, source.durationSec - grainSec);
    const center = maxPos > 0 ? rng() * maxPos : 0;
    const positionSec = Math.max(0, Math.min(maxPos, center + (rng() * 2 - 1) * spraySec));
    const playbackRate = p.rate * (1 + (rng() * 2 - 1) * p.rateSpread);
    events.push({
      itemId: source.id,
      atSec,
      positionSec,
      durationSec: grainSec,
      playbackRate,
      gain: 0.36 + rng() * 0.22,
      pan: (rng() * 2 - 1) * 0.7,
    });
  }
  events.sort((a, b) => a.atSec - b.atSec);
  return events;
}

/** Precomputed Hann curve for setValueCurveAtTime. */
const ENVELOPE_POINTS = 24;
const envelopeCurve = new Float32Array(ENVELOPE_POINTS);
for (let i = 0; i < ENVELOPE_POINTS; i++) {
  envelopeCurve[i] = grainEnvelope(i / (ENVELOPE_POINTS - 1));
}

/**
 * Realizes grain plans on the host bus. One plan window (WINDOW_SEC)
 * is scheduled ahead on a 25 ms lookahead timer; when the window
 * ends, the next window is planned from seed + window index, so the
 * cloud continues indefinitely but stays reproducible per window.
 */
export class GrainPlayer {
  static readonly WINDOW_SEC = 4;
  static readonly LOOKAHEAD = 0.15;
  static readonly INTERVAL_MS = 25;

  private host: AudioHost;
  private out: GainNode;
  private timer: ReturnType<typeof setInterval> | null = null;
  private sources: { item: GrainSource; buffer: AudioBuffer }[] = [];
  private params: GrainParams = DEFAULT_GRAIN_PARAMS;
  private seed = 1;
  private windowIndex = 0;
  private windowStart = 0;
  private scheduledUpTo = 0;
  private active = new Set<AudioBufferSourceNode>();

  constructor(host: AudioHost) {
    this.host = host;
    this.out = host.ctx.createGain();
    this.out.gain.value = 0.9;
    this.out.connect(host.bus);
  }

  get playing(): boolean {
    return this.timer !== null;
  }

  /**
   * Start a cloud over the given items. Items without a decoded
   * buffer are skipped; if none have buffers, nothing plays.
   */
  play(
    items: readonly { id: string; durationSec: number; buffer: AudioBuffer | null }[],
    params: GrainParams,
    seed: number,
  ): boolean {
    this.stop();
    const usable = items.filter(
      (i): i is { id: string; durationSec: number; buffer: AudioBuffer } => i.buffer !== null,
    );
    if (usable.length === 0) return false;
    this.sources = usable.map((i) => ({
      item: { id: i.id, durationSec: i.durationSec },
      buffer: i.buffer,
    }));
    this.params = clampParams(params);
    this.seed = seed;
    this.windowIndex = 0;
    this.windowStart = this.host.ctx.currentTime + 0.06;
    this.scheduledUpTo = this.windowStart;
    this.timer = setInterval(() => this.tick(), GrainPlayer.INTERVAL_MS);
    return true;
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const src of this.active) {
      try {
        src.stop();
      } catch {
        // already stopped
      }
      src.disconnect();
    }
    this.active.clear();
  }

  private tick(): void {
    const horizon = this.host.ctx.currentTime + GrainPlayer.LOOKAHEAD;
    while (this.scheduledUpTo < horizon) {
      const windowEnd = this.windowStart + GrainPlayer.WINDOW_SEC;
      if (this.scheduledUpTo >= windowEnd) {
        this.windowIndex += 1;
        this.windowStart = windowEnd;
      }
      const plan = planGrains(
        this.sources.map((s) => s.item),
        this.params,
        GrainPlayer.WINDOW_SEC,
        this.seed + this.windowIndex,
      );
      for (const ev of plan) {
        const at = this.windowStart + ev.atSec;
        if (at >= this.scheduledUpTo && at < horizon + GrainPlayer.WINDOW_SEC) {
          this.scheduleGrain(ev, at);
        }
      }
      this.scheduledUpTo = windowEnd;
    }
  }

  private scheduleGrain(ev: GrainEvent, at: number): void {
    const entry = this.sources.find((s) => s.item.id === ev.itemId);
    if (!entry) return;
    const ctx = this.host.ctx;
    const src = ctx.createBufferSource();
    src.buffer = entry.buffer;
    src.playbackRate.value = ev.playbackRate;
    const gain = ctx.createGain();
    const curve = new Float32Array(envelopeCurve.length);
    for (let i = 0; i < curve.length; i++) curve[i] = envelopeCurve[i] * ev.gain;
    gain.gain.setValueCurveAtTime(curve, at, ev.durationSec);
    let tail: AudioNode = gain;
    if (typeof ctx.createStereoPanner === 'function') {
      const panner = ctx.createStereoPanner();
      panner.pan.value = ev.pan;
      gain.connect(panner);
      tail = panner;
    }
    src.connect(gain);
    tail.connect(this.out);
    src.onended = () => {
      this.active.delete(src);
      src.disconnect();
      gain.disconnect();
    };
    this.active.add(src);
    src.start(at, ev.positionSec, ev.durationSec + 0.05);
  }
}
