/**
 * vectorsynth.ts — Vector Plane Synthesizer.
 *
 * Vector synthesis in the plain sense: four oscillators sit at the
 * corners of a 2D plane (A bottom-left, B bottom-right, C top-left,
 * D top-right), and a position (x, y) in the unit square sets the four
 * corner gains by bilinear interpolation:
 *
 *   A = (1-x)(1-y),  B = x(1-y),  C = (1-x)y,  D = xy
 *
 * The four gains sum to 1 at every position (partition of unity). That
 * is a tested property of `cornerGains`, not a slogan.
 *
 * Each note plays a trajectory: a list of plane points with a leg time
 * for each leg, evaluated as a pure function of time, so the timbre
 * morphs deterministically while the note sounds. Trajectories can
 * loop. The evolving modulation in this instrument is that vector
 * envelope; there is no neural component and no learning anywhere in
 * this module. Modulation routing is a data-driven table (sources:
 * vector envelope, LFO, velocity, key tracking; destinations: plane X,
 * plane Y, filter cutoff, amplitude) whose entries are validated
 * before use: an unknown source or destination, a non-finite or
 * out-of-range amount, or a duplicate route makes the table invalid.
 *
 * Voices: a pool capped at 12, allocated and stolen under the same
 * discipline as the hammer-strike engine (a voice is freed only when
 * its release completes; release starts from the current envelope
 * level; stealing prefers voices already in release, then the
 * quietest). Frequencies come from the Studio tuning system.
 *
 * Oscillators are native Web Audio OscillatorNodes (the browser's own
 * anti-aliased sources); no phase-accumulation or polyBLEP claim is
 * made for them. The LFO is control-rate: a pure waveform function
 * evaluated on the engine's 25 ms update tick and applied through the
 * routing table, which is also what the panel's pad displays. Sample-
 * and-hold and noise LFO types are not provided (they need stepped
 * value generation); variable pulse width is not provided (native
 * oscillators have none).
 */

import type { AudioHost } from './engine.js';
import { freqForNote, type TuningSystem } from './tuning.js';
import { chooseVoiceToSteal, type VoiceSlot } from './marxophone.js';

/* ------------------------------------------------------------------ */
/* Pure helpers (testable)                                             */
/* ------------------------------------------------------------------ */

export function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** A position in the unit square. (0,0) is corner A, (1,1) is corner D. */
export interface VectorPosition {
  x: number;
  y: number;
}

export interface CornerGains {
  a: number;
  b: number;
  c: number;
  d: number;
}

/**
 * Bilinear corner gains for a position. Out-of-square positions are
 * clamped to the square first. The gains sum to 1 for every position.
 */
export function cornerGains(pos: VectorPosition): CornerGains {
  const x = clamp01(pos.x);
  const y = clamp01(pos.y);
  return {
    a: (1 - x) * (1 - y),
    b: x * (1 - y),
    c: (1 - x) * y,
    d: x * y,
  };
}

/* ------------------------- trajectory ------------------------------ */

/** One trajectory point; `legTime` is the seconds taken to travel TO
 *  this point from the previous one. The first point's legTime is
 *  ignored: it is the starting position at t = 0. */
export interface TrajectoryPoint extends VectorPosition {
  legTime: number;
}

export interface Trajectory {
  points: TrajectoryPoint[];
  /** When true, evaluation wraps around the total duration. */
  loop: boolean;
}

/** Total travel time of one pass through the trajectory, in seconds. */
export function trajectoryDuration(traj: Trajectory): number {
  let total = 0;
  for (let i = 1; i < traj.points.length; i++) {
    total += Math.max(0, traj.points[i].legTime);
  }
  return total;
}

/**
 * Position on the trajectory at time `t` (seconds since note start).
 * Piecewise-linear between points; after the final point a non-looping
 * trajectory holds it, a looping one wraps to the start.
 */
export function evaluateTrajectory(traj: Trajectory, t: number): VectorPosition {
  const pts = traj.points;
  if (pts.length === 0) return { x: 0.5, y: 0.5 };
  if (pts.length === 1 || t <= 0) return { x: pts[0].x, y: pts[0].y };
  const total = trajectoryDuration(traj);
  if (total <= 0) {
    const last = pts[pts.length - 1];
    return { x: last.x, y: last.y };
  }
  const tt = traj.loop ? t % total : Math.min(t, total);
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const leg = Math.max(0, pts[i].legTime);
    if (tt <= acc + leg) {
      const f = leg > 0 ? (tt - acc) / leg : 1;
      return {
        x: pts[i - 1].x + (pts[i].x - pts[i - 1].x) * f,
        y: pts[i - 1].y + (pts[i].y - pts[i - 1].y) * f,
      };
    }
    acc += leg;
  }
  const last = pts[pts.length - 1];
  return { x: last.x, y: last.y };
}

