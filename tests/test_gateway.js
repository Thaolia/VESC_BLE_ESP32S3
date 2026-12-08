/* Tests de src/web/gateway.js contre la passerelle simulée (tests/host/sim.c). Lancer par tests/run.sh. */
"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { test, beforeEach, afterEach } = require("node:test");

const Gateway = require("../src/web/gateway.js");
const { Sim, fakeBluetooth, fakeValueByte } = require("./sim_gateway.js");

const SIM = path.join(__dirname, "..", "build_host", "sim");
// Trois champs : temp_mos (h /10), v_in (h /10), temp_mos_1..3 (h /10) — 10 octets, 14 par enregistrement.
const MASK = Gateway.maskOf(["temp_mos", "v_in", "temp_mos_1"]);
const BIT = { temp_mos: 0, v_in: 8, temp_mos_1: 18 };

let sim;
beforeEach(() => {
  sim = new Sim(SIM);
});
afterEach(() => sim.close());

async function connected(options) {
  const fake = fakeBluetooth(sim, options);
  const link = new Gateway.LoggerLink(fake.bluetooth);
  await link.choose(["VescBLE"]);
  await link.connect();
  return { link, fake };
}

/** Valeur int16 big-endian que le VESC factice donne au champ commençant à l'octet `pos` du bit `bit`. */
function fakeInt16(index, bit, pos = 0) {
  const raw = (fakeValueByte(index, bit, pos) << 8) | fakeValueByte(index, bit, pos + 1);
  return raw >= 0x8000 ? raw - 0x10000 : raw;
}

function checkRecords(trace, firstIndex = 0) {
  const rows = Gateway.records(trace);
  rows.forEach((row, i) => {
    const index = firstIndex + i;
    assert.equal(row.seq, trace.first + i);
    assert.equal(row.values.temp_mos, fakeInt16(index, BIT.temp_mos) / 10);
    assert.equal(row.values.v_in, fakeInt16(index, BIT.v_in) / 10);
    assert.equal(row.values.temp_mos_3, fakeInt16(index, BIT.temp_mos_1, 4) / 10);
  });
  return rows;
}

test("masks and sizes match the firmware", () => {
  assert.equal(Gateway.MASK_ALL, 0x3fffff);
  assert.equal(Gateway.valuesSize(Gateway.MASK_ALL), 73);
  // Bits 0-9, 11, 15, 19, 20 : le masque « lean » de l'analyse (capture.py du projet d'optimisation).
  assert.equal(Gateway.MASK_LEAN, 0x3ff | (1 << 11) | (1 << 15) | (1 << 19) | (1 << 20));
  assert.equal(Gateway.recordSize(Gateway.MASK_LEAN), 49);
  assert.equal(Gateway.recordSize(MASK), 14);
  assert.equal(Gateway.capacityFor(6 * 1024 * 1024, Gateway.MASK_ALL), 81707);
  assert.throws(() => Gateway.maskOf(["speed"]), RangeError);
});

test("a gateway without the logger service is told apart from a failed connection", async () => {
  const fake = fakeBluetooth(sim, { noService: true });
  const link = new Gateway.LoggerLink(fake.bluetooth);
  await link.choose([]);
  await assert.rejects(link.connect(), (error) => error instanceof Gateway.LinkLost && error.code === "no-service");
  assert.equal(link.connected, false);
  await assert.rejects(new Gateway.LoggerLink(fake.bluetooth).connect(), (error) => error.code === "no-device");
});

