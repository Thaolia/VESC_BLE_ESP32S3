/* Tests de src/web/esp_flash.js contre le faux chargeur ROM (tests/fake_rom.js). Lancer par tests/run.sh. */
"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const EspFlash = require("../src/web/esp_flash.js");
const { FakeRom, FakeSerialPort, FLASH_SIZE } = require("./fake_rom.js");

const MERGED = new Uint8Array(fs.readFileSync(path.join(__dirname, "..", "firmware", "VescBLEBridge_esp32s3_merged.bin")));

/** Image d'application ESP32-S3 minimale : en-tête, description de l'application, puis du remplissage. */
function appImage(size, { chipId = 9, project = "VescBLEBridge", version = "v-test", flashNibble = 3 } = {}) {
  const image = Buffer.alloc(size);
  for (let i = 0; i < size; i++) image[i] = (i * 31 + (i >> 8)) & 0xff;
  image[0] = 0xe9;
  image[3] = (flashNibble << 4) | 0x0f;
  image.writeUInt16LE(chipId, 12);
  image.fill(0, 32, 32 + 256);
  image.writeUInt32LE(0xabcd5432, 32);
  image.write(version, 32 + 16, "ascii");
  image.write(project, 32 + 48, "ascii");
  image.write("18:07:12", 32 + 80, "ascii");
  image.write("Dec  8 2026", 32 + 96, "ascii");
  image.write("v5.5.2", 32 + 112, "ascii");
  return new Uint8Array(image);
}

function code(expected) {
  return (error) => error instanceof EspFlash.FlashError && error.code === expected;
}

test("md5 agrees with a reference implementation", () => {
  assert.equal(EspFlash.md5(new Uint8Array(0)), "d41d8cd98f00b204e9800998ecf8427e");
  assert.equal(EspFlash.md5(Buffer.from("abc")), "900150983cd24fb0d6963f7d28e17f72");
  // Autour des frontières de bloc : 55, 56, 63, 64, 119, 120…
  for (let length = 0; length < 200; length++) {
    const bytes = crypto.randomBytes(length);
    assert.equal(EspFlash.md5(bytes), crypto.createHash("md5").update(bytes).digest("hex"));
  }
  const big = crypto.randomBytes(600000);
  assert.equal(EspFlash.md5(big), crypto.createHash("md5").update(big).digest("hex"));
});

test("SLIP framing escapes and survives any cut", () => {
  const packet = Uint8Array.from([0x00, 0xc0, 0xdb, 0x01, 0xdc, 0xdd, 0xc0]);
  const frame = EspFlash.slipEncode(packet);
  assert.deepEqual([...frame], [0xc0, 0x00, 0xdb, 0xdc, 0xdb, 0xdd, 0x01, 0xdc, 0xdd, 0xdb, 0xdc, 0xc0]);
  const stream = Buffer.concat([Buffer.from("waiting for download\r\n"), frame, frame]);
  for (let cut = 0; cut <= stream.length; cut++) {
    const decoder = new EspFlash.SlipDecoder();
    const packets = [...decoder.feed(stream.subarray(0, cut)), ...decoder.feed(stream.subarray(cut))];
    assert.deepEqual(packets.map((p) => [...p]), [[...packet], [...packet]]);
  }
});

