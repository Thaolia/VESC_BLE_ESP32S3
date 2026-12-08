/* Faux chargeur ROM d'ESP32-S3 pour les tests de esp_flash.js, derrière un faux port Web Serial.
 *
 * Écrit d'après esptool 4.12 (loader.py, targets/esp32s3.py) : il répond comme esptool s'attend à ce
 * que le chargeur réponde, et tests/check_fake_rom.sh le vérifie en le faisant flasher par le vrai
 * esptool. Lancé avec `node tests/fake_rom.js <port TCP> <fichier>`, il écoute sur ce port, déjà en
 * mode chargeur, et écrit le contenu de sa flash dans le fichier quand le client se déconnecte.
 */
"use strict";

const crypto = require("node:crypto");

const FLASH_SIZE = 8 * 1024 * 1024;
const SECTOR = 0x1000;
const CHIP_ID_ESP32S3 = 9;
const UARTDEV_BUF_NO = 0x3fcef14c;
// SPI1 de l'ESP32-S3 : esptool y lit l'identifiant de la flash (commande 0x9F).
const SPI_CMD_REG = 0x60002000;
const SPI_W0_REG = 0x60002058;
// GD25Q64 : fabricant 0xC8, type 0x40, capacité 0x17 = 8 Mo.
const FLASH_ID = 0x1740c8;

// Codes d'erreur du chargeur ROM.
const ROM_INVALID_MESSAGE = 0x05;
const ROM_FAILED_TO_ACT = 0x06;
const ROM_INVALID_CRC = 0x07;

function slipEncode(packet) {
  const out = [0xc0];
  for (const byte of packet) {
    if (byte === 0xc0) out.push(0xdb, 0xdc);
    else if (byte === 0xdb) out.push(0xdb, 0xdd);
    else out.push(byte);
  }
  out.push(0xc0);
  return Buffer.from(out);
}

class FakeRom {
  /**
   * `usbJtag` : la console du chargeur est le port USB natif. `chipId` : identifiant annoncé.
   * Défauts injectables : `muteCommands` (nombre de commandes FLASH_DATA laissées sans réponse),
   * `badChecksums` (nombre de FLASH_DATA refusées), `corruptAt` (adresse d'un octet mal écrit).
   */
  constructor({ usbJtag = true, chipId = CHIP_ID_ESP32S3, muteCommands = 0, badChecksums = 0, corruptAt = -1 } = {}) {
    this.usbJtag = usbJtag;
    this.chipId = chipId;
    this.muteCommands = muteCommands;
    this.badChecksums = badChecksums;
    this.corruptAt = corruptAt;
    this.flash = Buffer.alloc(FLASH_SIZE, 0x5a);
    this.registers = new Map();
    this.downloadMode = false;
    this.boots = 0;
    this.attached = false;
    this.flashParams = null;
    this.log = [];
    this._partial = null;
    this._escape = false;
    this._write = null;     // { offset, blocks, blockSize, next }
    this.onReply = () => {};
  }

  /** Reset de la puce : `download` selon l'état d'IO0 à la sortie du reset. */
  reset(download) {
    this.downloadMode = download;
    this.attached = false;
    this._write = null;
    this._partial = null;
    if (download) {
      this.onReply(Buffer.from("ESP-ROM:esp32s3-20210327\r\nboot:0x0 (DOWNLOAD(USB/UART0))\r\nwaiting for download\r\n"));
    } else {
      this.boots++;
      this.onReply(Buffer.from("ESP-ROM:esp32s3-20210327\r\nboot:0x8 (SPI_FAST_FLASH_BOOT)\r\n"));
    }
  }

  /** Octets reçus sur le port série. */
  receive(bytes) {
    if (!this.downloadMode) return;
    for (const byte of bytes) {
      if (this._partial === null) {
        if (byte === 0xc0) this._partial = [];
      } else if (this._escape) {
        this._escape = false;
        this._partial.push(byte === 0xdc ? 0xc0 : byte === 0xdd ? 0xdb : byte);
      } else if (byte === 0xdb) {
        this._escape = true;
      } else if (byte === 0xc0) {
        if (this._partial.length > 0) {
          const packet = Buffer.from(this._partial);
          this._partial = null;
          this._handle(packet);
        }
      } else {
        this._partial.push(byte);
      }
    }
  }

