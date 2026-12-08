/* Faux `navigator.bluetooth` et faux `navigator.serial` injectés dans une copie des pages pour les
 * piloter dans Chrome headless (tests/browser/shoot.sh). Ce n'est pas le vrai matériel : seulement
 * de quoi voir les pages vivre. La logique est testée par tests/run.sh.
 * Paramètres d'URL : lang (langue du navigateur), scene (scénario joué par driver.js). */
(function () {
  "use strict";

  const params = new URLSearchParams(location.search);
  Object.defineProperty(navigator, "language", { get: () => params.get("lang") || "en-US" });
  window.confirm = () => true;
  const mock = { scene: params.get("scene") || "idle", stallAt: -1, silent: false, noService: false };
  window.mock = mock;

  /* ---- Passerelle : service loggeur ---- */
  const SIZES = [2, 2, 4, 4, 4, 4, 2, 4, 2, 4, 4, 4, 4, 4, 4, 1, 4, 1, 6, 4, 4, 1];
  const log = { bufferSize: 6 * 1024 * 1024, state: 0, ring: false, rate: 0, mask: 0, recordSize: 0, capacity: 0, count: 0, next: 0, missed: 0, error: 0, now: 600000 };
  const listeners = { disconnect: [], data: [] };
  let connected = false;

  /** Avance l'horloge de la passerelle : le loggeur, s'il tourne, enregistre pendant ce temps. */
  mock.advance = (seconds) => {
    log.now += seconds * 10000;
    if (log.state !== 1) return;
    const added = Math.round(seconds * log.rate);
    log.next += added;
    log.count = Math.min(log.count + added, log.capacity);
    if (!log.ring && log.count === log.capacity) {
      log.next = log.capacity;
      log.state = 2;
    }
  };

  function statusBytes() {
    const version = "v1.1-sim";
    const view = new DataView(new ArrayBuffer(40 + version.length));
    view.setUint8(0, 1);
    view.setUint8(1, log.state);
    view.setUint8(2, (log.ring ? 1 : 0) | 2);
    view.setUint8(3, log.error);
    view.setUint16(4, log.rate, true);
    view.setUint16(6, log.recordSize, true);
    view.setUint32(8, log.mask, true);
    view.setUint32(12, log.capacity, true);
    view.setUint32(16, log.count, true);
    view.setUint32(20, log.next - log.count, true);
    view.setUint32(24, log.next, true);
    view.setUint32(28, log.missed, true);
    view.setUint32(32, log.now, true);
    view.setUint32(36, log.bufferSize, true);
    for (let i = 0; i < version.length; i++) view.setUint8(40 + i, version.charCodeAt(i));
    return view;
  }

  /** Un enregistrement plausible : une accélération puis une vitesse de croisière. */
  function record(seq) {
    const bytes = new Uint8Array(log.recordSize);
    const view = new DataView(bytes.buffer);
    const t = seq / log.rate;
    view.setUint32(0, log.now - Math.round((log.next - seq) * 10000 / log.rate), true);
    const speed = Math.min(t / 8, 1);
    const values = { 0: 280 + t, 1: 350 + 2 * t, 2: 4000 * (1 - speed) + 800, 3: 1500, 5: 4000 * (1 - speed) + 800,
      6: 950 * speed, 7: 9000 * speed, 8: 580 - 30 * (1 - speed), 9: 12 * t, 11: 600 * t, 20: 45000 * speed };
    let at = 4;
    SIZES.forEach((size, bit) => {
      if (!((log.mask >>> bit) & 1)) return;
      const value = Math.round(values[bit] || 0);
      if (size === 2) view.setInt16(at, value);
      else if (size === 4) view.setInt32(at, value);
      at += size;
    });
    return bytes;
  }

  function send(first, count) {
    const perChunk = Math.floor((244 - 4) / log.recordSize);
    let seq = Math.max(first, log.next - log.count);
    const end = Math.min(first + count, log.next);
    (function pump() {
      for (let burst = 0; burst < 40 && connected; burst++) {
        const n = Math.max(Math.min(perChunk, end - seq), 0);
        const chunk = new Uint8Array(4 + n * log.recordSize);
        new DataView(chunk.buffer).setUint32(0, seq, true);
        for (let i = 0; i < n; i++) chunk.set(record(seq + i), 4 + i * log.recordSize);
        seq += n;
        for (const listener of listeners.data) listener({ target: { value: new DataView(chunk.buffer) } });
        if (n === 0) return;
      }
      if (connected) setTimeout(pump, 5);
    })();
  }

  const characteristics = {
    "43e60001-afb7-4253-b978-d2504c47bd48": {
      async writeValueWithResponse(bytes) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        log.error = 0;
        if (bytes[0] === 1) {
          log.mask = view.getUint32(1, true);
          log.rate = view.getUint16(5, true);
          log.ring = (bytes[7] & 1) === 1;
          log.recordSize = 4 + SIZES.reduce((sum, size, bit) => sum + ((log.mask >>> bit) & 1 ? size : 0), 0);
          log.capacity = Math.floor(log.bufferSize / log.recordSize);
          log.count = log.next = log.missed = 0;
          log.state = 1;
        } else if (bytes[0] === 2) {
          if (log.state === 1) log.state = 0;
        } else if (bytes[0] === 3) {
          log.state = log.count = log.next = log.missed = 0;
        } else if (bytes[0] === 4) {
          send(view.getUint32(1, true), view.getUint32(5, true));
        }
      },
    },
    "43e60002-afb7-4253-b978-d2504c47bd48": { readValue: async () => statusBytes() },
    "43e60003-afb7-4253-b978-d2504c47bd48": {
      addEventListener: (type, listener) => listeners.data.push(listener),
      startNotifications: async () => {},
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
          async getPrimaryService() {
            if (mock.noService) throw Object.assign(new Error("No Services matching UUID found in Device."), { name: "NotFoundError" });
            return { getCharacteristic: async (id) => characteristics[id] };
          },
        };
      },
      disconnect() {
        connected = false;
      },
    },
  };
  Object.defineProperty(navigator, "bluetooth", { get: () => ({ requestDevice: async () => device }) });

  /* ---- Port série : chargeur ROM qui accepte tout ---- */
  function serialPort() {
    let controller = null;
    const decoder = () => (serialPort.decoder ||= new EspFlash.SlipDecoder());
    const flash = [];
    let blocks = 0;
    function reply(op, value, data) {
      const packet = new Uint8Array(8 + data.length + 4);
      const view = new DataView(packet.buffer);
      packet[0] = 1;
      packet[1] = op;
      view.setUint16(2, data.length + 4, true);
      view.setUint32(4, value, true);
      packet.set(data, 8);
      controller.enqueue(EspFlash.slipEncode(packet));
    }
    function handle(packet) {
      const op = packet[1];
      const data = packet.subarray(8);
      const none = new Uint8Array(0);
      if (mock.silent) return;
      if (op === 0x08) for (let i = 0; i < 8; i++) reply(op, 0x20120707, none);
      else if (op === 0x0a) reply(op, new DataView(data.buffer, data.byteOffset).getUint32(0, true) === 0x3fcef14c ? 4 : 0, none);
      else if (op === 0x14) reply(op, 0, Uint8Array.from({ length: 20 }, (_, i) => (i === 12 ? 9 : 0)));
      else if (op === 0x03) {
        if (blocks === mock.stallAt) return;
        blocks++;
        flash.push(...data.subarray(16));
        reply(op, 0, none);
      } else if (op === 0x13) {
        const size = new DataView(data.buffer, data.byteOffset).getUint32(4, true);
        reply(op, 0, new TextEncoder().encode(EspFlash.md5(Uint8Array.from(flash.slice(0, size)))));
      } else reply(op, 0, none);
    }
    return {
      getInfo: () => ({ usbVendorId: 0x303a, usbProductId: 0x1001 }),
      async open() {
        this.readable = new ReadableStream({ start: (c) => (controller = c) });
        this.writable = new WritableStream({ write: (chunk) => decoder().feed(chunk).forEach(handle) });
      },
      close: async () => {},
      setSignals: async () => {},
    };
  }
  Object.defineProperty(navigator, "serial", { get: () => ({ requestPort: async () => serialPort() }) });

  /** Image d'application ESP32-S3 factice, pour le champ fichier de la page firmware. */
  mock.firmwareFile = (size = 540 * 1024) => {
    const image = new Uint8Array(size);
    for (let i = 0; i < size; i++) image[i] = (i * 31 + (i >> 8)) & 255;
    const view = new DataView(image.buffer);
    image[0] = 0xe9;
    image[3] = 0x3f;
    view.setUint16(12, 9, true);
    image.fill(0, 32, 288);
    view.setUint32(32, 0xabcd5432, true);
    const put = (text, at) => [...text].forEach((c, i) => (image[at + i] = c.charCodeAt(0)));
    put("v1.1", 48);
    put("VescBLEBridge", 80);
    put("18:07:12", 112);
    put("Dec  8 2026", 128);
    put("v5.5.2", 144);
    return new File([image], "VescBLEBridge.bin");
  };
})();