test("a firmware file says what it is and where it goes", () => {
  const app = EspFlash.inspectImage(appImage(5000));
  assert.deepEqual(
    [app.kind, app.address, app.size, app.flashSize, app.project, app.version, app.date, app.time, app.idf],
    ["app", 0x10000, 5000, 8 * 1024 * 1024, "VescBLEBridge", "v-test", "Dec  8 2026", "18:07:12", "v5.5.2"],
  );

  // L'image complète que le dépôt distribue.
  const merged = EspFlash.inspectImage(MERGED);
  assert.deepEqual([merged.kind, merged.address, merged.size, merged.project], ["merged", 0, MERGED.length, "VescBLEBridge"]);
  // nvs (0x9000) et phy_init (0xF000) sont sautées : bootloader et table, puis l'application.
  assert.deepEqual(merged.segments, [[0, 0x9000], [0x10000, MERGED.length]]);
  assert.deepEqual(app.segments, [[0, 5000]]);
  assert.equal(merged.flashSize, 8 * 1024 * 1024);
  assert.match(merged.idf, /^v5\./);

  assert.throws(() => EspFlash.inspectImage(new Uint8Array(100)), code("not-image"));
  assert.throws(() => EspFlash.inspectImage(new Uint8Array(3)), code("not-image"));
  assert.throws(() => EspFlash.inspectImage(appImage(5000, { chipId: 5 })), code("wrong-chip"));
  // Le bootloader seul, ou une image complète tronquée avant l'application.
  assert.throws(() => EspFlash.inspectImage(MERGED.subarray(0, 0x8000)), code("not-app"));
  assert.throws(() => EspFlash.inspectImage(MERGED.subarray(0, 0x10010)), code("not-app"));
  // Une image complète sans table de partitions lisible.
  const noTable = MERGED.slice();
  noTable[0x8000] = 0xff;
  assert.throws(() => EspFlash.inspectImage(noTable), code("no-table"));
  assert.throws(() => EspFlash.inspectImage(appImage(1500 * 1024 + 4)), code("too-large"));
  assert.throws(() => EspFlash.inspectImage(appImage(1024 * 1024 + 4, { flashNibble: 0 })), code("too-large"));
});

test("an application image is written, verified and started over the native USB port", async () => {
  const rom = new FakeRom({ usbJtag: true });
  const port = new FakeSerialPort(rom);
  // Longueur ni multiple de 4 ni d'un bloc : le dernier bloc est complété.
  const image = appImage(300 * 1024 + 123);
  const reports = [];
  const steps = [];
  const info = await EspFlash.update(port, image, { report: (c) => reports.push(c), progress: (n, of) => steps.push([n, of]) });

  assert.equal(info.kind, "app");
  assert.deepEqual(reports, ["connect", "erase", "write", "verify", "reboot"]);
  const padded = Math.ceil(image.length / 4) * 4;
  assert.deepEqual(steps.at(-1), [padded, padded]);
  assert.equal(steps.length, Math.ceil(padded / 1024));
  assert.ok(steps.every(([n], i) => i === 0 || n > steps[i - 1][0]));

  const end = 0x10000 + image.length;
  const erasedEnd = 0x10000 + Math.ceil(image.length / 4096) * 4096;
  assert.ok(rom.flash.subarray(0x10000, end).equals(Buffer.from(image)));
  assert.ok(rom.flash.subarray(end, erasedEnd).every((byte) => byte === 0xff));
  assert.ok(rom.flash.subarray(0, 0x10000).every((byte) => byte === 0x5a));
  assert.ok(rom.flash.subarray(erasedEnd).every((byte) => byte === 0x5a));
  assert.equal(rom.flashParams.totalSize, 8 * 1024 * 1024);

  // Watchdog RTC coupé, SWD nourri automatiquement, registres reverrouillés.
  assert.equal(rom.registers.get(0x60008098), 0);
  assert.equal(rom.registers.get(0x600080b4), 0x80000000);
  assert.equal(rom.registers.get(0x600080b0), 0);
  assert.equal(rom.registers.get(0x600080b8), 0);
  // La puce a redémarré sur l'application, une seule fois, et le port est rendu.
  assert.deepEqual([rom.boots, rom.downloadMode, port.opened], [1, false, false]);
});

