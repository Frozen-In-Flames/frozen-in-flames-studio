/**
 * wavegrid.ts — Finite-Difference Wave Grid.
 *
 * A 2D grid of pressure cells advanced by the finite-difference form of
 * the acoustic wave equation (the standard FDTD leapfrog update):
 *
 *   next[i] = 2*cur[i] - prev[i] + c^2 * (left + right + up + down - 4*cur[i])
 *
 * where c is the Courant number, c = waveSpeed * dt / dx. In 2D the
 * update is stable only for c^2 <= 1/2, so the Courant number is
 * CLAMPED by this module: requesting a larger step does not speed
 * the wave up, it clamps, and the clamp is reported on the grid
 * (`courantClamped`) and in the return of `setCourant`. There is no
 * code path that steps the grid with an unclamped Courant number.
 * The applied clamp sits a hair under the limit (a 0.999 factor):
 * exactly at c^2 = 1/2 the checkerboard mode has a double root at
 * lambda = -1 and grows linearly, so the limit itself is marginally
 * unstable; just under it the field stays bounded indefinitely.
 *
 * A global damping coefficient scales each step's result by
 * (1 - damping); damping 0 is the lossless update. Boundaries are
 * either reflective (zero-gradient: a missing neighbour reads as the
 * cell itself, so waves reflect) or absorbing (a three-ring damping
 * sponge at the edges, a first-order approximation of an open
 * boundary; it is a sponge, not a Mur/PML boundary, and is named so).
 *
 * Excitation injects pressure into the field (a raised-cosine strike,
 * a tone burst, or an arbitrary signal such as a Studio stem), and
 * probes read the pressure at their cells: the probe signal is the
 * audio. Moving a probe changes what is heard because it changes
 * which part of the simulated field is sampled.
 *
 * This module is pure (no Web Audio): the panel renders fields
 * offline with `renderWaveField` and plays the probe signals back.
 * The simulation runs one FDTD step per sample at the stated
 * simulation rate.
 */

/** The 2D stability limit for the Courant number: c <= sqrt(1/2). */
export const MAX_COURANT_2D = Math.SQRT1_2;

/**
 * Safety factor on the applied clamp: the applied Courant number
 * never exceeds MAX_COURANT_2D * COURANT_SAFETY (see the header note
 * on the checkerboard mode's marginal instability at the limit).
 */
export const COURANT_SAFETY = 0.999;

export type BoundaryMode = 'reflective' | 'absorbing';

export interface WaveGridOptions {
  /** Grid width and height in cells. Default 96. */
  size?: number;
  /** Requested Courant number. Default 0.5. Clamped to MAX_COURANT_2D. */
  courant?: number;
  /** Per-step damping, 0 (lossless) to 0.2. Default 0.002. */
  damping?: number;
  /** Boundary behaviour. Default 'reflective'. */
  boundary?: BoundaryMode;
}

export interface CourantResult {
  /** The Courant number actually in force after clamping. */
  applied: number;
  /** True when the request exceeded the 2D stability limit. */
  clamped: boolean;
}

function clampCourant(requested: number): CourantResult {
  if (!Number.isFinite(requested) || requested <= 0) {
    throw new RangeError(`Courant number must be positive and finite, got ${requested}`);
  }
  const cap = MAX_COURANT_2D * COURANT_SAFETY;
  if (requested > cap) return { applied: cap, clamped: true };
  return { applied: requested, clamped: false };
}

export class WaveGrid {
  readonly size: number;
  private _courant: number;
  /** True when the last Courant request had to be clamped to the stability limit. */
  courantClamped: boolean;
  damping: number;
  boundary: BoundaryMode;
  /** Current pressure field, row-major, size*size. */
  cur: Float32Array;
  private prev: Float32Array;
  private next: Float32Array;

  constructor(opts: WaveGridOptions = {}) {
    const size = opts.size ?? 96;
    if (!Number.isInteger(size) || size < 16 || size > 256) {
      throw new RangeError(`grid size must be an integer in [16, 256], got ${size}`);
    }
    this.size = size;
    const c = clampCourant(opts.courant ?? 0.5);
    this._courant = c.applied;
    this.courantClamped = c.clamped;
    const damping = opts.damping ?? 0.002;
    if (!Number.isFinite(damping) || damping < 0 || damping > 0.2) {
      throw new RangeError(`damping must be in [0, 0.2], got ${damping}`);
    }
    this.damping = damping;
    this.boundary = opts.boundary ?? 'reflective';
    this.cur = new Float32Array(size * size);
    this.prev = new Float32Array(size * size);
    this.next = new Float32Array(size * size);
  }

  /** The Courant number actually in force (never above MAX_COURANT_2D). */
  get courant(): number {
    return this._courant;
  }

