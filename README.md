# VescBLEBridge — ESP-IDF (ESP32-S3)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A **transparent** BLE↔UART bridge between a VESC motor controller and the VESC Tool application.
Native **ESP-IDF** port (no Arduino) of the original Arduino/ESP32-C3 version.

🇫🇷 Version française : [docs/README.fr.md](docs/README.fr.md)

## Flash the prebuilt firmware (no build required)

A ready-to-flash, all-in-one image (bootloader + partition table + application) is provided in
[`firmware/VescBLEBridge_esp32s3_merged.bin`](firmware/VescBLEBridge_esp32s3_merged.bin) — no ESP-IDF
installation and no compilation needed.

```bash
pip install esptool
python -m esptool --chip esp32s3 --port /dev/ttyACM0 write-flash 0x0 firmware/VescBLEBridge_esp32s3_merged.bin
```

- Replace `/dev/ttyACM0` with your serial port: `/dev/ttyACM0` or `/dev/ttyUSB0` (Linux/WSL2),
  `COM11` (Windows), `/dev/cu.usbmodem*` (macOS).
- `--port` is a **global** option in esptool v5 — it must come *before* `write-flash`.
- This command targets **esptool v5.x**. With the older **esptool v4.x** bundled inside ESP-IDF ≤ 5.5,
  use the underscore spelling instead: `esptool.py --chip esp32s3 --port /dev/ttyACM0 write_flash 0x0 firmware/VescBLEBridge_esp32s3_merged.bin`.
- No need to pass `--flash-mode` / `--flash-freq` / `--flash-size` at flash time — `merge-bin` already
  wrote them into the image header at `0x0`. Passing different values here could create a mismatch
  between the header and the hardware.
- The merged image is written at `0x0` only and does not touch the NVS partition, so existing BLE bonds
  survive a reflash. If pairing misbehaves after flashing a different firmware, erase flash first:
  `python -m esptool --chip esp32s3 --port /dev/ttyACM0 erase-flash`.

## Architecture

![Architecture](docs/architecture.png)