/**
 * Trajectory progress in [0, 1]: the fraction of one pass completed at
 * time `t` (wrapping per pass when looping). This is the signal the
 * modulation table exposes as the "vector envelope" source.
 */
export function trajectoryPhase(traj: Trajectory, t: number): number {
  const total = trajectoryDuration(traj);
  if (total <= 0 || t <= 0) return 0;
  return traj.loop ? (t % total) / total : clamp01(t / total);
}

/* ------------------------- velocity -------------------------------- */

export type VelocityCurveType = 'linear' | 'exponential' | 'logarithmic' | 'fixed-step';

export const VELOCITY_CURVES: VelocityCurveType[] = [
  'linear',
  'exponential',
  'logarithmic',
  'fixed-step',
];

export const VELOCITY_CURVE_LABELS: Record<VelocityCurveType, string> = {
  linear: 'Linear',
  exponential: 'Exponential',
  logarithmic: 'Logarithmic',
  'fixed-step': 'Fixed-step',
};

/**
 * Map an input velocity in [0, 1] through one of the four curves.
 * Every curve maps 0 to 0 and 1 to 1. Exponential (v^2) softens the
 * low end; logarithmic boosts it; fixed-step quantizes to the five
 * levels 0, 0.25, 0.5, 0.75, 1.
 */
export function velocityMap(curve: VelocityCurveType, v: number): number {
  const c = clamp01(v);
  switch (curve) {
    case 'linear':
      return c;
    case 'exponential':
      return c * c;
    case 'logarithmic':
      return Math.log(1 + (Math.E - 1) * c);
    case 'fixed-step':
      return Math.min(1, Math.floor(c * 5) / 4);
  }
}

/* ------------------------- LFO ------------------------------------- */

export type LfoWaveform = 'sine' | 'triangle' | 'sawtooth' | 'square';

export const LFO_WAVEFORMS: LfoWaveform[] = ['sine', 'triangle', 'sawtooth', 'square'];

export const LFO_WAVEFORM_LABELS: Record<LfoWaveform, string> = {
  sine: 'Sine',
  triangle: 'Triangle',
  sawtooth: 'Sawtooth',
  square: 'Square',
};

/**
 * Control-rate LFO value in [-1, 1] for a waveform at `phase`
 * (in cycles; the fractional part is used). All four shapes start at
 * 0 or -1 at phase 0 and are evaluated by the engine's update tick.
 */
export function lfoValue(waveform: LfoWaveform, phase: number): number {
  const p = ((phase % 1) + 1) % 1;
  switch (waveform) {
    case 'sine':
      return Math.sin(2 * Math.PI * p);
    case 'triangle':
      if (p < 0.25) return 4 * p;
      if (p < 0.75) return 2 - 4 * p;
      return 4 * p - 4;
    case 'sawtooth':
      return 2 * p - 1;
    case 'square':
      return p < 0.5 ? 1 : -1;
  }
}

/* ------------------------- ADSR ------------------------------------ */

export interface AdsrParams {
  /** Seconds, >= 0. */
  attack: number;
  /** Seconds, >= 0. */
  decay: number;
  /** Level 0..1 held while the note is on. */
  sustain: number;
  /** Seconds, >= 0. */
  release: number;
}

/**
 * ADSR envelope as pure math, following the Studio's release rule:
 * note-off captures the CURRENT level and the release decays
 * exponentially from there, never restarting from sustain.
 * Attack and decay are linear segments; `level(at)` is exact.
 */
export class AdsrEnvelope {
  private onTime = 0;
  private offTime: number | null = null;
  private offLevel = 0;
  private sounded = false;

  constructor(private params: AdsrParams) {}

  noteOn(at: number): void {
    this.onTime = at;
    this.offTime = null;
    this.sounded = true;
  }

  noteOff(at: number): void {
    if (!this.sounded) return;
    this.offLevel = this.level(at);
    this.offTime = at;
  }

