/**
 * sampling.ts — the five statistical selection procedures of the
 * Statistical Catalog Sampler, plus the seeded PRNG they all share.
 *
 * The procedures are the textbook ones their names denote:
 *  - random:      simple random sample without replacement; every item
 *                 has an equal chance of being drawn.
 *  - stratified:  the catalog is split into strata; the sample is drawn
 *                 from each stratum in proportion to that stratum's share
 *                 of the catalog (largest-remainder allocation).
 *  - cluster:     whole clusters are drawn at random until the requested
 *                 size is reached; a cluster is taken whole or not at all,
 *                 so the result can exceed the requested size.
 *  - systematic:  a random start inside the first interval, then every
 *                 k-th item, where k = catalog size / sample size.
 *  - convenience: the first items in catalog order. No randomness is
 *                 involved and the seed has no effect; the readout says so.
 *
 * Every random draw runs from a seeded PRNG (mulberry32), so a method,
 * a seed, and a catalog always produce the same selection. That is what
 * makes a selection verifiable: verifySelection recomputes the draw and
 * compares, and any tampering with the recorded selection fails.
 *
 * One re-sample pass is supported: a selection can be fed back as the
 * pool for a second draw (selection over selections). Depth is recorded
 * on the selection and capped at 1.
 */

/** The minimal shape a catalog item must have to be sampled. */
export interface SampleItem {
  id: string;
  /** Stratum tag used by stratified sampling. */
  stratum: string;
  /** Cluster tag used by cluster sampling. */
  cluster: string;
}

export type SamplingMethod =
  | 'random'
  | 'stratified'
  | 'cluster'
  | 'systematic'
  | 'convenience';

export const SAMPLING_METHODS: SamplingMethod[] = [
  'random',
  'stratified',
  'cluster',
  'systematic',
  'convenience',
];

export const SAMPLING_METHOD_LABELS: Record<SamplingMethod, string> = {
  random: 'Random',
  stratified: 'Stratified',
  cluster: 'Cluster',
  systematic: 'Systematic',
  convenience: 'Convenience',
};

/** Re-sampling is capped at one pass: a selection may be re-sampled once. */
export const MAX_RESAMPLE_DEPTH = 1;

/**
 * mulberry32: a small, fast, deterministic 32-bit PRNG.
 * Same seed, same stream, on every platform.
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A recorded, verifiable sample drawn from a catalog. */
export interface Selection {
  method: SamplingMethod;
  seed: number;
  /** Sample size the user asked for (cluster draws may return more). */
  requestedN: number;
  /** Fingerprint of the full catalog the selection belongs to. */
  catalogKey: string;
  /** Ids of the pool this draw ran over, in catalog order. */
  sourceIds: string[];
  /** The drawn item ids, in catalog order. */
  itemIds: string[];
  /** 0 = drawn from the full catalog; 1 = re-sampled from a prior selection. */
  depth: number;
  /** Plain-language account of what the procedure did. */
  explanation: string;
}

/**
 * Fingerprint of a catalog: a hash of its ordered item ids.
 * A selection drawn from a different catalog (or a reordered one)
 * carries a different key and fails verification.
 */