  /**
   * Request a new Courant number. Requests above the 2D stability
   * limit are clamped, never honoured; the result says which happened.
   */
  setCourant(requested: number): CourantResult {
    const c = clampCourant(requested);
    this._courant = c.applied;
    this.courantClamped = c.clamped;
    return c;
  }

  /** Zero the field. */
  reset(): void {
    this.cur.fill(0);
    this.prev.fill(0);
    this.next.fill(0);
  }

  /**
   * Inject a raised-cosine pressure bump centred at (cx, cy) in cell
   * coordinates, with the given radius in cells. This sets an initial
   * DISPLACEMENT with zero initial velocity: the bump is written to
   * both time levels (current and previous). Writing it to the
   * current level only would hand the field a spurious initial
   * velocity, and in a closed grid the mean pressure would then
   * drift linearly forever (the constant mode integrates velocity);
   * with both levels equal the strike is a pluck, and a lossless
   * grid's energy stays bounded.
   */
  strike(cx: number, cy: number, amplitude = 1, radius = 2): void {
    const n = this.size;
    const r = Math.max(0.5, radius);
    const x0 = Math.max(0, Math.floor(cx - r));
    const x1 = Math.min(n - 1, Math.ceil(cx + r));
    const y0 = Math.max(0, Math.floor(cy - r));
    const y1 = Math.min(n - 1, Math.ceil(cy + r));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x - cx, y - cy);
        if (d <= r) {
          const v = amplitude * 0.5 * (1 + Math.cos((Math.PI * d) / r));
          this.cur[y * n + x] += v;
          this.prev[y * n + x] += v;
        }
      }
    }
  }

  /** Add a single-sample value at the nearest cell to (x, y). */
  inject(x: number, y: number, value: number): void {
    const n = this.size;
    const xi = Math.max(0, Math.min(n - 1, Math.round(x)));
    const yi = Math.max(0, Math.min(n - 1, Math.round(y)));
    this.cur[yi * n + xi] += value;
  }

  /** Pressure at (x, y) in cell coordinates, bilinearly interpolated. */
  read(x: number, y: number): number {
    const n = this.size;
    const xc = Math.max(0, Math.min(n - 1.001, x));
    const yc = Math.max(0, Math.min(n - 1.001, y));
    const x0 = Math.floor(xc);
    const y0 = Math.floor(yc);
    const fx = xc - x0;
    const fy = yc - y0;
    const i = y0 * n + x0;
    const top = this.cur[i] * (1 - fx) + this.cur[i + 1] * fx;
    const bot = this.cur[i + n] * (1 - fx) + this.cur[i + n + 1] * fx;
    return top * (1 - fy) + bot * fy;
  }

  /** Advance the simulation one step (one sample at the simulation rate). */
  step(): void {
    const n = this.size;
    const { cur, prev, next } = this;
    const c2 = this._courant * this._courant;
    const damp = 1 - this.damping;
    for (let y = 0; y < n; y++) {
      const row = y * n;
      const up = y > 0 ? row - n : row;
      const down = y < n - 1 ? row + n : row;
      for (let x = 0; x < n; x++) {
        const i = row + x;
        const left = x > 0 ? cur[i - 1] : cur[i];
        const right = x < n - 1 ? cur[i + 1] : cur[i];
        next[i] =
          (2 * cur[i] - prev[i] + c2 * (left + right + cur[up + x] + cur[down + x] - 4 * cur[i])) *
          damp;
      }
    }
    if (this.boundary === 'absorbing') {
      // Three-ring damping sponge: an approximate open boundary.
      const rings: [number, number][] = [
        [0, 0.4],
        [1, 0.75],
        [2, 0.92],
      ];
      for (const [ring, scale] of rings) {
        const lo = ring;
        const hi = n - 1 - ring;
        if (lo > hi) break;
        for (let x = lo; x <= hi; x++) {
          next[lo * n + x] *= scale;
          next[hi * n + x] *= scale;
        }
        for (let y = lo + 1; y < hi; y++) {
          next[y * n + lo] *= scale;
          next[y * n + hi] *= scale;
        }
      }
    }
    // Rotate buffers: next becomes current, current becomes previous,
    // the old previous buffer is reused as the next scratch buffer.
    this.prev = cur;
    this.cur = next;
    this.next = prev;
  }

  /** Sum of squared pressure over the grid (a field-energy proxy). */
  pressureEnergy(): number {
    let e = 0;
    const { cur } = this;
    for (let i = 0; i < cur.length; i++) e += cur[i] * cur[i];
    return e;
  }

  /** Largest absolute pressure anywhere in the current field. */
  maxAbs(): number {
    let m = 0;
    const { cur } = this;
    for (let i = 0; i < cur.length; i++) {
      const a = Math.abs(cur[i]);
      if (a > m) m = a;
    }
    return m;
  }
}

