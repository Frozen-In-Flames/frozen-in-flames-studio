/**
 * ui/panelvector.ts — Vector Plane Synthesizer panel.
 *
 * An XY pad showing the four oscillator corners and the live plane
 * position the engine is actually using (trajectory-driven, LFO and
 * routing included), per-corner waveform and detune controls, a
 * trajectory picker, envelope / filter / LFO / velocity controls, the
 * modulation routing table with per-route amounts, and a keybed.
 *
 * Dragging on the pad takes manual control of the position for every
 * sounding voice; "Resume trajectory" hands it back. The readout
 * under the pad states the position and the four corner gains, which
 * sum to 1 by construction (bilinear partition of unity).
 */

import type { AudioHost } from '../audio/engine.js';
import {
  BUILT_IN_TRAJECTORIES,
  CORNER_LABELS,
  LFO_WAVEFORMS,
  LFO_WAVEFORM_LABELS,
  MOD_DESTINATIONS,
  MOD_DESTINATION_LABELS,
  MOD_SOURCES,
  MOD_SOURCE_LABELS,
  VECTOR_PRESETS,
  VELOCITY_CURVES,
  VELOCITY_CURVE_LABELS,
  VectorSynthEngine,
  cornerGains,
  evaluateTrajectory,
  trajectoryDuration,
  type ModDestination,
  type ModRoute,
  type ModSource,
  type VectorPosition,
  type VectorSynthSettings,
} from '../audio/vectorsynth.js';
import { noteName } from './keybed.js';

export interface VectorPanelState {
  engine: VectorSynthEngine;
}

const WAVEFORMS: OscillatorType[] = ['sine', 'triangle', 'sawtooth', 'square'];
const LOWEST = 60; // C4
const HIGHEST = 83; // B5
const WHITE_STEPS = new Set([0, 2, 4, 5, 7, 9, 11]);

/* Pad geometry in canvas pixels. */
const PAD = { x: 90, y: 30, side: 300 };