  level(at: number): number {
    if (!this.sounded || at < this.onTime) return 0;
    if (this.offTime !== null && at >= this.offTime) {
      const tau = Math.max(1e-4, this.params.release / 5);
      return this.offLevel * Math.exp(-(at - this.offTime) / tau);
    }
    const attack = Math.max(0, this.params.attack);
    const decay = Math.max(0, this.params.decay);
    const sustain = clamp01(this.params.sustain);
    const t = at - this.onTime;
    if (t < attack) return attack > 0 ? t / attack : 1;
    const t2 = t - attack;
    if (t2 < decay) return decay > 0 ? 1 - (1 - sustain) * (t2 / decay) : sustain;
    return sustain;
  }

  get released(): boolean {
    return this.offTime !== null;
  }
}

/* ------------------------- modulation routing ---------------------- */

export type ModSource = 'vector-envelope' | 'lfo' | 'velocity' | 'key-tracking';
export type ModDestination = 'plane-x' | 'plane-y' | 'filter-cutoff' | 'amplitude';

export const MOD_SOURCES: ModSource[] = ['vector-envelope', 'lfo', 'velocity', 'key-tracking'];
export const MOD_DESTINATIONS: ModDestination[] = [
  'plane-x',
  'plane-y',
  'filter-cutoff',
  'amplitude',
];

export const MOD_SOURCE_LABELS: Record<ModSource, string> = {
  'vector-envelope': 'Vector envelope',
  lfo: 'LFO',
  velocity: 'Velocity',
  'key-tracking': 'Key tracking',
};

export const MOD_DESTINATION_LABELS: Record<ModDestination, string> = {
  'plane-x': 'Plane X',
  'plane-y': 'Plane Y',
  'filter-cutoff': 'Filter cutoff',
  amplitude: 'Amplitude',
};

/** One routing-table entry: `amount` in [-1, 1] scales the source. */
export interface ModRoute {
  source: ModSource;
  destination: ModDestination;
  amount: number;
}

/**
 * Validate a routing table. Returns a list of problems; an empty list
 * means the table is usable. A route pointing at a source or
 * destination that does not exist is an error, as are a non-finite
 * amount, an amount outside [-1, 1], and a duplicate source to
 * destination pair. This is a plain data table: it has no learning
 * capability and none is claimed.
 */
export function validateRoutingTable(routes: readonly ModRoute[]): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  routes.forEach((route, i) => {
    const n = i + 1;
    if (!MOD_SOURCES.includes(route.source)) {
      errors.push(`route ${n}: unknown source "${String(route.source)}"`);
    }
    if (!MOD_DESTINATIONS.includes(route.destination)) {
      errors.push(`route ${n}: unknown destination "${String(route.destination)}"`);
    }
    if (!Number.isFinite(route.amount)) {
      errors.push(`route ${n}: amount is not a finite number`);
    } else if (Math.abs(route.amount) > 1) {
      errors.push(`route ${n}: amount ${route.amount} is outside [-1, 1]`);
    }
    const key = `${String(route.source)}->${String(route.destination)}`;
    if (seen.has(key)) {
      errors.push(`route ${n}: duplicate route ${key}`);
    }
    seen.add(key);
  });
  return errors;
}

/** Live values of the four modulation sources for one voice. */
export interface ModSourceValues {
  /** Trajectory progress 0..1 (see trajectoryPhase). */
  vectorEnvelope: number;
  /** LFO output -1..1. */
  lfo: number;
  /** Mapped velocity 0..1 (after the velocity curve). */
  velocity: number;
  /** (midi - 60) / 24 clamped to [-1, 1]; 0 at C4. */
  keyTracking: number;
}

export function keyTrackingValue(midi: number): number {
  return clamp((midi - 60) / 24, -1, 1);
}

export interface ResolvedModulation {
  /** Effective plane position, clamped to the unit square. */
  x: number;
  y: number;
  /** Sum of filter-cutoff route contributions, in octaves. */
  cutoffOctaves: number;
  /** Amplitude multiplier, clamped to [0, 1.5]. */
  ampScale: number;
}

/**
 * Resolve a routing table against live source values and a base plane
 * position (the trajectory position, or the manual pad position when
 * the user is dragging). Plane routes add amount * value to the base
 * coordinate; filter routes sum into octaves; amplitude routes sum
 * into a scale around 1.
 */