test("start, status, stop and clear", async () => {
  await sim.init(14 * 1000);
  const { link } = await connected();
  let status = await link.status();
  assert.equal(status.protocol, Gateway.PROTO_VERSION);
  assert.equal(status.state, Gateway.State.IDLE);
  assert.equal(status.hasBuffer, true);
  assert.equal(status.bufferSize, 14000);
  assert.equal(status.version, "sim-1.0");

  await link.start({ mask: MASK, rateHz: 50, ring: true });
  await sim.run(120);
  status = await link.status();
  assert.deepEqual(
    [status.state, status.ring, status.rateHz, status.mask, status.recordSize, status.capacity, status.count],
    [Gateway.State.RUNNING, true, 50, MASK, 14, 1000, 120],
  );
  assert.equal(status.missed, 0);

  await link.stop();
  await sim.run(50);
  status = await link.status();
  assert.deepEqual([status.state, status.count], [Gateway.State.IDLE, 120]);

  await link.clear();
  status = await link.status();
  assert.deepEqual([status.state, status.count, status.nextSeq], [Gateway.State.IDLE, 0, 0]);
});

test("a refused command says why", async () => {
  await sim.init(14 * 1000);
  const { link } = await connected();
  await assert.rejects(link.start({ mask: MASK, rateHz: 0, ring: false }), (e) => e instanceof Gateway.Refused && e.code === "params");
  await assert.rejects(link.start({ mask: MASK, rateHz: 101, ring: false }), (e) => e.code === "params");
  await assert.rejects(link.read(0, 10), (e) => e.code === "params");
  assert.equal(link.connected, true);

  await sim.init(0);
  await assert.rejects(link.start({ mask: MASK, rateHz: 50, ring: false }), (e) => e.code === "no-buffer");
  assert.equal((await link.status()).hasBuffer, false);
});

test("the logger stops by itself when full", async () => {
  await sim.init(14 * 100);
  const { link } = await connected();
  await link.start({ mask: MASK, rateHz: 100, ring: false });
  await sim.run(250);
  const status = await link.status();
  assert.deepEqual([status.state, status.count, status.nextSeq], [Gateway.State.FULL, 100, 100]);
});

test("download brings every record back, dated and decoded", async () => {
  await sim.init(14 * 5000);
  const { link } = await connected();
  await link.start({ mask: MASK, rateHz: 50, ring: false });
  await sim.run(1234);
  await link.stop();

  const steps = [];
  const reports = [];
  const before = Date.now();
  const trace = await Gateway.download(link, { report: (...r) => reports.push(r), progress: (n, of) => steps.push([n, of]) });
  assert.equal(trace.count, 1234);
  assert.equal(trace.received, 1234);
  assert.equal(Gateway.missing(trace), 0);
  assert.deepEqual(reports, []);
  assert.deepEqual(steps.at(-1), [1234, 1234]);
  assert.ok(steps.length > 10);

  const rows = checkRecords(trace);
  assert.equal(rows.length, 1234);
  // 50 Hz : 20 ms entre deux enregistrements ; le dernier date de l'instant où l'état a été lu.
  for (let i = 1; i < rows.length; i++) assert.ok(Math.abs(rows[i].time - rows[i - 1].time - 20) < 1e-6);
  assert.ok(rows.at(-1).time >= before && rows.at(-1).time <= trace.status.readAt);

  const summary = Gateway.summary(trace);
  assert.equal(summary.rows, 1234);
  assert.ok(Math.abs(summary.rateHz - 50) < 1e-6);
  assert.equal(summary.gaps, 0);
  assert.ok(Math.abs(summary.seconds - 1233 * 0.02) < 1e-6);
});

test("download while the logger runs stops at what was there", async () => {
  await sim.init(14 * 5000);
  const { link, fake } = await connected();
  await link.start({ mask: MASK, rateHz: 100, ring: false });
  await sim.run(300);
  fake.faults.beforeRead = () => sim.run(200);
  const trace = await Gateway.download(link);
  assert.deepEqual([trace.count, trace.received], [300, 300]);
  checkRecords(trace);
  assert.equal((await link.status()).count, 500);
});

