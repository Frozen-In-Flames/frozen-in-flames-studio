/**
 * catalog.ts — the catalog the Statistical Catalog Sampler samples from.
 *
 * A catalog item is an audio buffer plus the metadata the sampling
 * procedures need: a stratum tag (used by stratified sampling) and a
 * cluster tag (used by cluster sampling), both user-assigned.
 *
 * Items enter the catalog two ways:
 *  - audio files the user loads in the browser, decoded with Web Audio;
 *  - a small bundled demonstration set, synthesized in code below from
 *    seeded generators, so the live demo works with no user files and
 *    ships no audio files at all. The demo items are generated locally
 *    at the host's sample rate and are deterministic: same sample rate,
 *    same audio.
 *
 * The catalog is whatever is loaded. No fixed corpus is shipped or
 * claimed.
 */

import { mulberry32, type SampleItem } from './sampling.js';

export interface CatalogItem extends SampleItem {
  name: string;
  origin: 'demo' | 'user';
  durationSec: number;
  /** Decoded audio; null until the host attaches it. */
  buffer: AudioBuffer | null;
}

export const STRATUM_OPTIONS = [
  'slow (100 BPM and under)',
  'mid (101-130 BPM)',
  'fast (over 130 BPM)',
  'untagged',
] as const;

export const CLUSTER_OPTIONS = ['drums', 'bass', 'melody', 'texture', 'untagged'] as const;

/** An ordered, mutable catalog of items with unique ids. */
export class Catalog {
  private items: CatalogItem[] = [];
  private counter = 0;

  get size(): number {
    return this.items.length;
  }

  list(): readonly CatalogItem[] {
    return this.items;
  }

  byId(id: string): CatalogItem | undefined {
    return this.items.find((i) => i.id === id);
  }