  _reply(op, value, data, error = 0) {
    const packet = Buffer.alloc(8 + data.length + 4);
    packet[0] = 1;
    packet[1] = op;
    packet.writeUInt16LE(data.length + 4, 2);
    packet.writeUInt32LE(value >>> 0, 4);
    data.copy(packet, 8);
    // Deux octets d'état puis deux réservés.
    packet[8 + data.length] = error === 0 ? 0 : 1;
    packet[8 + data.length + 1] = error;
    this.onReply(slipEncode(packet));
  }

  _readRegister(address) {
    if (address === UARTDEV_BUF_NO) return this.usbJtag ? 4 : 0;
    if (address === SPI_W0_REG) return FLASH_ID;
    return this.registers.get(address) ?? 0;
  }

  _handle(packet) {
    if (packet.length < 8 || packet[0] !== 0) return;
    const op = packet[1];
    const size = packet.readUInt16LE(2);
    const checksum = packet.readUInt32LE(4);
    const data = packet.subarray(8);
    const none = Buffer.alloc(0);
    if (data.length !== size) return this._reply(op, 0, none, ROM_INVALID_MESSAGE);
    this.log.push(op);

    switch (op) {
      case 0x08: // SYNC : huit réponses, valeur non nulle (le stub répond zéro)
        for (let i = 0; i < 8; i++) this._reply(op, 0x20120707, none);
        return;

      case 0x0a: // READ_REG
        return this._reply(op, this._readRegister(data.readUInt32LE(0)), none);

      case 0x09: { // WRITE_REG : adresse, valeur, masque, délai
        const address = data.readUInt32LE(0);
        const mask = data.readUInt32LE(8);
        const old = this.registers.get(address) ?? 0;
        // Une commande SPI lancée par esptool est finie aussitôt : le bit « en cours » ne reste pas.
        const value = address === SPI_CMD_REG ? 0 : ((old & ~mask) | (data.readUInt32LE(4) & mask)) >>> 0;
        this.registers.set(address, value);
        return this._reply(op, 0, none);
      }

      case 0x14: { // GET_SECURITY_INFO : drapeaux, flash_crypt_cnt, 7 key_purposes, chip_id, api_version
        const info = Buffer.alloc(20);
        info.writeUInt32LE(this.chipId, 12);
        return this._reply(op, 0, info);
      }

      case 0x0d: // SPI_ATTACH
        if (data.length !== 8) return this._reply(op, 0, none, ROM_INVALID_MESSAGE);
        this.attached = true;
        return this._reply(op, 0, none);

      case 0x0b: // SPI_SET_PARAMS
        if (data.length !== 24) return this._reply(op, 0, none, ROM_INVALID_MESSAGE);
        this.flashParams = { totalSize: data.readUInt32LE(4) };
        return this._reply(op, 0, none);

      case 0x02: { // FLASH_BEGIN : taille à effacer, blocs, taille de bloc, adresse, chiffré
        if (data.length !== 20 || !this.attached) return this._reply(op, 0, none, ROM_FAILED_TO_ACT);
        const eraseSize = data.readUInt32LE(0);
        const offset = data.readUInt32LE(12);
        if (offset % SECTOR !== 0 || offset + eraseSize > FLASH_SIZE || data.readUInt32LE(16) !== 0) {
          return this._reply(op, 0, none, ROM_FAILED_TO_ACT);
        }
        this.flash.fill(0xff, offset, offset + Math.ceil(eraseSize / SECTOR) * SECTOR);
        this._write = { offset, blocks: data.readUInt32LE(4), blockSize: data.readUInt32LE(8), next: 0 };
        return this._reply(op, 0, none);
      }

      case 0x03: { // FLASH_DATA : longueur, numéro, 0, 0, puis le bloc
        if (this._write === null || data.length < 16) return this._reply(op, 0, none, ROM_FAILED_TO_ACT);
        const length = data.readUInt32LE(0);
        const block = data.subarray(16);
        if (block.length !== length || length !== this._write.blockSize) return this._reply(op, 0, none, ROM_INVALID_MESSAGE);
        if (this.muteCommands > 0) {
          this.muteCommands--;
          return undefined;
        }
        if (this.badChecksums > 0 || block.reduce((state, byte) => state ^ byte, 0xef) !== checksum) {
          this.badChecksums = Math.max(this.badChecksums - 1, 0);
          return this._reply(op, 0, none, ROM_INVALID_CRC);
        }
        // Le chargeur écrit à la suite de ce qu'il a déjà écrit, sans regarder le numéro du bloc.
        const at = this._write.offset + this._write.next * this._write.blockSize;
        if (at + length > FLASH_SIZE) return this._reply(op, 0, none, ROM_FAILED_TO_ACT);
        // Écrire en flash ne peut que mettre des bits à zéro.
        for (let i = 0; i < length; i++) this.flash[at + i] &= block[i];
        if (this.corruptAt >= at && this.corruptAt < at + length) this.flash[this.corruptAt] ^= 0x01;
        this._write.next++;
        return this._reply(op, 0, none);
      }

      case 0x13: { // SPI_FLASH_MD5 : adresse, taille ; 32 caractères hexadécimaux
        const address = data.readUInt32LE(0);
        const length = data.readUInt32LE(4);
        if (!this.attached || address + length > FLASH_SIZE) return this._reply(op, 0, none, ROM_FAILED_TO_ACT);
        const digest = crypto.createHash("md5").update(this.flash.subarray(address, address + length)).digest("hex");
        return this._reply(op, 0, Buffer.from(digest, "ascii"));
      }

      default:
        return this._reply(op, 0, none, ROM_INVALID_MESSAGE);
    }
  }
}

