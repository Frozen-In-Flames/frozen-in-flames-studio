# Frozen In Flames Studio

**Frozen In Flames — Lucid Triangulation Records** · © 2026 Aries Hilton · Apache-2.0

## Live demonstration

- [Frozen In Flames Studio](https://frozen-in-flames.github.io/frozen-in-flames-studio/): the full studio, running on GitHub Pages.
- [Frozen In Flames Studio](https://huggingface.co/spaces/AriesHilton/frozen-in-flames-studio): the full studio, running as a Hugging Face Space.

A browser-based music studio built with TypeScript, Vite, native Web Audio, and
hand-written CSS. Zero runtime dependencies.

## What it does

- **Marxophone** — hammer-strike additive voice (saw fundamental + 2.001× triangle
  shimmer + 3.98× chime), 15 ms filtered-noise hammer transient, body lowpass sweep,
  tube waveshaper, exponential decay, optional spring-hammer bounce retrigger,
  16-voice pool with release-priority stealing. Tunings: 12/19/24/31 EDO, 5-limit
  just intonation, Pythagorean, cents offset.
- **808 Studio** — sine sub-bass with pitch envelope, click transient, saturation,
  24 dB/oct lowpass, 16-step sweep from a start cutoff (20–200 Hz) up to 1200 Hz over
  4 bars, plus kick / snare / hat synthesis and a chaotic-modulation helper.
  The sub-bass chain runs through a 90 Hz Linkwitz-Riley crossover (lows summed
  to mono, highs stereo) with kick-triggered sidechain ducking.
- **Spatial mixer** — draggable stereo stem field. X = pan, Z = distance
  (gain + lowpass + reverb send follow). Per-stem 3-band EQ, mute/solo, collision
  detection with Low-End Rumble / Mid-Range Masking labels, auto-scatter,
  priority-based auto-masking, four spatial presets. Stereo only.
- **Statistical Catalog Sampler** — five statistical sampling procedures
  (random, stratified, cluster, systematic, convenience) draw a selection from
  a catalog of audio items, and the selection plays back as a granular cloud
  (Hann-windowed grains with size, density, spray, and rate controls). All
  random draws run from a seeded PRNG, so a method, a seed, and a catalog
  always produce the same selection; the panel readout states what the
  procedure did and verifies the recorded selection against a fresh
  recomputation. A selection can be re-sampled once (selection over
  selections). The catalog is whatever the user loads, plus a small
  demonstration set synthesized in code: no audio files ship with the Studio.
- **Vector Plane Synthesizer** — vector synthesis: four oscillators (one per
  corner of a 2D plane, each with its own waveform and detune) mixed by
  bilinear interpolation of a plane position, so the four corner gains sum
  to 1 at every position. Each note travels a deterministic trajectory
  across the plane (the vector envelope), with per-voice ADSR amplitude
  and filter envelopes, one resonant lowpass per voice, a control-rate
  LFO, four velocity curves (linear, exponential, logarithmic, fixed-step),
  and a data-driven modulation routing table (vector envelope, LFO,
  velocity, key tracking → plane X, plane Y, filter cutoff, amplitude)
  that is validated before use. 12-voice pool with release-priority
  stealing, the Studio tuning systems, and a live XY pad that displays
  the position the engine is using and accepts drags. Three built-in
  configurations ship in code. The evolving modulation is the
  deterministic trajectory: there is no neural component and no learning
  anywhere in the instrument.
- **Wave Grid** — a suite of two parts. The Finite-Difference Wave Grid
  simulates the acoustic wave equation on a 2D grid of pressure cells
  (default 96 × 96) with the standard FDTD leapfrog update; the Courant
  number is clamped to just under the 2D stability limit (sqrt(1/2)),
  and a request above the limit is clamped and reported, never honoured.
  Boundaries are reflective or absorbing (a three-ring damping sponge).
  Strikes (a pressure impulse, a tone burst, or a demonstration stem
  routed in) excite the field, and movable probes read the pressure at
  their cells: the probe signals are the audio, rendered offline at a
  stated simulation rate of 11025 steps per second, with each probe's
  measured onset and peak reported in the panel. The First-Order
  Ambisonic Panner encodes a mono voice to the four first-order SN3D
  channels (W, X, Y, Z) from a direction and decodes to stereo (virtual
  cardioid pair at ±30°) or to a generic headphone decode (cardioid
  pair at ±65°, fixed interaural time difference and shelf). First
  order only; there is no neural component, no differentiability, and
  nothing is trained anywhere in the suite.
- **Sequencer** — 16-step, 25 ms lookahead timer, absolute-time scheduling, demo
  patterns for bass / drums / melody / chords / full mix, paired note-on/note-off
  for every sequenced note, and an honest scheduler-cost readout measured from real
  callback timings.
- **MIDI** — import Standard MIDI Files (Type 0/1, running status, tempo maps) and
  play them through the marxophone; export the 808 sweep as real MIDI
  (CC74 automation) or a demo bass line.
- **Contract bundle export** — alongside the default format 0 export, the
  Studio can export a fif-smf-1 contract bundle (`exportContractBundle` in
  `src/audio/midi.ts`): a format 1 file with a dedicated conductor track
  named "Tempo" carrying the tempo map (0x51) and time signature (0x58)
  at tick 0, one named track per part, drums on channel index 9, and a
  `sidecar.json` manifest (contract id, tempo map, meter, provenance,
  and `ears_report`, null when no fif-ears report was run).
- **Export** — render the full-mix demo offline faster than real time and download
  a 32-bit float WAV (peak-normalized with a silence guard).
- **Visual field** — procedural bilateral-mirror field with RGB channel
  displacement, intensity driven by the live analyser. Canvas 2D.

## Honest engineering notes

- Stereo output only. The one spatial-encoding exception is the Wave
  Grid suite's first-order ambisonic panner, which encodes to four
  first-order channels and decodes straight back to stereo (or to its
  generic headphone decode). No HRTF, no SOFA data, no binaural
  renderer, no Atmos, no surround, and no higher-order ambisonics
  anywhere.
- The multi-tap delay is a feedforward tapped delay line — it is not called a
  feedback delay network.
- The resonator is a parallel bandpass bus of causal BiquadFilters — never
  zero-phase.
- No AI / neural / quantum labels; the chaotic modulator is a documented
  deterministic logistic map.
- The sampler's randomness is a seeded PRNG (mulberry32), documented as such;
  its selections are reproducible and verifiable, never described as learned
  or intelligent.
- The vector synthesizer's modulation is a deterministic trajectory plus a
  validated routing table, never described as neural or learned; its LFO is
  control-rate (evaluated on a 25 ms tick), and its oscillators are native
  Web Audio nodes, with no polyBLEP or pulse-width claim.
- The wave grid is a plain finite-difference simulation: no
  differentiability, no gradient machinery, no training loop. Its
  Courant clamp sits a hair under the stability limit because exactly
  at the limit the checkerboard mode is marginally unstable. The
  ambisonic panner is first order (four channels) and is named first
  order everywhere; its headphone decode is a stated generic decode
  (fixed ITD and shelf constants), never an HRTF render.
- The performance meter reports measured callback cost, not a benchmark claim.

## Develop

```sh
npm install
npm run dev      # local dev server
npm run build    # typecheck + production build
npm run test     # vitest
npm run preview  # serve the production build
```

## Layout

```
src/
  audio/        # engine, tuning, midi, marxophone, eight08, mixer, dsp, sequencer,
                # catalog, sampling, grains, vectorsynth, wavegrid, ambisonics
  ui/           # keybed, panel808, mixerview, panels (transport + MIDI/export),
                # panelsampler, panelvector, panelwave
  visuals.ts    # analyser-reactive visual field (pure helpers + renderer)
  main.ts       # bootstrap: audio init on user gesture, tab wiring
tests/          # 221 vitest tests covering the audio/logic layer
```

The UI layer imports only from `src/audio/*` and `src/visuals.ts`.
