/* Lecture des captures Sampled Data : intégrité, bruit des capteurs, décollage, sauts d'angle, flux par
 * la f.c.é.m., écart de l'angle estimé pont coupé.
 *
 * Portage de src/vesc_opt/sampled.py du projet d'analyse (optimize_VESC_settings), où vivent les tests
 * qui comparent les deux sur les vraies captures. Changer un seuil ou un calcul dans les deux langues
 * dans la même session, le Python d'abord.
 *
 * Ce que le firmware 6.05 met dans les colonnes, et ce qui en découle :
 * - I3 n'est pas mesuré à faible modulation mais vaut -(I1 + I2) : les courants sont transformés à partir
 *   de I1 et I2 seuls, comme le fait le contrôleur.
 * - I_tot vaut exactement zéro pont coupé ; là, les colonnes de courant ne montrent que du bruit.
 * - V1..V3 sont les tensions de phase moins leur moyenne. Pont coupé et sans courant, c'est la f.c.é.m. :
 *   son amplitude sur la vitesse électrique donne le flux, et son angle l'angle vrai du rotor.
 * - Phase est l'angle qu'utilisait le contrôleur, à 1,44° près, pas la position du rotor.
 * - Pont actif, V1..V3 sont des moyennes de MLI lues à travers le filtre de mesure : fausses d'environ un
 *   volt à faible modulation. La résistance qu'on en tire est un contrôle de cohérence, pas une mesure.
 * - Pont actif, rien dans la capture ne donne l'angle vrai : dans le repère de l'observateur,
 *   vd = -w·L·iq redonne le L configuré quel que soit le vrai. Seul l'écart pont coupé est une mesure.
 *
 * Script classique, pour que la page se charge depuis file:// ; sous node, module CommonJS.
 * Aucun texte destiné à l'utilisateur : les erreurs portent un code que la page met en mots.
 */
