/**
 * ui/panelwave.ts — Wave Grid suite panel.
 *
 * Two mechanisms, both shown as they are:
 *
 * - Finite-Difference Wave Grid: a 2D wave-equation simulation
 *   (src/audio/wavegrid.ts) rendered offline at a stated simulation
 *   rate. The canvas draws the actual simulated pressure field
 *   (snapshots taken during the render, replayed in sync with the
 *   audio). Clicking the grid strikes it; the two probes are the
 *   pickups, and dragging a probe and re-rendering changes what is
 *   heard because it changes which part of the field is sampled.
 *   The readout reports measured quantities from the render itself:
 *   each probe's onset time and peak, the render's wall-clock cost,
 *   and the Courant number actually applied (requests above the 2D
 *   stability limit are clamped by the module, and the panel says so).
 *
 * - First-Order Ambisonic Panner: a demonstration stem loops through
 *   the encoder/decoder (src/audio/ambisonics.ts). The pad sets the
 *   direction the encoder is using; the readout shows the decoded
 *   left/right gains the graph is applying. First order only: four
 *   channels, named as such. The headphone mode is a generic decode
 *   (fixed ITD and shelf), not an HRTF render.
 */

import type { AudioHost } from '../audio/engine.js';
import { Catalog, buildDemoCatalog, type CatalogItem } from '../audio/catalog.js';
import {
  MAX_COURANT_2D,
  measureOnset,
  renderWaveField,
  resampleLinear,
  signalPeak,
  type BoundaryMode,
  type Excitation,
  type ProbePoint,
  type RenderWaveResult,
} from '../audio/wavegrid.js';
import {
  AMBI_DECODE_LABELS,
  AmbisonicPanner,
  binauralDecode,
  type AmbiDecodeMode,
} from '../audio/ambisonics.js';

/** Simulation rate of the offline field renders, in steps per second. */
export const SIM_RATE = 11025;

export interface WavePanelState {
  panner: AmbisonicPanner;
  renderNow: () => RenderWaveResult;
}

const FIELD_PX = 480;
const PAD_W = 440;
const PAD_H = 220;

const TONE_NOTES: { name: string; frequency: number }[] = [
  { name: 'A1 · 55 Hz', frequency: 55 },
  { name: 'A2 · 110 Hz', frequency: 110 },
  { name: 'A3 · 220 Hz', frequency: 220 },
  { name: 'A4 · 440 Hz', frequency: 440 },
];