export function resolveModulation(
  routes: readonly ModRoute[],
  values: ModSourceValues,
  base: VectorPosition,
): ResolvedModulation {
  let dx = 0;
  let dy = 0;
  let octaves = 0;
  let amp = 0;
  const valueOf = (source: ModSource): number => {
    switch (source) {
      case 'vector-envelope':
        return values.vectorEnvelope;
      case 'lfo':
        return values.lfo;
      case 'velocity':
        return values.velocity;
      case 'key-tracking':
        return values.keyTracking;
    }
  };
  for (const route of routes) {
    const contribution = route.amount * valueOf(route.source);
    switch (route.destination) {
      case 'plane-x':
        dx += contribution;
        break;
      case 'plane-y':
        dy += contribution;
        break;
      case 'filter-cutoff':
        octaves += contribution;
        break;
      case 'amplitude':
        amp += contribution;
        break;
    }
  }
  return {
    x: clamp01(base.x + dx),
    y: clamp01(base.y + dy),
    cutoffOctaves: octaves,
    ampScale: clamp(1 + amp, 0, 1.5),
  };
}

/* ------------------------- voice pool ------------------------------ */

/** Polyphony cap: 12 voices, the pool size this instrument ships with. */
export const MAX_VOICES = 12;

/**
 * Slot bookkeeping for the voice pool, separate from the audio graph
 * so allocation order is testable at the logic level. Stealing uses
 * the Studio's shared rule (chooseVoiceToSteal): release-stage voices
 * first, then the quietest, ties by oldest start.
 */
export class VoicePool {
  readonly slots: VoiceSlot[] = [];

  constructor(readonly capacity: number = MAX_VOICES) {}

  /**
   * Claim a slot for a note. Returns the slot index, and the index of
   * the voice that was stolen (whose audio graph the caller must
   * retire) or null when no steal was needed.
   */
  acquire(midi: number, level: number, now: number): { index: number; stolen: number | null } {
    let index = this.slots.findIndex((s) => !s.active);
    let stolen: number | null = null;
    if (index < 0) {
      if (this.slots.length < this.capacity) {
        this.slots.push({ active: false, releasing: false, level: 0, midi: -1, startedAt: 0 });
        index = this.slots.length - 1;
      } else {
        index = chooseVoiceToSteal(this.slots);
        stolen = index;
      }
    }
    const slot = this.slots[index];
    slot.active = true;
    slot.releasing = false;
    slot.level = level;
    slot.midi = midi;
    slot.startedAt = now;
    return { index, stolen };
  }

  /** Mark every sounding voice for `midi` as releasing. Returns their indices. */
  markReleasing(midi: number): number[] {
    const out: number[] = [];
    this.slots.forEach((slot, i) => {
      if (slot.active && !slot.releasing && slot.midi === midi) {
        slot.releasing = true;
        slot.level = 0.05;
        out.push(i);
      }
    });
    return out;
  }

  /** Return a slot to the pool. Called only when its release completed. */
  free(index: number): void {
    const slot = this.slots[index];
    if (!slot) return;
    slot.active = false;
    slot.releasing = false;
    slot.level = 0;
  }

  get activeCount(): number {
    return this.slots.reduce((n, s) => n + (s.active ? 1 : 0), 0);
  }
}

/* ------------------------- settings & presets ---------------------- */

export interface CornerConfig {
  waveform: OscillatorType;
  detuneCents: number;
}

/** Corner order everywhere in this module: [A, B, C, D]. */
export const CORNER_LABELS = ['A', 'B', 'C', 'D'] as const;
export const CORNER_POSITIONS: VectorPosition[] = [
  { x: 0, y: 0 },
  { x: 1, y: 0 },
  { x: 0, y: 1 },
  { x: 1, y: 1 },
];

export interface VectorSynthSettings {
  /** Exactly four corners, order [A, B, C, D]. */
  corners: CornerConfig[];
  trajectory: Trajectory;
  adsr: AdsrParams;
  filterAdsr: AdsrParams;
  /** Base lowpass cutoff in Hz, before envelope and routing offsets. */
  filterCutoffHz: number;
  filterQ: number;
  /** Filter envelope depth in octaves at envelope level 1. */
  filterEnvAmountOctaves: number;
  lfoWaveform: LfoWaveform;
  lfoRateHz: number;
  velocityCurve: VelocityCurveType;
  routes: ModRoute[];
}

export const DEFAULT_ROUTES: ModRoute[] = [
  { source: 'vector-envelope', destination: 'filter-cutoff', amount: 0.6 },
  { source: 'key-tracking', destination: 'filter-cutoff', amount: 0.4 },
  { source: 'lfo', destination: 'plane-y', amount: 0.2 },
  { source: 'velocity', destination: 'amplitude', amount: 0.25 },
];