/**
 * `SerialPort` de Web Serial factice, branché sur un FakeRom. DTR et RTS agissent comme sur la carte :
 * par le port USB natif, la séquence d'esptool met en mode chargeur ; par un pont USB-série, la sortie
 * du reset avec IO0 à la masse. `deaf` : la carte ne réagit pas aux signaux (reset manuel nécessaire).
 */
class FakeSerialPort {
  constructor(rom, { deaf = false, busy = false } = {}) {
    this.rom = rom;
    this.deaf = deaf;
    this.busy = busy;
    this.opened = false;
    this.signals = { dataTerminalReady: false, requestToSend: false };
    this._states = [];
    this._controller = null;
    rom.onReply = (bytes) => {
      if (this._controller !== null) this._controller.enqueue(new Uint8Array(bytes));
    };
  }

  getInfo() {
    // Port USB natif : identifiants de l'USB-Serial-JTAG d'Espressif ; sinon ceux d'un pont CP2102.
    return this.rom.usbJtag ? { usbVendorId: 0x303a, usbProductId: 0x1001 } : { usbVendorId: 0x10c4, usbProductId: 0xea60 };
  }

  async open({ baudRate }) {
    if (this.busy) throw new Error("Failed to open serial port.");
    if (baudRate !== 115200) throw new Error(`unexpected baud rate ${baudRate}`);
    this.opened = true;
    this.readable = new ReadableStream({
      start: (controller) => {
        this._controller = controller;
      },
      cancel: () => {
        this._controller = null;
      },
    });
    this.writable = new WritableStream({ write: (chunk) => this.rom.receive(chunk) });
  }

  async close() {
    this.opened = false;
    this._controller = null;
  }

  async setSignals(signals) {
    Object.assign(this.signals, signals);
    const state = `${Number(this.signals.dataTerminalReady)}${Number(this.signals.requestToSend)}`;
    if (this._states.at(-1) === state) return;
    this._states.push(state);
    if (this.deaf) return;
    const tail = (n) => this._states.slice(-n).join(" ");
    if (this.rom.usbJtag) {
      // États (DTR, RTS) successifs de USBJTAGSerialReset.
      if (tail(5) === "00 10 11 01 00") this.rom.reset(true);
      else if (tail(3) === "00 01 00") this.rom.reset(false);
    } else if (state === "00" && this._states.at(-2) === "10") {
      // EN remonte pendant que DTR tient IO0 à la masse.
      if (tail(4) === "01 11 10 00") this.rom.reset(true);
    } else if (tail(3) === "00 01 00") {
      this.rom.reset(false);
    }
  }
}

module.exports = { FakeRom, FakeSerialPort, FLASH_SIZE };

if (require.main === module) {
  const net = require("node:net");
  const fs = require("node:fs");
  const [port, dump] = process.argv.slice(2);
  const rom = new FakeRom({ usbJtag: false });
  rom.downloadMode = true;
  const server = net.createServer((socket) => {
    rom.onReply = (bytes) => socket.write(bytes);
    socket.on("data", (bytes) => rom.receive(bytes));
    socket.on("close", () => {
      fs.writeFileSync(dump, rom.flash);
      server.close();
    });
  });
  server.listen(Number(port), "127.0.0.1", () => console.log("listening"));
}
