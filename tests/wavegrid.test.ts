import { describe, expect, it } from 'vitest';
import {
  COURANT_SAFETY,
  MAX_COURANT_2D,
  WaveGrid,
  measureOnset,
  renderWaveField,
  resampleLinear,
  signalPeak,
} from '../src/audio/wavegrid.js';

describe('WaveGrid Courant clamp', () => {
  it('defaults to a stable Courant number, unclamped', () => {
    const g = new WaveGrid();
    expect(g.size).toBe(96);
    expect(g.courant).toBe(0.5);
    expect(g.courantClamped).toBe(false);
  });

  it('negative control: a Courant request above the 2D stability limit is clamped, never honoured', () => {
    const g = new WaveGrid({ size: 32 });
    const res = g.setCourant(0.99);
    expect(res.clamped).toBe(true);
    expect(res.applied).toBeLessThan(0.99);
    expect(res.applied).toBeLessThanOrEqual(MAX_COURANT_2D);
    expect(res.applied).toBeCloseTo(MAX_COURANT_2D * COURANT_SAFETY, 12);
    expect(g.courant).toBe(res.applied);
    expect(g.courantClamped).toBe(true);
    // The constructor clamps the same way.
    const g2 = new WaveGrid({ size: 32, courant: 2 });
    expect(g2.courantClamped).toBe(true);
    expect(g2.courant).toBeLessThanOrEqual(MAX_COURANT_2D);
  });

  it('honours requests at or under the limit and rejects non-positive requests', () => {
    const g = new WaveGrid({ size: 32 });
    expect(g.setCourant(0.3)).toEqual({ applied: 0.3, clamped: false });
    expect(g.courantClamped).toBe(false);
    expect(() => g.setCourant(0)).toThrow(RangeError);
    expect(() => g.setCourant(Number.NaN)).toThrow(RangeError);
    expect(() => new WaveGrid({ size: 8 })).toThrow(RangeError);
  });
});

describe('WaveGrid propagation', () => {
  const render = () =>
    renderWaveField({
      size: 96,
      courant: 0.5,
      damping: 0,
      boundary: 'reflective',
      sampleRate: 11025,
      seconds: 0.2,
      excitation: { kind: 'impulse', x: 16, y: 48, amplitude: 1, radius: 2 },
      probes: [
        { x: 26, y: 48 }, // 10 cells from the strike
        { x: 56, y: 48 }, // 40 cells
        { x: 86, y: 48 }, // 70 cells
      ],
    });

  it('a pulse reaches a far probe later than a near probe, at the Courant speed', () => {
    const { probeSignals } = render();
    const onsets = probeSignals.map((s) => measureOnset(s, 0.05));
    expect(onsets[0]).toBeGreaterThan(0);
    expect(onsets[1]).toBeGreaterThan(onsets[0]);
    expect(onsets[2]).toBeGreaterThan(onsets[1]);
    // 30 cells between neighbouring probes at c = 0.5 cells/step is
    // 60 steps of travel; allow 25% for numerical dispersion.
    const expected = 30 / 0.5;
    expect(Math.abs(onsets[1] - onsets[0] - expected)).toBeLessThanOrEqual(expected * 0.25);
    expect(Math.abs(onsets[2] - onsets[1] - expected)).toBeLessThanOrEqual(expected * 0.25);
    // Implied speed from the outer probes: (70 - 10) cells over the
    // onset difference must sit near the Courant number.
    const implied = 60 / (onsets[2] - onsets[0]);
    expect(implied).toBeGreaterThan(0.35);
    expect(implied).toBeLessThan(0.65);
  });

  it('probes respond to a known excitation, and different probe positions hear different signals', () => {
    const { probeSignals } = render();
    for (const s of probeSignals) expect(signalPeak(s)).toBeGreaterThan(0.02);
    expect(probeSignals[0]).not.toEqual(probeSignals[1]);
    expect(probeSignals[1]).not.toEqual(probeSignals[2]);
  });

  it('is deterministic: the same render twice gives identical probe signals', () => {
    const a = render();
    const b = render();
    expect(a.probeSignals[1]).toEqual(b.probeSignals[1]);
  });

  it('a tone burst and a signal excitation both drive the probes', () => {
    const tone = renderWaveField({
      size: 64,
      courant: 0.5,
      damping: 0.002,
      sampleRate: 11025,
      seconds: 0.5,
      excitation: { kind: 'tone', x: 32, y: 32, frequency: 220, amplitude: 1, durationSec: 0.1 },
      probes: [{ x: 40, y: 32 }],
    });
    expect(signalPeak(tone.probeSignals[0])).toBeGreaterThan(0.2);

    const click = new Float32Array(64);
    click[0] = 1;
    const sig = renderWaveField({
      size: 64,
      courant: 0.5,
      damping: 0.002,
      sampleRate: 11025,
      seconds: 0.3,
      excitation: { kind: 'signal', x: 20, y: 32, signal: click, gain: 2 },
      probes: [{ x: 36, y: 32 }],
    });
    expect(signalPeak(sig.probeSignals[0])).toBeGreaterThan(0.02);
    expect(measureOnset(sig.probeSignals[0])).toBeGreaterThan(0);
  });
});