export interface NamedTrajectory {
  name: string;
  trajectory: Trajectory;
}

export const BUILT_IN_TRAJECTORIES: NamedTrajectory[] = [
  {
    name: 'Hold at A',
    trajectory: { points: [{ x: 0.15, y: 0.15, legTime: 0 }], loop: false },
  },
  {
    name: 'Diagonal drift A to D',
    trajectory: {
      points: [
        { x: 0.1, y: 0.1, legTime: 0 },
        { x: 0.9, y: 0.9, legTime: 6 },
      ],
      loop: false,
    },
  },
  {
    name: 'Corner cycle',
    trajectory: {
      points: [
        { x: 0.12, y: 0.12, legTime: 0 },
        { x: 0.88, y: 0.12, legTime: 2.5 },
        { x: 0.88, y: 0.88, legTime: 2.5 },
        { x: 0.12, y: 0.88, legTime: 2.5 },
      ],
      loop: true,
    },
  },
  {
    name: 'Cross sweep',
    trajectory: {
      points: [
        { x: 0.05, y: 0.5, legTime: 0 },
        { x: 0.95, y: 0.5, legTime: 3 },
        { x: 0.5, y: 0.05, legTime: 3 },
        { x: 0.5, y: 0.95, legTime: 3 },
      ],
      loop: true,
    },
  },
  {
    name: 'Center bloom',
    trajectory: {
      points: [
        { x: 0.5, y: 0.5, legTime: 0 },
        { x: 0.1, y: 0.9, legTime: 2 },
        { x: 0.5, y: 0.5, legTime: 2 },
        { x: 0.9, y: 0.1, legTime: 2 },
      ],
      loop: true,
    },
  },
];

function copySettings(s: VectorSynthSettings): VectorSynthSettings {
  return {
    corners: s.corners.map((c) => ({ ...c })),
    trajectory: {
      points: s.trajectory.points.map((p) => ({ ...p })),
      loop: s.trajectory.loop,
    },
    adsr: { ...s.adsr },
    filterAdsr: { ...s.filterAdsr },
    filterCutoffHz: s.filterCutoffHz,
    filterQ: s.filterQ,
    filterEnvAmountOctaves: s.filterEnvAmountOctaves,
    lfoWaveform: s.lfoWaveform,
    lfoRateHz: s.lfoRateHz,
    velocityCurve: s.velocityCurve,
    routes: s.routes.map((r) => ({ ...r })),
  };
}

export interface VectorPreset {
  name: string;
  settings: VectorSynthSettings;
}

const baseSettings = (): VectorSynthSettings => ({
  corners: [
    { waveform: 'sine', detuneCents: 0 },
    { waveform: 'triangle', detuneCents: 4 },
    { waveform: 'sawtooth', detuneCents: -5 },
    { waveform: 'square', detuneCents: 7 },
  ],
  trajectory: BUILT_IN_TRAJECTORIES[2].trajectory,
  adsr: { attack: 0.02, decay: 0.4, sustain: 0.7, release: 0.35 },
  filterAdsr: { attack: 0.01, decay: 0.5, sustain: 0.4, release: 0.3 },
  filterCutoffHz: 3800,
  filterQ: 1.2,
  filterEnvAmountOctaves: 1.2,
  lfoWaveform: 'sine',
  lfoRateHz: 0.4,
  velocityCurve: 'exponential',
  routes: DEFAULT_ROUTES.map((r) => ({ ...r })),
});

/**
 * Built-in configurations shipped in code. User preset save/load is a
 * follow-up; v1 configurations are these, plus whatever the panel
 * controls are set to.
 */
