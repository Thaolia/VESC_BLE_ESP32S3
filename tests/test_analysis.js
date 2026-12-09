/* analysis.js sur des captures fabriquées dont on connaît la réponse. La comparaison avec sampled.py sur
 * les vraies captures se fait dans le projet d'analyse (tests/test_web_analysis.py) : elles ne sont pas
 * publiées ici. Lancer par tests/run.sh. */
"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");

const A = require(path.join(__dirname, "..", "src", "web", "analysis.js"));

const RATE = 1000;
const N = 1600;

/** Une capture au format de la page Sampled Data, à partir de colonnes calculées par `row(k, t)`. */
function capture(row, n = N, rate = RATE) {
  const lines = [A.SAMPLED_HEADER];
  for (let k = 0; k < n; k++) {
    const t = k / rate;
    const r = row(k, t);
    lines.push([t, r.i1, r.i2, -(r.i1 + r.i2), r.v1, r.v2, r.v3, r.iTot, 30, ((r.phaseDeg % 360) + 360) % 360, 0].join(";"));
  }
  return lines.join("\n") + "\n";
}

/** Tensions de phase d'un vecteur (vα, vβ), sans composante commune. */
function phases(va, vb) {
  return { v1: va, v2: -va / 2 + (Math.sqrt(3) / 2) * vb, v3: -va / 2 - (Math.sqrt(3) / 2) * vb };
}

/** Roue libre, pont coupé : f.c.é.m. d'un flux connu, angle estimé décalé d'un écart connu. */
function coasting(erpm, fluxWb, offsetDeg) {
  const omega = (erpm / 60) * 2 * Math.PI;
  return capture((k, t) => {
    const theta = omega * t;
    const amplitude = Math.abs(omega) * fluxWb;
    const flux = theta - Math.sign(omega) * Math.PI / 2;
    return { i1: 0, i2: 0, iTot: 0, ...phases(amplitude * Math.cos(theta), amplitude * Math.sin(theta)), phaseDeg: (flux * 180) / Math.PI + offsetDeg };
  });
}

/** Pont actif à régime constant, courant sur l'axe q, angle qui saute de `jumpDeg` à l'échantillon `at`. */
function driven(stepDeg, jumpDeg, at) {
  return capture((k) => {
    const deg = stepDeg * k + (k >= at ? jumpDeg : 0);
    const rad = (deg * Math.PI) / 180;
    // iq = 20 A : α = -iq·sin θ, β = iq·cos θ ; I2 tiré de β = (I1 + 2·I2)/√3.
    const alpha = -20 * Math.sin(rad);
    const beta = 20 * Math.cos(rad);
    return { i1: alpha, i2: (Math.sqrt(3) * beta - alpha) / 2, iTot: 20, v1: 0, v2: 0, v3: 0, phaseDeg: deg };
  });
}

test("angles wrap like Python's modulo, negative ones included", () => {
  for (const [a, expected] of [[-350, 10], [350, -10], [-190, 170], [190, -170], [-720 - 30, -30], [180, -180]]) {
    assert.ok(Math.abs((A.wrap((a * Math.PI) / 180) * 180) / Math.PI - expected) < 1e-9, `${a}`);
  }
  const unwrapped = A.unwrap([0, 3, -3, 0.5, -2.9]);
  assert.ok(Math.abs(unwrapped[2] - (2 * Math.PI - 3)) < 1e-12 && Math.abs(unwrapped[4] - (-2.9 + 2 * Math.PI)) < 1e-12);
});

test("windows are split like np.array_split, the first ones one longer", () => {
  assert.deepEqual(A.splitBounds(23, 10).map(([a, b]) => b - a), [3, 3, 3, 2, 2, 2, 2, 2, 2, 2]);
  assert.deepEqual(A.splitBounds(20, 10).map(([a, b]) => b - a), Array(10).fill(2));
  assert.equal(A.median([4, 1, 3, 2]), 2.5);
  assert.equal(A.std([1, 3]), 1);
});

for (const erpm of [3000, -3000]) {
  test(`coasting at ${erpm} ERPM gives back the flux and the angle offset`, () => {
    const s = A.loadSampled(coasting(erpm, 0.028, 5), "sampled_test.csv");
    const r = A.analyse(s);
    assert.equal(r.drivenFraction, 0);
    assert.equal(r.direction, Math.sign(erpm));
    assert.ok(Math.abs(r.flux.fluxWb - 0.028) < 1e-6, r.flux.fluxWb);
    assert.ok(Math.abs(r.flux.erpmFrom - erpm) < 1e-3 && Math.abs(r.flux.erpmTo - erpm) < 1e-3);
    assert.ok(Math.abs(r.flux.angleErrorDeg - 5) < 1e-6 && r.flux.angleSpreadDeg < 1e-6, r.flux.angleErrorDeg);
    assert.equal(r.flux.errorDeg.length, N);
    // Pont coupé, le bruit est nul ici ; aucun décollage, aucun saut.
    assert.equal(r.noise.vectorRmsA, 0);
    assert.equal(r.takeOff, null);
    assert.deepEqual(r.jumps, []);
  });
}

test("too short a coast gives no flux", () => {
  // 3,2 tours seulement à 120 ERPM sur 1,6 s : moins des 20 tours qu'il faut.
  assert.equal(A.analyse(A.loadSampled(coasting(120, 0.028, 0), "sampled_test.csv")).flux, null);
});