test("lost notifications are asked for again", async () => {
  await sim.init(14 * 5000);
  // 17 enregistrements par notification, donc 117 pleines, une de 11 et la fin d'envoi. Il s'en perd
  // une sur cinq : 23 pleines et celle de 11 au premier passage, puis des fins d'envoi aux suivants.
  const { link } = await connected({ dropChunk: (n) => n % 5 === 2 });
  await link.start({ mask: MASK, rateHz: 100, ring: false });
  await sim.run(2000);
  await link.stop();
  const reports = [];
  const trace = await Gateway.download(link, { report: (...r) => reports.push(r), quietMs: 100 });
  assert.equal(trace.received, 2000);
  assert.equal(Gateway.missing(trace), 0);
  checkRecords(trace);
  assert.ok(reports.length >= 1 && reports.every(([code, n]) => code === "missing" && n > 0));
  assert.equal(reports[0][1], 23 * 17 + 11);
});

test("a dropped link resumes the download", async () => {
  await sim.init(14 * 5000);
  const { link } = await connected({ cutAtChunk: 30 });
  let lost = 0;
  link.onLost = () => lost++;
  await link.start({ mask: MASK, rateHz: 100, ring: false });
  await sim.run(1500);
  await link.stop();
  const reports = [];
  const trace = await Gateway.download(link, { report: (...r) => reports.push(r) });
  assert.equal(trace.received, 1500);
  checkRecords(trace);
  assert.deepEqual(reports.map(([code]) => code), ["link-lost", "link-back", "missing"]);
  assert.equal(reports[2][1], 1500 - 30 * 17);
  assert.equal(lost, 1);
  assert.equal(link.connected, true);
});

test("what the ring overwrote before it was read is counted apart", async () => {
  await sim.init(14 * 400);
  const { link, fake } = await connected();
  await link.start({ mask: MASK, rateHz: 100, ring: true });
  await sim.run(1000);
  // Le loggeur tourne encore : 150 enregistrements de plus avant le premier READ.
  let ran = false;
  fake.faults.beforeRead = async () => {
    if (!ran) await sim.run(150);
    ran = true;
  };
  const trace = await Gateway.download(link);
  assert.deepEqual([trace.first, trace.count], [600, 400]);
  assert.equal(trace.overwritten, 150);
  assert.equal(trace.received, 250);
  assert.equal(Gateway.missing(trace), 0);
  const rows = Gateway.records(trace);
  assert.equal(rows[0].seq, 750);
  assert.equal(rows[0].values.v_in, fakeInt16(750, BIT.v_in) / 10);
});

test("records that never come are reported missing, not invented", async () => {
  await sim.init(14 * 5000);
  // 100 enregistrements : six notifications (0 à 5) et la fin d'envoi (6). Celle des enregistrements
  // 34 à 50 se perd, puis encore à chacune des trois redemandes (notifications 7, 9 et 11).
  const { link } = await connected({ dropChunk: (n) => [2, 7, 9, 11].includes(n) });
  await link.start({ mask: MASK, rateHz: 100, ring: false });
  await sim.run(100);
  await link.stop();
  const reports = [];
  const trace = await Gateway.download(link, { report: (...r) => reports.push(r) });
  assert.deepEqual(reports, [["missing", 17], ["missing", 17], ["missing", 17]]);
  assert.equal(Gateway.missing(trace), 17);
  assert.equal(trace.received, 83);
  const rows = Gateway.records(trace);
  assert.equal(rows.length, 83);
  assert.deepEqual([rows[33].seq, rows[34].seq], [33, 51]);
  assert.equal(Gateway.summary(trace).gaps, 1);
  assert.equal(Gateway.rtCsv(trace).split("\n").length, 83 + 2);
});

test("a record larger than a notification is refused", async () => {
  await sim.init(14 * 100);
  const { link } = await connected({ mtu: 20 });
  await link.start({ mask: MASK, rateHz: 100, ring: false });
  await sim.run(10);
  await assert.rejects(Gateway.download(link), (e) => e instanceof Gateway.Refused && e.code === "mtu");
});

test("cancelling stops the gateway sending", async () => {
  await sim.init(14 * 5000);
  const { link } = await connected();
  await link.start({ mask: MASK, rateHz: 100, ring: false });
  await sim.run(3000);
  await link.stop();
  const abort = new AbortController();
  const download = Gateway.download(link, { signal: abort.signal, progress: (n) => n > 500 && abort.abort() });
  await assert.rejects(download, Gateway.Cancelled);
  assert.equal((await link.status()).sending, false);
});

