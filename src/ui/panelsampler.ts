/**
 * ui/panelsampler.ts — Statistical Catalog Sampler panel.
 *
 * Catalog list with user-assigned stratum/cluster tags, the five
 * sampling procedures with a seed field, a selection readout that
 * states what the procedure did and whether the recorded selection
 * still verifies against the catalog, one re-sample pass, and
 * granular playback of the selection.
 *
 * The bundled demonstration set is synthesized in code (see
 * audio/catalog.ts); no audio files ship with the Studio, and no
 * catalog tracks are bundled. Files the user loads stay in the
 * browser and are decoded locally.
 */

import type { AudioHost } from '../audio/engine.js';
import {
  Catalog,
  buildDemoCatalog,
  CLUSTER_OPTIONS,
  STRATUM_OPTIONS,
  type CatalogItem,
} from '../audio/catalog.js';
import {
  drawSample,
  resampleSelection,
  verifySelection,
  SAMPLING_METHODS,
  SAMPLING_METHOD_LABELS,
  type SamplingMethod,
  type Selection,
} from '../audio/sampling.js';
import { GrainPlayer, DEFAULT_GRAIN_PARAMS, type GrainParams } from '../audio/grains.js';

export interface SamplerPanelState {
  catalog: Catalog;
  getSelection: () => Selection | null;
}