for (const jump of [90, -90]) {
  test(`an angle jump of ${jump}° is found where it happens, at the speed before it`, () => {
    const s = A.loadSampled(driven(-5, jump, 800), "sampled_test.csv");
    const [found, ...more] = A.angleJumps(s);
    assert.deepEqual(more, []);
    assert.equal(found.tS, s.t[800]);
    assert.ok(Math.abs(found.jumpDeg - jump) < 1e-6, found.jumpDeg);
    // 5° par échantillon à 1 kHz : 5000°/s, soit 833 ERPM, en arrière.
    assert.ok(Math.abs(found.erpm + 5000 / 6) < 1e-6, found.erpm);
    // Le courant reste sur l'axe q du repère du contrôleur, même après le saut : la capture le recalcule.
    assert.ok(found.idPeakA < 1e-9 && Math.abs(found.currentMinA - 20) < 1e-9);
    const deviation = A.stepDeviation(s);
    assert.ok(Number.isNaN(deviation[0]) && Math.abs(deviation[800] - jump) < 1e-6 && Math.abs(deviation[900]) < 1e-9);
    const speed = A.speedSeries(s);
    assert.ok(Math.abs(speed[200] + 5000 / 6) < 1e-6);
  });
}

test("a capture is refused for what is wrong with it", () => {
  const code = (fn) => {
    try {
      fn();
    } catch (error) {
      assert.ok(error instanceof A.SampledError);
      return error.code;
    }
    return "accepted";
  };
  const good = driven(-5, 0, 0);
  assert.equal(code(() => A.loadSampled("ms_today,input_voltage\n1,2\n", "x.csv")), "header");
  assert.equal(code(() => A.loadSampled(A.SAMPLED_HEADER + "\n0;1;2;3;4;5;6;7;8;9;0\n", "x.csv")), "empty");
  assert.equal(code(() => A.loadSampled(good.replace(/\n0\.002;[^\n]*/, "\n0.002;1;2"), "x.csv")), "row");
  assert.equal(code(() => A.loadSampled(A.SAMPLED_HEADER + "\n0;1;2;3;4;5;6;7;8;9;0\n0;1;2;3;4;5;6;7;8;9;0\n", "x.csv")), "time");
  // Fin de ligne Windows et marque d'ordre d'octets d'un tableur : acceptées.
  const s = A.loadSampled("﻿" + good.replace(/\n/g, "\r\n"), "x.csv");
  assert.equal(s.t.length, N);
  assert.equal(s.missing, 0);
});

test("a missing stretch of samples is counted", () => {
  const text = driven(-5, 0, 0).split("\n").filter((_, k) => k < 101 || k > 200).join("\n");
  assert.equal(A.loadSampled(text, "x.csv").missing, 100);
});

test("an old full start capture at decimation 1 gets its overwritten block put back", () => {
  const text = driven(-1, 0, 0);
  const lines = text.trim().split("\n");
  // Le firmware écrivait le 1601ᵉ échantillon à la place du premier.
  const rotated = [lines[0], lines[N], ...lines.slice(1, N)].join("\n");
  const s = A.loadSampled(rotated, "sampled_2026-12-08_16-47-14_start_dec1.csv");
  assert.ok(s.startWrapped);
  assert.ok(Math.abs(s.phase[N - 1] - s.phase[N - 2] + Math.PI / 180) < 1e-9);
  assert.equal(A.loadSampled(text.split("\n").slice(0, N).join("\n"), "sampled_x_start_dec1.csv").startWrapped, false);
});

test("the configuration is read from VESC Tool's XML, and nothing else is taken for one", () => {
  const xml = "<?xml version=\"1.0\"?>\n<MCConfiguration>\n<foc_sensor_mode>2</foc_sensor_mode>\n<foc_sl_erpm>1300</foc_sl_erpm>\n"
    + "<foc_sl_erpm_start>1250</foc_sl_erpm_start>\n<foc_hall_interp_erpm>700</foc_hall_interp_erpm>\n"
    + "<foc_motor_flux_linkage>0.02792</foc_motor_flux_linkage>\n</MCConfiguration>\n";
  const conf = A.readConfig(xml);
  assert.deepEqual(conf, { foc_motor_flux_linkage: 0.02792, foc_sl_erpm_start: 1250, foc_sl_erpm: 1300, foc_hall_interp_erpm: 700, foc_sensor_mode: 2 });
  // Le firmware plafonne le début du mélange à 90 % de foc_sl_erpm à l'écriture d'une config.
  const zone = A.blendZone(conf);
  assert.deepEqual(zone, { fromErpm: 1170, toErpm: 1300, interpErpm: 700 });
  assert.equal(A.observerWeight(1100, zone), 0);
  assert.equal(A.observerWeight(1235, zone), 0.5);
  assert.equal(A.observerWeight(5000, zone), 1);
  assert.equal(A.blendZone({ ...conf, foc_sensor_mode: 0 }), null);
  assert.throws(() => A.readConfig("<APPConfiguration></APPConfiguration>"), (e) => e.code === "config");
});

test("the crossing of the blend zone reports the time spent there and the largest step off the trend", () => {
  // 5° par échantillon à 1 kHz : 833 ERPM, dans une zone de 700 à 1300 ERPM, avec un saut de 40°.
  const s = A.loadSampled(driven(-5, 40, 800), "sampled_test.csv");
  const zone = { fromErpm: 700, toErpm: 1300, interpErpm: 700 };
  const crossing = A.blendCrossing(s, zone);
  // La fenêtre de 50 ms autour du saut voit le régime monter : ces échantillons-là restent dans la zone.
  assert.ok(crossing.samples > 1500, crossing.samples);
  assert.ok(Math.abs(crossing.maxDeviationDeg - 40) < 1e-6);
  assert.ok(Math.abs(crossing.currentMedianA - 20) < 1e-9);
  assert.equal(A.blendCrossing(s, { fromErpm: 2000, toErpm: 3000 }), null);
  assert.equal(A.blendCrossing(s, null), null);
});
