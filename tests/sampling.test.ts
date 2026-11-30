import { describe, expect, it } from 'vitest';
import {
  catalogKey,
  drawSample,
  mulberry32,
  resampleSelection,
  verifySelection,
  type SampleItem,
  type Selection,
} from '../src/audio/sampling.js';

/**
 * Fixture catalog: 12 items.
 * Strata: A x6 (i01-i06), B x4 (i07-i10), C x2 (i11-i12).
 * Clusters: X = i01-i05, Y = i06-i09, Z = i10-i12.
 */
function fixture(): SampleItem[] {
  const strata = ['A', 'A', 'A', 'A', 'A', 'A', 'B', 'B', 'B', 'B', 'C', 'C'];
  const clusters = ['X', 'X', 'X', 'X', 'X', 'Y', 'Y', 'Y', 'Y', 'Z', 'Z', 'Z'];
  return strata.map((stratum, i) => ({
    id: `i${String(i + 1).padStart(2, '0')}`,
    stratum,
    cluster: clusters[i],
  }));
}

const ids = (sel: Selection): string[] => sel.itemIds;

describe('mulberry32', () => {
  it('is deterministic per seed and stays in [0, 1)', () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    for (let i = 0; i < 100; i++) {
      const v = a();
      expect(v).toBe(b());
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });
  it('differs across seeds', () => {
    const a = mulberry32(1);
    const b = mulberry32(2);
    const sa = Array.from({ length: 8 }, () => a());
    const sb = Array.from({ length: 8 }, () => b());
    expect(sa).not.toEqual(sb);
  });
});

describe('random sampling', () => {
  it('draws n distinct items from the catalog', () => {
    const sel = drawSample(fixture(), 'random', 5, 7);
    expect(sel.itemIds).toHaveLength(5);
    expect(new Set(sel.itemIds).size).toBe(5);
    for (const id of sel.itemIds) expect(fixture().map((i) => i.id)).toContain(id);
  });
  it('reproduces exactly from the same seed', () => {
    const a = drawSample(fixture(), 'random', 6, 123);
    const b = drawSample(fixture(), 'random', 6, 123);
    expect(ids(a)).toEqual(ids(b));
  });
  it('returns items in catalog order', () => {
    const sel = drawSample(fixture(), 'random', 8, 99);
    const order = fixture().map((i) => i.id);
    const positions = sel.itemIds.map((id) => order.indexOf(id));
    expect([...positions].sort((x, y) => x - y)).toEqual(positions);
  });
});

describe('stratified sampling', () => {
  it('draws per stratum in proportion to catalog share', () => {
    // Strata 6/4/2 of 12, n = 6: quotas are exactly 3/2/1.
    const sel = drawSample(fixture(), 'stratified', 6, 7);
    const byStratum = { A: 0, B: 0, C: 0 } as Record<string, number>;
    const cat = fixture();
    for (const id of sel.itemIds) byStratum[cat.find((i) => i.id === id)!.stratum] += 1;
    expect(byStratum).toEqual({ A: 3, B: 2, C: 1 });
  });
  it('allocates remainders to the largest fractional quotas', () => {
    // n = 5: quotas 2.5 / 1.667 / 0.833, floors 2/1/0, extra seats to C then B.
    const sel = drawSample(fixture(), 'stratified', 5, 7);
    const byStratum = { A: 0, B: 0, C: 0 } as Record<string, number>;
    const cat = fixture();
    for (const id of sel.itemIds) byStratum[cat.find((i) => i.id === id)!.stratum] += 1;
    expect(byStratum).toEqual({ A: 2, B: 2, C: 1 });
    expect(sel.itemIds).toHaveLength(5);
  });
});

describe('cluster sampling', () => {
  it('takes whole clusters only, reaching at least the requested size', () => {
    const cat = fixture();
    const sel = drawSample(cat, 'cluster', 4, 7);
    expect(sel.itemIds.length).toBeGreaterThanOrEqual(4);
    for (const cluster of ['X', 'Y', 'Z']) {
      const members = cat.filter((i) => i.cluster === cluster).map((i) => i.id);
      const drawn = members.filter((id) => sel.itemIds.includes(id));
      expect(drawn.length === 0 || drawn.length === members.length).toBe(true);
    }
  });
  it('is deterministic per seed', () => {
    const a = drawSample(fixture(), 'cluster', 5, 3);
    const b = drawSample(fixture(), 'cluster', 5, 3);
    expect(ids(a)).toEqual(ids(b));
  });
});