describe('WaveGrid energy behaviour', () => {
  it('a lossless grid stays bounded at the clamped Courant number across a long run', () => {
    const g = new WaveGrid({ size: 48, courant: 0.99, damping: 0 });
    expect(g.courantClamped).toBe(true);
    g.strike(24, 24, 1, 2);
    let maxSeen = 0;
    for (let i = 0; i < 30000; i++) {
      g.step();
      if (i % 250 === 0) maxSeen = Math.max(maxSeen, g.maxAbs());
    }
    expect(maxSeen).toBeLessThan(1);
    expect(Number.isFinite(g.pressureEnergy())).toBe(true);
  });

  it('a lossless grid roughly conserves field energy; a damped grid decays', () => {
    const lossless = new WaveGrid({ size: 48, courant: 0.5, damping: 0 });
    lossless.strike(24, 24, 1, 2);
    for (let i = 0; i < 200; i++) lossless.step();
    const e0 = lossless.pressureEnergy();
    for (let i = 0; i < 5000; i++) lossless.step();
    const e1 = lossless.pressureEnergy();
    expect(e1).toBeGreaterThan(e0 * 0.4);
    expect(e1).toBeLessThan(e0 * 2.5);

    const damped = new WaveGrid({ size: 48, courant: 0.5, damping: 0.01 });
    damped.strike(24, 24, 1, 2);
    for (let i = 0; i < 200; i++) damped.step();
    const d0 = damped.pressureEnergy();
    for (let i = 0; i < 20000; i++) damped.step();
    expect(damped.pressureEnergy()).toBeLessThan(d0 * 0.01);
  });

  it('absorbing boundaries drain the field faster than reflective ones', () => {
    const run = (boundary: 'reflective' | 'absorbing') => {
      const g = new WaveGrid({ size: 48, courant: 0.5, damping: 0, boundary });
      g.strike(24, 24, 1, 2);
      for (let i = 0; i < 3000; i++) g.step();
      return g.pressureEnergy();
    };
    const reflective = run('reflective');
    const absorbing = run('absorbing');
    expect(absorbing).toBeLessThan(reflective * 0.5);
  });
});

describe('wave helpers', () => {
  it('measureOnset returns -1 for silence and the right index for a known signal', () => {
    expect(measureOnset(new Float32Array(100))).toBe(-1);
    const s = new Float32Array(100);
    s[40] = 0.5;
    s[70] = 1;
    // 5% of peak (1) is 0.05; the first crossing is the 0.5 at index 40.
    expect(measureOnset(s, 0.05)).toBe(40);
    // At 60% of peak only the 1.0 at index 70 qualifies.
    expect(measureOnset(s, 0.6)).toBe(70);
  });

  it('resampleLinear preserves endpoints and constants', () => {
    const out = resampleLinear(new Float32Array([0, 1]), 5);
    expect(out.length).toBe(5);
    expect(out[0]).toBe(0);
    expect(out[4]).toBeCloseTo(1, 6);
    expect(out[2]).toBeCloseTo(0.5, 6);
    const flat = resampleLinear(new Float32Array([0.25, 0.25, 0.25]), 7);
    for (const v of flat) expect(v).toBeCloseTo(0.25, 6);
  });
});
