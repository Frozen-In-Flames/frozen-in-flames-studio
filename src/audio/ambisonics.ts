/**
 * ambisonics.ts — First-Order Ambisonic Panner.
 *
 * First-order ambisonics, and only first order: a mono signal is
 * encoded to the four SN3D/ACN channels W, X, Y, Z from a direction,
 * using the standard first-order spherical-harmonic gains. Nothing
 * here is higher-order, and no channel count above four exists.
 *
 * Stated convention (used by every function and test in this file):
 * azimuth 0 is front, positive azimuth turns LEFT (counterclockwise
 * seen from above), range -180..180 degrees. Elevation 0 is the
 * horizontal plane, +90 is directly above. With azimuth/elevation in
 * radians (az, el):
 *
 *   W = 1/sqrt(2)
 *   X = cos(el) * cos(az)     (front/back)
 *   Y = cos(el) * sin(az)     (left/right)
 *   Z = sin(el)               (up/down)
 *
 * So a front source has X = 1, Y = Z = 0, and a left source has
 * Y = 1, X = Z = 0.
 *
 * Decodes:
 * - Stereo: a virtual cardioid microphone pair at +/-30 degrees.
 *   A front source decodes equally to both channels; a left source
 *   decodes predominantly left (3:1 amplitude at exactly +/-90).
 * - Headphone: a generic first-order binaural decode: virtual
 *   cardioid pair at +/-65 degrees, a fixed interaural time
 *   difference (up to 0.7 ms, proportional to sin(azimuth)), and a
 *   fixed high-shelf difference between the ears. It is built from
 *   these stated constants. It is NOT an HRTF render: no SOFA file
 *   is loaded, measured, or claimed anywhere in this module.
 *
 * The pure functions (encodeGains, decodeStereoGains, binauralDecode)
 * are the specification; the AmbisonicPanner Web Audio class wires
 * exactly those numbers into gain/delay/filter nodes, so what the
 * panel readout shows is what the graph applies.
 */

import type { AudioHost } from './engine.js';

/** The four first-order channel gains for one direction (SN3D). */
export interface AmbiGains {
  w: number;
  x: number;
  y: number;
  z: number;
}

const DEG = Math.PI / 180;

/** Wrap an azimuth in degrees into [-180, 180]. */
export function wrapAzimuth(azimuthDeg: number): number {
  let a = azimuthDeg % 360;
  if (a > 180) a -= 360;
  if (a < -180) a += 360;
  return a;
}

/** Clamp an elevation in degrees into [-90, 90]. */
export function clampElevation(elevationDeg: number): number {
  return Math.max(-90, Math.min(90, elevationDeg));
}

/**
 * First-order SN3D encode gains for a direction. The directional
 * components are the first-order spherical harmonics; W carries the
 * SN3D 1/sqrt(2) scaling.
 */
export function encodeGains(azimuthDeg: number, elevationDeg: number): AmbiGains {
  const az = wrapAzimuth(azimuthDeg) * DEG;
  const el = clampElevation(elevationDeg) * DEG;
  const cosEl = Math.cos(el);
  return {
    w: Math.SQRT1_2,
    x: cosEl * Math.cos(az),
    y: cosEl * Math.sin(az),
    z: Math.sin(el),
  };
}

/** Decode a first-order field through one virtual cardioid at `micAzimuthDeg` (horizontal). */
function cardioidDecode(g: AmbiGains, micAzimuthDeg: number): number {
  const m = micAzimuthDeg * DEG;
  // Cardioid = omni + dipole toward the mic direction, equal weights.
  // The omni term uses sqrt(2)*W so a front source reads 1 before the
  // dipole term is added; the 0.5 is the cardioid's own scaling.
  return 0.5 * (Math.SQRT2 * g.w + g.x * Math.cos(m) + g.y * Math.sin(m));
}

/** Half-angle of the virtual stereo microphone pair, in degrees. */
export const STEREO_MIC_HALF_ANGLE = 30;

/**
 * Stereo decode gains for a source encoded at the given direction:
 * what the left and right channels receive. Front decodes equally;
 * anything off-centre decodes unequally.
 */
export function decodeStereoGains(
  azimuthDeg: number,
  elevationDeg: number,
): { left: number; right: number } {
  const g = encodeGains(azimuthDeg, elevationDeg);
  return {
    left: cardioidDecode(g, STEREO_MIC_HALF_ANGLE),
    right: cardioidDecode(g, -STEREO_MIC_HALF_ANGLE),
  };
}

/** Half-angle of the virtual headphone microphone pair, in degrees. */
export const HEADPHONE_MIC_HALF_ANGLE = 65;
/** Largest interaural time difference the headphone decode applies, in seconds. */
export const MAX_ITD_SEC = 0.0007;
/** Largest high-shelf difference between ears, in dB (near ear +, far ear -). */
export const MAX_SHELF_DB = 6;
/** Shelf frequency of the headphone decode's fixed shelf filters, in Hz. */
export const SHELF_FREQ_HZ = 4000;

export interface BinauralDecode {
  leftGain: number;
  rightGain: number;
  /** Delay applied to the left ear, in seconds (the far ear is delayed). */
  leftDelaySec: number;
  /** Delay applied to the right ear, in seconds. */
  rightDelaySec: number;
  /** High-shelf gain for the left ear, in dB. */
  leftShelfDb: number;
  /** High-shelf gain for the right ear, in dB. */
  rightShelfDb: number;
}

/**
 * The generic headphone decode for a direction: cardioid pair at
 * +/-65 degrees, ITD proportional to sin(azimuth) applied to the far
 * ear, and a shelf difference proportional to sin(azimuth). At front
 * both ears are identical: equal gains, no delay, no shelf.
 */
