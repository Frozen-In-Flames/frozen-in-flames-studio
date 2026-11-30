import { describe, expect, it } from 'vitest';
import {
  MAX_ITD_SEC,
  MAX_SHELF_DB,
  binauralDecode,
  clampElevation,
  decodeStereoGains,
  encodeGains,
  wrapAzimuth,
} from '../src/audio/ambisonics.js';

describe('first-order encode gains (SN3D)', () => {
  it('front: X = 1, Y = Z = 0, W = 1/sqrt(2)', () => {
    const g = encodeGains(0, 0);
    expect(g.w).toBeCloseTo(Math.SQRT1_2, 12);
    expect(g.x).toBeCloseTo(1, 12);
    expect(g.y).toBeCloseTo(0, 12);
    expect(g.z).toBeCloseTo(0, 12);
  });

  it('left: Y = 1, X = Z = 0; right and back mirror it', () => {
    const left = encodeGains(90, 0);
    expect(left.y).toBeCloseTo(1, 12);
    expect(left.x).toBeCloseTo(0, 12);
    expect(left.z).toBeCloseTo(0, 12);
    expect(encodeGains(-90, 0).y).toBeCloseTo(-1, 12);
    expect(encodeGains(180, 0).x).toBeCloseTo(-1, 12);
  });

  it('up: Z = 1 with no horizontal component; down: Z = -1', () => {
    const up = encodeGains(0, 90);
    expect(up.z).toBeCloseTo(1, 12);
    expect(up.x).toBeCloseTo(0, 12);
    expect(up.y).toBeCloseTo(0, 12);
    expect(encodeGains(0, -90).z).toBeCloseTo(-1, 12);
  });

  it('the directional components lie on the unit sphere at any direction', () => {
    for (const [az, el] of [
      [37, 24],
      [-123, -40],
      [179, 89],
      [-45, 0],
    ] as const) {
      const g = encodeGains(az, el);
      expect(g.x * g.x + g.y * g.y + g.z * g.z).toBeCloseTo(1, 10);
    }
  });

  it('wraps azimuth and clamps elevation', () => {
    expect(wrapAzimuth(450)).toBe(90);
    expect(wrapAzimuth(-270)).toBe(90);
    expect(clampElevation(120)).toBe(90);
    expect(encodeGains(450, 0).y).toBeCloseTo(encodeGains(90, 0).y, 12);
    expect(encodeGains(0, 120).z).toBeCloseTo(1, 12);
  });
});

describe('stereo decode (virtual cardioid pair at +/-30 degrees)', () => {
  it('a front source decodes equally to both channels', () => {
    const { left, right } = decodeStereoGains(0, 0);
    expect(left).toBeCloseTo(right, 12);
    expect(left).toBeCloseTo(0.5 * (1 + Math.cos(Math.PI / 6)), 10);
  });

  it('negative control: a left-encoded source does NOT decode equally; it lands predominantly left', () => {
    const { left, right } = decodeStereoGains(90, 0);
    expect(left).toBeCloseTo(0.75, 10);
    expect(right).toBeCloseTo(0.25, 10);
    expect(Math.abs(left - right)).toBeGreaterThan(0.4);
    const mirrored = decodeStereoGains(-90, 0);
    expect(mirrored.right).toBeCloseTo(0.75, 10);
    expect(mirrored.left).toBeCloseTo(0.25, 10);
  });

  it('a back source decodes equally but much quieter than front (cardioid null behind)', () => {
    const back = decodeStereoGains(180, 0);
    expect(back.left).toBeCloseTo(back.right, 10);
    expect(back.left).toBeLessThan(decodeStereoGains(0, 0).left * 0.2);
  });

  it('elevation alone does not unbalance the stereo decode', () => {
    const up = decodeStereoGains(0, 60);
    expect(up.left).toBeCloseTo(up.right, 10);
  });
});

describe('generic headphone decode', () => {
  it('front: identical ears, no delay, no shelf', () => {
    const b = binauralDecode(0, 0);
    expect(b.leftGain).toBeCloseTo(b.rightGain, 12);
    expect(b.leftDelaySec).toBe(0);
    expect(b.rightDelaySec).toBe(0);
    expect(b.leftShelfDb).toBeCloseTo(0, 12);
    expect(b.rightShelfDb).toBeCloseTo(0, 12);
  });

  it('hard left: far (right) ear is delayed by the full ITD and shelved down', () => {
    const b = binauralDecode(90, 0);
    expect(b.leftDelaySec).toBe(0);
    expect(b.rightDelaySec).toBeCloseTo(MAX_ITD_SEC, 12);
    expect(b.leftShelfDb).toBeCloseTo(MAX_SHELF_DB, 10);
    expect(b.rightShelfDb).toBeCloseTo(-MAX_SHELF_DB, 10);
    expect(b.leftGain).toBeGreaterThan(b.rightGain * 5);
  });

  it('hard right mirrors hard left', () => {
    const b = binauralDecode(-90, 0);
    expect(b.rightDelaySec).toBe(0);
    expect(b.leftDelaySec).toBeCloseTo(MAX_ITD_SEC, 12);
    expect(b.rightGain).toBeGreaterThan(b.leftGain * 5);
  });
});