export function buildVectorPanel(
  container: HTMLElement,
  deps: { host: AudioHost },
): VectorPanelState {
  const engine = new VectorSynthEngine(deps.host);
  let settings: VectorSynthSettings = engine.getSettings();
  let strikeVelocity = 0.85;

  const cornerIds = ['a', 'b', 'c', 'd'] as const;
  const adsrSlider = (prefix: string, label: string, k: string, max: number, val: number) => `
    <div class="control"><label>${label} <b data-k="${prefix}${k}Val"></b></label>
      <input data-k="${prefix}${k}" type="range" min="0" max="${max}" value="${val}"></div>`;

  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <h2>Vector Plane Synthesizer</h2>
    <p class="sub">Four oscillators sit at the corners of a plane (A bottom-left, B bottom-right,
    C top-left, D top-right). A position on the plane mixes them by bilinear interpolation, and
    the four gains sum to 1 at every position. Each note travels a trajectory across the plane,
    so the mix morphs while the note sounds; the trajectory is a deterministic envelope, and the
    modulation routing below is a plain data table. There is no neural component and nothing
    learns. The pad shows the position the engine is using, not a decoration.</p>
    <div class="sec">
      <div class="sec-title">Vector plane</div>
      <canvas class="frame vector-pad" data-k="pad" width="480" height="360"></canvas>
      <div class="row">
        <span class="note" data-k="readout"></span>
        <button data-k="resume">Resume trajectory</button>
      </div>
      <p class="note">Drag on the pad to take manual control of the position for sounding
      voices. Routing offsets (LFO, for example) still apply on top of a dragged position.</p>
    </div>
    <div class="sec">
      <div class="sec-title">Configuration</div>
      <div class="controls">
        <div class="control"><label>Preset</label>
          <select data-k="preset">
            ${VECTOR_PRESETS.map((p, i) => `<option value="${i}">${p.name}</option>`).join('')}
          </select></div>
        <div class="control"><label>Trajectory</label>
          <select data-k="trajectory">
            ${BUILT_IN_TRAJECTORIES.map((t, i) => `<option value="${i}">${t.name}</option>`).join('')}
          </select></div>
        <div class="control"><label>Loop trajectory</label>
          <div class="row"><button data-k="loop">On</button></div></div>
        <div class="control"><label>Strike velocity <b data-k="velVal">85%</b></label>
          <input data-k="vel" type="range" min="10" max="100" value="85"></div>
      </div>
    </div>
    <div class="sec">
      <div class="sec-title">Corners</div>
      <div class="controls">
        ${cornerIds
          .map(
            (id, i) => `
        <div class="control"><label>Corner ${CORNER_LABELS[i]} waveform</label>
          <select data-k="wave-${id}">
            ${WAVEFORMS.map((w) => `<option value="${w}">${w}</option>`).join('')}
          </select></div>
        <div class="control"><label>Corner ${CORNER_LABELS[i]} detune <b data-k="detVal-${id}"></b></label>
          <input data-k="det-${id}" type="range" min="-100" max="100" value="0"></div>`,
          )
          .join('')}
      </div>
    </div>
    <div class="sec">
      <div class="sec-title">Amplitude envelope</div>
      <div class="controls">
        ${adsrSlider('', 'Attack', 'atk', 1500, 20)}
        ${adsrSlider('', 'Decay', 'dec', 2000, 400)}
        <div class="control"><label>Sustain <b data-k="susVal"></b></label>
          <input data-k="sus" type="range" min="0" max="100" value="70"></div>
        ${adsrSlider('', 'Release', 'rel', 3000, 350)}
      </div>
    </div>
    <div class="sec">
      <div class="sec-title">Filter</div>
      <div class="controls">
        <div class="control"><label>Base cutoff <b data-k="cutVal"></b></label>
          <input data-k="cut" type="range" min="0" max="1000" value="500"></div>
        <div class="control"><label>Resonance Q <b data-k="qVal"></b></label>
          <input data-k="q" type="range" min="5" max="120" value="12"></div>
        <div class="control"><label>Envelope amount <b data-k="envAmtVal"></b></label>
          <input data-k="envAmt" type="range" min="0" max="300" value="120"></div>
        ${adsrSlider('f', 'Filter attack', 'atk', 1500, 10)}
        ${adsrSlider('f', 'Filter decay', 'dec', 2000, 500)}
        <div class="control"><label>Filter sustain <b data-k="fsusVal"></b></label>
          <input data-k="fsus" type="range" min="0" max="100" value="40"></div>
        ${adsrSlider('f', 'Filter release', 'rel', 3000, 300)}
      </div>
    </div>
    <div class="sec">
      <div class="sec-title">LFO and velocity</div>
      <div class="controls">
        <div class="control"><label>LFO waveform</label>
          <select data-k="lfoWave">
            ${LFO_WAVEFORMS.map(
              (w) => `<option value="${w}">${LFO_WAVEFORM_LABELS[w]}</option>`,
            ).join('')}
          </select></div>
        <div class="control"><label>LFO rate <b data-k="lfoRateVal"></b></label>
          <input data-k="lfoRate" type="range" min="5" max="1200" value="40"></div>
        <div class="control"><label>Velocity curve</label>
          <select data-k="velCurve">
            ${VELOCITY_CURVES.map(
              (c) => `<option value="${c}">${VELOCITY_CURVE_LABELS[c]}</option>`,
            ).join('')}
          </select></div>
      </div>
      <p class="note">The LFO is control-rate: its waveform is evaluated on the engine's
      25 ms update tick and reaches the plane and the filter through the routing table,
      whose amounts are the LFO depth for each destination.</p>
    </div>
    <div class="sec">
      <div class="sec-title">Modulation routing</div>
      <div data-k="routes"></div>
      <div class="row">
        <label>Source <select data-k="addSource">
          ${MOD_SOURCES.map((s) => `<option value="${s}">${MOD_SOURCE_LABELS[s]}</option>`).join('')}
        </select></label>
        <label>Destination <select data-k="addDest">
          ${MOD_DESTINATIONS.map(
            (d) => `<option value="${d}">${MOD_DESTINATION_LABELS[d]}</option>`,
          ).join('')}
        </select></label>
        <button data-k="addRoute">Add route</button>
      </div>
      <p class="note" data-k="routeStatus"></p>
    </div>
    <div class="sec">
      <div class="sec-title">Play <span class="kbd-hint">tap the keys · octave C4–B5 · up to 12 voices</span></div>
      <div class="keybed short" data-k="bed"></div>
      <p class="note">The engine exposes the same note-on / note-off interface as the
      marxophone, so the Studio's MIDI playback path can drive it unchanged.</p>
    </div>
  `;
  container.appendChild(wrap);
  const q = <T extends HTMLElement>(k: string): T => {
    const e = wrap.querySelector(`[data-k="${k}"]`);
    if (!e) throw new Error(`panelvector: missing [data-k="${k}"]`);
    return e as T;
  };

  /** Push local settings into the engine; on a validation error, keep
   *  the engine's settings and say why. */
  const apply = (): void => {
    try {
      engine.updateSettings(settings);
      q('routeStatus').textContent = '';
    } catch (err) {
      q('routeStatus').textContent = (err as Error).message;
      settings = engine.getSettings();
      renderRoutes();
      syncControls();
    }
  };

  /* ------------------------- pad ---------------------------------- */
  const canvas = q<HTMLCanvasElement>('pad');
  const draw = (): void => {
    const g = canvas.getContext('2d');
    if (!g) return;
    const { x: x0, y: y0, side } = PAD;
    const toPx = (p: VectorPosition): [number, number] => [
      x0 + p.x * side,
      y0 + (1 - p.y) * side,
    ];
    g.clearRect(0, 0, canvas.width, canvas.height);
    g.fillStyle = '#080b11';
    g.fillRect(0, 0, canvas.width, canvas.height);
    // grid
    g.strokeStyle = '#1b2331';
    g.lineWidth = 1;
    for (const f of [1 / 3, 2 / 3]) {
      g.beginPath();
      g.moveTo(x0 + f * side, y0);
      g.lineTo(x0 + f * side, y0 + side);
      g.moveTo(x0, y0 + f * side);
      g.lineTo(x0 + side, y0 + f * side);
      g.stroke();
    }
    // plane border
    g.strokeStyle = '#263041';
    g.strokeRect(x0, y0, side, side);
    // trajectory path (one pass)
    const traj = settings.trajectory;
    const dur = Math.max(trajectoryDuration(traj), 0.001);
    g.strokeStyle = 'rgba(125, 211, 252, 0.45)';
    g.lineWidth = 1.5;
    g.beginPath();
    for (let i = 0; i <= 90; i++) {
      const [px, py] = toPx(evaluateTrajectory(traj, (i / 90) * dur));
      if (i === 0) g.moveTo(px, py);
      else g.lineTo(px, py);
    }
    g.stroke();
    // corners
    g.font = '12px ui-monospace, monospace';
    settings.corners.forEach((corner, i) => {
      const pos = [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 0, y: 1 },
        { x: 1, y: 1 },
      ][i];
      const [px, py] = toPx(pos);
      g.fillStyle = '#10141c';
      g.strokeStyle = '#38bdf8';
      g.beginPath();
      g.arc(px, py, 5, 0, Math.PI * 2);
      g.fill();
      g.stroke();
      g.fillStyle = '#dce3ee';
      const label = `${CORNER_LABELS[i]} ${corner.waveform}`;
      const tx = pos.x === 0 ? px + 10 : px - 10 - g.measureText(label).width;
      const ty = pos.y === 1 ? py + 16 : py - 10;
      g.fillText(label, tx, ty);
    });
    // voice positions
    const positions = engine.voicePositions();
    positions.forEach((p, i) => {
      const [px, py] = toPx(p);
      const latest = i === positions.length - 1;
      g.fillStyle = latest ? '#fb923c' : '#7dd3fc';
      g.beginPath();
      g.arc(px, py, latest ? 7 : 4.5, 0, Math.PI * 2);
      g.fill();
    });
    // manual marker
    const manual = engine.manualPosition;
    if (manual) {
      const [px, py] = toPx(manual);
      g.strokeStyle = '#34d399';
      g.lineWidth = 1.5;
      g.beginPath();
      g.arc(px, py, 11, 0, Math.PI * 2);
      g.stroke();
    }
    // readout
    const pos = engine.currentPosition();
    const gains = cornerGains(pos);
    const pct = (v: number): string => `${Math.round(v * 100)}%`;
    const sum = gains.a + gains.b + gains.c + gains.d;
    q('readout').textContent =
      `Position x ${pos.x.toFixed(2)} · y ${pos.y.toFixed(2)} — gains ` +
      `A ${pct(gains.a)} · B ${pct(gains.b)} · C ${pct(gains.c)} · D ${pct(gains.d)} ` +
      `(sum ${(sum * 100).toFixed(0)}%) · ${engine.activeVoiceCount} voice${
        engine.activeVoiceCount === 1 ? '' : 's'
      }${manual ? ' · manual position held' : ''}`;
  };
  const redrawTimer = setInterval(draw, 40);
  void redrawTimer;

  const padPosition = (e: PointerEvent): VectorPosition => {
    const rect = canvas.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * canvas.width;
    const py = ((e.clientY - rect.top) / rect.height) * canvas.height;
    return {
      x: Math.max(0, Math.min(1, (px - PAD.x) / PAD.side)),
      y: Math.max(0, Math.min(1, 1 - (py - PAD.y) / PAD.side)),
    };
  };
  let dragging = false;
  canvas.addEventListener('pointerdown', (e) => {
    dragging = true;
    canvas.setPointerCapture(e.pointerId);
    engine.setManualPosition(padPosition(e));
  });
  canvas.addEventListener('pointermove', (e) => {
    if (dragging) engine.setManualPosition(padPosition(e));
  });
  const endDrag = (): void => {
    dragging = false;
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  q('resume').addEventListener('click', () => engine.setManualPosition(null));

  /* ------------------------- controls ------------------------------ */
  const setVal = (k: string, text: string): void => {
    q(k).textContent = text;
  };
  const ms = (v: number): string => `${v} ms`;

  function syncControls(): void {
    cornerIds.forEach((id, i) => {
      q<HTMLSelectElement>(`wave-${id}`).value = settings.corners[i].waveform;
      q<HTMLInputElement>(`det-${id}`).value = String(settings.corners[i].detuneCents);
      setVal(
        `detVal-${id}`,
        `${settings.corners[i].detuneCents >= 0 ? '+' : ''}${settings.corners[i].detuneCents} cents`,
      );
    });
    const syncAdsr = (
      prefix: string,
      p: { attack: number; decay: number; sustain: number; release: number },
    ): void => {
      q<HTMLInputElement>(`${prefix}atk`).value = String(Math.round(p.attack * 1000));
      setVal(`${prefix}atkVal`, ms(Math.round(p.attack * 1000)));
      q<HTMLInputElement>(`${prefix}dec`).value = String(Math.round(p.decay * 1000));
      setVal(`${prefix}decVal`, ms(Math.round(p.decay * 1000)));
      q<HTMLInputElement>(`${prefix}sus`).value = String(Math.round(p.sustain * 100));
      setVal(`${prefix}susVal`, `${Math.round(p.sustain * 100)}%`);
      q<HTMLInputElement>(`${prefix}rel`).value = String(Math.round(p.release * 1000));
      setVal(`${prefix}relVal`, ms(Math.round(p.release * 1000)));
    };
    syncAdsr('', settings.adsr);
    syncAdsr('f', settings.filterAdsr);
    // Log cutoff slider: 0..1000 maps exponentially over 80..14000 Hz.
    const cutPos = Math.round(
      (Math.log(settings.filterCutoffHz / 80) / Math.log(14000 / 80)) * 1000,
    );
    q<HTMLInputElement>('cut').value = String(cutPos);
    setVal('cutVal', `${Math.round(settings.filterCutoffHz)} Hz`);
    q<HTMLInputElement>('q').value = String(Math.round(settings.filterQ * 10));
    setVal('qVal', settings.filterQ.toFixed(1));
    q<HTMLInputElement>('envAmt').value = String(
      Math.round(settings.filterEnvAmountOctaves * 100),
    );
    setVal('envAmtVal', `${settings.filterEnvAmountOctaves.toFixed(2)} oct`);
    q<HTMLSelectElement>('lfoWave').value = settings.lfoWaveform;
    q<HTMLInputElement>('lfoRate').value = String(Math.round(settings.lfoRateHz * 100));
    setVal('lfoRateVal', `${settings.lfoRateHz.toFixed(2)} Hz`);
    q<HTMLSelectElement>('velCurve').value = settings.velocityCurve;
    q<HTMLButtonElement>('loop').textContent = settings.trajectory.loop ? 'On' : 'Off';
    const trajIdx = BUILT_IN_TRAJECTORIES.findIndex(
      (t) =>
        t.trajectory.points.length === settings.trajectory.points.length &&
        t.trajectory.points.every(
          (p, i) =>
            p.x === settings.trajectory.points[i].x &&
            p.y === settings.trajectory.points[i].y &&
            p.legTime === settings.trajectory.points[i].legTime,
        ),
    );
    if (trajIdx >= 0) q<HTMLSelectElement>('trajectory').value = String(trajIdx);
  }

  q<HTMLSelectElement>('preset').addEventListener('change', (e) => {
    const idx = parseInt((e.target as HTMLSelectElement).value, 10);
    engine.updateSettings(VECTOR_PRESETS[idx].settings);
    settings = engine.getSettings();
    q('routeStatus').textContent = '';
    renderRoutes();
    syncControls();
  });
  q<HTMLSelectElement>('trajectory').addEventListener('change', (e) => {
    const idx = parseInt((e.target as HTMLSelectElement).value, 10);
    const named = BUILT_IN_TRAJECTORIES[idx];
    settings.trajectory = {
      points: named.trajectory.points.map((p) => ({ ...p })),
      loop: named.trajectory.loop,
    };
    apply();
    syncControls();
  });
  q('loop').addEventListener('click', () => {
    settings.trajectory.loop = !settings.trajectory.loop;
    apply();
    syncControls();
  });
  q<HTMLInputElement>('vel').addEventListener('input', (e) => {
    strikeVelocity = parseInt((e.target as HTMLInputElement).value, 10) / 100;
    setVal('velVal', `${Math.round(strikeVelocity * 100)}%`);
  });

  cornerIds.forEach((id, i) => {
    q<HTMLSelectElement>(`wave-${id}`).addEventListener('change', (e) => {
      settings.corners[i].waveform = (e.target as HTMLSelectElement).value as OscillatorType;
      apply();
    });
    q<HTMLInputElement>(`det-${id}`).addEventListener('input', (e) => {
      settings.corners[i].detuneCents = parseInt((e.target as HTMLInputElement).value, 10);
      setVal(`detVal-${id}`, `${settings.corners[i].detuneCents >= 0 ? '+' : ''}${settings.corners[i].detuneCents} cents`);
      apply();
    });
  });

  const wireAdsr = (
    prefix: string,
    get: () => { attack: number; decay: number; sustain: number; release: number },
  ): void => {
    const p = get();
    q<HTMLInputElement>(`${prefix}atk`).addEventListener('input', (e) => {
      p.attack = parseInt((e.target as HTMLInputElement).value, 10) / 1000;
      setVal(`${prefix}atkVal`, ms(Math.round(p.attack * 1000)));
      apply();
    });
    q<HTMLInputElement>(`${prefix}dec`).addEventListener('input', (e) => {
      p.decay = parseInt((e.target as HTMLInputElement).value, 10) / 1000;
      setVal(`${prefix}decVal`, ms(Math.round(p.decay * 1000)));
      apply();
    });
    q<HTMLInputElement>(`${prefix}sus`).addEventListener('input', (e) => {
      p.sustain = parseInt((e.target as HTMLInputElement).value, 10) / 100;
      setVal(`${prefix}susVal`, `${Math.round(p.sustain * 100)}%`);
      apply();
    });
    q<HTMLInputElement>(`${prefix}rel`).addEventListener('input', (e) => {
      p.release = parseInt((e.target as HTMLInputElement).value, 10) / 1000;
      setVal(`${prefix}relVal`, ms(Math.round(p.release * 1000)));
      apply();
    });
  };
  wireAdsr('', () => settings.adsr);
  wireAdsr('f', () => settings.filterAdsr);

  q<HTMLInputElement>('cut').addEventListener('input', (e) => {
    const pos = parseInt((e.target as HTMLInputElement).value, 10) / 1000;
    settings.filterCutoffHz = 80 * Math.pow(14000 / 80, pos);
    setVal('cutVal', `${Math.round(settings.filterCutoffHz)} Hz`);
    apply();
  });
  q<HTMLInputElement>('q').addEventListener('input', (e) => {
    settings.filterQ = parseInt((e.target as HTMLInputElement).value, 10) / 10;
    setVal('qVal', settings.filterQ.toFixed(1));
    apply();
  });
  q<HTMLInputElement>('envAmt').addEventListener('input', (e) => {
    settings.filterEnvAmountOctaves = parseInt((e.target as HTMLInputElement).value, 10) / 100;
    setVal('envAmtVal', `${settings.filterEnvAmountOctaves.toFixed(2)} oct`);
    apply();
  });
  q<HTMLSelectElement>('lfoWave').addEventListener('change', (e) => {
    settings.lfoWaveform = (e.target as HTMLSelectElement)
      .value as VectorSynthSettings['lfoWaveform'];
    apply();
  });
  q<HTMLInputElement>('lfoRate').addEventListener('input', (e) => {
    settings.lfoRateHz = parseInt((e.target as HTMLInputElement).value, 10) / 100;
    setVal('lfoRateVal', `${settings.lfoRateHz.toFixed(2)} Hz`);
    apply();
  });
  q<HTMLSelectElement>('velCurve').addEventListener('change', (e) => {
    settings.velocityCurve = (e.target as HTMLSelectElement)
      .value as VectorSynthSettings['velocityCurve'];
    apply();
  });

  /* ------------------------- routing table ------------------------- */
  function renderRoutes(): void {
    const box = q('routes');
    box.innerHTML = '';
    if (settings.routes.length === 0) {
      box.innerHTML = '<p class="note">No routes. Sources drive nothing.</p>';
      return;
    }
    settings.routes.forEach((route, i) => {
      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = `
        <b>${MOD_SOURCE_LABELS[route.source]} → ${MOD_DESTINATION_LABELS[route.destination]}</b>
        <label>amount <b data-rv="${i}"></b></label>
        <input type="range" min="-100" max="100" value="${Math.round(route.amount * 100)}" data-ra="${i}">
        <button data-rm="${i}">Remove</button>
      `;
      const val = row.querySelector(`[data-rv="${i}"]`);
      if (val) val.textContent = route.amount.toFixed(2);
      row.querySelector(`[data-ra="${i}"]`)?.addEventListener('input', (e) => {
        settings.routes[i].amount = parseInt((e.target as HTMLInputElement).value, 10) / 100;
        const v = row.querySelector(`[data-rv="${i}"]`);
        if (v) v.textContent = settings.routes[i].amount.toFixed(2);
        apply();
      });
      row.querySelector(`[data-rm="${i}"]`)?.addEventListener('click', () => {
        settings.routes.splice(i, 1);
        apply();
        renderRoutes();
      });
      box.appendChild(row);
    });
  }
  q('addRoute').addEventListener('click', () => {
    const route: ModRoute = {
      source: q<HTMLSelectElement>('addSource').value as ModSource,
      destination: q<HTMLSelectElement>('addDest').value as ModDestination,
      amount: 0.3,
    };
    settings.routes.push(route);
    apply();
    renderRoutes();
  });

  /* ------------------------- keybed -------------------------------- */
  const bed = q('bed');
  const keyEls = new Map<number, HTMLElement>();
  const whites: number[] = [];
  for (let m = LOWEST; m <= HIGHEST; m++) {
    if (WHITE_STEPS.has(m % 12)) whites.push(m);
  }
  const whitesBox = document.createElement('div');
  whitesBox.className = 'keys-white';
  bed.appendChild(whitesBox);
  const strike = (midi: number): void => {
    engine.noteOn(midi, strikeVelocity);
    keyEls.get(midi)?.classList.add('active');
  };
  const releaseKey = (midi: number): void => {
    engine.noteOff(midi);
    keyEls.get(midi)?.classList.remove('active');
  };
  for (const m of whites) {
    const key = document.createElement('div');
    key.className = 'key-white';
    key.innerHTML = `<div class="key-label">${noteName(m)}</div>`;
    key.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      key.setPointerCapture(e.pointerId);
      strike(m);
    });
    key.addEventListener('pointerup', () => releaseKey(m));
    key.addEventListener('pointercancel', () => releaseKey(m));
    whitesBox.appendChild(key);
    keyEls.set(m, key);
  }
  const whiteIndex = new Map(whites.map((m, i) => [m, i]));
  for (let m = LOWEST; m <= HIGHEST; m++) {
    if (WHITE_STEPS.has(m % 12)) continue;
    const wi = whiteIndex.get(m - 1);
    if (wi === undefined) continue;
    const key = document.createElement('div');
    key.className = 'key-black';
    key.style.left = `calc(${((wi + 1) / whites.length) * 100}% - 2.75%)`;
    key.style.width = '5.5%';
    key.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      key.setPointerCapture(e.pointerId);
      strike(m);
    });
    key.addEventListener('pointerup', () => releaseKey(m));
    key.addEventListener('pointercancel', () => releaseKey(m));
    bed.appendChild(key);
    keyEls.set(m, key);
  }

  renderRoutes();
  syncControls();
  draw();

  return { engine };
}
