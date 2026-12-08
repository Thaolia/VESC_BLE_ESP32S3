/* Capture Sampled Data d'un VESC en Web Bluetooth, à travers le pont.
 *
 * Lecture seule : deux demandes seulement (version du firmware, données échantillonnées). Formats
 * de trames du firmware VESC 6.05 : comm/packet.c, util/crc.c, util/buffer.c, comm/commands.c,
 * motor/mc_interface.c.
 * Script classique, pour que la page se charge aussi depuis file:// ; sous node, module CommonJS.
 * Aucun texte destiné à l'utilisateur ici : comptes rendus et erreurs portent des codes que la page met en mots.
 */
(function (factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else globalThis.Vesc = factory();
})(function () {
  "use strict";

  const UART_SERVICE = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
  const UART_RX = "6e400002-b5a3-f393-e0a9-e50e24dcca9e";
  const UART_TX = "6e400003-b5a3-f393-e0a9-e50e24dcca9e";
  // Web Bluetooth ne donne pas la MTU négociée : rester dans ATT_MTU 23 moins les 3 octets d'en-tête.
  const WRITE_SIZE = 20;

  const COMM_FW_VERSION = 0;
  const COMM_SAMPLE_PRINT = 19;
  // PACKET_MAX_PL_LEN du firmware ; une longueur annoncée plus grande est du bruit, pas un paquet.
  const MAX_PAYLOAD = 512;
  // Octet de start -> taille de l'en-tête : un ou deux octets de longueur suivent.
  const HEAD_SIZE = { 2: 2, 3: 3 };
  const MAX_FRAME = 3 + MAX_PAYLOAD + 3;
  // ADC_SAMPLE_MAX_LEN : taille du ring buffer d'échantillons du contrôleur.
  const SAMPLE_MAX_LEN = 1600;
  // Commande, index int16, neuf float32_auto, status, phase ; l'index int32 qui suit n'est pas lu.
  const SAMPLE_BLOCK_SIZE = 41;
  // En mode START le firmware 6.05 échantillonne une fois de plus après le dernier bloc : avec tout le
  // buffer demandé en décimation 1, cet échantillon reboucle et écrase le bloc 0. Un bloc de moins l'évite.
  const START_MAX_LEN = SAMPLE_MAX_LEN - 1;

  // `debug_sampling_mode` du firmware.
  const SampleMode = Object.freeze({
    NOW: 1,
    START: 2,
    TRIGGER_START: 3,
    TRIGGER_FAULT: 4,
    SEND_LAST_SAMPLES: 7,
    SEND_SINGLE_SAMPLE: 8,
  });
  // Noms repris dans les noms de fichiers.
  const CAPTURE_MODES = Object.freeze({
    now: SampleMode.NOW,
    start: SampleMode.START,
    "trigger-start": SampleMode.TRIGGER_START,
    "trigger-fault": SampleMode.TRIGGER_FAULT,
    last: SampleMode.SEND_LAST_SAMPLES,
  });

  const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10000];
  const SAMPLE_QUIET_MS = 1000;
  const SAMPLE_REPLY_MS = 500;
  const SAMPLE_FRUITLESS_PASSES = 3;

  /** `code` vaut "lost", "no-device" ou "connect-failed" ; `detail` est ce qu'a dit le navigateur, s'il a dit quelque chose. */
  class LinkLost extends Error {
    constructor(code, detail = "") {
      super(detail ? `${code}: ${detail}` : code);
      this.name = "LinkLost";
      this.code = code;
      this.detail = detail;
    }
  }

  class Cancelled extends Error {
    constructor() {
      super("capture cancelled");
      this.name = "Cancelled";
    }
  }

  class CaptureTimeout extends Error {
    constructor() {
      super("no sample received: the capture did not fire");
      this.name = "CaptureTimeout";
    }
  }

  class ProtocolError extends Error {
    constructor(message) {
      super(message);
      this.name = "ProtocolError";
    }
  }

  const now = () => performance.now();

  function check(signal) {
    if (signal && signal.aborted) throw new Cancelled();
  }

  function sleep(ms, signal) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      if (signal) signal.addEventListener("abort", done);
    });
  }

  /** CRC-16/XMODEM, le `crc16` du firmware. */
  function crc16(bytes) {
    let crc = 0;
    for (const byte of bytes) {
      crc ^= byte << 8;
      for (let bit = 0; bit < 8; bit++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
    return crc;
  }

  function encodePacket(payload) {
    if (payload.length < 1 || payload.length > MAX_PAYLOAD) {
      throw new RangeError(`payload of ${payload.length} bytes is outside 1..${MAX_PAYLOAD}`);
    }
    const head = payload.length <= 255 ? [2, payload.length] : [3, payload.length >> 8, payload.length & 0xff];
    const crc = crc16(payload);
    return Uint8Array.from([...head, ...payload, crc >> 8, crc & 0xff, 3]);
  }

  /**
   * Extrait les payloads d'un flux d'octets coupé n'importe où.
   *
   * Le premier paquet complet au CRC valide l'emporte, où qu'il commence : un paquet dont la fin
   * s'est perdue en route ne retient jamais ceux qui le suivent.
   */
  class PacketDecoder {
    constructor() {
      this._buffer = [];
      this.discarded = 0;
    }

    feed(data) {
      for (const byte of data) this._buffer.push(byte);
      const payloads = [];
      let hit;
      while ((hit = this._firstPacket()) !== null) {
        const [start, body, end] = hit;
        this.discarded += start;
        payloads.push(Uint8Array.from(this._buffer.slice(body, end - 3)));
        this._buffer.splice(0, end);
      }
      const excess = this._buffer.length - MAX_FRAME;
      if (excess > 0) {
        this._buffer.splice(0, excess);
        this.discarded += excess;
      }
      return payloads;
    }

    _firstPacket() {
      const buf = this._buffer;
      for (let start = 0; start < buf.length; start++) {
        const head = HEAD_SIZE[buf[start]];
        if (head === undefined || start + head > buf.length) continue;
        const length = head === 2 ? buf[start + 1] : (buf[start + 1] << 8) | buf[start + 2];
        const end = start + head + length + 3;
        if (length < 1 || length > MAX_PAYLOAD || end > buf.length || buf[end - 1] !== 3) continue;
        if (((buf[end - 3] << 8) | buf[end - 2]) === crc16(buf.slice(start + head, end - 3))) {
          return [start, start + head, end];
        }
      }
      return null;
    }
  }

  /** Inverse de `buffer_append_float32_auto`. */
  function float32Auto(raw) {
    const exponent = (raw >>> 23) & 0xff;
    const mantissa = raw & 0x7fffff;
    if (exponent === 0 && mantissa === 0) return 0;
    const value = (mantissa / (8388608 * 2) + 0.5) * 2 ** (exponent - 126);
    return raw >>> 31 ? -value : value;
  }

  function requestFwVersion() {
    return Uint8Array.of(COMM_FW_VERSION);
  }

  function decodeFwVersion(payload) {
    if (payload.length < 4 || payload[0] !== COMM_FW_VERSION) throw new ProtocolError("not a firmware version reply");
    const end = payload.indexOf(0, 3);
    if (end < 0) throw new ProtocolError("firmware version reply without a hardware name");
    return { major: payload[1], minor: payload[2], hardware: String.fromCharCode(...payload.subarray(3, end)) };
  }

  /** Arme une capture ou, avec SEND_SINGLE_SAMPLE, redemande le bloc d'index `length`. */
  function requestSample(mode, length, decimation, raw) {
    if (!Number.isInteger(length) || length < 0 || length > SAMPLE_MAX_LEN) {
      throw new RangeError(`sample length ${length} is outside 0..${SAMPLE_MAX_LEN}`);
    }
    if (!Number.isInteger(decimation) || decimation < 1 || decimation > 255) {
      throw new RangeError(`decimation ${decimation} is outside 1..255`);
    }
    return Uint8Array.of(COMM_SAMPLE_PRINT, mode, length >> 8, length & 0xff, decimation, raw ? 1 : 0);
  }

  /** Un bloc échantillonné. Courants en A et tensions en V, sauf capture brute (pas d'ADC). */
  function decodeSample(payload) {
    if (payload.length < 1 || payload[0] !== COMM_SAMPLE_PRINT) throw new ProtocolError("not a sampled-data block");
    if (payload.length < SAMPLE_BLOCK_SIZE) {
      throw new ProtocolError(`sampled-data block is truncated (${payload.length} bytes)`);
    }
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const [i1, i2, i3, v1, v2, v3, vZero, iFir, fSw] = Array.from({ length: 9 }, (_, k) =>
      float32Auto(view.getUint32(3 + 4 * k)),
    );
    return {
      index: view.getInt16(1), i1, i2, i3, v1, v2, v3, vZero, iFir, fSw,
      status: payload[39],
      phaseDeg: (payload[40] / 250) * 360,
    };
  }

  /**
   * Liaison par paquets sur le service Nordic UART : `send` un payload, `receive` le suivant.
   *
   * Mêmes service et caractéristiques que VESC Tool (`bleuart.cpp`) : les demandes sont écrites sur
   * RX sans réponse, les réponses arrivent en notifications sur TX. `bluetooth` est `navigator.bluetooth`.
   */
  class WebBleLink {
    constructor(bluetooth) {
      this._bluetooth = bluetooth;
      this._device = null;
      this._rx = null;
      this._lost = true;
      this._decoder = new PacketDecoder();
      this._payloads = [];
      this._wake = null;
      this._onData = (event) => {
        const value = event.target.value;
        for (const payload of this._decoder.feed(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))) {
          this._push(payload);
        }
      };
      /** Appelé quand l'appareil coupe la connexion, quoi que la liaison ait été en train de faire. */
      this.onLost = null;
    }

    get name() {
      return this._device ? this._device.name || "" : "";
    }

    get connected() {
      return !this._lost;
    }

    get discardedBytes() {
      return this._decoder.discarded;
    }

    /**
     * Laisse l'utilisateur choisir l'appareil ; exige un geste de sa part. Filtre par nom, jamais par
     * service : beaucoup de ponts n'annoncent pas le service. Sans préfixe, tous les appareils à portée.
     */
    async choose(namePrefixes) {
      await this.close();
      const options = { optionalServices: [UART_SERVICE] };
      if (namePrefixes.length > 0) options.filters = namePrefixes.map((namePrefix) => ({ namePrefix }));
      else options.acceptAllDevices = true;
      const device = await this._bluetooth.requestDevice(options);
      device.addEventListener("gattserverdisconnected", () => {
        if (device === this._device) this._onDisconnect();
      });
      this._device = device;
    }

    async connect() {
      if (this._device === null) throw new LinkLost("no-device");
      this._decoder = new PacketDecoder();
      this._payloads = [];
      // Montée avant le premier await : une coupure pendant la mise en place doit laisser la liaison perdue.
      this._lost = false;
      try {
        const server = await this._device.gatt.connect();
        const service = await server.getPrimaryService(UART_SERVICE);
        this._rx = await service.getCharacteristic(UART_RX);
        const tx = await service.getCharacteristic(UART_TX);
        tx.addEventListener("characteristicvaluechanged", this._onData);
        await tx.startNotifications();
      } catch (error) {
        await this.close();
        throw new LinkLost("connect-failed", error.message);
      }
      if (this._lost) throw new LinkLost("lost");
    }

    /** Coupe la connexion ; interrompt aussi une tentative de connexion en cours. */
    async close() {
      this._lost = true;
      this._rx = null;
      if (this._device !== null) this._device.gatt.disconnect();
    }

    _onDisconnect() {
      this._lost = true;
      this._push(null);
      if (this.onLost) this.onLost();
    }

    _push(payload) {
      this._payloads.push(payload);
      if (this._wake) this._wake();
    }

    async send(payload) {
      if (this._lost) throw new LinkLost("lost");
      const frame = encodePacket(payload);
      try {
        for (let i = 0; i < frame.length; i += WRITE_SIZE) {
          await this._rx.writeValueWithoutResponse(frame.subarray(i, i + WRITE_SIZE));
        }
      } catch (error) {
        this._lost = true;
        throw new LinkLost("lost", error.message);
      }
    }

    /** Payload suivant, ou null si rien n'arrive en `timeoutMs`. Un seul appelant à la fois. */
    async receive(timeoutMs) {
      if (this._lost && this._payloads.length === 0) throw new LinkLost("lost");
      if (this._payloads.length === 0) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, timeoutMs);
          this._wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        this._wake = null;
      }
      if (this._payloads.length === 0) return null;
      const payload = this._payloads.shift();
      if (payload === null) throw new LinkLost("lost");
      return payload;
    }
  }

  /** Réessaie jusqu'au retour de la liaison, puis `report("link-back")` ; lève Cancelled dès que `signal` est abandonné. */
  async function reconnect(link, report, signal) {
    for (let attempt = 0; ; attempt++) {
      check(signal);
      try {
        await link.connect();
        report("link-back");
        return;
      } catch (error) {
        if (!(error instanceof LinkLost)) throw error;
        await sleep(RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)], signal);
      }
    }
  }

  async function firmwareVersion(link, timeoutMs = 3000) {
    await link.send(requestFwVersion());
    const deadline = now() + timeoutMs;
    let left;
    while ((left = deadline - now()) > 0) {
      const payload = await link.receive(left);
      if (payload !== null && payload[0] === COMM_FW_VERSION) return decodeFwVersion(payload);
    }
    return null;
  }

  function missing(capture) {
    const lost = [];
    for (let index = 0; index < capture.expected; index++) if (!capture.samples.has(index)) lost.push(index);
    return lost;
  }

  /**
   * Arme une capture (ou redemande la dernière), collecte ses blocs et redemande ceux qui manquent.
   *
   * NOW et START renvoient `length` blocs. Les modes trigger renvoient tout le ring buffer, avec le
   * déclenchement à l'index `length`. Avec SEND_LAST_SAMPLES le nombre vient du plus grand index reçu.
   * `progress(samples, expected)` est appelé à chaque bloc ; `expected` est null tant que le nombre est inconnu.
   * `report(code, count)` dit ce qui se passe en route : "link-lost", "link-back", "resume-hint"
   * (la capture s'est peut-être déclenchée pendant la coupure), "missing" avec le nombre de blocs perdus.
   */
  async function captureSamples(link, { mode, length, decimation, raw = false, waitMs = 120000, report, progress, signal }) {
    let expected;
    if (mode === SampleMode.START && length > START_MAX_LEN) {
      throw new RangeError(`START takes ${START_MAX_LEN} samples at most`);
    }
    if (mode === SampleMode.NOW || mode === SampleMode.START) expected = length;
    else if (mode === SampleMode.TRIGGER_START || mode === SampleMode.TRIGGER_FAULT) expected = SAMPLE_MAX_LEN;
    else if (mode === SampleMode.SEND_LAST_SAMPLES) expected = null;
    else throw new RangeError(`mode ${mode} is not a capture mode`);

    const samples = new Map();
    const capture = () => ({ samples, expected });

    function accept(payload) {
      if (payload === null || payload[0] !== COMM_SAMPLE_PRINT) return;
      let sample;
      try {
        sample = decodeSample(payload);
      } catch (error) {
        if (error instanceof ProtocolError) return;
        throw error;
      }
      if (sample.index >= 0 && sample.index < SAMPLE_MAX_LEN) {
        samples.set(sample.index, sample);
        if (progress) progress(samples, expected);
      }
    }

    async function relink() {
      check(signal);
      report("link-lost");
      await reconnect(link, report, signal);
    }

    await link.send(requestSample(mode, length, decimation, raw));
    const giveUp = now() + waitMs;
    let fruitless = 0;
    for (;;) {
      check(signal);
      let payload;
      try {
        payload = await link.receive(SAMPLE_QUIET_MS);
      } catch (error) {
        if (!(error instanceof LinkLost)) throw error;
        await relink();
        if (samples.size === 0) report("resume-hint");
        continue;
      }
      if (payload !== null) {
        accept(payload);
        if (expected !== null && samples.size >= expected && missing(capture()).length === 0) break;
        continue;
      }

      // Silence prolongé : soit la capture ne s'est pas encore déclenchée, soit l'envoi est fini.
      if (samples.size === 0) {
        if (now() > giveUp) throw new CaptureTimeout();
        continue;
      }
      if (expected === null) expected = Math.max(...samples.keys()) + 1;
      const lost = missing(capture());
      if (lost.length === 0) break;
      report("missing", lost.length);
      const before = samples.size;
      try {
        for (const index of lost) {
          check(signal);
          await link.send(requestSample(SampleMode.SEND_SINGLE_SAMPLE, index, decimation, raw));
          const deadline = now() + SAMPLE_REPLY_MS;
          let left;
          while (!samples.has(index) && (left = deadline - now()) > 0) accept(await link.receive(left));
        }
      } catch (error) {
        if (!(error instanceof LinkLost)) throw error;
        await relink();
      }
      fruitless = samples.size > before ? 0 : fruitless + 1;
      if (fruitless === SAMPLE_FRUITLESS_PASSES) break;
    }
    return capture();
  }

  // Neuf chiffres significatifs portent un float32 sans perte.
  const cell = (value) => String(Number(value.toPrecision(9)));

  /** Mêmes colonnes que l'export Sampled Data de VESC Tool. Les blocs perdus sont omis, leur temps est gardé. */
  function sampledCsv(capture) {
    const lines = ["T;I1;I2;I3;V1;V2;V3;I_tot;V_zero;Phase;Status"];
    if (capture.samples.size > 0) {
      let rate = capture.samples.values().next().value.fSw;
      let t = 0;
      for (let index = 0; index < capture.expected; index++) {
        const s = capture.samples.get(index);
        if (s !== undefined) {
          if (s.fSw > 0) rate = s.fSw;
          const cells = [t, s.i1, s.i2, s.i3, s.v1, s.v2, s.v3, s.iFir, s.vZero, s.phaseDeg];
          lines.push(`${cells.map(cell).join(";")};${s.status}`);
        }
        if (rate > 0) t += 1 / rate;
      }
    }
    return lines.join("\n") + "\n";
  }

  /** `sampled_<date>_<heure>_<mode>_dec<N>[_pre<L>].csv`. */
  function sampledFileName(when, modeName, length, decimation) {
    const two = (n) => String(n).padStart(2, "0");
    const date = `${when.getFullYear()}-${two(when.getMonth() + 1)}-${two(when.getDate())}`;
    const time = `${two(when.getHours())}-${two(when.getMinutes())}-${two(when.getSeconds())}`;
    let stem = `sampled_${date}_${time}_${modeName}`;
    if (modeName !== "last") stem += `_dec${decimation}` + (modeName.startsWith("trigger-") ? `_pre${length}` : "");
    return `${stem}.csv`;
  }

  return {
    UART_SERVICE, UART_RX, UART_TX, SAMPLE_MAX_LEN, START_MAX_LEN, SampleMode, CAPTURE_MODES,
    LinkLost, Cancelled, CaptureTimeout, WebBleLink,
    reconnect, firmwareVersion, captureSamples, missing, sampledCsv, sampledFileName,
  };
});
