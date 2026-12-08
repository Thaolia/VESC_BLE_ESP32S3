/* Loggeur RAM de la passerelle en Web Bluetooth : le régler, le démarrer, rapatrier la trace.
 *
 * La passerelle interroge elle-même le VESC (COMM_GET_VALUES_SELECTIVE, lecture seule) et garde les
 * réponses en mémoire ; cette page ne parle qu'à la passerelle, par son service GATT « loggeur »
 * (main/logger_proto.h), jamais au contrôleur.
 * Script classique, pour que la page se charge aussi depuis file:// ; sous node, module CommonJS.
 * Aucun texte destiné à l'utilisateur ici : comptes rendus et erreurs portent des codes que la page met en mots.
 */
(function (factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else globalThis.Gateway = factory();
})(function () {
  "use strict";

  const SERVICE = "43e6b352-afb7-4253-b978-d2504c47bd48";
  const CONTROL = "43e60001-afb7-4253-b978-d2504c47bd48";
  const STATUS = "43e60002-afb7-4253-b978-d2504c47bd48";
  const DATA = "43e60003-afb7-4253-b978-d2504c47bd48";

  // Constantes de main/logger.h et main/logger_proto.h.
  const PROTO_VERSION = 1;
  const STATUS_FIXED = 40;
  const STAMP_SIZE = 4;
  const CHUNK_HEADER = 4;
  const TIME_UNIT_MS = 0.1;
  const RATE_MAX_HZ = 100;
  const Op = Object.freeze({ START: 1, STOP: 2, CLEAR: 3, READ: 4, CANCEL: 5 });
  const State = Object.freeze({ IDLE: 0, RUNNING: 1, FULL: 2 });
  const FLAG_RING = 1;
  const FLAG_BUFFER = 2;
  const FLAG_SENDING = 4;
  // Dernière erreur de l'état -> code de Refused.
  const ERRORS = Object.freeze({ 1: "command", 2: "no-buffer", 3: "params", 4: "mtu" });

  /*
   * Champs de COMM_GET_VALUES dans l'ordre des bits du masque (commands.c du firmware 6.05) :
   * nom, type (h int16, i int32, B uint8), diviseur ou null pour un entier.
   */
  const FIELDS = Object.freeze([
    [["temp_mos", "h", 1e1]],
    [["temp_motor", "h", 1e1]],
    [["current_motor", "i", 1e2]],
    [["current_in", "i", 1e2]],
    [["id", "i", 1e2]],
    [["iq", "i", 1e2]],
    [["duty_now", "h", 1e3]],
    [["rpm", "i", 1e0]],
    [["v_in", "h", 1e1]],
    [["amp_hours", "i", 1e4]],
    [["amp_hours_charged", "i", 1e4]],
    [["watt_hours", "i", 1e4]],
    [["watt_hours_charged", "i", 1e4]],
    [["tachometer", "i", null]],
    [["tachometer_abs", "i", null]],
    [["fault_code", "B", null]],
    [["position", "i", 1e6]],
    [["vesc_id", "B", null]],
    [["temp_mos_1", "h", 1e1], ["temp_mos_2", "h", 1e1], ["temp_mos_3", "h", 1e1]],
    [["vd", "i", 1e3]],
    [["vq", "i", 1e3]],
    [["status", "B", null]],
  ]);
  const TYPE_SIZE = { h: 2, i: 4, B: 1 };
  const MASK_ALL = 2 ** FIELDS.length - 1;

  function maskOf(names) {
    let mask = 0;
    const known = new Set();
    FIELDS.forEach((group, bit) => {
      for (const [name] of group) {
        known.add(name);
        if (names.includes(name)) mask |= 1 << bit;
      }
    });
    for (const name of names) if (!known.has(name)) throw new RangeError(`unknown realtime field ${name}`);
    return mask;
  }

  // Ce que lit l'analyse des journaux ; le reste ne fait qu'allonger chaque enregistrement.
  const MASK_LEAN = maskOf([
    "v_in", "temp_mos", "temp_motor", "current_motor", "current_in", "id", "iq", "rpm", "duty_now",
    "amp_hours", "watt_hours", "fault_code", "vd", "vq",
  ]);

  /** Taille des valeurs que le VESC renvoie pour ce masque. */
  function valuesSize(mask) {
    let size = 0;
    FIELDS.forEach((group, bit) => {
      if ((mask >>> bit) & 1) for (const [, type] of group) size += TYPE_SIZE[type];
    });
    return size;
  }

  function recordSize(mask) {
    return STAMP_SIZE + valuesSize(mask);
  }

  /** Nombre d'enregistrements que contient un buffer de `bufferSize` octets avec ce masque. */
  function capacityFor(bufferSize, mask) {
    return Math.floor(bufferSize / recordSize(mask));
  }

  // Colonnes d'un journal temps réel de VESC Tool, dans l'ordre du fichier.
  const RT_COLUMNS = Object.freeze([
    "ms_today", "input_voltage", "temp_mos_max", "temp_mos_1", "temp_mos_2", "temp_mos_3", "temp_motor",
    "current_motor", "current_in", "d_axis_current", "q_axis_current", "erpm", "duty_cycle",
    "amp_hours_used", "amp_hours_charged", "watt_hours_used", "watt_hours_charged", "tachometer",
    "tachometer_abs", "encoder_position", "fault_code", "vesc_id", "d_axis_voltage", "q_axis_voltage",
    "ms_today_setup", "amp_hours_setup", "amp_hours_charged_setup", "watt_hours_setup",
    "watt_hours_charged_setup", "battery_level", "battery_wh_tot", "current_in_setup",
    "current_motor_setup", "speed_meters_per_sec", "tacho_meters", "tacho_abs_meters", "num_vescs",
    "ms_today_imu", "roll", "pitch", "yaw", "accX", "accY", "accZ", "gyroX", "gyroY", "gyroZ",
    "gnss_posTime", "gnss_lat", "gnss_lon", "gnss_alt", "gnss_gVel", "gnss_vVel", "gnss_hAcc", "gnss_vAcc",
  ]);
  const VALUES_COLUMNS = Object.freeze({
    input_voltage: "v_in", temp_mos_max: "temp_mos", temp_mos_1: "temp_mos_1", temp_mos_2: "temp_mos_2",
    temp_mos_3: "temp_mos_3", temp_motor: "temp_motor", current_motor: "current_motor",
    current_in: "current_in", d_axis_current: "id", q_axis_current: "iq", erpm: "rpm",
    duty_cycle: "duty_now", amp_hours_used: "amp_hours", amp_hours_charged: "amp_hours_charged",
    watt_hours_used: "watt_hours", watt_hours_charged: "watt_hours_charged", tachometer: "tachometer",
    tachometer_abs: "tachometer_abs", encoder_position: "position", fault_code: "fault_code",
    vesc_id: "vesc_id", d_axis_voltage: "vd", q_axis_voltage: "vq",
  });
  // La passerelle ne lit ni les valeurs « setup », ni l'IMU, ni le GNSS : leurs instants disent
  // « jamais lu », comme dans VESC Tool, et leurs valeurs restent à zéro.
  const NEVER_READ = Object.freeze({ ms_today_setup: -1, ms_today_imu: -1, gnss_posTime: -1 });

  const MS_PER_DAY = 86400000;
  const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10000];
  const DATA_QUIET_MS = 1500;
  const FRUITLESS_PASSES = 3;

  /** `code` vaut "lost", "no-device", "connect-failed" ou "no-service" (passerelle sans loggeur). */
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
      super("download cancelled");
      this.name = "Cancelled";
    }
  }

  /** La passerelle a refusé une commande ; `code` vaut "command", "no-buffer", "params", "mtu" ou "unknown". */
  class Refused extends Error {
    constructor(code) {
      super(`refused: ${code}`);
      this.name = "Refused";
      this.code = code;
    }
  }

  function check(signal) {
    if (signal && signal.aborted) throw new Cancelled();
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(done, ms);
      function done() {
        if (signal) signal.removeEventListener("abort", stop);
        resolve();
      }
      function stop() {
        clearTimeout(timer);
        reject(new Cancelled());
      }
      if (signal) signal.addEventListener("abort", stop, { once: true });
    });
  }

  function decodeStatus(view) {
    if (view.byteLength < STATUS_FIXED) throw new RangeError("status too short");
    const flags = view.getUint8(2);
    let version = "";
    for (let i = STATUS_FIXED; i < view.byteLength; i++) version += String.fromCharCode(view.getUint8(i));
    return {
      protocol: view.getUint8(0),
      state: view.getUint8(1),
      ring: (flags & FLAG_RING) !== 0,
      hasBuffer: (flags & FLAG_BUFFER) !== 0,
      sending: (flags & FLAG_SENDING) !== 0,
      error: view.getUint8(3),
      rateHz: view.getUint16(4, true),
      recordSize: view.getUint16(6, true),
      mask: view.getUint32(8, true),
      capacity: view.getUint32(12, true),
      count: view.getUint32(16, true),
      firstSeq: view.getUint32(20, true),
      nextSeq: view.getUint32(24, true),
      missed: view.getUint32(28, true),
      now: view.getUint32(32, true),
      bufferSize: view.getUint32(36, true),
      version,
    };
  }

  /** Liaison avec le service loggeur d'une passerelle. */
  class LoggerLink {
    constructor(bluetooth) {
      this._bluetooth = bluetooth;
      this._device = null;
      this._control = null;
      this._status = null;
      this._lost = true;
      this._chunks = [];
      this._wake = null;
      this._queue = Promise.resolve();
      this._onData = (event) => {
        const value = event.target.value;
        // Copie : le navigateur peut réutiliser le buffer de l'évènement.
        this._push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice());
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

    /**
     * Laisse l'utilisateur choisir l'appareil ; exige un geste de sa part. Filtre par nom, jamais par
     * service : la passerelle n'annonce pas celui du loggeur. Sans préfixe, tous les appareils à portée.
     */
    async choose(namePrefixes) {
      await this.close();
      const options = { optionalServices: [SERVICE] };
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
      this._chunks = [];
      // Montée avant le premier await : une coupure pendant la mise en place doit laisser la liaison perdue.
      this._lost = false;
      try {
        const server = await this._device.gatt.connect();
        const service = await server.getPrimaryService(SERVICE);
        this._control = await service.getCharacteristic(CONTROL);
        this._status = await service.getCharacteristic(STATUS);
        const data = await service.getCharacteristic(DATA);
        data.addEventListener("characteristicvaluechanged", this._onData);
        await data.startNotifications();
      } catch (error) {
        await this.close();
        // Service absent : un firmware de passerelle d'avant le loggeur.
        throw new LinkLost(error.name === "NotFoundError" ? "no-service" : "connect-failed", error.message);
      }
      if (this._lost) throw new LinkLost("lost");
    }

    /** Coupe la connexion ; interrompt aussi une tentative de connexion en cours. */
    async close() {
      this._lost = true;
      this._control = null;
      this._status = null;
      if (this._device !== null) this._device.gatt.disconnect();
    }

    _onDisconnect() {
      this._lost = true;
      this._push(null);
      if (this.onLost) this.onLost();
    }

    _push(chunk) {
      this._chunks.push(chunk);
      if (this._wake) this._wake();
    }

    /** Une opération GATT à la fois : le navigateur refuse celles qui se chevauchent. */
    _serial(operation) {
      const run = this._queue.then(operation);
      this._queue = run.catch(() => {});
      return run;
    }

    /** État du loggeur ; `readAt` est l'heure locale (ms) à laquelle il a été lu, pour dater les enregistrements. */
    async status() {
      if (this._lost) throw new LinkLost("lost");
      let view;
      try {
        view = await this._serial(() => this._status.readValue());
      } catch (error) {
        this._lost = true;
        throw new LinkLost("lost", error.message);
      }
      const status = decodeStatus(view);
      status.readAt = Date.now();
      return status;
    }

    async _command(bytes) {
      if (this._lost) throw new LinkLost("lost");
      try {
        await this._serial(() => this._control.writeValueWithResponse(Uint8Array.from(bytes)));
      } catch (error) {
        if (this._lost || !this._device.gatt.connected) {
          this._lost = true;
          throw new LinkLost("lost", error.message);
        }
        // Le navigateur ne donne pas le code d'erreur ATT : la raison du refus est dans l'état.
        const status = await this.status();
        throw new Refused(ERRORS[status.error] || "unknown");
      }
    }

    /** Efface puis démarre l'enregistrement. `ring` : écraser les plus anciens au lieu de s'arrêter plein. */
    async start({ mask, rateHz, ring }) {
      await this._command([Op.START, mask & 255, (mask >>> 8) & 255, (mask >>> 16) & 255, mask >>> 24,
        rateHz & 255, rateHz >>> 8, ring ? 1 : 0]);
    }

    async stop() {
      await this._command([Op.STOP]);
    }

    /** Arrête et efface. */
    async clear() {
      await this._command([Op.CLEAR]);
    }

    /** Demande l'envoi de `count` enregistrements à partir du numéro `first`. */
    async read(first, count) {
      this._chunks = [];
      const u32 = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, v >>> 24];
      await this._command([Op.READ, ...u32(first), ...u32(count)]);
    }

    async cancelRead() {
      await this._command([Op.CANCEL]);
    }

    /** Morceau de données suivant, ou null si rien n'arrive en `timeoutMs`. Un seul appelant à la fois. */
    async receiveChunk(timeoutMs) {
      if (this._lost && this._chunks.length === 0) throw new LinkLost("lost");
      if (this._chunks.length === 0) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, timeoutMs);
          this._wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        this._wake = null;
      }
      if (this._chunks.length === 0) return null;
      const chunk = this._chunks.shift();
      if (chunk === null) throw new LinkLost("lost");
      return chunk;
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

  /** Plages [début, longueur] des enregistrements non reçus, à partir de l'index `from`. */
  function missingRanges(have, from) {
    const ranges = [];
    let start = -1;
    for (let i = from; i <= have.length; i++) {
      const lacking = i < have.length && have[i] === 0;
      if (lacking && start < 0) start = i;
      if (!lacking && start >= 0) {
        ranges.push([start, i - start]);
        start = -1;
      }
    }
    return ranges;
  }

  /**
   * Rapatrie les enregistrements présents au moment de l'appel et redemande ceux que la radio a perdus.
   *
   * Le loggeur peut continuer de tourner : la trace s'arrête à ce qu'il contenait au départ. En mode
   * circulaire, ce qu'il écrase avant qu'on l'ait lu est compté dans `overwritten`.
   * `progress(received, count)` est appelé à chaque morceau ; `report(code, count)` dit ce qui se passe
   * en route : "link-lost", "link-back", "missing" avec le nombre d'enregistrements à redemander.
   * `quietMs` : silence après lequel un envoi est tenu pour fini, sa fin s'étant perdue.
   */
  async function download(link, { report = () => {}, progress = () => {}, signal = null, quietMs = DATA_QUIET_MS } = {}) {
    const status = await link.status();
    const { firstSeq: first, count, recordSize: size } = status;
    const data = new Uint8Array(count * size);
    const have = new Uint8Array(count);
    let received = 0;
    let overwritten = 0;
    let fruitless = 0;

    function accept(chunk) {
      const records = (chunk.length - CHUNK_HEADER) / size;
      if (chunk.length < CHUNK_HEADER || !Number.isInteger(records)) return;
      const seq = new DataView(chunk.buffer, chunk.byteOffset).getUint32(0, true);
      for (let i = 0; i < records; i++) {
        // Distance modulo 2^32 : hors de la trace demandée, l'enregistrement est ignoré.
        const index = (seq + i - first) >>> 0;
        if (index >= count || have[index]) continue;
        data.set(chunk.subarray(CHUNK_HEADER + i * size, CHUNK_HEADER + (i + 1) * size), index * size);
        have[index] = 1;
        received++;
      }
      progress(received, count);
    }

    for (let pass = 0; count > 0; pass++) {
      check(signal);
      try {
        // Ce que le loggeur a écrasé depuis le départ ne reviendra pas : inutile de le redemander.
        const gone = ((await link.status()).firstSeq - first) >>> 0;
        overwritten = Math.min(count, gone < 2 ** 31 ? gone : 0);
        const ranges = missingRanges(have, overwritten);
        if (ranges.length === 0) break;
        if (pass > 0) report("missing", ranges.reduce((sum, [, n]) => sum + n, 0));
        const before = received;
        for (const [start, n] of ranges) {
          await link.read((first + start) >>> 0, n);
          for (;;) {
            check(signal);
            const chunk = await link.receiveChunk(quietMs);
            // Silence : la fin de l'envoi s'est perdue. Morceau réduit à son en-tête : fin de l'envoi.
            if (chunk === null || chunk.length === CHUNK_HEADER) break;
            accept(chunk);
          }
        }
        if (received > before) fruitless = 0;
        else if (++fruitless >= FRUITLESS_PASSES) break;
      } catch (error) {
        if (error instanceof Cancelled && link.connected) await link.cancelRead().catch(() => {});
        if (!(error instanceof LinkLost)) throw error;
        check(signal);
        report("link-lost");
        await reconnect(link, report, signal);
      }
    }
    for (let i = 0; i < overwritten; i++) if (have[i]) overwritten--;
    return { status, first, count, recordSize: size, data, have, received, overwritten };
  }

  /** Nombre d'enregistrements manquants d'une trace, hors ceux que le loggeur a écrasés. */
  function missing(trace) {
    return trace.count - trace.received - trace.overwritten;
  }

  /**
   * Enregistrements reçus d'une trace, dans l'ordre : `seq`, `time` (heure locale en ms, déduite de
   * l'horloge de la passerelle lue avec l'état) et `values` (champs du masque, mis à l'échelle).
   */
  function records(trace) {
    const { status, data, have, first, recordSize: size } = trace;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const rows = [];
    for (let index = 0; index < trace.count; index++) {
      if (!have[index]) continue;
      let at = index * size;
      // L'horloge de la passerelle reboucle : l'âge se calcule modulo 2^32.
      const age = (status.now - view.getUint32(at, true)) >>> 0;
      at += STAMP_SIZE;
      const values = {};
      FIELDS.forEach((group, bit) => {
        if (!((status.mask >>> bit) & 1)) return;
        for (const [name, type, scale] of group) {
          // Le VESC envoie ses valeurs en big-endian.
          const raw = type === "h" ? view.getInt16(at) : type === "i" ? view.getInt32(at) : view.getUint8(at);
          values[name] = scale === null ? raw : raw / scale;
          at += TYPE_SIZE[type];
        }
      });
      rows.push({ seq: (first + index) >>> 0, time: status.readAt - age * TIME_UNIT_MS, values });
    }
    return rows;
  }

  function number(value) {
    return Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(10)));
  }

  /**
   * Trace au format des journaux temps réel de VESC Tool : une ligne par enregistrement, datée en
   * millisecondes depuis minuit UTC et croissante même si la trace passe minuit.
   */
  function rtCsv(trace) {
    const rows = records(trace);
    const lines = [RT_COLUMNS.join(";") + ";\n"];
    if (rows.length === 0) return lines[0];
    const msStart = ((rows[0].time % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY;
    for (const row of rows) {
      const cells = { ...NEVER_READ, ms_today: Math.round(msStart + row.time - rows[0].time) };
      for (const [column, key] of Object.entries(VALUES_COLUMNS)) cells[column] = row.values[key] ?? 0;
      lines.push(RT_COLUMNS.map((column) => number(cells[column] ?? 0)).join(";") + ";\n");
    }
    return lines.join("");
  }

  /** Durée couverte, cadence réelle et nombre de trous (intervalle de plus d'une période et demie). */
  function summary(trace) {
    const rows = records(trace);
    if (rows.length < 2) return { rows: rows.length, seconds: 0, rateHz: 0, gaps: 0, start: rows[0]?.time ?? null };
    const seconds = (rows[rows.length - 1].time - rows[0].time) / 1000;
    const period = 1000 / trace.status.rateHz;
    let gaps = 0;
    for (let i = 1; i < rows.length; i++) if (rows[i].time - rows[i - 1].time > 1.5 * period) gaps++;
    return { rows: rows.length, seconds, rateHz: seconds > 0 ? (rows.length - 1) / seconds : 0, gaps, start: rows[0].time };
  }

  function logFileName(when, rateHz) {
    const two = (n) => String(n).padStart(2, "0");
    const date = `${when.getFullYear()}-${two(when.getMonth() + 1)}-${two(when.getDate())}`;
    const time = `${two(when.getHours())}-${two(when.getMinutes())}-${two(when.getSeconds())}`;
    return `vesc_log_${date}_${time}_${rateHz}hz.csv`;
  }

  return {
    SERVICE, CONTROL, STATUS, DATA, PROTO_VERSION, RATE_MAX_HZ, State, FIELDS, MASK_ALL, MASK_LEAN,
    LinkLost, Cancelled, Refused, LoggerLink,
    maskOf, valuesSize, recordSize, capacityFor, decodeStatus, reconnect, download, missing, records,
    rtCsv, summary, logFileName,
  };
});
