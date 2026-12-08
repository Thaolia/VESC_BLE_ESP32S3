/* Faux Web Bluetooth pour les tests de gateway.js : derrière lui, la passerelle simulée
 * tests/host/sim.c, qui fait tourner le même cœur C que le firmware. */
"use strict";

const { spawn } = require("node:child_process");
const readline = require("node:readline");

const Gateway = require("../src/web/gateway.js");

const hex = (bytes) => Buffer.from(bytes).toString("hex");

/** Octet de la réponse du VESC factice — même formule que tests/host/fake_values.h. */
function fakeValueByte(index, bit, pos) {
  return (index * 7 + bit * 13 + pos * 3 + (index >>> 8)) & 255;
}

/** Dialogue par lignes avec le simulateur, une demande à la fois. */
class Sim {
  constructor(path) {
    this._child = spawn(path, [], { stdio: ["pipe", "pipe", "inherit"] });
    this._waiting = [];
    this._queue = Promise.resolve();
    readline.createInterface({ input: this._child.stdout }).on("line", (line) => this._waiting.shift()(line));
  }

  ask(line) {
    const reply = this._queue.then(
      () =>
        new Promise((resolve) => {
          this._waiting.push(resolve);
          this._child.stdin.write(line + "\n");
        }),
    );
    this._queue = reply;
    return reply;
  }

  async init(bufferSize) {
    await this.ask(`init ${bufferSize}`);
  }

  /** Fait tourner la cadence ; une réponse du VESC sur `lostEvery` manque (0 : aucune). */
  async run(ticks, lostEvery = 0) {
    await this.ask(`run ${ticks} ${lostEvery}`);
  }

  async status() {
    const bytes = Buffer.from((await this.ask("status")).split(" ")[1], "hex");
    return Gateway.decodeStatus(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  }

  close() {
    this._child.stdin.end();
  }
}

/**
 * `navigator.bluetooth` factice ne proposant qu'une passerelle. Options, modifiables en cours de test :
 * `mtu`, `noService` (firmware sans loggeur), `dropChunk(n)` (vrai : la n-ième notification de données
 * se perd), `cutAtChunk` (la liaison tombe à la n-ième notification, une fois), `beforeRead()` (appelé
 * avant chaque READ, pour faire tourner le loggeur pendant un rapatriement).
 */
function fakeBluetooth(sim, options = {}) {
  const faults = { mtu: 247, noService: false, dropChunk: () => false, cutAtChunk: -1, beforeRead: null, ...options };
  const listeners = { disconnect: [], data: [] };
  let connected = false;
  let chunkCount = 0;
  let pumping = Promise.resolve();
  const chunkMax = () => faults.mtu - 3;

  function drop() {
    if (!connected) return;
    connected = false;
    // Le firmware abandonne l'envoi quand la connexion tombe (logger_svc.c).
    sim.ask("control 05 0");
    for (const listener of listeners.disconnect) listener();
  }

  async function pump() {
    while (connected) {
      const reply = await sim.ask(`chunk ${chunkMax()}`);
      if (reply === "chunk -") return;
      const index = chunkCount++;
      if (index === faults.cutAtChunk) {
        faults.cutAtChunk = -1;
        drop();
        return;
      }
      if (faults.dropChunk(index)) continue;
      const bytes = Buffer.from(reply.split(" ")[1], "hex");
      const value = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (const listener of listeners.data) listener({ target: { value } });
      // Rend la main : la page traite les notifications au fil de l'eau.
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  const characteristics = {
    [Gateway.CONTROL]: {
      async writeValueWithResponse(bytes) {
        if (!connected) throw new Error("GATT Server is disconnected");
        if (bytes[0] === 4 && faults.beforeRead) await faults.beforeRead();
        const reply = await sim.ask(`control ${hex(bytes)} ${chunkMax()}`);
        if (reply !== "err 0") throw new Error("GATT operation failed for unknown reason");
        if (bytes[0] === 4) pumping = pumping.then(pump);
      },
    },
    [Gateway.STATUS]: {
      async readValue() {
        if (!connected) throw new Error("GATT Server is disconnected");
        const bytes = Buffer.from((await sim.ask("status")).split(" ")[1], "hex");
        return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      },
    },
    [Gateway.DATA]: {
      addEventListener: (type, listener) => listeners.data.push(listener),
      async startNotifications() {},
    },
  };

  const device = {
    name: "VescBLE_S3",
    addEventListener: (type, listener) => listeners.disconnect.push(listener),
    gatt: {
      get connected() {
        return connected;
      },
      async connect() {
        connected = true;
        listeners.data.length = 0;
        return {
          async getPrimaryService(uuid) {
            if (uuid !== Gateway.SERVICE || faults.noService) {
              throw Object.assign(new Error("No Services matching UUID found in Device."), { name: "NotFoundError" });
            }
            return { getCharacteristic: async (id) => characteristics[id] };
          },
        };
      },
      disconnect() {
        connected = false;
      },
    },
  };

  return { bluetooth: { requestDevice: async () => device }, faults, drop };
}

module.exports = { Sim, fakeBluetooth, fakeValueByte };
