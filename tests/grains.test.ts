import { describe, expect, it } from 'vitest';
import {
  grainEnvelope,
  planGrains,
  DEFAULT_GRAIN_PARAMS,
  type GrainSource,
} from '../src/audio/grains.js';

const sources: GrainSource[] = [
  { id: 'a', durationSec: 2 },
  { id: 'b', durationSec: 3 },
  { id: 'c', durationSec: 4 },
];

describe('grainEnvelope', () => {
  it('is a Hann window: 0 at the ends, 1 at the center, symmetric', () => {
    expect(grainEnvelope(0)).toBeCloseTo(0, 12);
    expect(grainEnvelope(1)).toBeCloseTo(0, 12);
    expect(grainEnvelope(0.5)).toBeCloseTo(1, 12);
    expect(grainEnvelope(0.25)).toBeCloseTo(grainEnvelope(0.75), 12);
  });
  it('clamps outside [0, 1]', () => {
    expect(grainEnvelope(-1)).toBeCloseTo(0, 12);
    expect(grainEnvelope(2)).toBeCloseTo(0, 12);
  });
});

describe('planGrains', () => {
  it('plans density x duration grains, in time order', () => {
    const events = planGrains(sources, DEFAULT_GRAIN_PARAMS, 4, 7);
    expect(events).toHaveLength(48); // 12 grains/s over 4 s
    for (let i = 1; i < events.length; i++) {
      expect(events[i].atSec).toBeGreaterThanOrEqual(events[i - 1].atSec);
    }
    for (const ev of events) {
      expect(ev.atSec).toBeGreaterThanOrEqual(0);
      expect(ev.atSec).toBeLessThan(4.1);
    }
  });

  it('keeps every grain inside its source and parameter bounds', () => {
    const events = planGrains(sources, DEFAULT_GRAIN_PARAMS, 4, 7);
    const byId = new Map(sources.map((s) => [s.id, s]));
    for (const ev of events) {
      const src = byId.get(ev.itemId)!;
      expect(src).toBeDefined();
      expect(ev.positionSec).toBeGreaterThanOrEqual(0);
      expect(ev.positionSec).toBeLessThanOrEqual(src.durationSec - ev.durationSec + 1e-9);
      expect(ev.durationSec).toBeCloseTo(DEFAULT_GRAIN_PARAMS.grainMs / 1000, 9);
      expect(ev.playbackRate).toBeGreaterThanOrEqual(1 * (1 - DEFAULT_GRAIN_PARAMS.rateSpread));
      expect(ev.playbackRate).toBeLessThanOrEqual(1 * (1 + DEFAULT_GRAIN_PARAMS.rateSpread));
      expect(ev.gain).toBeGreaterThanOrEqual(0.36);
      expect(ev.gain).toBeLessThanOrEqual(0.58);
      expect(Math.abs(ev.pan)).toBeLessThanOrEqual(0.7);
    }
  });

  it('is deterministic per seed and changes with the seed', () => {
    const a = planGrains(sources, DEFAULT_GRAIN_PARAMS, 4, 7);
    const b = planGrains(sources, DEFAULT_GRAIN_PARAMS, 4, 7);
    const c = planGrains(sources, DEFAULT_GRAIN_PARAMS, 4, 8);
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
  });

  it('returns no grains for an empty selection', () => {
    expect(planGrains([], DEFAULT_GRAIN_PARAMS, 4, 7)).toEqual([]);
  });

  it('clamps out-of-range parameters', () => {
    const events = planGrains(
      sources,
      { grainMs: 9999, densityPerSec: 500, sprayMs: -5, rate: 99, rateSpread: 7 },
      1,
      7,
    );
    expect(events).toHaveLength(40); // density clamped to 40/s
    for (const ev of events) expect(ev.durationSec).toBeCloseTo(0.25, 9); // grain clamped to 250 ms
  });
});