export function binauralDecode(azimuthDeg: number, elevationDeg: number): BinauralDecode {
  const g = encodeGains(azimuthDeg, elevationDeg);
  const lateral = Math.sin(wrapAzimuth(azimuthDeg) * DEG); // +1 = hard left
  const itd = MAX_ITD_SEC * Math.abs(lateral);
  return {
    leftGain: cardioidDecode(g, HEADPHONE_MIC_HALF_ANGLE),
    rightGain: cardioidDecode(g, -HEADPHONE_MIC_HALF_ANGLE),
    leftDelaySec: lateral < 0 ? itd : 0,
    rightDelaySec: lateral > 0 ? itd : 0,
    leftShelfDb: MAX_SHELF_DB * lateral,
    rightShelfDb: -MAX_SHELF_DB * lateral,
  };
}

export type AmbiDecodeMode = 'stereo' | 'headphone';

export const AMBI_DECODE_LABELS: Record<AmbiDecodeMode, string> = {
  stereo: 'Stereo decode (virtual cardioid pair at ±30°)',
  headphone: 'Headphone decode (generic: cardioid pair at ±65°, fixed ITD and shelf)',
};

/**
 * A mono voice routed through the first-order encoder and one of the
 * decodes, as a Web Audio graph:
 *
 *   input -> [ear gain -> ear shelf -> ear delay] x2 -> stereo merger -> out
 *
 * setDirection applies the pure functions' numbers to the nodes, so
 * the audible decode and the panel's numeric readout cannot drift
 * apart.
 */
export class AmbisonicPanner {
  /** Connect the mono voice here. */
  readonly input: GainNode;
  private out: ChannelMergerNode;
  private leftGain: GainNode;
  private rightGain: GainNode;
  private leftShelf: BiquadFilterNode;
  private rightShelf: BiquadFilterNode;
  private leftDelay: DelayNode;
  private rightDelay: DelayNode;
  private ctx: BaseAudioContext;
  private _azimuth = 0;
  private _elevation = 0;
  private _mode: AmbiDecodeMode = 'stereo';

  constructor(host: AudioHost) {
    const ctx = host.ctx;
    this.ctx = ctx;
    this.input = ctx.createGain();
    this.leftGain = ctx.createGain();
    this.rightGain = ctx.createGain();
    this.leftShelf = ctx.createBiquadFilter();
    this.rightShelf = ctx.createBiquadFilter();
    for (const shelf of [this.leftShelf, this.rightShelf]) {
      shelf.type = 'highshelf';
      shelf.frequency.value = SHELF_FREQ_HZ;
      shelf.gain.value = 0;
    }
    this.leftDelay = ctx.createDelay(0.01);
    this.rightDelay = ctx.createDelay(0.01);
    this.out = ctx.createChannelMerger(2);
    this.input.connect(this.leftGain);
    this.input.connect(this.rightGain);
    this.leftGain.connect(this.leftShelf);
    this.rightGain.connect(this.rightShelf);
    this.leftShelf.connect(this.leftDelay);
    this.rightShelf.connect(this.rightDelay);
    this.leftDelay.connect(this.out, 0, 0);
    this.rightDelay.connect(this.out, 0, 1);
    this.apply();
  }

  /** Connect the decoded stereo output to a destination (usually the host bus). */
  connect(destination: AudioNode): void {
    this.out.connect(destination);
  }

  get azimuth(): number {
    return this._azimuth;
  }
  get elevation(): number {
    return this._elevation;
  }
  get mode(): AmbiDecodeMode {
    return this._mode;
  }

  setDirection(azimuthDeg: number, elevationDeg: number): void {
    this._azimuth = wrapAzimuth(azimuthDeg);
    this._elevation = clampElevation(elevationDeg);
    this.apply();
  }

  setMode(mode: AmbiDecodeMode): void {
    this._mode = mode;
    this.apply();
  }

  /** The gains the current direction and mode decode to (the readout values). */
  currentDecode(): { left: number; right: number } {
    if (this._mode === 'stereo') return decodeStereoGains(this._azimuth, this._elevation);
    const b = binauralDecode(this._azimuth, this._elevation);
    return { left: b.leftGain, right: b.rightGain };
  }

  private apply(): void {
    const t = this.ctx.currentTime;
    const tau = 0.03;
    if (this._mode === 'stereo') {
      const { left, right } = decodeStereoGains(this._azimuth, this._elevation);
      this.leftGain.gain.setTargetAtTime(left, t, tau);
      this.rightGain.gain.setTargetAtTime(right, t, tau);
      this.leftShelf.gain.setTargetAtTime(0, t, tau);
      this.rightShelf.gain.setTargetAtTime(0, t, tau);
      this.leftDelay.delayTime.setTargetAtTime(0, t, tau);
      this.rightDelay.delayTime.setTargetAtTime(0, t, tau);
    } else {
      const b = binauralDecode(this._azimuth, this._elevation);
      this.leftGain.gain.setTargetAtTime(b.leftGain, t, tau);
      this.rightGain.gain.setTargetAtTime(b.rightGain, t, tau);
      this.leftShelf.gain.setTargetAtTime(b.leftShelfDb, t, tau);
      this.rightShelf.gain.setTargetAtTime(b.rightShelfDb, t, tau);
      this.leftDelay.delayTime.setTargetAtTime(b.leftDelaySec, t, tau);
      this.rightDelay.delayTime.setTargetAtTime(b.rightDelaySec, t, tau);
    }
  }
}
