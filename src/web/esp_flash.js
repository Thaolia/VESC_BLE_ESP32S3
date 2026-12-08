/* Mise à jour du firmware de la passerelle par le port série USB, en Web Serial.
 *
 * Parle au chargeur ROM de l'ESP32-S3, sans stub : port d'esptool 4.12 (loader.py, reset.py,
 * targets/esp32s3.py, et le chemin `write_flash --no-stub` de cmds.py). Avant de changer une trame
 * ou un délai, relire ces fichiers.
 * Script classique, pour que la page se charge aussi depuis file:// ; sous node, module CommonJS.
 * Aucun texte destiné à l'utilisateur ici : comptes rendus et erreurs portent des codes que la page met en mots.
 */
(function (factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else globalThis.EspFlash = factory();
})(function () {
  "use strict";

  // Commandes du chargeur (loader.py).
  const Cmd = Object.freeze({
    FLASH_BEGIN: 0x02,
    FLASH_DATA: 0x03,
    SYNC: 0x08,
    WRITE_REG: 0x09,
    READ_REG: 0x0a,
    SPI_SET_PARAMS: 0x0b,
    SPI_ATTACH: 0x0d,
    SPI_FLASH_MD5: 0x13,
    GET_SECURITY_INFO: 0x14,
  });
  const ROM_BAUD = 115200;
  const FLASH_WRITE_SIZE = 0x400;
  const FLASH_SECTOR_SIZE = 0x1000;
  const CHECKSUM_MAGIC = 0xef;
  const DEFAULT_TIMEOUT_MS = 3000;
  const SYNC_TIMEOUT_MS = 100;
  const MD5_TIMEOUT_MS_PER_MB = 8000;
  const ERASE_TIMEOUT_MS_PER_MB = 30000;
  const CONNECT_ATTEMPTS = 7;
  const WRITE_BLOCK_ATTEMPTS = 3;

  // targets/esp32s3.py.
  const ESP32S3_CHIP_ID = 9;
  const USB_VENDOR_ESPRESSIF = 0x303a;
  const USB_JTAG_SERIAL_PID = 0x1001;
  const UARTDEV_BUF_NO = 0x3fcef14c;
  const UARTDEV_BUF_NO_USB_JTAG_SERIAL = 4;
  const RTC_CNTL_WDTCONFIG0_REG = 0x60008098;
  const RTC_CNTL_WDTWPROTECT_REG = 0x600080b0;
  const RTC_CNTL_WDT_WKEY = 0x50d83aa1;
  const RTC_CNTL_SWD_CONF_REG = 0x600080b4;
  const RTC_CNTL_SWD_AUTO_FEED_EN = 0x80000000;
  const RTC_CNTL_SWD_WPROTECT_REG = 0x600080b8;
  const RTC_CNTL_SWD_WKEY = 0x8f1d312a;
  const RTC_CNTL_OPTION1_REG = 0x6000812c;
  const RTC_CNTL_FORCE_DOWNLOAD_BOOT_MASK = 1;

  // Format des images ESP-IDF (esp_image_format.h, esp_app_desc.h).
  const IMAGE_MAGIC = 0xe9;
  const APP_DESC_OFFSET = 32;
  const APP_DESC_MAGIC = 0xabcd5432;
  // Table de partitions du projet (CONFIG_PARTITION_TABLE_SINGLE_APP_LARGE) : application à 0x10000, 1500 Ko.
  const APP_ADDRESS = 0x10000;
  const APP_MAX_SIZE = 1500 * 1024;
  // Table de partitions d'une image complète (esp_partition.h) : entrées de 32 octets, magic AA 50.
  const PARTITION_TABLE_ADDRESS = 0x8000;
  const PARTITION_TABLE_SIZE = 0xc00;
  const PARTITION_MAGIC = 0x50aa;
  const PARTITION_TYPE_DATA = 1;

  /**
   * `code` : "not-image", "wrong-chip", "not-app", "no-table", "too-large" pour un fichier refusé ; "port" (port série
   * inutilisable), "no-sync" (le chargeur ne répond pas), "wrong-device" (ce n'est pas un ESP32-S3),
   * "timeout", "rom-error" (refus du chargeur, `detail` = son code), "md5-mismatch" pendant l'écriture.
   */
  class FlashError extends Error {
    constructor(code, detail = "") {
      super(detail === "" ? code : `${code}: ${detail}`);
      this.name = "FlashError";
      this.code = code;
      this.detail = detail;
    }
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function text(bytes, offset, length) {
    let out = "";
    for (let i = offset; i < offset + length && bytes[i] !== 0; i++) out += String.fromCharCode(bytes[i]);
    return out;
  }

  function appDescription(bytes, imageOffset) {
    const at = imageOffset + APP_DESC_OFFSET;
    if (bytes.length < at + 256 || bytes[imageOffset] !== IMAGE_MAGIC) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(at, true) !== APP_DESC_MAGIC) return null;
    // esp_app_desc_t : magic, secure_version, reserv1[2], version[32], project_name[32], time[16], date[16], idf_ver[32].
    return {
      version: text(bytes, at + 16, 32),
      project: text(bytes, at + 48, 32),
      time: text(bytes, at + 80, 16),
      date: text(bytes, at + 96, 16),
      idf: text(bytes, at + 112, 32),
    };
  }

  /** Partitions de données (nvs, phy_init…) de la table d'une image complète : [début, fin) de chacune. */
  function dataPartitions(bytes) {
    if (bytes.length < PARTITION_TABLE_ADDRESS + PARTITION_TABLE_SIZE) throw new FlashError("no-table");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const ranges = [];
    let at = PARTITION_TABLE_ADDRESS;
    for (; at < PARTITION_TABLE_ADDRESS + PARTITION_TABLE_SIZE; at += 32) {
      if (view.getUint16(at, true) !== PARTITION_MAGIC) break;
      if (bytes[at + 2] === PARTITION_TYPE_DATA) {
        const offset = view.getUint32(at + 4, true);
        ranges.push([offset, offset + view.getUint32(at + 8, true)]);
      }
    }
    if (at === PARTITION_TABLE_ADDRESS) throw new FlashError("no-table");
    return ranges;
  }

  /**
   * Plages de l'image complète à écrire : tout sauf les partitions de données. Elles gardent ce que la
   * passerelle y a mis (appairages Bluetooth en nvs) au lieu des 0xFF dont `merge-bin` comble ce trou.
   */
  function writableSegments(length, skipped) {
    let segments = [[0, length]];
    for (const [start, end] of skipped) {
      segments = segments.flatMap(([from, to]) =>
        end <= from || start >= to ? [[from, to]] : [[from, start], [end, to]].filter(([a, b]) => b > a),
      );
    }
    return segments;
  }

  /**
   * Dit ce qu'est un fichier de firmware et où il s'écrit : `kind` "app" (application seule, à 0x10000)
   * ou "merged" (bootloader, table de partitions et application, à 0x0). `segments` : plages [début, fin)
   * du fichier à écrire, à `address` + début. Lève FlashError s'il n'est pas une image ESP32-S3 contenant
   * une application.
   */
  function inspectImage(bytes) {
    if (bytes.length < 24 || bytes[0] !== IMAGE_MAGIC) throw new FlashError("not-image");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint16(12, true) !== ESP32S3_CHIP_ID) throw new FlashError("wrong-chip", String(view.getUint16(12, true)));
    // Quartet haut de l'octet 3 : 0 = 1 Mo, 1 = 2 Mo, 2 = 4 Mo, 3 = 8 Mo…
    const flashSize = 0x100000 << (bytes[3] >> 4);
    let kind = "app";
    let app = appDescription(bytes, 0);
    if (app === null) {
      kind = "merged";
      app = appDescription(bytes, APP_ADDRESS);
    }
    if (app === null) throw new FlashError("not-app");
    const appSize = kind === "app" ? bytes.length : bytes.length - APP_ADDRESS;
    if (appSize > APP_MAX_SIZE || bytes.length > flashSize) throw new FlashError("too-large", String(bytes.length));
    const segments = kind === "app" ? [[0, bytes.length]] : writableSegments(bytes.length, dataPartitions(bytes));
    return { kind, address: kind === "app" ? APP_ADDRESS : 0, size: bytes.length, flashSize, segments, ...app };
  }

  /* MD5 (RFC 1321) : le chargeur ROM ne sait vérifier la flash qu'avec lui, et SubtleCrypto ne l'a pas. */
  const MD5_SHIFT = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0);

  function md5(bytes) {
    const padded = new Uint8Array((((bytes.length + 8) >> 6) + 1) << 6);
    padded.set(bytes);
    padded[bytes.length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(padded.length - 8, (bytes.length << 3) >>> 0, true);
    view.setUint32(padded.length - 4, Math.floor(bytes.length / 2 ** 29), true);
    const state = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
    for (let block = 0; block < padded.length; block += 64) {
      let [a, b, c, d] = state;
      for (let i = 0; i < 64; i++) {
        let f;
        let g;
        if (i < 16) [f, g] = [(b & c) | (~b & d), i];
        else if (i < 32) [f, g] = [(d & b) | (~d & c), (5 * i + 1) % 16];
        else if (i < 48) [f, g] = [b ^ c ^ d, (3 * i + 5) % 16];
        else [f, g] = [c ^ (b | ~d), (7 * i) % 16];
        const sum = (a + f + MD5_K[i] + view.getUint32(block + 4 * g, true)) >>> 0;
        const shift = MD5_SHIFT[(i >> 4) * 4 + (i % 4)];
        [a, d, c, b] = [d, c, b, (b + ((sum << shift) | (sum >>> (32 - shift)))) >>> 0];
      }
      state[0] = (state[0] + a) >>> 0;
      state[1] = (state[1] + b) >>> 0;
      state[2] = (state[2] + c) >>> 0;
      state[3] = (state[3] + d) >>> 0;
    }
    const out = new DataView(new ArrayBuffer(16));
    state.forEach((word, i) => out.setUint32(4 * i, word, true));
    return Array.from(new Uint8Array(out.buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  function slipEncode(packet) {
    const out = [0xc0];
    for (const byte of packet) {
      if (byte === 0xc0) out.push(0xdb, 0xdc);
      else if (byte === 0xdb) out.push(0xdb, 0xdd);
      else out.push(byte);
    }
    out.push(0xc0);
    return Uint8Array.from(out);
  }

  /** Découpe le flux reçu en paquets SLIP ; ce qui précède un début de paquet (journal de démarrage) est ignoré. */
  class SlipDecoder {
    constructor() {
      this._packet = null;
      this._escape = false;
    }

    feed(bytes) {
      const packets = [];
      for (const byte of bytes) {
        if (this._packet === null) {
          if (byte === 0xc0) this._packet = [];
        } else if (this._escape) {
          this._escape = false;
          this._packet.push(byte === 0xdc ? 0xc0 : byte === 0xdd ? 0xdb : byte);
        } else if (byte === 0xdb) {
          this._escape = true;
        } else if (byte === 0xc0) {
          // Deux délimiteurs de suite : fin d'un paquet et début du suivant, pas un paquet vide.
          if (this._packet.length > 0) {
            packets.push(Uint8Array.from(this._packet));
            this._packet = null;
          }
        } else {
          this._packet.push(byte);
        }
      }
      return packets;
    }
  }

  function words(...values) {
    const out = new Uint8Array(4 * values.length);
    const view = new DataView(out.buffer);
    values.forEach((value, i) => view.setUint32(4 * i, value >>> 0, true));
    return out;
  }

  function concat(a, b) {
    const out = new Uint8Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  }

  /**
   * Dialogue avec le chargeur ROM sur un `SerialPort` de Web Serial.
   * Séquence : `connect()`, `writeFlash()`, `reboot()`, et `close()` dans tous les cas.
   */
  class RomLoader {
    constructor(port) {
      this._port = port;
      this._reader = null;
      this._pump = null;
      this._decoder = new SlipDecoder();
      this._packets = [];
      this._wake = null;
      this._failed = null;
      this._dtr = false;
      this.usbJtagSerial = false;
    }

    async _open() {
      try {
        await this._port.open({ baudRate: ROM_BAUD });
      } catch (error) {
        throw new FlashError("port", error.message);
      }
      this._failed = null;
      this._reader = this._port.readable.getReader();
      this._pump = (async () => {
        try {
          for (;;) {
            const { value, done } = await this._reader.read();
            if (done) break;
            for (const packet of this._decoder.feed(value)) this._packets.push(packet);
            if (this._wake) this._wake();
          }
        } catch (error) {
          this._failed = error;
          if (this._wake) this._wake();
        }
      })();
    }

    /** Libère le port ; sans effet s'il est déjà fermé. */
    async close() {
      if (this._reader === null) return;
      const reader = this._reader;
      this._reader = null;
      await reader.cancel().catch(() => {});
      await this._pump;
      reader.releaseLock();
      await this._port.close().catch(() => {});
    }

    async _write(bytes) {
      const writer = this._port.writable.getWriter();
      try {
        await writer.write(bytes);
      } catch (error) {
        throw new FlashError("port", error.message);
      } finally {
        writer.releaseLock();
      }
    }

    /** Paquet SLIP suivant, ou null si rien n'arrive en `timeoutMs`. */
    async _read(timeoutMs) {
      if (this._packets.length === 0 && this._failed === null) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, timeoutMs);
          this._wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        this._wake = null;
      }
      if (this._packets.length > 0) return this._packets.shift();
      if (this._failed !== null) throw new FlashError("port", this._failed.message);
      return null;
    }

    _flushInput() {
      this._packets = [];
      this._decoder = new SlipDecoder();
    }

    /** Envoie une commande et attend la réponse du même numéro : { value, data }. */
    async _command(op, data, checksum = 0, timeoutMs = DEFAULT_TIMEOUT_MS) {
      const header = new Uint8Array(8);
      const view = new DataView(header.buffer);
      view.setUint8(1, op);
      view.setUint16(2, data.length, true);
      view.setUint32(4, checksum, true);
      await this._write(slipEncode(concat(header, data)));
      const deadline = performance.now() + timeoutMs;
      for (;;) {
        const packet = await this._read(Math.max(deadline - performance.now(), 0));
        if (packet === null) throw new FlashError("timeout", `0x${op.toString(16)}`);
        if (packet.length < 8 || packet[0] !== 1 || packet[1] !== op) continue;
        const reply = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
        return { value: reply.getUint32(4, true), data: packet.subarray(8) };
      }
    }

    /** Comme `_command`, et lève FlashError si le chargeur refuse. Renvoie les données, ou la valeur s'il n'y en a pas. */
    async _check(op, data, { checksum = 0, replySize = 0, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
      const { value, data: reply } = await this._command(op, data, checksum, timeoutMs);
      // Deux octets d'état suivent les données ; le chargeur ROM en ajoute deux réservés, ignorés.
      if (reply.length < replySize + 2) {
        if (reply.length >= 2 && reply[0] !== 0) throw new FlashError("rom-error", String(reply[1]));
        throw new FlashError("rom-error", "short reply");
      }
      if (reply[replySize] !== 0) throw new FlashError("rom-error", String(reply[replySize + 1]));
      return replySize > 0 ? reply.subarray(0, replySize) : value;
    }

    _readReg(address) {
      return this._check(Cmd.READ_REG, words(address));
    }

    _writeReg(address, value, mask = 0xffffffff) {
      return this._check(Cmd.WRITE_REG, words(address, value, mask, 0));
    }

    async _setDtr(state) {
      this._dtr = state;
      await this._port.setSignals({ dataTerminalReady: state });
    }

    /** Windows ne propage DTR qu'au changement de RTS : le réécrire à chaque fois, comme esptool. */
    async _setRts(state) {
      await this._port.setSignals({ requestToSend: state });
      await this._port.setSignals({ dataTerminalReady: this._dtr });
    }

    /** ClassicReset : pont USB-série dont DTR et RTS pilotent IO0 et EN. */
    async _classicReset(delayMs) {
      await this._setDtr(false);
      await this._setRts(true);
      await sleep(100);
      await this._setDtr(true);
      await this._setRts(false);
      await sleep(delayMs);
      await this._setDtr(false);
    }

    /** USBJTAGSerialReset : port USB natif de l'ESP32-S3. */
    async _usbJtagReset() {
      await this._setRts(false);
      await this._setDtr(false);
      await sleep(100);
      await this._setDtr(true);
      await this._setRts(false);
      await sleep(100);
      await this._setRts(true);
      await this._setDtr(false);
      await this._setRts(true);
      await sleep(100);
      await this._setDtr(false);
      await this._setRts(false);
    }

    async _sync() {
      const data = new Uint8Array(36).fill(0x55);
      data.set([0x07, 0x07, 0x12, 0x20]);
      await this._command(Cmd.SYNC, data, 0, SYNC_TIMEOUT_MS);
      // Le chargeur répond huit fois ; laisser passer les sept autres réponses.
      for (let i = 0; i < 7; i++) {
        if ((await this._read(SYNC_TIMEOUT_MS)) === null) break;
      }
    }

    /**
     * Passe la puce en mode chargeur et s'assure que c'est un ESP32-S3.
     * Lève FlashError "no-sync" si le chargeur ne répond pas (carte à mettre en mode chargeur à la main).
     */
    async connect() {
      await this._open();
      const info = this._port.getInfo();
      const native = info.usbVendorId === USB_VENDOR_ESPRESSIF && info.usbProductId === USB_JTAG_SERIAL_PID;
      const resets = native ? [() => this._usbJtagReset()] : [() => this._classicReset(50), () => this._classicReset(550)];
      let synced = false;
      for (let attempt = 0; attempt < CONNECT_ATTEMPTS && !synced; attempt++) {
        try {
          await resets[attempt % resets.length]();
        } catch (error) {
          throw new FlashError("port", error.message);
        }
        for (let i = 0; i < 5 && !synced; i++) {
          this._flushInput();
          try {
            await this._sync();
            synced = true;
          } catch (error) {
            if (!(error instanceof FlashError) || error.code !== "timeout") throw error;
            await sleep(50);
          }
        }
      }
      if (!synced) throw new FlashError("no-sync");
      this._flushInput();

      // get_security_info : drapeaux, flash_crypt_cnt, sept key_purposes, chip_id, api_version.
      const security = await this._check(Cmd.GET_SECURITY_INFO, new Uint8Array(0), { replySize: 20 });
      const chipId = new DataView(security.buffer, security.byteOffset, security.byteLength).getUint32(12, true);
      if (chipId !== ESP32S3_CHIP_ID) throw new FlashError("wrong-device", String(chipId));

      // Par le port USB natif, les watchdogs RTC et SWD ne sont pas remis à zéro et couperaient l'écriture.
      this.usbJtagSerial = ((await this._readReg(UARTDEV_BUF_NO)) & 0xff) === UARTDEV_BUF_NO_USB_JTAG_SERIAL;
      if (this.usbJtagSerial) {
        await this._writeReg(RTC_CNTL_WDTWPROTECT_REG, RTC_CNTL_WDT_WKEY);
        await this._writeReg(RTC_CNTL_WDTCONFIG0_REG, 0);
        await this._writeReg(RTC_CNTL_WDTWPROTECT_REG, 0);
        await this._writeReg(RTC_CNTL_SWD_WPROTECT_REG, RTC_CNTL_SWD_WKEY);
        const conf = await this._readReg(RTC_CNTL_SWD_CONF_REG);
        await this._writeReg(RTC_CNTL_SWD_CONF_REG, (conf | RTC_CNTL_SWD_AUTO_FEED_EN) >>> 0);
        await this._writeReg(RTC_CNTL_SWD_WPROTECT_REG, 0);
      }
      // Le chargeur ROM n'active la flash SPI que sur demande ; le second mot est « is_legacy » et réservé.
      await this._check(Cmd.SPI_ATTACH, words(0, 0));
    }

    /**
     * Efface puis écrit chaque plage `{ address, data }` (adresse multiple de 4096), et vérifie par MD5 ce
     * que la flash contient. `report(code)` : "erase" et "write" pour chaque plage, puis "verify".
     * `progress(written, total)` à chaque bloc, sur l'ensemble des plages.
     * Pas d'abandon possible : une écriture interrompue laisse la passerelle sans firmware valide.
     */
    async writeFlash(regions, flashSize, { report = () => {}, progress = () => {} } = {}) {
      // Sans stub, chaque plage est complétée à un multiple de 4 octets, et son dernier bloc par des 0xFF.
      const padded = regions.map(({ address, data }) => {
        if (address % FLASH_SECTOR_SIZE !== 0) throw new RangeError("address must be sector aligned");
        const bytes = new Uint8Array(Math.ceil(data.length / 4) * 4).fill(0xff);
        bytes.set(data);
        return { address, bytes };
      });
      const total = padded.reduce((sum, { bytes }) => sum + bytes.length, 0);
      let written = 0;

      await this._check(Cmd.SPI_SET_PARAMS, words(0, flashSize, 64 * 1024, FLASH_SECTOR_SIZE, 256, 0xffff));
      for (const { address, bytes } of padded) {
        report("erase");
        await this._writeRegion(address, bytes);
        written = await this._writeBlocks(bytes, written, total, report, progress);
      }

      report("verify");
      for (const { address, bytes } of padded) {
        const reply = await this._check(Cmd.SPI_FLASH_MD5, words(address, bytes.length, 0, 0), {
          replySize: 32,
          timeoutMs: Math.max(DEFAULT_TIMEOUT_MS, (MD5_TIMEOUT_MS_PER_MB * bytes.length) / 1e6),
        });
        if (String.fromCharCode(...reply) !== md5(bytes)) throw new FlashError("md5-mismatch", `0x${address.toString(16)}`);
      }
    }

    /** FLASH_BEGIN : le chargeur ROM efface toute la plage avant de répondre ; le cinquième mot dit « non chiffré ». */
    async _writeRegion(address, bytes) {
      const blocks = Math.ceil(bytes.length / FLASH_WRITE_SIZE);
      await this._check(Cmd.FLASH_BEGIN, words(bytes.length, blocks, FLASH_WRITE_SIZE, address, 0), {
        timeoutMs: Math.max(DEFAULT_TIMEOUT_MS, (ERASE_TIMEOUT_MS_PER_MB * bytes.length) / 1e6),
      });
    }

    /** Envoie les blocs d'une plage ouverte par `_writeRegion` ; renvoie le total écrit depuis le début. */
    async _writeBlocks(padded, written, total, report, progress) {
      const blocks = Math.ceil(padded.length / FLASH_WRITE_SIZE);
      report("write");
      for (let seq = 0; seq < blocks; seq++) {
        const block = new Uint8Array(FLASH_WRITE_SIZE).fill(0xff);
        block.set(padded.subarray(seq * FLASH_WRITE_SIZE, (seq + 1) * FLASH_WRITE_SIZE));
        const checksum = block.reduce((state, byte) => state ^ byte, CHECKSUM_MAGIC);
        const data = concat(words(block.length, seq, 0, 0), block);
        for (let attempt = 1; ; attempt++) {
          try {
            await this._check(Cmd.FLASH_DATA, data, { checksum });
            break;
          } catch (error) {
            if (!(error instanceof FlashError) || error.code === "port" || attempt >= WRITE_BLOCK_ATTEMPTS) throw error;
            // Une réponse en retard du bloc précédent ne doit pas passer pour celle du nouvel essai.
            this._flushInput();
          }
        }
        progress(written + Math.min((seq + 1) * FLASH_WRITE_SIZE, padded.length), total);
      }
      return written + padded.length;
    }

    /** Redémarre la puce sur le firmware écrit (hard_reset de targets/esp32s3.py). */
    async reboot() {
      // Sans cela la puce peut rester en mode chargeur après le reset.
      await this._writeReg(RTC_CNTL_OPTION1_REG, 0, RTC_CNTL_FORCE_DOWNLOAD_BOOT_MASK).catch(() => {});
      try {
        await this._setRts(true);
        await sleep(100);
        await this._setRts(false);
      } catch (error) {
        throw new FlashError("port", error.message);
      }
    }
  }

  /**
   * Écrit le firmware `bytes` par le port série `port` et redémarre la passerelle. Les partitions de
   * données d'une image complète ne sont pas écrites : les appairages Bluetooth restent.
   * `report(code)` : "connect", "erase", "write" (une paire par plage), "verify", "reboot". `progress(written, total)`.
   * Renvoie ce que `inspectImage` dit du fichier. Le port est refermé dans tous les cas.
   */
  async function update(port, bytes, { report = () => {}, progress = () => {} } = {}) {
    const image = inspectImage(bytes);
    const loader = new RomLoader(port);
    try {
      report("connect");
      await loader.connect();
      const regions = image.segments.map(([start, end]) => ({ address: image.address + start, data: bytes.subarray(start, end) }));
      await loader.writeFlash(regions, image.flashSize, { report, progress });
      report("reboot");
      await loader.reboot();
    } finally {
      await loader.close();
    }
    return image;
  }

  return { FlashError, RomLoader, SlipDecoder, inspectImage, md5, slipEncode, update, APP_ADDRESS };
});