  /** Mint a unique id for a new item. */
  nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}-${this.counter}`;
  }

  add(item: CatalogItem): CatalogItem {
    if (this.byId(item.id)) throw new Error(`duplicate catalog id "${item.id}"`);
    this.items.push(item);
    return item;
  }

  remove(id: string): boolean {
    const at = this.items.findIndex((i) => i.id === id);
    if (at < 0) return false;
    this.items.splice(at, 1);
    return true;
  }
}

// ---------------------------------------------------------------------------
// Bundled demonstration set: synthesized items, generated in code.
// Each generator renders stereo channel data at the requested sample rate
// from its own seeded PRNG stream, so the set is identical on every load.
// ---------------------------------------------------------------------------

export interface DemoItemSpec {
  name: string;
  stratum: string;
  cluster: string;
  durationSec: number;
  render: (sampleRate: number) => Float32Array<ArrayBuffer>[];
}

function stereo(frames: number): [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] {
  return [new Float32Array(frames), new Float32Array(frames)];
}

function adsr(t: number, a: number, d: number, s: number, r: number, dur: number): number {
  if (t < a) return a <= 0 ? 1 : t / a;
  if (t < a + d) return 1 - (1 - s) * ((t - a) / Math.max(d, 1e-6));
  if (t < dur - r) return s;
  return Math.max(0, s * (1 - (t - (dur - r)) / Math.max(r, 1e-6)));
}

/** Short decaying sine burst: a kick-like pulse. */
function renderPulse(sampleRate: number): Float32Array<ArrayBuffer>[] {
  const dur = 2;
  const frames = Math.floor(sampleRate * dur);
  const [l, r] = stereo(frames);
  const beat = 60 / 92; // 92 BPM pulse train
  for (let i = 0; i < frames; i++) {
    const t = i / sampleRate;
    const phase = t % beat;
    const f = 120 * Math.exp(-phase * 18) + 42;
    const env = Math.exp(-phase * 9);
    const v = Math.sin(2 * Math.PI * f * phase) * env * 0.8;
    l[i] = v;
    r[i] = v;
  }
  return [l, r];
}

/** Noise ticks on an eighth-note grid: a hat pattern. */
function renderHats(sampleRate: number): Float32Array<ArrayBuffer>[] {
  const dur = 2;
  const frames = Math.floor(sampleRate * dur);
  const [l, r] = stereo(frames);
  const rng = mulberry32(0xa7);
  const step = 60 / 128 / 2;
  let hp = 0;
  for (let i = 0; i < frames; i++) {
    const t = i / sampleRate;
    const phase = t % step;
    const env = Math.exp(-phase * 90);
    const noise = rng() * 2 - 1;
    hp = noise - hp * 0.72; // crude one-pole highpass character
    const v = hp * env * 0.34;
    l[i] = v;
    r[i] = v * 0.92;
  }
  return [l, r];
}

/** Slow-tremolo sine drone at A1. */
function renderSubDrone(sampleRate: number): Float32Array<ArrayBuffer>[] {
  const dur = 3;
  const frames = Math.floor(sampleRate * dur);
  const [l, r] = stereo(frames);
  for (let i = 0; i < frames; i++) {
    const t = i / sampleRate;
    const trem = 0.72 + 0.28 * Math.sin(2 * Math.PI * 0.7 * t);
    const env = adsr(t, 0.25, 0.3, 0.85, 0.5, dur);
    const v =
      (Math.sin(2 * Math.PI * 55 * t) + 0.3 * Math.sin(2 * Math.PI * 110 * t)) * trem * env * 0.5;
    l[i] = v;
    r[i] = v;
  }
  return [l, r];
}

/** Plucked square-wave bass line, C minor pentatonic steps. */
function renderBassLine(sampleRate: number): Float32Array<ArrayBuffer>[] {
  const dur = 2;
  const frames = Math.floor(sampleRate * dur);
  const [l, r] = stereo(frames);
  const notes = [65.41, 65.41, 77.78, 65.41, 98.0, 65.41, 77.78, 58.27]; // C2 C2 Eb2 C2 G2 C2 Eb2 Bb1
  const step = dur / notes.length;
  for (let i = 0; i < frames; i++) {
    const t = i / sampleRate;
    const at = Math.floor(t / step);
    const phase = t - at * step;
    const f = notes[Math.min(at, notes.length - 1)];
    const sq = Math.sign(Math.sin(2 * Math.PI * f * phase)) * 0.6 +
      Math.sin(2 * Math.PI * f * phase) * 0.4;
    const v = sq * Math.exp(-phase * 7) * 0.4;
    l[i] = v;
    r[i] = v;
  }
  return [l, r];
}

/** Triangle arpeggio, E minor, sixteenth notes at 142 BPM. */
function renderPluckArp(sampleRate: number): Float32Array<ArrayBuffer>[] {
  const dur = 2;
  const frames = Math.floor(sampleRate * dur);
  const [l, r] = stereo(frames);
  const seq = [329.63, 392.0, 493.88, 659.25, 493.88, 392.0]; // E4 G4 B4 E5 B4 G4
  const step = 60 / 142 / 4;
  for (let i = 0; i < frames; i++) {
    const t = i / sampleRate;
    const at = Math.floor(t / step);
    const phase = t - at * step;
    const f = seq[at % seq.length];
    const tri = (2 / Math.PI) * Math.asin(Math.sin(2 * Math.PI * f * phase));
    const v = tri * Math.exp(-phase * 11) * 0.42;
    const pan = at % 2 === 0 ? 0.85 : 1;
    l[i] = v * pan;
    r[i] = v * (2 - pan) * 0.85;
  }
  return [l, r];
}

/** Detuned saw chord pad, G major add9, slow attack. */
function renderChordPad(sampleRate: number): Float32Array<ArrayBuffer>[] {
  const dur = 4;
  const frames = Math.floor(sampleRate * dur);
  const [l, r] = stereo(frames);
  const freqs = [196.0, 246.94, 293.66, 440.0]; // G3 B3 D4 A4
  for (let i = 0; i < frames; i++) {
    const t = i / sampleRate;
    const env = adsr(t, 1.1, 0.6, 0.75, 1.0, dur);
    let v = 0;
    for (const f of freqs) {
      v += Math.sin(2 * Math.PI * f * t) * 0.5;
      v += Math.sin(2 * Math.PI * f * 1.003 * t) * 0.3;
      v += Math.sin(2 * Math.PI * f * 0.5 * t) * 0.2;
    }
    v = (v / freqs.length) * env * 0.5;
    l[i] = v;
    r[i] = v * 0.96;
  }
  return [l, r];
}

/** Noise through a sweeping one-pole lowpass. */
function renderNoiseSweep(sampleRate: number): Float32Array<ArrayBuffer>[] {
  const dur = 3;
  const frames = Math.floor(sampleRate * dur);
  const [l, r] = stereo(frames);
  const rng = mulberry32(0x5eed);
  let lpL = 0;
  let lpR = 0;
  for (let i = 0; i < frames; i++) {
    const t = i / sampleRate;
    const sweep = 0.02 + 0.55 * Math.pow(Math.sin(Math.PI * (t / dur)), 2);
    const env = adsr(t, 0.4, 0.4, 0.8, 0.6, dur);
    lpL += sweep * (rng() * 2 - 1 - lpL);
    lpR += sweep * (rng() * 2 - 1 - lpR);
    l[i] = lpL * env * 0.55;
    r[i] = lpR * env * 0.55;
  }
  return [l, r];
}

/** Soft broadband noise with slow amplitude wander: rain-like texture. */
function renderRain(sampleRate: number): Float32Array<ArrayBuffer>[] {
  const dur = 3;
  const frames = Math.floor(sampleRate * dur);
  const [l, r] = stereo(frames);
  const rng = mulberry32(0x9a17);
  let lpL = 0;
  let lpR = 0;
  for (let i = 0; i < frames; i++) {
    const t = i / sampleRate;
    lpL += 0.18 * (rng() * 2 - 1 - lpL);
    lpR += 0.18 * (rng() * 2 - 1 - lpR);
    const wander = 0.6 + 0.4 * Math.sin(2 * Math.PI * 0.23 * t + 1.3);
    l[i] = lpL * wander * 0.5;
    r[i] = lpR * wander * 0.5;
  }
  return [l, r];
}

export const DEMO_ITEM_SPECS: DemoItemSpec[] = [
  { name: 'Demo Pulse 92', stratum: 'slow (100 BPM and under)', cluster: 'drums', durationSec: 2, render: renderPulse },
  { name: 'Demo Hats 128', stratum: 'mid (101-130 BPM)', cluster: 'drums', durationSec: 2, render: renderHats },
  { name: 'Demo Sub Drone A1', stratum: 'slow (100 BPM and under)', cluster: 'bass', durationSec: 3, render: renderSubDrone },
  { name: 'Demo Bass Line C2', stratum: 'mid (101-130 BPM)', cluster: 'bass', durationSec: 2, render: renderBassLine },
  { name: 'Demo Pluck Arp E', stratum: 'fast (over 130 BPM)', cluster: 'melody', durationSec: 2, render: renderPluckArp },
  { name: 'Demo Chord Pad G', stratum: 'slow (100 BPM and under)', cluster: 'melody', durationSec: 4, render: renderChordPad },
  { name: 'Demo Noise Sweep', stratum: 'fast (over 130 BPM)', cluster: 'texture', durationSec: 3, render: renderNoiseSweep },
  { name: 'Demo Rain Texture', stratum: 'mid (101-130 BPM)', cluster: 'texture', durationSec: 3, render: renderRain },
];

/**
 * Build the demonstration catalog items with decoded buffers attached,
 * rendered at the host context's sample rate.
 */
export function buildDemoCatalog(ctx: BaseAudioContext, catalog: Catalog): CatalogItem[] {
  const out: CatalogItem[] = [];
  for (const spec of DEMO_ITEM_SPECS) {
    const channels = spec.render(ctx.sampleRate);
    const buffer = ctx.createBuffer(channels.length, channels[0].length, ctx.sampleRate);
    channels.forEach((data, ch) => buffer.copyToChannel(data, ch));
    const item = catalog.add({
      id: catalog.nextId('demo'),
      name: spec.name,
      origin: 'demo',
      durationSec: buffer.duration,
      stratum: spec.stratum,
      cluster: spec.cluster,
      buffer,
    });
    out.push(item);
  }
  return out;
}