export function catalogKey(items: readonly SampleItem[]): string {
  let h = 0x811c9dc5;
  const joined = items.map((i) => i.id).join('\n');
  for (let i = 0; i < joined.length; i++) {
    h ^= joined.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function clampN(n: number, poolSize: number): number {
  if (poolSize <= 0) throw new Error('cannot sample an empty catalog');
  return Math.max(1, Math.min(poolSize, Math.floor(n)));
}

/** Partial Fisher-Yates: draw `n` distinct indices from [0, size). */
function drawIndices(size: number, n: number, rng: () => number): number[] {
  const idx = Array.from({ length: size }, (_, i) => i);
  const take = Math.min(n, size);
  for (let i = 0; i < take; i++) {
    const j = i + Math.floor(rng() * (size - i));
    const tmp = idx[i];
    idx[i] = idx[j];
    idx[j] = tmp;
  }
  return idx.slice(0, take).sort((a, b) => a - b);
}

/** Full Fisher-Yates permutation of [0, size), in draw order (not sorted). */
function shuffledOrder(size: number, rng: () => number): number[] {
  const idx = Array.from({ length: size }, (_, i) => i);
  for (let i = size - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = idx[i];
    idx[i] = idx[j];
    idx[j] = tmp;
  }
  return idx;
}

function groupBy(
  pool: readonly SampleItem[],
  key: 'stratum' | 'cluster',
): { name: string; indices: number[] }[] {
  const groups: { name: string; indices: number[] }[] = [];
  const seen = new Map<string, number>();
  pool.forEach((item, i) => {
    const name = item[key];
    const at = seen.get(name);
    if (at === undefined) {
      seen.set(name, groups.length);
      groups.push({ name, indices: [i] });
    } else {
      groups[at].indices.push(i);
    }
  });
  return groups;
}

interface DrawResult {
  indices: number[];
  explanation: string;
}

function drawRandom(pool: readonly SampleItem[], n: number, rng: () => number): DrawResult {
  const indices = drawIndices(pool.length, n, rng);
  return {
    indices,
    explanation:
      `Drew ${indices.length} of ${pool.length} items uniformly at random without replacement. ` +
      'Every item in the pool had an equal chance of being drawn.',
  };
}

function drawStratified(pool: readonly SampleItem[], n: number, rng: () => number): DrawResult {
  const groups = groupBy(pool, 'stratum');
  const total = pool.length;
  // Largest-remainder allocation of n across strata, proportional to size.
  const quotas = groups.map((g) => (n * g.indices.length) / total);
  const alloc = quotas.map((q) => Math.floor(q));
  let remaining = n - alloc.reduce((a, b) => a + b, 0);
  const byRemainder = groups
    .map((g, i) => ({ i, frac: quotas[i] - alloc[i], size: g.indices.length }))
    .sort((a, b) => b.frac - a.frac || b.size - a.size || a.i - b.i);
  for (const r of byRemainder) {
    if (remaining <= 0) break;
    if (alloc[r.i] < groups[r.i].indices.length) {
      alloc[r.i] += 1;
      remaining -= 1;
    }
  }
  const picked: number[] = [];
  const parts: string[] = [];
  groups.forEach((g, gi) => {
    const take = Math.min(alloc[gi], g.indices.length);
    if (take > 0) {
      const local = drawIndices(g.indices.length, take, rng);
      for (const li of local) picked.push(g.indices[li]);
    }
    parts.push(
      `stratum "${g.name}": ${take} of ${g.indices.length} (catalog share ${(
        (g.indices.length / total) *
        100
      ).toFixed(1)}%)`,
    );
  });
  picked.sort((a, b) => a - b);
  return {
    indices: picked,
    explanation:
      `Split the pool into ${groups.length} strata and drew from each in proportion ` +
      `to its share of the pool: ${parts.join('; ')}.`,
  };
}

function drawCluster(pool: readonly SampleItem[], n: number, rng: () => number): DrawResult {
  const groups = groupBy(pool, 'cluster');
  const order = shuffledOrder(groups.length, rng);
  const picked: number[] = [];
  const chosen: string[] = [];
  for (const gi of order) {
    if (picked.length >= n) break;
    chosen.push(groups[gi].name);
    picked.push(...groups[gi].indices);
  }
  picked.sort((a, b) => a - b);
  return {
    indices: picked,
    explanation:
      `Drew whole clusters at random until the requested size was reached: ` +
      `${chosen.map((c) => `"${c}"`).join(', ')}. Clusters are taken whole or not at all, ` +
      `so the selection holds ${picked.length} items against a request of ${n}.`,
  };
}

function drawSystematic(pool: readonly SampleItem[], n: number, rng: () => number): DrawResult {
  const total = pool.length;
  const interval = total / n;
  const start = rng() * interval;
  const indices: number[] = [];
  for (let i = 0; i < n; i++) {
    indices.push(Math.floor(start + i * interval));
  }
  return {
    indices,
    explanation:
      `Interval k = ${total} / ${n} = ${interval.toFixed(3)}. Random start at position ` +
      `${start.toFixed(3)}, then every k-th item after it.`,
  };
}

function drawConvenience(pool: readonly SampleItem[], n: number): DrawResult {
  const indices = Array.from({ length: n }, (_, i) => i);
  return {
    indices,
    explanation:
      `Took the first ${n} of ${pool.length} items in catalog order. No randomness is involved in ` +
      'this method, so the seed has no effect on the result.',
  };
}

function runDraw(
  pool: readonly SampleItem[],
  method: SamplingMethod,
  n: number,
  seed: number,
): DrawResult {
  const rng = mulberry32(seed);
  switch (method) {
    case 'random':
      return drawRandom(pool, n, rng);
    case 'stratified':
      return drawStratified(pool, n, rng);
    case 'cluster':
      return drawCluster(pool, n, rng);
    case 'systematic':
      return drawSystematic(pool, n, rng);
    case 'convenience':
      return drawConvenience(pool, n);
  }
}

function makeSelection(
  items: readonly SampleItem[],
  pool: readonly SampleItem[],
  method: SamplingMethod,
  requestedN: number,
  seed: number,
  depth: number,
): Selection {
  const n = clampN(requestedN, pool.length);
  const { indices, explanation } = runDraw(pool, method, n, seed);
  return {
    method,
    seed,
    requestedN: n,
    catalogKey: catalogKey(items),
    sourceIds: pool.map((i) => i.id),
    itemIds: indices.map((i) => pool[i].id),
    depth,
    explanation,
  };
}

/** Draw a sample of `n` items from the full catalog. */
export function drawSample(
  items: readonly SampleItem[],
  method: SamplingMethod,
  n: number,
  seed: number,
): Selection {
  return makeSelection(items, items, method, n, seed, 0);
}

/**
 * Re-sample: run a procedure over a prior selection's items only
 * (selection over selections). Limited to one pass: a selection that
 * is already a re-sample cannot be re-sampled again.
 */
export function resampleSelection(
  items: readonly SampleItem[],
  prior: Selection,
  method: SamplingMethod,
  n: number,
  seed: number,
): Selection {
  if (prior.depth >= MAX_RESAMPLE_DEPTH) {
    throw new Error(
      `re-sample is limited to ${MAX_RESAMPLE_DEPTH} pass: this selection is already a re-sample`,
    );
  }
  const byId = new Map(items.map((i) => [i.id, i]));
  const pool: SampleItem[] = [];
  for (const id of prior.itemIds) {
    const item = byId.get(id);
    if (!item) throw new Error(`prior selection item "${id}" is no longer in the catalog`);
    pool.push(item);
  }
  return makeSelection(items, pool, method, n, seed, prior.depth + 1);
}

/**
 * Verify a recorded selection: recompute the draw from the recorded
 * method, seed, requested size, and source pool, and compare. Any
 * change to the drawn ids, the method, the seed, the pool, or the
 * catalog order makes verification fail.
 */
export function verifySelection(
  items: readonly SampleItem[],
  sel: Selection,
): boolean {
  if (sel.catalogKey !== catalogKey(items)) return false;
  if (sel.depth < 0 || sel.depth > MAX_RESAMPLE_DEPTH) return false;
  const byId = new Map(items.map((i) => [i.id, i]));
  const pool: SampleItem[] = [];
  for (const id of sel.sourceIds) {
    const item = byId.get(id);
    if (!item) return false;
    pool.push(item);
  }
  // The pool must appear in the same relative order as the catalog.
  const catalogOrder = items.filter((i) => sel.sourceIds.includes(i.id)).map((i) => i.id);
  if (catalogOrder.join('\n') !== sel.sourceIds.join('\n')) return false;
  let expected: Selection;
  try {
    expected = makeSelection(items, pool, sel.method, sel.requestedN, sel.seed, sel.depth);
  } catch {
    return false;
  }
  return (
    expected.itemIds.length === sel.itemIds.length &&
    expected.itemIds.every((id, i) => id === sel.itemIds[i])
  );
}
