import { describe, expect, it } from 'vitest';
import {
  AdsrEnvelope,
  BUILT_IN_TRAJECTORIES,
  DEFAULT_ROUTES,
  MAX_VOICES,
  VECTOR_PRESETS,
  VoicePool,
  cornerGains,
  evaluateTrajectory,
  keyTrackingValue,
  lfoValue,
  resolveModulation,
  trajectoryDuration,
  trajectoryPhase,
  validateRoutingTable,
  velocityMap,
  type ModRoute,
  type ModSourceValues,
  type Trajectory,
} from '../src/audio/vectorsynth.js';

describe('cornerGains', () => {
  it('sums to 1 across a swept grid of positions', () => {
    for (let xi = 0; xi <= 20; xi++) {
      for (let yi = 0; yi <= 20; yi++) {
        const g = cornerGains({ x: xi / 20, y: yi / 20 });
        expect(g.a + g.b + g.c + g.d).toBeCloseTo(1, 12);
        for (const v of [g.a, g.b, g.c, g.d]) {
          expect(v).toBeGreaterThanOrEqual(0);
          expect(v).toBeLessThanOrEqual(1);
        }
      }
    }
  });
  it('sums to 1 at irregular positions', () => {
    for (const pos of [
      { x: 0.123, y: 0.987 },
      { x: 0.999, y: 0.001 },
      { x: 0.333, y: 0.666 },
      { x: 0.5, y: 0.5 },
    ]) {
      const g = cornerGains(pos);
      expect(g.a + g.b + g.c + g.d).toBeCloseTo(1, 12);
    }
  });
  it('at each corner position only that corner has gain 1', () => {
    expect(cornerGains({ x: 0, y: 0 })).toEqual({ a: 1, b: 0, c: 0, d: 0 });
    expect(cornerGains({ x: 1, y: 0 })).toEqual({ a: 0, b: 1, c: 0, d: 0 });
    expect(cornerGains({ x: 0, y: 1 })).toEqual({ a: 0, b: 0, c: 1, d: 0 });
    expect(cornerGains({ x: 1, y: 1 })).toEqual({ a: 0, b: 0, c: 0, d: 1 });
  });
  it('at the center all four corners share equally', () => {
    const g = cornerGains({ x: 0.5, y: 0.5 });
    expect(g.a).toBeCloseTo(0.25, 12);
    expect(g.b).toBeCloseTo(0.25, 12);
    expect(g.c).toBeCloseTo(0.25, 12);
    expect(g.d).toBeCloseTo(0.25, 12);
  });
  it('clamps out-of-square positions to the square', () => {
    expect(cornerGains({ x: -2, y: 0.5 })).toEqual(cornerGains({ x: 0, y: 0.5 }));
    expect(cornerGains({ x: 0.5, y: 7 })).toEqual(cornerGains({ x: 0.5, y: 1 }));
  });
});

describe('trajectory evaluation', () => {
  const two: Trajectory = {
    points: [
      { x: 0, y: 0, legTime: 0 },
      { x: 1, y: 1, legTime: 4 },
    ],
    loop: false,
  };
  it('duration sums the leg times after the first point', () => {
    expect(trajectoryDuration(two)).toBe(4);
    const three: Trajectory = {
      points: [
        { x: 0, y: 0, legTime: 99 },
        { x: 0.5, y: 0, legTime: 1.5 },
        { x: 0.5, y: 1, legTime: 2.5 },
      ],
      loop: false,
    };
    expect(trajectoryDuration(three)).toBe(4);
  });
  it('starts at the first point and hits each point at its time', () => {
    expect(evaluateTrajectory(two, 0)).toEqual({ x: 0, y: 0 });
    expect(evaluateTrajectory(two, 4)).toEqual({ x: 1, y: 1 });
  });
  it('interpolates linearly between points', () => {
    expect(evaluateTrajectory(two, 2)).toEqual({ x: 0.5, y: 0.5 });
    expect(evaluateTrajectory(two, 1)).toEqual({ x: 0.25, y: 0.25 });
  });
  it('holds the final point after the end when not looping', () => {
    expect(evaluateTrajectory(two, 100)).toEqual({ x: 1, y: 1 });
  });
  it('wraps to the start when looping', () => {
    const looped: Trajectory = { points: two.points, loop: true };
    expect(evaluateTrajectory(looped, 4)).toEqual({ x: 0, y: 0 });
    expect(evaluateTrajectory(looped, 6)).toEqual({ x: 0.5, y: 0.5 });
    expect(evaluateTrajectory(looped, 9)).toEqual({ x: 0.25, y: 0.25 });
  });
  it('a single point holds everywhere', () => {
    const hold: Trajectory = { points: [{ x: 0.3, y: 0.7, legTime: 0 }], loop: true };
    expect(evaluateTrajectory(hold, 0)).toEqual({ x: 0.3, y: 0.7 });
    expect(evaluateTrajectory(hold, 50)).toEqual({ x: 0.3, y: 0.7 });
  });
  it('phase runs 0 to 1 over one pass and wraps when looping', () => {
    expect(trajectoryPhase(two, 0)).toBe(0);
    expect(trajectoryPhase(two, 2)).toBeCloseTo(0.5, 12);
    expect(trajectoryPhase(two, 4)).toBe(1);
    expect(trajectoryPhase(two, 40)).toBe(1);
    const looped: Trajectory = { points: two.points, loop: true };
    expect(trajectoryPhase(looped, 6)).toBeCloseTo(0.5, 12);
  });
});