export function buildSamplerPanel(
  container: HTMLElement,
  deps: { host: AudioHost },
): SamplerPanelState {
  const catalog = new Catalog();
  buildDemoCatalog(deps.host.ctx, catalog);
  const player = new GrainPlayer(deps.host);
  const grainParams: GrainParams = { ...DEFAULT_GRAIN_PARAMS };
  let selection: Selection | null = null;

  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <h2>Statistical Catalog Sampler</h2>
    <p class="sub">Five statistical sampling procedures (random, stratified, cluster,
    systematic, convenience) draw a selection from a catalog of audio items, and the
    selection is played back as a granular cloud. Every random draw runs from the
    seed shown below, so a method, a seed, and a catalog always give the same
    selection, and the readout verifies the recorded selection against a fresh
    recomputation. The demonstration set is synthesized in code; no audio files
    ship with the Studio. Load your own files to sample from them.</p>
    <div class="sec">
      <div class="sec-title">Catalog</div>
      <div data-k="catalogList"></div>
      <div class="row">
        <label>Load audio files <input data-k="files" type="file" accept="audio/*" multiple></label>
        <span class="note" data-k="loadStatus"></span>
      </div>
      <p class="note">Stratum and cluster tags are yours to assign: stratified sampling
      draws per stratum in proportion, cluster sampling draws whole clusters.
      Changing a tag after a draw changes the procedure's inputs, so re-draw afterwards.</p>
    </div>
    <div class="sec">
      <div class="sec-title">Sampling</div>
      <div class="controls">
        <div class="control"><label>Method</label>
          <select data-k="method">
            ${SAMPLING_METHODS.map(
              (m) => `<option value="${m}">${SAMPLING_METHOD_LABELS[m]}</option>`,
            ).join('')}
          </select></div>
        <div class="control"><label>Seed <b data-k="seedVal">7</b></label>
          <input data-k="seed" type="number" min="0" max="999999" step="1" value="7"></div>
        <div class="control"><label>Sample size <b data-k="nVal">4</b></label>
          <input data-k="n" type="range" min="1" max="8" value="4"></div>
      </div>
      <div class="row">
        <button class="primary" data-k="draw">Draw sample</button>
        <button data-k="resample">Re-sample the selection</button>
        <span class="note" data-k="resampleNote"></span>
      </div>
      <div data-k="readout"></div>
    </div>
    <div class="sec">
      <div class="sec-title">Granular playback</div>
      <div class="controls">
        <div class="control"><label>Grain size <b data-k="grainVal">90 ms</b></label>
          <input data-k="grain" type="range" min="10" max="250" value="90"></div>
        <div class="control"><label>Density <b data-k="densVal">12 /s</b></label>
          <input data-k="dens" type="range" min="1" max="40" value="12"></div>
        <div class="control"><label>Spray <b data-k="sprayVal">60 ms</b></label>
          <input data-k="spray" type="range" min="0" max="250" value="60"></div>
        <div class="control"><label>Rate <b data-k="rateVal">1.00x</b></label>
          <input data-k="rate" type="range" min="25" max="200" value="100"></div>
      </div>
      <div class="row">
        <button class="primary" data-k="play">Play selection as grains</button>
        <button data-k="stop">Stop</button>
        <span class="note" data-k="playStatus">Draw a sample first, then play it.</span>
      </div>
    </div>
  `;
  container.appendChild(wrap);
  const q = <T extends HTMLElement>(k: string): T => {
    const e = wrap.querySelector(`[data-k="${k}"]`);
    if (!e) throw new Error(`samplerpanel: missing [data-k="${k}"]`);
    return e as T;
  };

  const renderCatalog = (): void => {
    const list = q('catalogList');
    list.innerHTML = '';
    for (const item of catalog.list()) {
      const row = document.createElement('div');
      row.className = 'row';
      const stratumOpts = STRATUM_OPTIONS.map(
        (s) => `<option value="${s}"${s === item.stratum ? ' selected' : ''}>${s}</option>`,
      ).join('');
      const clusterOpts = CLUSTER_OPTIONS.map(
        (c) => `<option value="${c}"${c === item.cluster ? ' selected' : ''}>${c}</option>`,
      ).join('');
      row.innerHTML = `
        <b>${item.name}</b>
        <span class="note">${item.origin === 'demo' ? 'demo' : 'yours'} · ${item.durationSec.toFixed(1)} s</span>
        <label>stratum <select data-f="stratum">${stratumOpts}</select></label>
        <label>cluster <select data-f="cluster">${clusterOpts}</select></label>
        ${item.origin === 'user' ? '<button data-f="remove">Remove</button>' : ''}
      `;
      row.querySelector('[data-f="stratum"]')?.addEventListener('change', (e) => {
        item.stratum = (e.target as HTMLSelectElement).value;
      });
      row.querySelector('[data-f="cluster"]')?.addEventListener('change', (e) => {
        item.cluster = (e.target as HTMLSelectElement).value;
      });
      row.querySelector('[data-f="remove"]')?.addEventListener('click', () => {
        catalog.remove(item.id);
        renderCatalog();
        syncSampleSize();
      });
      list.appendChild(row);
    }
  };

  const syncSampleSize = (): void => {
    const n = q<HTMLInputElement>('n');
    n.max = String(Math.max(1, catalog.size));
    if (parseInt(n.value, 10) > catalog.size) {
      n.value = String(Math.max(1, catalog.size));
      q('nVal').textContent = n.value;
    }
  };

  const renderReadout = (): void => {
    const out = q('readout');
    if (!selection) {
      out.innerHTML = '<p class="note">No selection drawn yet.</p>';
      q('resampleNote').textContent = '';
      return;
    }
    const sel = selection;
    const names = sel.itemIds
      .map((id) => catalog.byId(id))
      .filter((i): i is CatalogItem => i !== undefined)
      .map((i) => `<li><b>${i.name}</b> <span class="note">stratum: ${i.stratum} · cluster: ${i.cluster}</span></li>`)
      .join('');
    const verified = verifySelection(catalog.list(), sel);
    out.innerHTML = `
      <p class="sub"><b>${SAMPLING_METHOD_LABELS[sel.method]}</b>, seed ${sel.seed},
      requested ${sel.requestedN}, drew ${sel.itemIds.length}
      ${sel.depth > 0 ? ' (re-sampled from the previous selection)' : ''}.</p>
      <p class="sub">${sel.explanation}</p>
      <ul>${names}</ul>
      <p class="note">${verified
        ? 'Verification: recomputing this draw from the method, seed, and catalog reproduces the selection exactly.'
        : 'Verification: this selection no longer reproduces from the current catalog and tags. Re-draw to refresh it.'}</p>
    `;
    q('resampleNote').textContent =
      sel.depth >= 1
        ? 'The one re-sample pass has been used for this selection. Draw a fresh sample to re-sample again.'
        : 'Runs the chosen method over the current selection only (one pass).';
    q<HTMLButtonElement>('resample').disabled = sel.depth >= 1;
  };

  q<HTMLInputElement>('files').addEventListener('change', async (e) => {
    const input = e.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    if (files.length === 0) return;
    const status = q('loadStatus');
    let added = 0;
    for (const file of files) {
      try {
        const raw = await file.arrayBuffer();
        const buffer = await deps.host.ctx.decodeAudioData(raw);
        catalog.add({
          id: catalog.nextId('user'),
          name: file.name.replace(/\.[^.]+$/, ''),
          origin: 'user',
          durationSec: buffer.duration,
          stratum: 'untagged',
          cluster: 'untagged',
          buffer,
        });
        added += 1;
      } catch {
        status.textContent = `Could not decode ${file.name}; skipped.`;
      }
    }
    if (added > 0) status.textContent = `Loaded ${added} file${added === 1 ? '' : 's'} into the catalog.`;
    input.value = '';
    renderCatalog();
    syncSampleSize();
  });

  q<HTMLInputElement>('seed').addEventListener('input', (e) => {
    q('seedVal').textContent = (e.target as HTMLInputElement).value || '0';
  });
  q<HTMLInputElement>('n').addEventListener('input', (e) => {
    q('nVal').textContent = (e.target as HTMLInputElement).value;
  });

  const readDrawInputs = (): { method: SamplingMethod; n: number; seed: number } => ({
    method: q<HTMLSelectElement>('method').value as SamplingMethod,
    n: parseInt(q<HTMLInputElement>('n').value, 10),
    seed: Math.max(0, parseInt(q<HTMLInputElement>('seed').value || '0', 10) || 0),
  });

  q('draw').addEventListener('click', () => {
    const { method, n, seed } = readDrawInputs();
    selection = drawSample(catalog.list(), method, n, seed);
    renderReadout();
    q('playStatus').textContent = 'Selection ready. Play it as grains, or draw again.';
  });

  q('resample').addEventListener('click', () => {
    if (!selection) return;
    const { method, n, seed } = readDrawInputs();
    try {
      selection = resampleSelection(catalog.list(), selection, method, n, seed);
      renderReadout();
      q('playStatus').textContent = 'Re-sampled selection ready.';
    } catch (err) {
      q('resampleNote').textContent = (err as Error).message;
    }
  });

  q<HTMLInputElement>('grain').addEventListener('input', (e) => {
    grainParams.grainMs = parseInt((e.target as HTMLInputElement).value, 10);
    q('grainVal').textContent = `${grainParams.grainMs} ms`;
  });
  q<HTMLInputElement>('dens').addEventListener('input', (e) => {
    grainParams.densityPerSec = parseInt((e.target as HTMLInputElement).value, 10);
    q('densVal').textContent = `${grainParams.densityPerSec} /s`;
  });
  q<HTMLInputElement>('spray').addEventListener('input', (e) => {
    grainParams.sprayMs = parseInt((e.target as HTMLInputElement).value, 10);
    q('sprayVal').textContent = `${grainParams.sprayMs} ms`;
  });
  q<HTMLInputElement>('rate').addEventListener('input', (e) => {
    grainParams.rate = parseInt((e.target as HTMLInputElement).value, 10) / 100;
    q('rateVal').textContent = `${grainParams.rate.toFixed(2)}x`;
  });

  q('play').addEventListener('click', () => {
    if (!selection) {
      q('playStatus').textContent = 'Draw a sample first, then play it.';
      return;
    }
    const items = selection.itemIds
      .map((id) => catalog.byId(id))
      .filter((i): i is CatalogItem => i !== undefined);
    const ok = player.play(items, grainParams, selection.seed);
    q('playStatus').textContent = ok
      ? `Playing ${items.length} selected items as a grain cloud.`
      : 'None of the selected items have decoded audio to play.';
  });
  q('stop').addEventListener('click', () => {
    player.stop();
    q('playStatus').textContent = 'Stopped.';
  });

  renderCatalog();
  syncSampleSize();
  renderReadout();

  return { catalog, getSelection: () => selection };
}