export const VECTOR_PRESETS: VectorPreset[] = [
  { name: 'Corner Drift', settings: baseSettings() },
  {
    name: 'Bright Diagonal',
    settings: {
      ...baseSettings(),
      corners: [
        { waveform: 'sawtooth', detuneCents: 0 },
        { waveform: 'sawtooth', detuneCents: 9 },
        { waveform: 'square', detuneCents: -3 },
        { waveform: 'triangle', detuneCents: 12 },
      ],
      trajectory: BUILT_IN_TRAJECTORIES[1].trajectory,
      adsr: { attack: 0.005, decay: 0.25, sustain: 0.55, release: 0.25 },
      filterAdsr: { attack: 0.005, decay: 0.3, sustain: 0.3, release: 0.2 },
      filterCutoffHz: 6500,
      filterQ: 2,
      filterEnvAmountOctaves: 1.8,
      lfoWaveform: 'triangle',
      lfoRateHz: 1.2,
      velocityCurve: 'linear',
    },
  },
  {
    name: 'Soft Center',
    settings: {
      ...baseSettings(),
      corners: [
        { waveform: 'sine', detuneCents: 0 },
        { waveform: 'sine', detuneCents: 6 },
        { waveform: 'triangle', detuneCents: -4 },
        { waveform: 'sine', detuneCents: -8 },
      ],
      trajectory: BUILT_IN_TRAJECTORIES[4].trajectory,
      adsr: { attack: 0.25, decay: 0.6, sustain: 0.8, release: 0.6 },
      filterAdsr: { attack: 0.2, decay: 0.8, sustain: 0.5, release: 0.5 },
      filterCutoffHz: 2400,
      filterQ: 0.8,
      filterEnvAmountOctaves: 0.7,
      lfoWaveform: 'sine',
      lfoRateHz: 0.15,
      velocityCurve: 'logarithmic',
    },
  },
];

export const DEFAULT_VECTOR_SETTINGS: VectorSynthSettings = VECTOR_PRESETS[0].settings;

/* ------------------------------------------------------------------ */
/* Live engine                                                         */
/* ------------------------------------------------------------------ */

export interface VectorSynthOptions {
  maxVoices?: number;
  tuning?: TuningSystem;
  cents?: number;
}

interface LiveVoice {
  oscs: OscillatorNode[];
  cornerGainNodes: GainNode[];
  filter: BiquadFilterNode;
  envGain: GainNode;
  modGain: GainNode;
  out: GainNode;
  adsr: AdsrEnvelope;
  filterAdsr: AdsrEnvelope;
  /** Settings snapshot taken at note-on. */
  settings: VectorSynthSettings;
  /** Velocity after the velocity curve, 0..1. */
  velocity: number;
  midi: number;
  startedAt: number;
  /** Last resolved plane position (what the pad displays). */
  position: VectorPosition;
  freeTimer: ReturnType<typeof setTimeout> | null;
}

/** Control-update period for trajectory, LFO, and routing, in ms. */
export const CONTROL_TICK_MS = 25;

export class VectorSynthEngine {
  private host: AudioHost;
  private pool: VoicePool;
  private voices: (LiveVoice | null)[] = [];
  private settings: VectorSynthSettings;
  private tuning: TuningSystem;
  private cents: number;
  private manual: VectorPosition | null = null;
  private ticker: ReturnType<typeof setInterval> | null = null;
  /** False when rendering offline: no wall-clock timers are armed. */
  private realtime: boolean;

  constructor(host: AudioHost, opts: VectorSynthOptions = {}) {
    this.host = host;
    this.pool = new VoicePool(opts.maxVoices ?? MAX_VOICES);
    this.settings = copySettings(DEFAULT_VECTOR_SETTINGS);
    this.tuning = opts.tuning ?? 'edo12';
    this.cents = opts.cents ?? 0;
    this.realtime =
      typeof OfflineAudioContext === 'undefined' || !(host.ctx instanceof OfflineAudioContext);
  }

  setTuning(system: TuningSystem, cents = 0): void {
    this.tuning = system;
    this.cents = cents;
  }

  getSettings(): VectorSynthSettings {
    return copySettings(this.settings);
  }

  /**
   * Replace the settings. The routing table is validated first: an
   * invalid table throws and the previous settings stay in force.
   * New settings apply to notes started after the call; sounding
   * voices keep the snapshot they started with.
   */
  updateSettings(next: VectorSynthSettings): void {
    const errors = validateRoutingTable(next.routes);
    if (errors.length > 0) {
      throw new Error(`invalid modulation routing: ${errors.join('; ')}`);
    }
    if (next.corners.length !== 4) {
      throw new Error(`vector synth needs exactly 4 corners, got ${next.corners.length}`);
    }
    this.settings = copySettings(next);
  }

  /** Manual pad position, or null when the trajectory drives the plane. */
  get manualPosition(): VectorPosition | null {
    return this.manual ? { ...this.manual } : null;
  }

  setManualPosition(pos: VectorPosition | null): void {
    this.manual = pos ? { x: clamp01(pos.x), y: clamp01(pos.y) } : null;
  }

  /** Positions of all sounding voices, oldest first. */
  voicePositions(): VectorPosition[] {
    const out: VectorPosition[] = [];
    this.voices.forEach((voice, i) => {
      if (voice && this.pool.slots[i]?.active) out.push({ ...voice.position });
    });
    return out;
  }