describe('velocityMap', () => {
  it('every curve maps 0 to 0 and 1 to 1', () => {
    for (const curve of ['linear', 'exponential', 'logarithmic', 'fixed-step'] as const) {
      expect(velocityMap(curve, 0)).toBe(0);
      expect(velocityMap(curve, 1)).toBe(1);
    }
  });
  it('linear is the identity', () => {
    expect(velocityMap('linear', 0.37)).toBeCloseTo(0.37, 12);
  });
  it('exponential is v squared: below linear in between', () => {
    expect(velocityMap('exponential', 0.5)).toBeCloseTo(0.25, 12);
    expect(velocityMap('exponential', 0.5)).toBeLessThan(velocityMap('linear', 0.5));
  });
  it('logarithmic is above linear in between', () => {
    const mid = velocityMap('logarithmic', 0.5);
    expect(mid).toBeGreaterThan(0.5);
    expect(mid).toBeLessThan(1);
    expect(mid).toBeCloseTo(Math.log(1 + (Math.E - 1) * 0.5), 12);
  });
  it('fixed-step quantizes to the five levels', () => {
    const levels = new Set([0, 0.25, 0.5, 0.75, 1]);
    for (let v = 0; v <= 1.0001; v += 0.01) {
      expect(levels.has(velocityMap('fixed-step', Math.min(1, v)))).toBe(true);
    }
    expect(velocityMap('fixed-step', 0.1)).toBe(0);
    expect(velocityMap('fixed-step', 0.3)).toBe(0.25);
    expect(velocityMap('fixed-step', 0.9)).toBe(1);
  });
  it('all curves are monotonic non-decreasing and clamp input', () => {
    for (const curve of ['linear', 'exponential', 'logarithmic', 'fixed-step'] as const) {
      let prev = -Infinity;
      for (let v = 0; v <= 1.0001; v += 0.02) {
        const out = velocityMap(curve, Math.min(1, v));
        expect(out).toBeGreaterThanOrEqual(prev);
        prev = out;
      }
      expect(velocityMap(curve, -0.5)).toBe(0);
      expect(velocityMap(curve, 2)).toBe(1);
    }
  });
});

describe('lfoValue', () => {
  it('sine starts at 0, peaks at quarter phase', () => {
    expect(lfoValue('sine', 0)).toBeCloseTo(0, 12);
    expect(lfoValue('sine', 0.25)).toBeCloseTo(1, 12);
    expect(lfoValue('sine', 0.75)).toBeCloseTo(-1, 12);
  });
  it('square is +1 for the first half, -1 for the second', () => {
    expect(lfoValue('square', 0)).toBe(1);
    expect(lfoValue('square', 0.49)).toBe(1);
    expect(lfoValue('square', 0.5)).toBe(-1);
    expect(lfoValue('square', 0.99)).toBe(-1);
  });
  it('sawtooth ramps from -1 to just under 1', () => {
    expect(lfoValue('sawtooth', 0)).toBe(-1);
    expect(lfoValue('sawtooth', 0.5)).toBeCloseTo(0, 12);
    expect(lfoValue('sawtooth', 0.999)).toBeCloseTo(0.998, 9);
  });
  it('triangle peaks at quarter phase and troughs at three quarters', () => {
    expect(lfoValue('triangle', 0)).toBeCloseTo(0, 12);
    expect(lfoValue('triangle', 0.25)).toBeCloseTo(1, 12);
    expect(lfoValue('triangle', 0.75)).toBeCloseTo(-1, 12);
  });
  it('all waveforms stay within [-1, 1] and wrap by phase', () => {
    for (const w of ['sine', 'triangle', 'sawtooth', 'square'] as const) {
      for (let p = 0; p < 3; p += 0.013) {
        const v = lfoValue(w, p);
        expect(v).toBeGreaterThanOrEqual(-1);
        expect(v).toBeLessThanOrEqual(1);
      }
      expect(lfoValue(w, 1.25)).toBeCloseTo(lfoValue(w, 0.25), 12);
    }
  });
});