export function buildWavePanel(
  container: HTMLElement,
  deps: { host: AudioHost },
): WavePanelState {
  const { host } = deps;
  const ctx = host.ctx;

  const catalog = new Catalog();
  buildDemoCatalog(ctx, catalog);
  const demoItems = catalog.list().filter((i) => i.buffer !== null);

  // --- wave grid state ---
  let gridSize = 96;
  let strikePoint: ProbePoint = { x: 24, y: 48 };
  const probes: ProbePoint[] = [
    { x: 34, y: 48 },
    { x: 72, y: 48 },
  ];
  let lastRender: RenderWaveResult | null = null;
  let lastRenderMs = 0;
  let playSources: AudioBufferSourceNode[] = [];
  let playStartedAt = 0;
  let playRaf = 0;

  // --- ambisonic state ---
  const panner = new AmbisonicPanner(host);
  panner.connect(host.bus);
  let voiceSource: AudioBufferSourceNode | null = null;
  let baseAzimuth = 0;
  let lfoOn = false;
  let lfoPhase = 0;
  let lfoTimer: ReturnType<typeof setInterval> | null = null;

  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <h2>Wave Grid</h2>
    <p class="sub">Two parts. The Finite-Difference Wave Grid simulates the acoustic wave
    equation on a 2D grid of pressure cells (the standard FDTD leapfrog update, Courant
    number clamped to just under the 2D stability limit of ${MAX_COURANT_2D.toFixed(3)}),
    renders the field offline at ${SIM_RATE} steps per second, and plays back what two
    probes (pickups) read from the field. The First-Order Ambisonic Panner encodes a
    demonstration stem to the four first-order channels (W, X, Y, Z) from a direction and
    decodes it back to stereo or to a generic headphone decode. First order only, and no
    network is trained or run anywhere in this suite.</p>
    <div class="sec">
      <div class="sec-title">Finite-Difference Wave Grid</div>
      <canvas class="frame wave-field" data-k="field" width="${FIELD_PX}" height="${FIELD_PX}"></canvas>
      <div class="row">
        <button class="primary" data-k="strike">Strike and play</button>
        <button data-k="replay">Replay last render</button>
        <button data-k="stopPlay">Stop</button>
        <span class="note" data-k="playStatus">Click the grid to strike it there, or drag a probe (A, B) and strike again.</span>
      </div>
      <div data-k="waveReadout"></div>
      <div class="controls">
        <div class="control"><label>Excitation</label>
          <select data-k="excite">
            <option value="impulse">Strike (pressure impulse)</option>
            <option value="tone">Tone burst (note)</option>
            <option value="signal">Demonstration stem through the room</option>
          </select></div>
        <div class="control"><label>Tone burst note</label>
          <select data-k="toneNote">
            ${TONE_NOTES.map((n, i) => `<option value="${i}">${n.name}</option>`).join('')}
          </select></div>
        <div class="control"><label>Stem</label>
          <select data-k="stem">
            ${demoItems.map((i) => `<option value="${i.id}">${i.name}</option>`).join('')}
          </select></div>
        <div class="control"><label>Grid size</label>
          <select data-k="size">
            <option value="64">64 x 64</option>
            <option value="96" selected>96 x 96</option>
            <option value="128">128 x 128</option>
          </select></div>
        <div class="control"><label>Courant number <b data-k="courantVal">0.50</b></label>
          <input data-k="courant" type="range" min="5" max="95" value="50"></div>
        <div class="control"><label>Damping <b data-k="dampVal">0.00020</b></label>
          <input data-k="damping" type="range" min="0" max="100" value="20"></div>
        <div class="control"><label>Boundary</label>
          <select data-k="boundary">
            <option value="reflective">Reflective</option>
            <option value="absorbing">Absorbing (damping sponge)</option>
          </select></div>
        <div class="control"><label>Render length</label>
          <select data-k="seconds">
            <option value="1">1 s</option>
            <option value="1.5" selected>1.5 s</option>
            <option value="2">2 s</option>
          </select></div>
      </div>
      <p class="note">Orange is positive pressure, blue is negative; the X is the strike
      point and A / B are the probes. Probe A plays panned left-of-centre and probe B
      right-of-centre so the two pickups can be told apart. Playback applies one stated
      normalization gain (in the readout) because a spreading wave's probe peaks are
      small; the simulation itself is not scaled.</p>
    </div>
    <div class="sec">
      <div class="sec-title">First-Order Ambisonic Panner</div>
      <div class="row">
        <button class="primary" data-k="voicePlay">Play stem through the panner</button>
        <button data-k="voiceStop">Stop stem</button>
        <span class="note" data-k="voiceStatus">The stem loops through the encoder; move it on the pad and hear the decode follow.</span>
      </div>
      <canvas class="frame wave-pad" data-k="pad" width="${PAD_W}" height="${PAD_H}"></canvas>
      <div class="controls">
        <div class="control"><label>Decode</label>
          <select data-k="mode">
            <option value="stereo">${AMBI_DECODE_LABELS.stereo}</option>
            <option value="headphone">${AMBI_DECODE_LABELS.headphone}</option>
          </select></div>
        <div class="control"><label>Azimuth LFO</label>
          <div class="row"><button data-k="lfo">Off</button></div></div>
        <div class="control"><label>LFO rate <b data-k="lfoRateVal">0.30 Hz</b></label>
          <input data-k="lfoRate" type="range" min="5" max="200" value="30"></div>
        <div class="control"><label>LFO depth <b data-k="lfoDepthVal">120 deg</b></label>
          <input data-k="lfoDepth" type="range" min="0" max="180" value="120"></div>
      </div>
      <div data-k="ambiReadout"></div>
      <p class="note">The pad is the direction the encoder is using: horizontal is azimuth
      (centre is front, the quarter points are right at -90 degrees and left at +90
      degrees, both edges are back), vertical is elevation (top is above).
      The headphone decode is generic: a virtual cardioid pair at ±65 degrees, a fixed
      interaural time difference up to 0.7 ms, and a fixed shelf difference. No HRTF data
      is loaded or used.</p>
    </div>
  `;
  container.appendChild(wrap);
  const q = <T extends HTMLElement>(k: string): T => {
    const e = wrap.querySelector(`[data-k="${k}"]`);
    if (!e) throw new Error(`wavepanel: missing [data-k="${k}"]`);
    return e as T;
  };

  // ---------- field drawing ----------
  const fieldCanvas = q<HTMLCanvasElement>('field');
  const fctx = fieldCanvas.getContext('2d');
  if (!fctx) throw new Error('wavepanel: no 2d context');
  const off = document.createElement('canvas');
  const offCtx = off.getContext('2d');

  const drawField = (field: Float32Array | null, size: number): void => {
    off.width = size;
    off.height = size;
    if (offCtx) {
      const img = offCtx.createImageData(size, size);
      for (let i = 0; i < size * size; i++) {
        const p = field ? Math.max(-1, Math.min(1, field[i])) : 0;
        const m = Math.abs(p);
        const o = i * 4;
        if (p >= 0) {
          img.data[o] = 20 + 231 * m;
          img.data[o + 1] = 24 + 122 * m;
          img.data[o + 2] = 34 + 26 * m;
        } else {
          img.data[o] = 20 + 60 * m;
          img.data[o + 1] = 24 + 140 * m;
          img.data[o + 2] = 34 + 218 * m;
        }
        img.data[o + 3] = 255;
      }
      offCtx.putImageData(img, 0, 0);
    }
    fctx.imageSmoothingEnabled = true;
    fctx.clearRect(0, 0, FIELD_PX, FIELD_PX);
    fctx.drawImage(off, 0, 0, FIELD_PX, FIELD_PX);
    const toPx = (v: number) => (v / size) * FIELD_PX;
    // strike marker
    fctx.strokeStyle = '#f8fafc';
    fctx.lineWidth = 1.5;
    const sx = toPx(strikePoint.x);
    const sy = toPx(strikePoint.y);
    fctx.beginPath();
    fctx.moveTo(sx - 7, sy - 7);
    fctx.lineTo(sx + 7, sy + 7);
    fctx.moveTo(sx + 7, sy - 7);
    fctx.lineTo(sx - 7, sy + 7);
    fctx.stroke();
    // probe markers
    const labels = ['A', 'B'];
    probes.forEach((probe, i) => {
      const px = toPx(probe.x);
      const py = toPx(probe.y);
      fctx.strokeStyle = i === 0 ? '#4ade80' : '#f472b6';
      fctx.lineWidth = 2;
      fctx.beginPath();
      fctx.arc(px, py, 8, 0, Math.PI * 2);
      fctx.stroke();
      fctx.fillStyle = '#f8fafc';
      fctx.font = '11px ui-monospace, monospace';
      fctx.fillText(labels[i], px + 10, py + 4);
    });
  };

  // ---------- rendering & playback ----------
  const readControls = () => ({
    courantReq: parseInt(q<HTMLInputElement>('courant').value, 10) / 100,
    damping: parseInt(q<HTMLInputElement>('damping').value, 10) * 0.00001,
    boundary: q<HTMLSelectElement>('boundary').value as BoundaryMode,
    seconds: parseFloat(q<HTMLSelectElement>('seconds').value),
    exciteKind: q<HTMLSelectElement>('excite').value,
    tone: TONE_NOTES[parseInt(q<HTMLSelectElement>('toneNote').value, 10)],
    stemId: q<HTMLSelectElement>('stem').value,
  });

  const buildExcitation = (): Excitation => {
    const c = readControls();
    if (c.exciteKind === 'tone') {
      return {
        kind: 'tone',
        x: strikePoint.x,
        y: strikePoint.y,
        frequency: c.tone.frequency,
        amplitude: 1,
        durationSec: 0.12,
      };
    }
    if (c.exciteKind === 'signal') {
      const item: CatalogItem | undefined = demoItems.find((i) => i.id === c.stemId);
      if (item?.buffer) {
        const src = item.buffer.getChannelData(0);
        const resampled = resampleLinear(src, Math.floor(item.buffer.duration * SIM_RATE));
        return { kind: 'signal', x: strikePoint.x, y: strikePoint.y, signal: resampled, gain: 1.5 };
      }
    }
    return { kind: 'impulse', x: strikePoint.x, y: strikePoint.y, amplitude: 1, radius: 2 };
  };

  const renderNow = (): RenderWaveResult => {
    const c = readControls();
    const steps = Math.floor(SIM_RATE * c.seconds);
    const t0 = performance.now();
    const result = renderWaveField({
      size: gridSize,
      courant: c.courantReq,
      damping: c.damping,
      boundary: c.boundary,
      sampleRate: SIM_RATE,
      seconds: c.seconds,
      excitation: buildExcitation(),
      probes: probes.map((p) => ({ ...p })),
      snapshotEvery: Math.max(1, Math.floor(steps / 90)),
    });
    lastRenderMs = performance.now() - t0;
    lastRender = result;
    renderWaveReadout(result);
    drawField(result.snapshots[0] ?? null, gridSize);
    return result;
  };

  const renderWaveReadout = (result: RenderWaveResult): void => {
    const c = readControls();
    const probeLines = result.probeSignals
      .map((s, i) => {
        const onset = measureOnset(s, 0.05);
        const onsetMs = onset < 0 ? 'no arrival' : `${((onset / SIM_RATE) * 1000).toFixed(1)} ms`;
        return `Probe ${i === 0 ? 'A' : 'B'}: onset ${onsetMs}, peak ${signalPeak(s).toFixed(3)}`;
      })
      .join(' · ');
    const applied = result.grid.courant;
    const clampNote = result.grid.courantClamped
      ? ` (requested ${c.courantReq.toFixed(2)}, clamped to the stability limit)`
      : '';
    const peak = Math.max(...result.probeSignals.map((s) => signalPeak(s)));
    const norm = peak > 0 ? (0.9 / peak).toFixed(1) : '0';
    q('waveReadout').innerHTML = `
      <p class="sub">${probeLines}</p>
      <p class="note">Courant number in force: ${applied.toFixed(3)}${clampNote}. Render took
      ${lastRenderMs.toFixed(0)} ms of computation for ${c.seconds} s of field at ${SIM_RATE}
      steps/s on a ${gridSize} x ${gridSize} grid. Playback normalization gain: x${norm}.</p>`;
  };

  const stopPlayback = (): void => {
    for (const s of playSources) {
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    }
    playSources = [];
    cancelAnimationFrame(playRaf);
  };

  const playRender = (): void => {
    if (!lastRender) renderNow();
    const result = lastRender as RenderWaveResult;
    stopPlayback();
    const peak = Math.max(...result.probeSignals.map((s) => signalPeak(s)));
    if (peak <= 0) {
      q('playStatus').textContent = 'The render is silent; try a strike or a different excitation.';
      return;
    }
    const norm = 0.9 / peak;
    const outLen = Math.floor(result.probeSignals[0].length * (ctx.sampleRate / SIM_RATE));
    const pans = [-0.4, 0.4];
    result.probeSignals.forEach((sig, i) => {
      const buffer = ctx.createBuffer(1, outLen, ctx.sampleRate);
      buffer.copyToChannel(resampleLinear(sig, outLen), 0);
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const gain = ctx.createGain();
      gain.gain.value = norm;
      const pan = ctx.createStereoPanner();
      pan.pan.value = pans[i] ?? 0;
      src.connect(gain);
      gain.connect(pan);
      pan.connect(host.bus);
      src.start();
      playSources.push(src);
    });
    playStartedAt = ctx.currentTime;
    q('playStatus').textContent = 'Playing the probe signals; the field replays the render snapshots in sync.';
    const seconds = readControls().seconds;
    const animate = (): void => {
      const elapsed = ctx.currentTime - playStartedAt;
      if (elapsed > seconds || playSources.length === 0) {
        drawField(result.snapshots[result.snapshots.length - 1] ?? null, gridSize);
        return;
      }
      const idx = Math.min(
        result.snapshots.length - 1,
        Math.floor((elapsed / seconds) * result.snapshots.length),
      );
      if (idx >= 0) drawField(result.snapshots[idx], gridSize);
      playRaf = requestAnimationFrame(animate);
    };
    animate();
  };

  // ---------- field pointer interaction ----------
  let dragProbe = -1;
  const canvasPos = (e: PointerEvent): ProbePoint => {
    const rect = fieldCanvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * gridSize,
      y: ((e.clientY - rect.top) / rect.height) * gridSize,
    };
  };
  fieldCanvas.addEventListener('pointerdown', (e) => {
    const pos = canvasPos(e);
    dragProbe = probes.findIndex((p) => Math.hypot(p.x - pos.x, p.y - pos.y) < gridSize * 0.06);
    if (dragProbe >= 0) {
      probes[dragProbe] = { x: Math.round(pos.x), y: Math.round(pos.y) };
      drawField(lastRender?.snapshots[0] ?? null, gridSize);
    } else {
      strikePoint = {
        x: Math.max(0, Math.min(gridSize - 1, Math.round(pos.x))),
        y: Math.max(0, Math.min(gridSize - 1, Math.round(pos.y))),
      };
      renderNow();
      playRender();
    }
  });
  fieldCanvas.addEventListener('pointermove', (e) => {
    if (dragProbe < 0) return;
    const pos = canvasPos(e);
    probes[dragProbe] = {
      x: Math.max(0, Math.min(gridSize - 1, Math.round(pos.x))),
      y: Math.max(0, Math.min(gridSize - 1, Math.round(pos.y))),
    };
    drawField(lastRender?.snapshots[0] ?? null, gridSize);
  });
  fieldCanvas.addEventListener('pointerup', () => {
    if (dragProbe >= 0) {
      dragProbe = -1;
      renderNow();
      playRender();
    }
  });

  q('strike').addEventListener('click', () => {
    renderNow();
    playRender();
  });
  q('replay').addEventListener('click', playRender);
  q('stopPlay').addEventListener('click', () => {
    stopPlayback();
    q('playStatus').textContent = 'Stopped.';
  });

  q<HTMLInputElement>('courant').addEventListener('input', (e) => {
    const v = parseInt((e.target as HTMLInputElement).value, 10) / 100;
    q('courantVal').textContent = v.toFixed(2);
  });
  q<HTMLInputElement>('damping').addEventListener('input', (e) => {
    const v = parseInt((e.target as HTMLInputElement).value, 10) * 0.00001;
    q('dampVal').textContent = v.toFixed(5);
  });
  q<HTMLSelectElement>('size').addEventListener('change', (e) => {
    const next = parseInt((e.target as HTMLSelectElement).value, 10);
    const scale = next / gridSize;
    gridSize = next;
    strikePoint = { x: Math.round(strikePoint.x * scale), y: Math.round(strikePoint.y * scale) };
    for (let i = 0; i < probes.length; i++) {
      probes[i] = { x: Math.round(probes[i].x * scale), y: Math.round(probes[i].y * scale) };
    }
    lastRender = null;
    drawField(null, gridSize);
  });

  // ---------- ambisonic pad ----------
  const pad = q<HTMLCanvasElement>('pad');
  const pctx = pad.getContext('2d');
  if (!pctx) throw new Error('wavepanel: no 2d context for pad');

  const renderAmbiReadout = (): void => {
    const dec = panner.currentDecode();
    let extra = '';
    if (panner.mode === 'headphone') {
      const b = binauralDecode(panner.azimuth, panner.elevation);
      extra = ` Interaural delay: left ${(b.leftDelaySec * 1000).toFixed(2)} ms, right ${(
        b.rightDelaySec * 1000
      ).toFixed(2)} ms. Shelf: left ${b.leftShelfDb.toFixed(1)} dB, right ${b.rightShelfDb.toFixed(1)} dB.`;
    }
    q('ambiReadout').innerHTML = `
      <p class="sub">Direction in force: azimuth ${panner.azimuth.toFixed(0)} deg, elevation ${panner.elevation.toFixed(0)} deg.
      Decoded gains: left ${dec.left.toFixed(3)}, right ${dec.right.toFixed(3)}.${extra}</p>`;
  };

  const drawPad = (): void => {
    pctx.clearRect(0, 0, PAD_W, PAD_H);
    pctx.strokeStyle = '#2a3242';
    pctx.lineWidth = 1;
    pctx.strokeRect(0.5, 0.5, PAD_W - 1, PAD_H - 1);
    pctx.beginPath();
    pctx.moveTo(PAD_W / 2, 0);
    pctx.lineTo(PAD_W / 2, PAD_H);
    pctx.moveTo(0, PAD_H / 2);
    pctx.lineTo(PAD_W, PAD_H / 2);
    pctx.stroke();
    pctx.fillStyle = '#8b98ad';
    pctx.font = '11px ui-monospace, monospace';
    // Horizontal axis: azimuth -180 (back) at both edges, -90 (right)
    // at the left quarter, 0 (front) at centre, +90 (left) at the
    // right quarter. Vertical axis: elevation, above at top.
    pctx.fillText('back', 6, 14);
    pctx.fillText('back', PAD_W - 32, 14);
    pctx.fillText('right -90', PAD_W * 0.25 - 24, PAD_H - 6);
    pctx.fillText('front 0', PAD_W / 2 - 20, PAD_H - 6);
    pctx.fillText('left +90', PAD_W * 0.75 - 22, PAD_H - 6);
    pctx.fillText('above', PAD_W / 2 + 8, 14);
    pctx.fillText('below', PAD_W / 2 + 30, PAD_H - 6);
    const dx = ((panner.azimuth + 180) / 360) * PAD_W;
    const dy = ((90 - panner.elevation) / 180) * PAD_H;
    pctx.fillStyle = '#fb923c';
    pctx.beginPath();
    pctx.arc(dx, dy, 7, 0, Math.PI * 2);
    pctx.fill();
  };

  const syncPad = (): void => {
    drawPad();
    renderAmbiReadout();
  };

  let padDragging = false;
  const padPos = (e: PointerEvent): void => {
    const rect = pad.getBoundingClientRect();
    const fx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const fy = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    baseAzimuth = fx * 360 - 180;
    panner.setDirection(baseAzimuth, 90 - fy * 180);
    syncPad();
  };
  pad.addEventListener('pointerdown', (e) => {
    padDragging = true;
    padPos(e);
  });
  pad.addEventListener('pointermove', (e) => {
    if (padDragging) padPos(e);
  });
  pad.addEventListener('pointerup', () => {
    padDragging = false;
  });

  q<HTMLSelectElement>('mode').addEventListener('change', (e) => {
    panner.setMode((e.target as HTMLSelectElement).value as AmbiDecodeMode);
    renderAmbiReadout();
  });

  q('lfo').addEventListener('click', () => {
    lfoOn = !lfoOn;
    q('lfo').textContent = lfoOn ? 'On' : 'Off';
    if (lfoOn && !lfoTimer) {
      let last = performance.now();
      lfoTimer = setInterval(() => {
        const now = performance.now();
        const rate = parseInt(q<HTMLInputElement>('lfoRate').value, 10) / 100;
        const depth = parseInt(q<HTMLInputElement>('lfoDepth').value, 10);
        lfoPhase += ((now - last) / 1000) * rate * Math.PI * 2;
        last = now;
        panner.setDirection(baseAzimuth + depth * Math.sin(lfoPhase), panner.elevation);
        syncPad();
      }, 25);
    } else if (!lfoOn && lfoTimer) {
      clearInterval(lfoTimer);
      lfoTimer = null;
      panner.setDirection(baseAzimuth, panner.elevation);
      syncPad();
    }
  });
  q<HTMLInputElement>('lfoRate').addEventListener('input', (e) => {
    q('lfoRateVal').textContent = `${(parseInt((e.target as HTMLInputElement).value, 10) / 100).toFixed(2)} Hz`;
  });
  q<HTMLInputElement>('lfoDepth').addEventListener('input', (e) => {
    q('lfoDepthVal').textContent = `${(e.target as HTMLInputElement).value} deg`;
  });

  q('voicePlay').addEventListener('click', () => {
    const item: CatalogItem | undefined = demoItems.find((i) => i.id === q<HTMLSelectElement>('stem').value) ?? demoItems[0];
    if (!item?.buffer) {
      q('voiceStatus').textContent = 'No demonstration stem is available to route.';
      return;
    }
    if (voiceSource) {
      try {
        voiceSource.stop();
      } catch {
        /* already stopped */
      }
    }
    voiceSource = ctx.createBufferSource();
    voiceSource.buffer = item.buffer;
    voiceSource.loop = true;
    voiceSource.connect(panner.input);
    voiceSource.start();
    q('voiceStatus').textContent = `Playing "${item.name}" through the panner. Drag on the pad; the decode gains in the readout are the gains in the graph.`;
  });
  q('voiceStop').addEventListener('click', () => {
    if (voiceSource) {
      try {
        voiceSource.stop();
      } catch {
        /* already stopped */
      }
      voiceSource = null;
    }
    q('voiceStatus').textContent = 'Stem stopped.';
  });

  // ---------- initial state ----------
  // A neutral preview grid so the markers are visible before audio renders.
  drawField(new Float32Array(gridSize * gridSize), gridSize);
  syncPad();

  return { panner, renderNow };
}