(function (factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else globalThis.Analysis = factory();
})(function () {
  "use strict";

  const SAMPLED_HEADER = "T;I1;I2;I3;V1;V2;V3;I_tot;V_zero;Phase;Status";
  // capture.START_MAX_LEN : en mode start, 1599 échantillons au plus depuis le correctif du bloc écrasé.
  const START_MAX_LEN = 1599;

  // Seuils de sampled.py, mêmes noms sans le tiret bas.
  const OFF_RUN = 20;
  const NOISE_MIN_SAMPLES = 100;
  const TREND = 8;
  const SPEED_TREND = 24;
  const AFTERMATH_S = 0.015;
  const FLUX_WINDOWS = 10;
  const FLUX_MIN_SAMPLES_PER_TURN = 8.0;
  const FLUX_MIN_TURNS = 20.0;
  const R_WINDOW_S = 0.015;
  const R_MIN_ERPM = 1500.0;
  const R_MIN_CURRENT_A = 15.0;
  const R_MIN_WINDOWS = 5;
  const OHM_MIN_RAMP = 50.0;
  const JUMP_THRESHOLD_DEG = 30.0;
  const WRAPPED_START = /_start_dec1\.csv$/;
  // Propre à la page : fenêtre sur laquelle l'angle déroulé donne le régime des courbes. La médiane des
  // pas, quantifiés à 1,44°, ne donne que des multiples de 240 ERPM à 1 kHz.
  const SPEED_WINDOW_S = 0.05;

  // Paramètres de la config lus pour comparer et situer la zone de mélange.
  const CONFIG_KEYS = [
    "foc_motor_flux_linkage", "foc_motor_r", "foc_motor_l", "foc_motor_ld_lq_diff",
    "foc_sl_erpm_start", "foc_sl_erpm", "foc_hall_interp_erpm", "foc_sensor_mode", "si_motor_poles",
  ];

  class SampledError extends Error {
    constructor(code) {
      super(code);
      this.name = "SampledError";
      this.code = code;
    }
  }

  const TAU = 2.0 * Math.PI;

  // Comme (a + π) % 2π − π en Python : le % de JavaScript garde le signe du dividende.
  function wrap(a) {
    const m = (a + Math.PI) % TAU;
    return (m < 0 ? m + TAU : m) - Math.PI;
  }

  // np.unwrap, période 2π.
  function unwrap(a) {
    const out = new Float64Array(a.length);
    if (a.length === 0) return out;
    out[0] = a[0];
    let correction = 0.0;
    for (let k = 1; k < a.length; k++) {
      const dd = a[k] - a[k - 1];
      let ddmod = (((dd + Math.PI) % TAU) + TAU) % TAU - Math.PI;
      if (ddmod === -Math.PI && dd > 0) ddmod = Math.PI;
      if (Math.abs(dd) >= Math.PI) correction += ddmod - dd;
      out[k] = a[k] + correction;
    }
    return out;
  }

  function mean(a, from = 0, to = a.length) {
    let sum = 0.0;
    for (let k = from; k < to; k++) sum += a[k];
    return sum / (to - from);
  }

  // Écart type de population, comme np.std.
  function std(a, from = 0, to = a.length) {
    const m = mean(a, from, to);
    let sum = 0.0;
    for (let k = from; k < to; k++) sum += (a[k] - m) ** 2;
    return Math.sqrt(sum / (to - from));
  }

  function median(a, from = 0, to = a.length) {
    const sorted = Array.prototype.slice.call(a, from, to).sort((x, y) => x - y);
    const half = sorted.length >> 1;
    return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2.0;
  }

  // Pente de la droite des moindres carrés, comme np.polyfit(x, y, 1)[0].
  function slope(x, y, from, to) {
    const mx = mean(x, from, to);
    const my = mean(y, from, to);
    let num = 0.0;
    let den = 0.0;
    for (let k = from; k < to; k++) {
      num += (x[k] - mx) * (y[k] - my);
      den += (x[k] - mx) ** 2;
    }
    return num / den;
  }

  function sign(x) {
    return x > 0 ? 1 : x < 0 ? -1 : 0;
  }

  function erpm(radPerSample, rateHz) {
    return (radPerSample * rateHz) / TAU * 60.0;
  }

  /** Bornes des morceaux de np.array_split(range(n), parts) : les premiers ont un élément de plus. */
  function splitBounds(n, parts) {
    const base = Math.floor(n / parts);
    const extra = n % parts;
    const bounds = [];
    let from = 0;
    for (let k = 0; k < parts; k++) {
      const to = from + base + (k < extra ? 1 : 0);
      bounds.push([from, to]);
      from = to;
    }
    return bounds;
  }

  /** Les plages [début, fin[ où `mask` est vrai. */
  function runs(mask) {
    const out = [];
    let start = -1;
    for (let k = 0; k <= mask.length; k++) {
      const on = k < mask.length && mask[k];
      if (on && start < 0) start = k;
      if (!on && start >= 0) {
        out.push([start, k]);
        start = -1;
      }
    }
    return out;
  }

  function longRuns(mask, length) {
    const out = new Uint8Array(mask.length);
    for (const [start, stop] of runs(mask)) if (stop - start >= length) out.fill(1, start, stop);
    return out;
  }

  /** Une capture `sampled_*.csv`, écrite par la page Sampled Data, par `sample` ou par VESC Tool. */
  function loadSampled(text, name) {
    const lines = text.split(/\r\n|\r|\n/);
    while (lines.length && lines[lines.length - 1] === "") lines.pop();
    if (!lines.length || lines[0].replace(/^﻿/, "") !== SAMPLED_HEADER) throw new SampledError("header");
    if (lines.length < 3) throw new SampledError("empty");
    let rows = lines.slice(1).map((line) => {
      const row = line.split(";").map(Number);
      if (row.length !== 11 || row.some((x) => !Number.isFinite(x))) throw new SampledError("row");
      return row;
    });
    let t = Float64Array.from(rows, (row) => row[0]);
    const steps = new Float64Array(t.length - 1);
    for (let k = 1; k < t.length; k++) steps[k - 1] = t[k] - t[k - 1];
    const period = median(steps);
    if (!(period > 0)) throw new SampledError("time");
    // Mode start en décimation 1, tampon complet : le firmware a écrasé le bloc 0 par l'échantillon qui
    // suit le dernier. Captures d'avant le correctif seulement, reconnues à leur nom.
    const wrapped = WRAPPED_START.test(name) && t.length > START_MAX_LEN;
    if (wrapped) {
      rows = rows.slice(1).concat([rows[0]]);
      const last = t[t.length - 1];
      t = Float64Array.from([...t.subarray(1), last + period]);
    }
    const missing = Math.round((t[t.length - 1] - t[0]) / period) + 1 - t.length;
    const column = (k) => Float64Array.from(rows, (row) => row[k]);
    return {
      name, t,
      i1: column(1), i2: column(2), i3: column(3),
      v1: column(4), v2: column(5), v3: column(6),
      iTot: column(7), vZero: column(8),
      phase: Float64Array.from(rows, (row) => (row[9] * Math.PI) / 180.0),
      rateHz: 1.0 / period, missing, startWrapped: wrapped,
    };
  }

  /** Paramètres utiles d'une config moteur MCConfiguration exportée par VESC Tool. */
  function readConfig(text) {
    if (!/<MCConfiguration\b/.test(text)) throw new SampledError("config");
    const conf = {};
    for (const key of CONFIG_KEYS) {
      const match = text.match(new RegExp(`<${key}>([^<]*)</${key}>`));
      if (match && Number.isFinite(Number(match[1]))) conf[key] = Number(match[1]);
    }
    return conf;
  }

  function bridgeOff(s) {
    return longRuns(Uint8Array.from(s.iTot, (x) => (x === 0.0 ? 1 : 0)), OFF_RUN);
  }

  function currentsAB(s) {
    return [s.i1, Float64Array.from(s.i1, (a, k) => (a + 2.0 * s.i2[k]) / Math.sqrt(3.0))];
  }

  /** Courants dans le repère de l'angle qu'utilisait le contrôleur. */
  function currentsDQ(s) {
    const [alpha, beta] = currentsAB(s);
    const n = s.t.length;
    const d = new Float64Array(n);
    const q = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      const c = Math.cos(s.phase[k]);
      const sn = Math.sin(s.phase[k]);
      d[k] = alpha[k] * c + beta[k] * sn;
      q[k] = beta[k] * c - alpha[k] * sn;
    }
    return [d, q];
  }

  function sensorNoise(s) {
    const off = bridgeOff(s);
    const index = [];
    off.forEach((x, k) => x && index.push(k));
    if (index.length < NOISE_MIN_SAMPLES) return null;
    const [alpha, beta] = currentsAB(s);
    const pick = (a) => Float64Array.from(index, (k) => a[k]);
    const i1 = pick(s.i1);
    const i2 = pick(s.i2);
    const m1 = mean(i1);
    const m2 = mean(i2);
    let cov = 0.0;
    for (let k = 0; k < i1.length; k++) cov += (i1[k] - m1) * (i2[k] - m2);
    const std1 = std(i1);
    const std2 = std(i2);
    let vector = 0.0;
    for (const k of index) vector += alpha[k] ** 2 + beta[k] ** 2;
    return {
      samples: index.length,
      stdA: [std1, std2],
      peakA: [Math.max(...i1.map(Math.abs)), Math.max(...i2.map(Math.abs))],
      correlation: cov / i1.length / (std1 * std2),
      vectorRmsA: Math.sqrt(vector / index.length),
    };
  }

  /** De la mise en route du pont à l'arrêt au premier changement de l'angle. */
  function takeOff(s) {
    const on = bridgeOff(s).indexOf(0);
    if (on < 0) return null;
    let moved = -1;
    for (let k = on; k < s.t.length; k++) {
      if (s.phase[k] !== s.phase[on]) {
        moved = k - on;
        break;
      }
    }
    if (moved < 0 || moved < OFF_RUN) return null;
    const first = on + moved;
    const [alpha, beta] = currentsAB(s);
    const amplitude = Float64Array.from(alpha, (a, k) => Math.hypot(a, beta[k]));
    const from = on + Math.floor((first - on) / 4);
    return {
      stillS: s.t[first] - s.t[on],
      currentA: median(amplitude, first - 5, first + 1),
      rampAPerS: slope(s.t, amplitude, from, first),
    };
  }

  function steps(s) {
    const out = new Float64Array(s.t.length - 1);
    for (let k = 0; k < out.length; k++) out[k] = wrap(s.phase[k + 1] - s.phase[k]);
    return out;
  }

  /** Pas de l'angle qui s'écartent du pas que le régime juste avant appelle. */
  function angleJumps(s, thresholdDeg = JUMP_THRESHOLD_DEG) {
    const step = steps(s);
    const [d, q] = currentsDQ(s);
    const after = Math.max(Math.trunc(AFTERMATH_S * s.rateHz), 1);
    const limit = (thresholdDeg * Math.PI) / 180.0;
    const jumps = [];
    for (let k = TREND; k < step.length; k++) {
      const jump = wrap(step[k] - median(step, k - TREND, k));
      if (Math.abs(jump) > limit) {
        const to = Math.min(k + 1 + after, s.t.length);
        let idPeak = 0.0;
        let low = Infinity;
        let high = -Infinity;
        for (let j = k + 1; j < to; j++) {
          const amplitude = Math.hypot(d[j], q[j]);
          idPeak = Math.max(idPeak, Math.abs(d[j]));
          low = Math.min(low, amplitude);
          high = Math.max(high, amplitude);
        }
        jumps.push({
          tS: s.t[k + 1], jumpDeg: (jump * 180.0) / Math.PI,
          erpm: erpm(median(step, Math.max(k - SPEED_TREND, 0), k), s.rateHz),
          idPeakA: idPeak, currentMinA: low, currentMaxA: high,
        });
      }
    }
    return jumps;
  }

  /** Flux par la f.c.é.m. de la plus longue roue libre, et écart de l'angle estimé sur ce tronçon. */
  function bemfFlux(s) {
    const stretches = runs(bridgeOff(s));
    if (!stretches.length) return null;
    // Le premier des plus longs, comme max() en Python.
    const [start, stop] = stretches.reduce((best, run) => (run[1] - run[0] > best[1] - best[0] ? run : best));
    const n = stop - start;
    const vAlpha = new Float64Array(n);
    const vBeta = new Float64Array(n);
    const raw = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      const j = start + k;
      vAlpha[k] = (2.0 * s.v1[j] - s.v2[j] - s.v3[j]) / 3.0;
      vBeta[k] = (s.v2[j] - s.v3[j]) / Math.sqrt(3.0);
      raw[k] = Math.atan2(vBeta[k], vAlpha[k]);
    }
    const angle = unwrap(raw);
    const turns = Math.abs(angle[n - 1] - angle[0]) / TAU;
    if (turns < FLUX_MIN_TURNS || n / turns < FLUX_MIN_SAMPLES_PER_TURN) return null;
    const amplitude = Float64Array.from(vAlpha, (a, k) => Math.hypot(a, vBeta[k]));
    const t = s.t.subarray(start, stop);
    const windows = splitBounds(n, FLUX_WINDOWS).map(([from, to]) => {
      const omega = slope(t, angle, from, to);
      return { tS: t[Math.floor((from + to - 1) / 2)], fluxWb: mean(amplitude, from, to) / Math.abs(omega), erpm: (omega / TAU) * 60.0 };
    });
    const flux = Float64Array.from(windows, (w) => w.fluxWb);
    // La f.c.é.m. devance le flux d'un quart de tour dans le sens de rotation.
    const lead = (sign(windows[0].erpm) * Math.PI) / 2.0;
    const errorDeg = Float64Array.from(angle, (a, k) => (wrap(s.phase[start + k] - a + lead) * 180.0) / Math.PI);
    return {
      fluxWb: mean(flux), spreadWb: std(flux),
      erpmFrom: windows[0].erpm, erpmTo: windows[windows.length - 1].erpm,
      angleErrorDeg: mean(errorDeg), angleSpreadDeg: std(errorDeg),
      start, stop, windows, errorDeg,
    };
  }

  /** Résistance apparente de chaque phase sur la rampe de courant avant le décollage : (dv/dt) / (di/dt). */
  function standstillOhm(s) {
    const on = bridgeOff(s).indexOf(0);
    if (on < 0) return null;
    let moved = -1;
    for (let k = on; k < s.t.length; k++) {
      if (s.phase[k] !== s.phase[on]) {
        moved = k - on;
        break;
      }
    }
    if (moved < 0 || moved < 10 * OFF_RUN) return null;
    const from = on + Math.floor(moved / 5);
    const to = on + moved - 2;
    const ramps = [[s.i1, s.v1], [s.i2, s.v2], [s.i3, s.v3]].map(([i, v]) => [slope(s.t, i, from, to), slope(s.t, v, from, to)]);
    if (Math.min(...ramps.map(([di]) => Math.abs(di))) < OHM_MIN_RAMP) return null;
    return ramps.map(([di, dv]) => dv / di);
  }

  /** Résistance par les seules amplitudes, pont actif et en rotation : |v|² = (w·flux + R·i)² + (w·L·i)². */
  function resistanceAtSpeed(s, fluxWb, inductanceH, noiseRmsA) {
    const off = bridgeOff(s);
    const n = s.t.length;
    const [alpha, beta] = currentsAB(s);
    const v = new Float64Array(n);
    const iSq = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      v[k] = Math.hypot((2.0 * s.v1[k] - s.v2[k] - s.v3[k]) / 3.0, (s.v2[k] - s.v3[k]) / Math.sqrt(3.0));
      iSq[k] = alpha[k] ** 2 + beta[k] ** 2;
    }
    const angle = unwrap(s.phase);
    const size = Math.max(Math.trunc(R_WINDOW_S * s.rateHz), 2);
    const jumps = angleJumps(s).map((jump) => jump.tS);
    const found = [];
    const speeds = [];
    for (let start = 0; start + size <= n; start += size) {
      const stop = start + size;
      if (jumps.some((tj) => tj >= s.t[start] - AFTERMATH_S && tj <= s.t[stop - 1])) continue;
      const omega = Math.abs(slope(s.t, angle, start, stop));
      const currentSq = mean(iSq, start, stop) - noiseRmsA ** 2;
      if (off.subarray(start, stop).some((x) => x) || erpm(omega, 1.0) < R_MIN_ERPM || currentSq < R_MIN_CURRENT_A ** 2) continue;
      const current = Math.sqrt(currentSq);
      const along = mean(v, start, stop) ** 2 - (omega * inductanceH * current) ** 2;
      if (along > 0.0) {
        found.push((Math.sqrt(along) - omega * fluxWb) / current);
        speeds.push(erpm(omega, 1.0));
      }
    }
    if (found.length < R_MIN_WINDOWS) return null;
    return { rOhm: mean(found), spreadOhm: std(found), windows: found.length, erpmFrom: speeds[0], erpmTo: speeds[speeds.length - 1] };
  }

  /** Régime signé à chaque échantillon : angle déroulé sur une fenêtre centrée, coupée aux bords. */
  function speedSeries(s, windowS = SPEED_WINDOW_S) {
    const angle = unwrap(s.phase);
    const n = angle.length;
    const half = Math.max(Math.round((windowS * s.rateHz) / 2), 1);
    const out = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      const a = Math.max(k - half, 0);
      const b = Math.min(k + half, n - 1);
      out[k] = b > a ? ((angle[b] - angle[a]) / (s.t[b] - s.t[a]) / TAU) * 60.0 : 0.0;
    }
    return out;
  }

  /** Écart de chaque pas de l'angle à la médiane des 8 précédents, en degrés ; NaN faute d'historique. */
  function stepDeviation(s) {
    const step = steps(s);
    const out = new Float64Array(s.t.length).fill(NaN);
    for (let k = TREND; k < step.length; k++) out[k + 1] = (wrap(step[k] - median(step, k - TREND, k)) * 180.0) / Math.PI;
    return out;
  }

  /**
   * Zone de mélange Hall → observateur lue dans le code (foc_correct_hall, motor/foc_math.c 6.05) : le
   * poids de l'angle Hall passe de 1 à 0, linéairement, entre foc_sl_erpm_start et foc_sl_erpm, sur le
   * régime de la PLL. Le firmware plafonne foc_sl_erpm_start à 90 % de foc_sl_erpm quand une config lui est
   * écrite (commands_apply_mcconf_hw_limits, sur COMM_SET_MCCONF, comm/commands.c).
   * Seulement en mode capteurs Hall (foc_sensor_mode 2).
   */
  function blendZone(conf) {
    if (!conf || conf.foc_sensor_mode !== 2 || !(conf.foc_sl_erpm > 0) || !(conf.foc_sl_erpm_start >= 0)) return null;
    const start = Math.min(conf.foc_sl_erpm_start, 0.9 * conf.foc_sl_erpm);
    return { fromErpm: start, toErpm: conf.foc_sl_erpm, interpErpm: conf.foc_hall_interp_erpm ?? null };
  }

  function observerWeight(erpmAbs, zone) {
    return Math.min(Math.max((erpmAbs - zone.fromErpm) / (zone.toErpm - zone.fromErpm), 0.0), 1.0);
  }

  /**
   * Passage de la capture dans la zone de mélange, à partir du régime des courbes (pas de la PLL du
   * firmware, qui n'est pas dans la capture) : temps passé, plus grand écart de pas, courant médian pont actif (le min et le
   * max d'échantillons isolés ne disent que le bruit des capteurs).
   * Propre à la page : sampled.py n'a pas d'équivalent.
   */
  function blendCrossing(s, zone) {
    if (!zone) return null;
    const speed = speedSeries(s);
    const deviation = stepDeviation(s);
    const off = bridgeOff(s);
    const [d, q] = currentsDQ(s);
    let samples = 0;
    let first = -1;
    let last = -1;
    let worst = 0.0;
    const currents = [];
    for (let k = 0; k < speed.length; k++) {
      const e = Math.abs(speed[k]);
      if (e < zone.fromErpm || e > zone.toErpm) continue;
      samples += 1;
      if (first < 0) first = k;
      last = k;
      if (!Number.isNaN(deviation[k])) worst = Math.max(worst, Math.abs(deviation[k]));
      if (!off[k]) currents.push(Math.hypot(d[k], q[k]));
    }
    if (!samples) return null;
    return {
      samples, durationS: samples / s.rateHz, firstS: s.t[first], lastS: s.t[last], maxDeviationDeg: worst,
      currentMedianA: currents.length ? median(currents) : null,
    };
  }

  /** Tout ce qu'une capture montre ; `conf` ajoute la comparaison avec la config et la résistance. */
  function analyse(s, conf = null) {
    const off = bridgeOff(s);
    const angle = unwrap(s.phase);
    const turns = (angle[angle.length - 1] - s.phase[0]) / TAU;
    const noise = sensorNoise(s);
    const flux = bemfFlux(s);
    let resistance = null;
    if (conf && flux && noise && conf.foc_motor_l !== undefined && conf.foc_motor_ld_lq_diff !== undefined) {
      const lq = conf.foc_motor_l + conf.foc_motor_ld_lq_diff / 2.0;
      resistance = resistanceAtSpeed(s, flux.fluxWb, lq, noise.vectorRmsA);
    }
    let offCount = 0;
    off.forEach((x) => (offCount += x));
    return {
      samples: s.t.length, rateHz: s.rateHz, spanS: s.t[s.t.length - 1] - s.t[0], missing: s.missing,
      startWrapped: s.startWrapped,
      drivenFraction: 1.0 - offCount / off.length,
      turns: Math.abs(turns), direction: sign(turns),
      noise, takeOff: takeOff(s), ohm: standstillOhm(s), jumps: angleJumps(s), flux, resistance,
      zone: blendZone(conf), crossing: blendCrossing(s, blendZone(conf)),
    };
  }

  return {
    SAMPLED_HEADER, START_MAX_LEN, JUMP_THRESHOLD_DEG, AFTERMATH_S, SPEED_WINDOW_S, SampledError,
    wrap, unwrap, median, std, slope, splitBounds,
    loadSampled, readConfig, bridgeOff, currentsAB, currentsDQ, sensorNoise, takeOff, angleJumps, bemfFlux,
    standstillOhm, resistanceAtSpeed, speedSeries, stepDeviation, blendZone, observerWeight, blendCrossing, analyse,
  };
});