*Diagram labels are in French; the table below explains each block in English.
Diagram source: [`docs/architecture.drawio`](docs/architecture.drawio), editable in
[draw.io](https://app.diagrams.net/).*

**① VESC → App (UART → BLE notify)**

| Block | Role |
|---|---|
| `uart_rx_task` (prio 11, CPU1) | Reads UART1 (GPIO43/RX) into `s_rx_buf`, pushes into a 4096-byte StreamBuffer (`xStreamBufferSend`, timeout=0 — non-blocking) |
| `notify_task` (prio 10, CPU1) | Reads the StreamBuffer, chunks payload to `MTU − 3`, calls `ble_gatts_notify_custom()` on the NUS TX characteristic |
| `g_notify_sem` (counting semaphore, max 100) | Back-pressure: given by the `BLE_GAP_EVENT_NOTIFY_TX` GAP callback (asynchronous), taken by `notify_task` before each notify |
| NUS TX (`6E400003-…`) | NOTIFY characteristic → VESC Tool (Android/Windows) over BLE, 2M PHY / MTU 512 / DLE 251 |

**② App → VESC (BLE write → UART)**

| Block | Role |
|---|---|
| NUS RX (`6E400002-…`) | WRITE / WRITE_NO_RSP characteristic, written by VESC Tool |
| `gatt_svr_access()` | Flattens the incoming mbuf (`ble_hs_mbuf_to_flat`) into `s_rx_flat_buf` |
| `uart_write_bytes()` | Writes the flattened payload out on UART1 (GPIO44/TX) toward the VESC |

**NimBLE host stack** (`ble_host_task`, CPU0) runs independently of the two data tasks (CPU1) to minimize
NimBLE/UART contention — MTU 512, DLE 251, 2M PHY, Security Manager in Just Works bondable mode with
NVS-persisted bonds.

## NUS characteristics

Source of truth: [`main/bridge_config.h`](main/bridge_config.h) + [`main/gatt_svr.c`](main/gatt_svr.c).

| Characteristic | UUID | Direction | Property |
|---|---|---|---|
| NUS Service | `6E400001-B5A3-F393-E0A9-E50E24DCCA9E` | — | — |
| **RX** (app → VESC) | `6E400002-B5A3-F393-E0A9-E50E24DCCA9E` | BLE → UART | WRITE / WRITE_NO_RSP |
| **TX** (VESC → app) | `6E400003-B5A3-F393-E0A9-E50E24DCCA9E` | UART → BLE | NOTIFY |

⚠ Some third-party tools/docs swap RX and TX — always refer to `bridge_config.h` as the source of truth.

## Target hardware

**ESP32-S3-DevKitC-1, N8R8 variant** (8 MB octal PSRAM, 8 MB QIO flash).

PSRAM is correctly configured in `sdkconfig.defaults` for a clean boot. The bridge itself only uses a
few KB of internal RAM.

## Wiring to the VESC

| ESP32-S3 (GPIO) | VESC (UART port) |
|---|---|
| 5V | 5V |
| GND | GND |
| GPIO44 (TX) | RX |
| GPIO43 (RX) | TX |

> The ESP32 console is routed to the native USB-Serial-JTAG port (`/dev/ttyACM0`), which frees up
> GPIO43/44 (U0TXD/U0RXD) for the VESC link.
>
> If communication doesn't work, check the RX↔TX wiring: some VESC controllers have their pins
> labeled in reverse.

## Boot verification

The serial monitor should print, in order:

1. `Found 8MB PSRAM device` / `SPI SRAM memory test OK` (N8R8 PSRAM detected)
2. `VESC détecté — FW vX.Y — HW: …` (boot-time probe; diagnostic only, 500 ms timeout — the bridge
   keeps working even if no VESC answers)
3. `host synchronisé — début advertising`
4. After a VESC Tool connection: connection handle, then negotiated MTU/DLE/PHY/connection interval

## Build from source

Requires **ESP-IDF v5.5.x** installed in `~/esp/esp-idf` (or `IDF_PATH` pointing to your install).
Under WSL2, expose the USB port with **usbipd-win** before flashing.

```bash
./build.sh build    # compile only
./build.sh flash    # compile + flash (auto-detects the port)
./build.sh monitor  # open the serial monitor
./build.sh fm       # flash + monitor
./build.sh size     # memory footprint analysis
./build.sh clean    # remove build/
```

### Exposing the USB port under WSL2 (usbipd-win)

```powershell
# In PowerShell (Windows)
usbipd list                          # find the board's busid
usbipd attach --wsl --busid 1-2      # replace 1-2 with the right busid
```

The port then appears as `/dev/ttyACM0` or `/dev/ttyUSB0` in WSL2.

### Regenerating the all-in-one firmware

After building, merge bootloader + partition table + app into a single flashable image
(offsets/flags read from `build/flasher_args.json`):

```bash
python -m esptool --chip esp32s3 merge-bin \
  -o firmware/VescBLEBridge_esp32s3_merged.bin \
  --flash-mode dio --flash-freq 80m --flash-size 8MB \
  0x0     build/bootloader/bootloader.bin \
  0x8000  build/partition_table/partition-table.bin \
  0x10000 build/VescBLEBridge.bin
```

## Usage with VESC Tool

1. Power the ESP32-S3 and the VESC
2. Open VESC Tool (mobile or desktop)
3. Scan → look for **"VescBLE_S3"**
4. Connect → use as usual (motor config, real-time data, etc.)

Reconnection after a disconnect is automatic (no reboot required, no scan screen shown to the user).

## Sampled Data capture page (Web Bluetooth)

[`src/web/sampled.html`](src/web/sampled.html) captures the VESC *Sampled Data* (phase currents and
voltages, up to 1600 samples at the control-loop rate) through the bridge, straight from a browser:
no VESC Tool, no install, no build. The page and [`src/web/vesc.js`](src/web/vesc.js) must stay
side by side; they load nothing from the network.

1. Close VESC Tool: the bridge serves one connection at a time.
2. Open the page in **Chrome or Edge** (desktop or Android):
   - online, at <https://thaolia.github.io/VESC_BLE_ESP32S3/> (HTTPS, so it also works on a phone);
   - or offline: open `src/web/sampled.html` directly, or serve the folder with
     `python3 -m http.server -d src/web 8000` and browse to `http://localhost:8000/sampled.html`.
     Web Bluetooth needs a `file://`, `localhost` or HTTPS page.
3. *Connect* → pick **VescBLE_S3** → choose the settings → *Start the capture* → *Save the CSV*.

| Setting | Meaning |
|---|---|
| Now | Capture right away |
| When the motor starts | Capture starts when the motor starts running |
| Around the motor start / the next fault | Whole 1600-sample buffer, with the chosen number of samples kept from *before* the motor start / the next fault |
| Fetch the last capture again | Download again the capture the controller still holds |
| Samples | 1 to 1600 samples, 1599 in *When the motor starts* (firmware 6.05 overwrites the first block of a full-buffer capture there); pre-trigger samples in the two trigger modes |
| Decimation | Keep one control-loop sample out of N (1 to 255) |
| Raw values | ADC counts instead of amperes and volts |
| Longest wait | How long to wait for the capture to fire |

The CSV has the columns of VESC Tool's sampled-data export
(`T;I1;I2;I3;V1;V2;V3;I_tot;V_zero;Phase;Status`) and is named
`sampled_<date>_<time>_<mode>_dec<N>[_pre<L>].csv`. Blocks lost on the way are requested again one
by one; after a dropped link the page reconnects by itself and resumes.

- **Read-only**: the page sends two VESC requests only, `COMM_FW_VERSION` and `COMM_SAMPLE_PRINT`.
  No configuration write, no setpoint.
- **Frame formats are those of VESC firmware 6.05**; the page warns when the controller reports
  another version.
- **Download time** is set by the 115200-baud UART link, not by BLE: a full buffer is about 80 kB,
  i.e. about 7 s.
- **Language**: French for a browser set to French, English for any other language.
- **Publication**: [`.github/workflows/pages.yml`](.github/workflows/pages.yml) publishes `src/web/`
  to GitHub Pages on every push to `main` that touches it. The repository must have Pages enabled
  with *GitHub Actions* as its source (Settings → Pages).
- **Validation status**: used on a real controller through this bridge (MKSESC 75100 V2, firmware
  6.05): three complete 1600-sample captures. Every version is also exercised against a simulated
  controller (protocol and capture logic under Node.js, the whole page in headless Chrome with a
  fake `navigator.bluetooth`); the bilingual version has only been run that way so far.

## License

[MIT](LICENSE)