/** A probe (pickup) position in cell coordinates. */
export interface ProbePoint {
  x: number;
  y: number;
}

export type Excitation =
  | { kind: 'impulse'; x: number; y: number; amplitude?: number; radius?: number }
  | {
      kind: 'tone';
      x: number;
      y: number;
      /** Burst frequency in Hz, against the render's simulation rate. */
      frequency: number;
      amplitude?: number;
      /** Burst length in seconds. */
      durationSec: number;
    }
  | {
      kind: 'signal';
      x: number;
      y: number;
      /** Source samples, one injected per simulation step. */
      signal: Float32Array;
      gain?: number;
    };

export interface RenderWaveOptions extends WaveGridOptions {
  /** Simulation rate in steps per second (one FDTD step per step). */
  sampleRate: number;
  /** Render length in seconds. */
  seconds: number;
  excitation: Excitation;
  probes: ProbePoint[];
  /** Capture a copy of the field every this many steps (for display). */
  snapshotEvery?: number;
}

export interface RenderWaveResult {
  /** One signal per probe, at the simulation rate. */
  probeSignals: Float32Array[];
  /** Field snapshots (copies of the grid), when snapshotEvery was set. */
  snapshots: Float32Array[];
  /** The grid after the render, for inspection. */
  grid: WaveGrid;
}

/**
 * Run a field offline: apply the excitation, step the grid for the
 * requested duration, and record every probe once per step.
 * Deterministic: the same options always produce the same signals.
 */
export function renderWaveField(opts: RenderWaveOptions): RenderWaveResult {
  const grid = new WaveGrid(opts);
  const steps = Math.max(1, Math.floor(opts.sampleRate * opts.seconds));
  const probeSignals = opts.probes.map(() => new Float32Array(steps));
  const snapshots: Float32Array[] = [];
  const ex = opts.excitation;

  if (ex.kind === 'impulse') {
    grid.strike(ex.x, ex.y, ex.amplitude ?? 1, ex.radius ?? 2);
  }
  const burstSteps =
    ex.kind === 'tone' ? Math.min(steps, Math.floor(ex.durationSec * opts.sampleRate)) : 0;

  for (let s = 0; s < steps; s++) {
    if (ex.kind === 'tone' && s < burstSteps) {
      const env = 0.5 * (1 - Math.cos((2 * Math.PI * s) / Math.max(1, burstSteps)));
      const v = Math.sin((2 * Math.PI * ex.frequency * s) / opts.sampleRate) * env;
      grid.inject(ex.x, ex.y, (ex.amplitude ?? 1) * v);
    } else if (ex.kind === 'signal' && s < ex.signal.length) {
      grid.inject(ex.x, ex.y, (ex.gain ?? 1) * ex.signal[s]);
    }
    grid.step();
    for (let p = 0; p < opts.probes.length; p++) {
      probeSignals[p][s] = grid.read(opts.probes[p].x, opts.probes[p].y);
    }
    if (opts.snapshotEvery && s % opts.snapshotEvery === 0) {
      snapshots.push(new Float32Array(grid.cur));
    }
  }
  return { probeSignals, snapshots, grid };
}

/**
 * First index where |signal| reaches `ratio` of the signal's own peak,
 * or -1 for a silent signal. Used to measure when a wavefront arrives
 * at a probe.
 */
export function measureOnset(signal: Float32Array, ratio = 0.05): number {
  let peak = 0;
  for (let i = 0; i < signal.length; i++) {
    const a = Math.abs(signal[i]);
    if (a > peak) peak = a;
  }
  if (peak === 0) return -1;
  const threshold = ratio * peak;
  for (let i = 0; i < signal.length; i++) {
    if (Math.abs(signal[i]) >= threshold) return i;
  }
  return -1;
}

/** Peak absolute value of a signal (0 for an empty or silent signal). */
export function signalPeak(signal: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < signal.length; i++) {
    const a = Math.abs(signal[i]);
    if (a > peak) peak = a;
  }
  return peak;
}

/**
 * Linear-interpolation resampling to a new length. Used to bring
 * probe signals recorded at the simulation rate up to the audio
 * context's sample rate for playback.
 */
export function resampleLinear(signal: Float32Array, outLength: number): Float32Array<ArrayBuffer> {
  const out = new Float32Array(Math.max(0, Math.floor(outLength)));
  if (signal.length === 0 || out.length === 0) return out;
  if (signal.length === 1) {
    out.fill(signal[0]);
    return out;
  }
  const scale = (signal.length - 1) / Math.max(1, out.length - 1);
  for (let i = 0; i < out.length; i++) {
    const pos = i * scale;
    const i0 = Math.floor(pos);
    const frac = pos - i0;
    const a = signal[i0];
    const b = signal[Math.min(signal.length - 1, i0 + 1)];
    out[i] = a + (b - a) * frac;
  }
  return out;
}