test("an empty logger gives an empty trace", async () => {
  await sim.init(14 * 100);
  const { link } = await connected();
  const trace = await Gateway.download(link);
  assert.deepEqual([trace.count, trace.received, Gateway.missing(trace)], [0, 0, 0]);
  assert.equal(Gateway.rtCsv(trace).split("\n").length, 2);
  assert.equal(Gateway.summary(trace).rows, 0);
});

test("the trace is written as a VESC Tool realtime log", async () => {
  await sim.init(49 * 500);
  const { link } = await connected();
  await link.start({ mask: Gateway.MASK_LEAN, rateHz: 20, ring: false });
  // Une réponse du VESC sur dix manque : la trace a des trous, pas de lignes inventées.
  await sim.run(200, 10);
  await link.stop();
  const status = await link.status();
  assert.ok(status.missed > 0);
  const trace = await Gateway.download(link);
  const summary = Gateway.summary(trace);
  assert.equal(summary.rows, trace.count);
  assert.ok(summary.gaps > 0);

  const lines = Gateway.rtCsv(trace).split("\n");
  assert.equal(
    lines[0],
    "ms_today;input_voltage;temp_mos_max;temp_mos_1;temp_mos_2;temp_mos_3;temp_motor;current_motor;current_in;" +
      "d_axis_current;q_axis_current;erpm;duty_cycle;amp_hours_used;amp_hours_charged;watt_hours_used;" +
      "watt_hours_charged;tachometer;tachometer_abs;encoder_position;fault_code;vesc_id;d_axis_voltage;" +
      "q_axis_voltage;ms_today_setup;amp_hours_setup;amp_hours_charged_setup;watt_hours_setup;" +
      "watt_hours_charged_setup;battery_level;battery_wh_tot;current_in_setup;current_motor_setup;" +
      "speed_meters_per_sec;tacho_meters;tacho_abs_meters;num_vescs;ms_today_imu;roll;pitch;yaw;accX;accY;accZ;" +
      "gyroX;gyroY;gyroZ;gnss_posTime;gnss_lat;gnss_lon;gnss_alt;gnss_gVel;gnss_vVel;gnss_hAcc;gnss_vAcc;",
  );
  assert.equal(lines.length, trace.count + 2);
  assert.equal(lines.at(-1), "");
  const columns = lines[0].split(";");
  const rows = Gateway.records(trace);
  let previous = -1;
  lines.slice(1, -1).forEach((line, i) => {
    const cells = line.split(";");
    assert.equal(cells.length, columns.length);
    assert.equal(cells.at(-1), "");
    const cell = (name) => Number(cells[columns.indexOf(name)]);
    assert.ok(Number.isInteger(cell("ms_today")) && cell("ms_today") > previous);
    previous = cell("ms_today");
    assert.equal(cell("input_voltage"), rows[i].values.v_in);
    assert.equal(cell("q_axis_current"), rows[i].values.iq);
    assert.equal(cell("erpm"), rows[i].values.rpm);
    assert.equal(cell("fault_code"), rows[i].values.fault_code);
    assert.equal(cell("q_axis_voltage"), rows[i].values.vq);
    // Hors masque ou jamais lu.
    assert.equal(cell("tachometer"), 0);
    assert.equal(cell("ms_today_setup"), -1);
    assert.equal(cell("gnss_posTime"), -1);
  });
  // L'heure du premier enregistrement, en millisecondes depuis minuit UTC.
  const first = new Date(rows[0].time);
  const ms = ((first.getUTCHours() * 60 + first.getUTCMinutes()) * 60 + first.getUTCSeconds()) * 1000 + first.getUTCMilliseconds();
  assert.ok(Math.abs(Number(lines[1].split(";")[0]) - ms) <= 1);

  assert.equal(Gateway.logFileName(new Date(2026, 11, 8, 9, 5, 7), 20), "vesc_log_2026-12-08_09-05-07_20hz.csv");
});