  /**
   * The position the pad should show when a single position is wanted:
   * the most recently started sounding voice's position, else the
   * manual position, else the current trajectory's start.
   */
  currentPosition(): VectorPosition {
    let latest: LiveVoice | null = null;
    this.voices.forEach((voice, i) => {
      if (voice && this.pool.slots[i]?.active) {
        if (!latest || voice.startedAt >= latest.startedAt) latest = voice;
      }
    });
    if (latest) return { ...(latest as LiveVoice).position };
    if (this.manual) return { ...this.manual };
    return evaluateTrajectory(this.settings.trajectory, 0);
  }

  get activeVoiceCount(): number {
    return this.pool.activeCount;
  }

  noteOn(midi: number, velocity = 0.8, when?: number): void {
    const ctx = this.host.ctx;
    const now = when ?? ctx.currentTime;
    const s = this.settings;
    const mappedVel = velocityMap(s.velocityCurve, velocity);
    const freq = freqForNote(midi, this.tuning, this.cents);

    const { index, stolen } = this.pool.acquire(midi, mappedVel, now);
    if (stolen !== null) this.retireVoice(stolen, now);

    // --- build the graph: corners -> filter -> env gain -> mod gain -> out ---
    const out = ctx.createGain();
    out.gain.value = 0.9;
    const modGain = ctx.createGain();
    modGain.gain.value = 1;
    const envGain = ctx.createGain();
    envGain.gain.value = 0;
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.Q.value = s.filterQ;

    const adsr = new AdsrEnvelope(s.adsr);
    const filterAdsr = new AdsrEnvelope(s.filterAdsr);
    adsr.noteOn(now);
    filterAdsr.noteOn(now);

    // Initial resolved position, before the first control tick.
    const values: ModSourceValues = {
      vectorEnvelope: trajectoryPhase(s.trajectory, 0),
      lfo: lfoValue(s.lfoWaveform, 0),
      velocity: mappedVel,
      keyTracking: keyTrackingValue(midi),
    };
    const base = this.manual ?? evaluateTrajectory(s.trajectory, 0);
    const resolved = resolveModulation(s.routes, values, base);
    const gains = cornerGains(resolved);
    filter.frequency.value = clamp(
      s.filterCutoffHz *
        Math.pow(2, s.filterEnvAmountOctaves * filterAdsr.level(now) + resolved.cutoffOctaves),
      30,
      16000,
    );
    modGain.gain.value = resolved.ampScale;

    const oscs: OscillatorNode[] = [];
    const cornerGainNodes: GainNode[] = [];
    const gainValues = [gains.a, gains.b, gains.c, gains.d];
    s.corners.forEach((corner, i) => {
      const osc = ctx.createOscillator();
      osc.type = corner.waveform;
      osc.frequency.value = freq;
      osc.detune.value = corner.detuneCents;
      const g = ctx.createGain();
      g.gain.value = gainValues[i];
      osc.connect(g);
      g.connect(filter);
      osc.start(now);
      oscs.push(osc);
      cornerGainNodes.push(g);
    });

    filter.connect(envGain);
    envGain.connect(modGain);
    modGain.connect(out);
    out.connect(this.host.bus);

    // Amplitude envelope automation mirrors AdsrEnvelope.level():
    // linear attack to the mapped velocity, linear decay to sustain.
    const peak = mappedVel;
    const attack = Math.max(0, s.adsr.attack);
    const decay = Math.max(0, s.adsr.decay);
    envGain.gain.setValueAtTime(0, now);
    if (attack > 0) {
      envGain.gain.linearRampToValueAtTime(peak, now + attack);
    } else {
      envGain.gain.setValueAtTime(peak, now);
    }
    envGain.gain.linearRampToValueAtTime(peak * clamp01(s.adsr.sustain), now + attack + decay);

    this.voices[index] = {
      oscs,
      cornerGainNodes,
      filter,
      envGain,
      modGain,
      out,
      adsr,
      filterAdsr,
      settings: s,
      velocity: mappedVel,
      midi,
      startedAt: now,
      position: { x: resolved.x, y: resolved.y },
      freeTimer: null,
    };

    if (this.realtime) this.startTicker();
  }

