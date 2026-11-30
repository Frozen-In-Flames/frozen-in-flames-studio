import { describe, expect, it } from 'vitest';
import { Catalog, DEMO_ITEM_SPECS, type CatalogItem } from '../src/audio/catalog.js';

function item(id: string): CatalogItem {
  return {
    id,
    name: id,
    origin: 'user',
    durationSec: 1.5,
    stratum: 'untagged',
    cluster: 'untagged',
    buffer: null,
  };
}

describe('Catalog', () => {
  it('adds, finds, lists, and removes items', () => {
    const cat = new Catalog();
    cat.add(item('a'));
    cat.add(item('b'));
    expect(cat.size).toBe(2);
    expect(cat.byId('a')?.name).toBe('a');
    expect(cat.list().map((i) => i.id)).toEqual(['a', 'b']);
    expect(cat.remove('a')).toBe(true);
    expect(cat.remove('a')).toBe(false);
    expect(cat.size).toBe(1);
  });
  it('rejects duplicate ids', () => {
    const cat = new Catalog();
    cat.add(item('a'));
    expect(() => cat.add(item('a'))).toThrow(/duplicate/);
  });
  it('mints unique ids', () => {
    const cat = new Catalog();
    const ids = new Set(Array.from({ length: 50 }, () => cat.nextId('x')));
    expect(ids.size).toBe(50);
  });
});

describe('bundled demonstration set', () => {
  it('has 8 items covering all strata and clusters used by the procedures', () => {
    expect(DEMO_ITEM_SPECS).toHaveLength(8);
    const strata = new Set(DEMO_ITEM_SPECS.map((s) => s.stratum));
    const clusters = new Set(DEMO_ITEM_SPECS.map((s) => s.cluster));
    expect(strata.size).toBe(3); // slow, mid, fast
    expect([...clusters].sort()).toEqual(['bass', 'drums', 'melody', 'texture']);
    for (const cluster of clusters) {
      expect(DEMO_ITEM_SPECS.filter((s) => s.cluster === cluster)).toHaveLength(2);
    }
  });

  it('renders deterministic, non-silent audio at the stated duration', () => {
    const sr = 44100;
    for (const spec of DEMO_ITEM_SPECS) {
      const a = spec.render(sr);
      expect(a).toHaveLength(2);
      expect(a[0].length).toBe(Math.floor(sr * spec.durationSec));
      let peak = 0;
      for (const v of a[0]) peak = Math.max(peak, Math.abs(v));
      expect(peak).toBeGreaterThan(0.1);
      // Determinism at a lower rate: same rate in, same audio out, every load.
      const b = spec.render(22050);
      const c = spec.render(22050);
      expect(b[0]).toEqual(c[0]);
      expect(b[1]).toEqual(c[1]);
    }
  });

  it('renders at other sample rates with matching length', () => {
    const spec = DEMO_ITEM_SPECS[0];
    const data = spec.render(48000);
    expect(data[0].length).toBe(Math.floor(48000 * spec.durationSec));
  });
});