describe('systematic sampling', () => {
  it('steps by the interval from a random start inside the first interval', () => {
    const cat = fixture();
    const sel = drawSample(cat, 'systematic', 4, 7);
    const order = cat.map((i) => i.id);
    const positions = sel.itemIds.map((id) => order.indexOf(id));
    expect(positions).toHaveLength(4);
    expect(positions[0]).toBeLessThan(3); // start < interval k = 12 / 4 = 3
    for (let i = 1; i < positions.length; i++) {
      expect(positions[i] - positions[i - 1]).toBe(3);
    }
  });
});

describe('convenience sampling', () => {
  it('takes the first n items in catalog order, regardless of seed', () => {
    const a = drawSample(fixture(), 'convenience', 4, 1);
    const b = drawSample(fixture(), 'convenience', 4, 9999);
    expect(ids(a)).toEqual(['i01', 'i02', 'i03', 'i04']);
    expect(ids(a)).toEqual(ids(b));
  });
});

describe('drawSample bounds', () => {
  it('clamps the sample size to the catalog size', () => {
    const sel = drawSample(fixture(), 'random', 500, 7);
    expect(sel.itemIds).toHaveLength(12);
    expect(sel.requestedN).toBe(12);
  });
  it('throws on an empty catalog', () => {
    expect(() => drawSample([], 'random', 3, 7)).toThrow(/empty catalog/);
  });
});

describe('verifySelection', () => {
  it('accepts a freshly drawn selection for every method', () => {
    const cat = fixture();
    for (const method of ['random', 'stratified', 'cluster', 'systematic', 'convenience'] as const) {
      const sel = drawSample(cat, method, 5, 7);
      expect(verifySelection(cat, sel)).toBe(true);
    }
  });

  it('NEGATIVE CONTROL: rejects a selection with a swapped item', () => {
    const cat = fixture();
    const sel = drawSample(cat, 'random', 5, 7);
    const outsider = cat.map((i) => i.id).find((id) => !sel.itemIds.includes(id))!;
    const tampered: Selection = {
      ...sel,
      itemIds: sel.itemIds.map((id, i) => (i === 0 ? outsider : id)),
    };
    expect(verifySelection(cat, tampered)).toBe(false);
  });

  it('NEGATIVE CONTROL: rejects a selection recorded under the wrong seed', () => {
    const cat = fixture();
    const sel = drawSample(cat, 'random', 6, 7);
    expect(verifySelection(cat, { ...sel, seed: 8 })).toBe(false);
  });

  it('NEGATIVE CONTROL: rejects a selection recorded under the wrong method', () => {
    const cat = fixture();
    const sel = drawSample(cat, 'random', 5, 7);
    // The seed-7 random draw is not the catalog prefix, so claiming the
    // convenience method (which always yields the prefix) must fail.
    expect(sel.itemIds).not.toEqual(['i01', 'i02', 'i03', 'i04', 'i05']);
    expect(verifySelection(cat, { ...sel, method: 'convenience' })).toBe(false);
  });

  it('NEGATIVE CONTROL: rejects a selection from a different catalog', () => {
    const cat = fixture();
    const sel = drawSample(cat, 'random', 5, 7);
    const other = [...cat, { id: 'i13', stratum: 'C', cluster: 'Z' }];
    expect(catalogKey(other)).not.toBe(catalogKey(cat));
    expect(verifySelection(other, sel)).toBe(false);
  });

  it('NEGATIVE CONTROL: rejects a selection naming an unknown item', () => {
    const cat = fixture();
    const sel = drawSample(cat, 'random', 5, 7);
    const corrupted: Selection = { ...sel, itemIds: [...sel.itemIds.slice(1), 'nope'] };
    expect(verifySelection(cat, corrupted)).toBe(false);
  });
});

describe('resampleSelection', () => {
  it('draws only from the prior selection and records depth 1', () => {
    const cat = fixture();
    const prior = drawSample(cat, 'random', 8, 7);
    const next = resampleSelection(cat, prior, 'convenience', 3, 1);
    expect(next.depth).toBe(1);
    expect(ids(next)).toEqual(prior.itemIds.slice(0, 3));
    expect(verifySelection(cat, next)).toBe(true);
  });
  it('never draws an item outside the prior selection', () => {
    const cat = fixture();
    const prior = drawSample(cat, 'random', 6, 11);
    const next = resampleSelection(cat, prior, 'random', 4, 5);
    for (const id of next.itemIds) expect(prior.itemIds).toContain(id);
  });
  it('refuses a second re-sample pass', () => {
    const cat = fixture();
    const prior = drawSample(cat, 'random', 8, 7);
    const once = resampleSelection(cat, prior, 'random', 4, 7);
    expect(() => resampleSelection(cat, once, 'random', 2, 7)).toThrow(/limited to 1 pass/);
  });
});