describe('AdsrEnvelope', () => {
  const params = { attack: 0.1, decay: 0.2, sustain: 0.6, release: 0.5 };
  it('is silent before note-on', () => {
    const e = new AdsrEnvelope(params);
    expect(e.level(0)).toBe(0);
    e.noteOn(1);
    expect(e.level(0.5)).toBe(0);
  });
  it('attacks linearly to 1, decays linearly to sustain, then holds', () => {
    const e = new AdsrEnvelope(params);
    e.noteOn(0);
    expect(e.level(0)).toBe(0);
    expect(e.level(0.05)).toBeCloseTo(0.5, 9);
    expect(e.level(0.1)).toBeCloseTo(1, 9);
    expect(e.level(0.2)).toBeCloseTo(0.8, 9);
    expect(e.level(0.3)).toBeCloseTo(0.6, 9);
    expect(e.level(5)).toBeCloseTo(0.6, 9);
  });
  it('release starts from the CURRENT level, not sustain', () => {
    const e = new AdsrEnvelope(params);
    e.noteOn(0);
    e.noteOff(0.05); // mid-attack: current level is 0.5, sustain is 0.6
    expect(e.level(0.05)).toBeCloseTo(0.5, 9);
    const justAfter = e.level(0.1);
    expect(justAfter).toBeLessThan(0.5);
    expect(justAfter).toBeGreaterThan(0);
  });
  it('release decays toward zero', () => {
    const e = new AdsrEnvelope(params);
    e.noteOn(0);
    e.noteOff(1);
    expect(e.level(1)).toBeCloseTo(0.6, 9);
    expect(e.level(6)).toBeLessThan(0.01);
  });
  it('zero attack reaches the decay segment immediately', () => {
    const e = new AdsrEnvelope({ attack: 0, decay: 0.2, sustain: 0.5, release: 0.1 });
    e.noteOn(0);
    expect(e.level(0)).toBeCloseTo(1, 9);
    expect(e.level(0.2)).toBeCloseTo(0.5, 9);
  });
});

describe('validateRoutingTable', () => {
  it('accepts the shipped default table and an empty table', () => {
    expect(validateRoutingTable(DEFAULT_ROUTES)).toEqual([]);
    expect(validateRoutingTable([])).toEqual([]);
  });
  it('NEGATIVE CONTROL: a route to a nonexistent destination fails', () => {
    const bad = [
      { source: 'lfo', destination: 'detune', amount: 0.5 },
    ] as unknown as ModRoute[];
    const errors = validateRoutingTable(bad);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join(' ')).toContain('unknown destination');
  });
  it('NEGATIVE CONTROL: a route from a nonexistent source fails', () => {
    const bad = [
      { source: 'neural-net', destination: 'plane-x', amount: 0.5 },
    ] as unknown as ModRoute[];
    const errors = validateRoutingTable(bad);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join(' ')).toContain('unknown source');
  });
  it('NEGATIVE CONTROL: non-finite and out-of-range amounts fail', () => {
    expect(
      validateRoutingTable([{ source: 'lfo', destination: 'plane-x', amount: NaN }]).length,
    ).toBeGreaterThan(0);
    expect(
      validateRoutingTable([{ source: 'lfo', destination: 'plane-x', amount: 1.5 }]).length,
    ).toBeGreaterThan(0);
    expect(
      validateRoutingTable([{ source: 'lfo', destination: 'plane-x', amount: -1 }]),
    ).toEqual([]);
  });
  it('NEGATIVE CONTROL: a duplicate source to destination pair fails', () => {
    const dup: ModRoute[] = [
      { source: 'lfo', destination: 'plane-x', amount: 0.2 },
      { source: 'lfo', destination: 'plane-x', amount: 0.3 },
    ];
    const errors = validateRoutingTable(dup);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join(' ')).toContain('duplicate');
  });
});