  noteOff(midi: number, when?: number): void {
    const ctx = this.host.ctx;
    const now = when ?? ctx.currentTime;
    for (const index of this.pool.markReleasing(midi)) {
      const voice = this.voices[index];
      if (!voice) continue;
      voice.adsr.noteOff(now);
      voice.filterAdsr.noteOff(now);
      // Release starts from the CURRENT level, captured by the envelope.
      const current = voice.adsr.level(now) * voice.velocity;
      const release = Math.max(0, voice.settings.adsr.release);
      const g = voice.envGain.gain;
      g.cancelScheduledValues(now);
      g.setValueAtTime(Math.max(0, current), now);
      g.setTargetAtTime(0, now, Math.max(1e-3, release / 5));
      // Return to the pool ONLY after the release tail has completed.
      // Offline: skip the wall-clock timer; nodes are collected after render.
      if (this.realtime) {
        voice.freeTimer = setTimeout(() => this.freeVoice(index), release * 5 * 1000 + 150);
      }
    }
  }

  /** Silence everything immediately. */
  panic(): void {
    this.stopTicker();
    this.voices.forEach((voice, i) => {
      if (!voice) return;
      if (voice.freeTimer) clearTimeout(voice.freeTimer);
      try {
        for (const o of voice.oscs) o.stop();
      } catch {
        /* already stopped */
      }
      try {
        voice.out.disconnect();
      } catch {
        /* already disconnected */
      }
      this.voices[i] = null;
      this.pool.free(i);
    });
  }

  private freeVoice(index: number): void {
    const voice = this.voices[index];
    if (!voice) return;
    try {
      for (const o of voice.oscs) o.stop();
    } catch {
      /* already stopped */
    }
    try {
      voice.out.disconnect();
    } catch {
      /* already disconnected */
    }
    this.voices[index] = null;
    this.pool.free(index);
  }

  /** Fast-fade a stolen voice and release its nodes just after the fade. */
  private retireVoice(index: number, now: number): void {
    const voice = this.voices[index];
    if (!voice) return;
    if (voice.freeTimer) {
      clearTimeout(voice.freeTimer);
      voice.freeTimer = null;
    }
    this.voices[index] = null;
    try {
      voice.envGain.gain.cancelScheduledValues(now);
      voice.envGain.gain.setTargetAtTime(0, now, 0.008);
      const stopAt = now + 0.08;
      for (const o of voice.oscs) {
        try {
          o.stop(stopAt);
        } catch {
          /* already stopped */
        }
      }
    } catch {
      /* nodes already gone */
    }
    const { out } = voice;
    if (this.realtime) {
      setTimeout(() => {
        try {
          out.disconnect();
        } catch {
          /* already disconnected */
        }
      }, 200);
    }
  }

  private startTicker(): void {
    if (this.ticker) return;
    this.ticker = setInterval(() => this.tick(), CONTROL_TICK_MS);
  }

  private stopTicker(): void {
    if (this.ticker) {
      clearInterval(this.ticker);
      this.ticker = null;
    }
  }

  /** One control-rate update of every sounding voice. */
  private tick(): void {
    const now = this.host.ctx.currentTime;
    let anyActive = false;
    this.voices.forEach((voice, i) => {
      if (!voice || !this.pool.slots[i]?.active) return;
      anyActive = true;
      const s = voice.settings;
      const t = now - voice.startedAt;
      const base = this.manual ?? evaluateTrajectory(s.trajectory, t);
      const values: ModSourceValues = {
        vectorEnvelope: trajectoryPhase(s.trajectory, t),
        lfo: lfoValue(s.lfoWaveform, t * s.lfoRateHz),
        velocity: voice.velocity,
        keyTracking: keyTrackingValue(voice.midi),
      };
      const resolved = resolveModulation(s.routes, values, base);
      voice.position = { x: resolved.x, y: resolved.y };
      const gains = cornerGains(voice.position);
      const gainValues = [gains.a, gains.b, gains.c, gains.d];
      voice.cornerGainNodes.forEach((g, ci) => {
        g.gain.setTargetAtTime(gainValues[ci], now, 0.02);
      });
      const cutoff = clamp(
        s.filterCutoffHz *
          Math.pow(
            2,
            s.filterEnvAmountOctaves * voice.filterAdsr.level(now) + resolved.cutoffOctaves,
          ),
        30,
        16000,
      );
      voice.filter.frequency.setTargetAtTime(cutoff, now, 0.02);
      voice.modGain.gain.setTargetAtTime(resolved.ampScale, now, 0.02);
      this.pool.slots[i].level = voice.adsr.level(now) * voice.velocity;
    });
    if (!anyActive) this.stopTicker();
  }
}