test("the complete image is written at 0x0 through a USB-serial bridge, pairings kept", async () => {
  const rom = new FakeRom({ usbJtag: false });
  const port = new FakeSerialPort(rom);
  // Ce que la passerelle a dans nvs (appairages) et phy_init avant la mise à jour.
  rom.flash.fill(0x3c, 0x9000, 0x10000);
  const reports = [];
  const info = await EspFlash.update(port, MERGED, { report: (c) => reports.push(c) });
  assert.deepEqual([info.kind, info.address], ["merged", 0]);
  assert.deepEqual(reports, ["connect", "erase", "write", "erase", "write", "verify", "reboot"]);
  assert.ok(rom.flash.subarray(0, 0x9000).equals(Buffer.from(MERGED.subarray(0, 0x9000))));
  assert.ok(rom.flash.subarray(0x9000, 0x10000).every((byte) => byte === 0x3c));
  assert.ok(rom.flash.subarray(0x10000, MERGED.length).equals(Buffer.from(MERGED.subarray(0x10000))));
  assert.ok(rom.flash.subarray(Math.ceil(MERGED.length / 4096) * 4096).every((byte) => byte === 0x5a));
  // Pas de console USB native : les watchdogs ne sont pas touchés.
  assert.equal(rom.registers.has(0x60008098), false);
  assert.deepEqual([rom.boots, port.opened], [1, false]);
  assert.equal(FLASH_SIZE, info.flashSize);
});

test("lost and refused blocks are sent again", async () => {
  // Premier bloc : un essai sans réponse, un essai refusé, le troisième et dernier passe.
  const rom = new FakeRom({ muteCommands: 1, badChecksums: 1 });
  const port = new FakeSerialPort(rom);
  const image = appImage(20 * 1024);
  await EspFlash.update(port, image);
  assert.ok(rom.flash.subarray(0x10000, 0x10000 + image.length).equals(Buffer.from(image)));
  assert.equal(rom.boots, 1);
});

test("a block refused three times stops the update", async () => {
  const rom = new FakeRom({ badChecksums: 3 });
  const port = new FakeSerialPort(rom);
  await assert.rejects(EspFlash.update(port, appImage(20 * 1024)), (e) => code("rom-error")(e) && e.detail === "7");
  assert.deepEqual([rom.boots, port.opened], [0, false]);
});

test("a flash that does not hold what was sent is reported, and the chip is not restarted", async () => {
  const rom = new FakeRom({ corruptAt: 0x10000 + 7777 });
  const port = new FakeSerialPort(rom);
  const reports = [];
  await assert.rejects(EspFlash.update(port, appImage(20 * 1024), { report: (c) => reports.push(c) }), code("md5-mismatch"));
  assert.deepEqual(reports, ["connect", "erase", "write", "verify"]);
  assert.deepEqual([rom.boots, port.opened], [0, false]);
});

test("a board that ignores the reset lines is reported as not answering", async () => {
  const rom = new FakeRom();
  const port = new FakeSerialPort(rom, { deaf: true });
  await assert.rejects(EspFlash.update(port, appImage(5000)), code("no-sync"));
  assert.equal(port.opened, false);
  assert.ok(rom.flash.every((byte) => byte === 0x5a));

  // Mise en mode chargeur à la main (BOOT + RESET) : les signaux n'y changent rien, la mise à jour passe.
  rom.reset(true);
  await EspFlash.update(port, appImage(5000));
  assert.ok(rom.flash.subarray(0x10000, 0x10000 + 5000).equals(Buffer.from(appImage(5000))));
});

test("another chip is refused before anything is erased", async () => {
  const rom = new FakeRom({ chipId: 5 });
  const port = new FakeSerialPort(rom);
  await assert.rejects(EspFlash.update(port, appImage(5000)), (e) => code("wrong-device")(e) && e.detail === "5");
  assert.ok(rom.flash.every((byte) => byte === 0x5a));
  assert.equal(port.opened, false);
});

test("a refused file or a busy port leaves the board alone", async () => {
  const rom = new FakeRom();
  const port = new FakeSerialPort(rom);
  await assert.rejects(EspFlash.update(port, new Uint8Array(4096)), code("not-image"));
  assert.deepEqual([port.opened, rom.log.length], [false, 0]);

  const busy = new FakeSerialPort(rom, { busy: true });
  await assert.rejects(EspFlash.update(busy, appImage(5000)), code("port"));
  assert.equal(rom.log.length, 0);
});