describe('resolveModulation', () => {
  const values: ModSourceValues = {
    vectorEnvelope: 0.5,
    lfo: 1,
    velocity: 0.8,
    keyTracking: -0.5,
  };
  it('with no routes the base passes through, amp scale 1, no cutoff offset', () => {
    const r = resolveModulation([], values, { x: 0.3, y: 0.4 });
    expect(r).toEqual({ x: 0.3, y: 0.4, cutoffOctaves: 0, ampScale: 1 });
  });
  it('plane routes offset the base and clamp to the square', () => {
    const r = resolveModulation(
      [{ source: 'lfo', destination: 'plane-x', amount: 0.5 }],
      values,
      { x: 0.8, y: 0.4 },
    );
    expect(r.x).toBe(1); // 0.8 + 0.5 * 1, clamped
    expect(r.y).toBe(0.4);
  });
  it('filter routes sum into octaves from every routed source', () => {
    const r = resolveModulation(
      [
        { source: 'vector-envelope', destination: 'filter-cutoff', amount: 0.6 },
        { source: 'key-tracking', destination: 'filter-cutoff', amount: 0.4 },
      ],
      values,
      { x: 0, y: 0 },
    );
    expect(r.cutoffOctaves).toBeCloseTo(0.6 * 0.5 + 0.4 * -0.5, 12);
  });
  it('amplitude routes scale around 1 and clamp to [0, 1.5]', () => {
    const up = resolveModulation(
      [{ source: 'velocity', destination: 'amplitude', amount: 0.25 }],
      values,
      { x: 0, y: 0 },
    );
    expect(up.ampScale).toBeCloseTo(1.2, 12);
    const maxed = resolveModulation(
      [{ source: 'velocity', destination: 'amplitude', amount: 1 }],
      { ...values, velocity: 1 },
      { x: 0, y: 0 },
    );
    expect(maxed.ampScale).toBe(1.5);
  });
  it('keyTrackingValue is 0 at C4 and reaches 1 two octaves up', () => {
    expect(keyTrackingValue(60)).toBe(0);
    expect(keyTrackingValue(84)).toBe(1);
    expect(keyTrackingValue(36)).toBe(-1);
    expect(keyTrackingValue(127)).toBe(1);
  });
});

describe('VoicePool', () => {
  it('fills free slots, then grows to capacity', () => {
    const pool = new VoicePool(3);
    expect(pool.acquire(60, 0.8, 0)).toEqual({ index: 0, stolen: null });
    expect(pool.acquire(62, 0.8, 0.1)).toEqual({ index: 1, stolen: null });
    expect(pool.acquire(64, 0.8, 0.2)).toEqual({ index: 2, stolen: null });
    expect(pool.activeCount).toBe(3);
  });
  it('reuses a freed slot before stealing', () => {
    const pool = new VoicePool(2);
    pool.acquire(60, 0.8, 0);
    pool.acquire(62, 0.8, 0.1);
    pool.free(0);
    expect(pool.acquire(64, 0.8, 0.2)).toEqual({ index: 0, stolen: null });
  });
  it('at capacity, steals a releasing voice before a sounding one', () => {
    const pool = new VoicePool(2);
    pool.acquire(60, 0.9, 0);
    pool.acquire(62, 0.9, 0.1);
    pool.markReleasing(62);
    const r = pool.acquire(64, 0.8, 0.2);
    expect(r.stolen).toBe(1);
    expect(pool.slots[1].midi).toBe(64);
    expect(pool.slots[1].releasing).toBe(false);
  });
  it('at capacity with none releasing, steals the quietest voice', () => {
    const pool = new VoicePool(2);
    pool.acquire(60, 0.9, 0);
    pool.acquire(62, 0.2, 0.1);
    const r = pool.acquire(64, 0.8, 0.2);
    expect(r.stolen).toBe(1);
  });
  it('markReleasing only marks matching, sounding voices', () => {
    const pool = new VoicePool(3);
    pool.acquire(60, 0.8, 0);
    pool.acquire(60, 0.8, 0.1);
    pool.acquire(62, 0.8, 0.2);
    expect(pool.markReleasing(60)).toEqual([0, 1]);
    expect(pool.markReleasing(60)).toEqual([]);
    expect(pool.slots[2].releasing).toBe(false);
  });
  it('defaults to the 12-voice cap', () => {
    expect(new VoicePool().capacity).toBe(MAX_VOICES);
    expect(MAX_VOICES).toBe(12);
  });
});

describe('shipped configurations', () => {
  it('every preset has four corners, a valid routing table, and an in-square trajectory', () => {
    for (const preset of VECTOR_PRESETS) {
      expect(preset.settings.corners).toHaveLength(4);
      expect(validateRoutingTable(preset.settings.routes)).toEqual([]);
      for (const p of preset.settings.trajectory.points) {
        expect(p.x).toBeGreaterThanOrEqual(0);
        expect(p.x).toBeLessThanOrEqual(1);
        expect(p.y).toBeGreaterThanOrEqual(0);
        expect(p.y).toBeLessThanOrEqual(1);
      }
    }
  });
  it('every built-in trajectory stays in the unit square and evaluates finitely', () => {
    for (const { trajectory } of BUILT_IN_TRAJECTORIES) {
      for (const p of trajectory.points) {
        expect(p.x).toBeGreaterThanOrEqual(0);
        expect(p.x).toBeLessThanOrEqual(1);
        expect(p.y).toBeGreaterThanOrEqual(0);
        expect(p.y).toBeLessThanOrEqual(1);
      }
      for (let t = 0; t < 30; t += 0.37) {
        const pos = evaluateTrajectory(trajectory, t);
        expect(Number.isFinite(pos.x)).toBe(true);
        expect(Number.isFinite(pos.y)).toBe(true);
        const g = cornerGains(pos);
        expect(g.a + g.b + g.c + g.d).toBeCloseTo(1, 9);
      }
    }
  });
});
