# VescBLEBridge — ESP-IDF (ESP32-S3)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A **transparent** BLE↔UART bridge between a VESC motor controller and the VESC Tool application.
Native **ESP-IDF** port (no Arduino) of the original Arduino/ESP32-C3 version.

🇫🇷 Version française : [docs/README.fr.md](docs/README.fr.md)

## Flash the prebuilt firmware (no build required)

A ready-to-flash, all-in-one image (bootloader + partition table + application) is provided in
[`firmware/VescBLEBridge_esp32s3_merged.bin`](firmware/VescBLEBridge_esp32s3_merged.bin) — no ESP-IDF
installation and no compilation needed. It includes the RAM logger, which has run on the board
only briefly so far (see [RAM logger](#ram-logger)); the bridge without it is in the history, at commit `952a7af`.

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
- Written at `0x0`, the merged image **erases the NVS partition** (`0x9000`–`0xFFFF` is filled with
  `0xFF` in the image), so BLE bonds are lost: on Windows, remove the device from the Bluetooth
  settings and pair again. To keep them, flash the application alone instead
  (`write-flash 0x10000 build/VescBLEBridge.bin`), or use the firmware update page below, which skips
  the data partitions of the merged image. If pairing misbehaves after flashing a different firmware,
  erase flash first: `python -m esptool --chip esp32s3 --port /dev/ttyACM0 erase-flash`.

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

**③ RAM logger (gateway ↔ VESC, then gateway → browser)**

| Block | Role |
|---|---|
| `poll_task` (prio 9, CPU1) | Woken by an `esp_timer` at the chosen rate; sends one `COMM_GET_VALUES_SELECTIVE` request, never in the middle of a frame a BLE client is writing |
| `logger_port_rx()` | While the logger listens, `uart_rx_task` hands it the UART stream: frames are split (`vesc_frame.c`), the reply the logger is waiting for is stored, everything else goes to the StreamBuffer untouched and in order. Logger stopped: the raw path above, unchanged |
| PSRAM buffer (6 MB) | Fixed-size records: reception time + the values as the VESC sent them (`logger.c`) |
| Logger GATT service (`43E6B352-…`) | Command (WRITE), status (READ), data (NOTIFY) — `logger_proto.c`, `logger_svc.c` |
| `send_task` (prio 8, CPU1) | Sends the trace as notifications, paced by the free mbufs so bridge traffic goes first |

**NimBLE host stack** (`ble_host_task`, CPU0) runs independently of the data tasks (CPU1) to minimize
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
few KB of internal RAM; the RAM logger takes 6 MB of the PSRAM at start-up, and the gateway works
as a plain bridge if that allocation fails.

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
   - online, at <https://thaolia.github.io/VESC_BLE_ESP32S3/sampled.html> (HTTPS, so it also works
     on a phone); <https://thaolia.github.io/VESC_BLE_ESP32S3/> lists the three tools;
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

## Sampled Data analysis page

[`src/web/analysis.html`](src/web/analysis.html) (online:
<https://thaolia.github.io/VESC_BLE_ESP32S3/analysis.html>) opens `sampled_*.csv` captures, from the
capture page or exported by VESC Tool, draws them and says what they show. It needs no Bluetooth and
no serial port: the files are read in the browser and nothing leaves the computer. Add the motor
configuration exported by VESC Tool (`MCConfiguration` XML) to compare the flux and to place the
Hall-to-observer blend zone.

- **Charts**, on a shared time axis: speed (with the blend zone), angle step off the trend (±30°
  jump threshold), currents in the controller's frame, phase currents, phase voltages, and the
  estimated angle minus the back-EMF angle where the bridge is off. Drag to zoom, point to read.
- **Findings**, each tagged *measured*, *consistency check* or *not measurable here* (the blend
  zone's bounds are said to come from the firmware code): integrity, sensor noise, take-off, angle jumps, time spent in the blend zone,
  observer angle offset and flux from the back-EMF, resistance check. A table compares every open
  capture.
- **What it cannot say**: with the bridge on, a capture holds the angle the controller used, not the
  rotor's. An angle jump shows; the angle error itself is only measured while coasting with the
  bridge off. The blend zone is read from the firmware 6.05 code (`foc_correct_hall`), not measured.
- [`src/web/analysis.js`](src/web/analysis.js) is a port of `sampled.py` from the analysis project
  (`optimize_VESC_settings`, private), whose tests compare both on real captures, including mirrored
  copies turning the other way. Here, `tests/test_analysis.js` checks it on synthetic captures.
- **Validation status**: checked against the Python on six real captures, and driven in headless
  Chrome with them, in French and English, at desktop and phone width. Used by hand on the published
  page on 2026-12-09: works as described.

## RAM logger

The gateway can poll the controller by itself and keep the realtime values in its PSRAM: nothing to
keep connected during the ride, and the 115200-baud link is used at a steady rate instead of
depending on the radio. The trace is downloaded afterwards as a VESC Tool realtime log (CSV).

Page: [`src/web/logger.html`](src/web/logger.html) (online:
<https://thaolia.github.io/VESC_BLE_ESP32S3/logger.html>), with
[`src/web/gateway.js`](src/web/gateway.js) and [`src/web/plate.css`](src/web/plate.css) beside it.

1. *Connect* → pick **VescBLE_S3**. The page shows what the logger holds and whether it is running.
2. Choose the rate, the values and what happens when the memory is full, then *Start recording*.
   The page can be closed and the phone taken away: the gateway keeps recording.
3. Back in range: *Connect*, *Stop* (or not: a running logger can be read), *Download the trace*,
   *Save the CSV*. The trace stays in the gateway until *Erase*, a new start, or power-off.

| Setting | Meaning |
|---|---|
| Readings per second | 1 to 100 |
| Those the analysis reads | 14 values, 49 bytes per reading: currents, voltages, speed, duty cycle, temperatures, energy, fault |
| Every realtime value | 22 values, 77 bytes per reading |
| When the memory is full: Stop | Recording stops; the start of the ride is kept |
| When the memory is full: Keep recording | Ring buffer: the oldest readings are overwritten |

Recording time with the 6 MB buffer:

| | 10 Hz | 20 Hz | 50 Hz | 100 Hz |
|---|---|---|---|---|
| 14 values (128 397 readings) | 3 h 34 min | 1 h 47 min | 42 min 48 s | 21 min 24 s |
| 22 values (81 707 readings) | 2 h 16 min | 1 h 08 min | 27 min 14 s | 13 min 37 s |

- **Read-only**: the logger sends one VESC request, `COMM_GET_VALUES_SELECTIVE`. No configuration
  write, no setpoint. The page itself never talks to the controller, only to the gateway.
- **RAM only**: the trace is lost when the gateway loses power. The logger never starts by itself.
- **Sharing the link**: VESC Tool or the Sampled Data page keep working while the logger runs; each
  reading costs 65 bytes of UART traffic (93 with every value), so 100 Hz uses 56 % (81 %) of the
  115200-baud link and leaves little for anything else. A reading the controller did not answer in
  time is counted (*No reply*) and shows as a gap in the trace, never as an invented row. A client
  that polls with the very same request and mask as the logger may see some of its replies taken.
- **Timestamps** are taken by the gateway when each reply arrives (0.1 ms steps) and turned into
  wall-clock time by the page from the gateway's clock at download time.
- **Download**: readings travel as notifications carrying their sequence number; the page asks
  again for what the radio lost and reconnects by itself after a dropped link. What a ring buffer
  overwrote before it was read is reported apart.
- A computer or phone that already knew the gateway may have cached its services (the firmware
  sends no *Service Changed*): if the page says the firmware has no logger right after an update,
  turn Bluetooth off and on; if that is not enough, remove the device from the Bluetooth settings
  and pair it again.

Logger GATT service — source of truth: [`main/bridge_config.h`](main/bridge_config.h) and
[`main/logger_proto.h`](main/logger_proto.h) (command, status and data layouts).

| Characteristic | UUID | Property |
|---|---|---|
| Logger service | `43E6B352-AFB7-4253-B978-D2504C47BD48` | — |
| Command | `43E60001-AFB7-4253-B978-D2504C47BD48` | WRITE |
| Status | `43E60002-AFB7-4253-B978-D2504C47BD48` | READ |
| Data | `43E60003-AFB7-4253-B978-D2504C47BD48` | NOTIFY |

**Validation status**: the firmware builds with ESP-IDF v5.5.2 and its logic (frame splitting,
storage, protocol) runs on a PC, where the page's script is tested against it. On the board
(MKSESC 75100 V2, firmware 6.05), two 100 Hz recordings of 24 s and 17 s were downloaded whole:
readings 10 ms apart (±1 ms), none missing, motor current up to 73 A, and the files load in the
analysis tool of optimize_VESC_settings. Long recordings, a phone taken out of range while
recording, and UART sharing with a live VESC Tool session remain to be checked. The download needs an ATT MTU of at least 56
bytes (84 with every value), where the bridge itself works at 23; the boot log prints the
negotiated MTU. The prebuilt image in `firmware/` includes the logger.

## Firmware update page (Web Serial)

[`src/web/flash.html`](src/web/flash.html) (online:
<https://thaolia.github.io/VESC_BLE_ESP32S3/flash.html>) writes a firmware into the gateway through
its USB port, from **Chrome or Edge on a computer**: no esptool, no install. Plug the gateway in,
choose the `.bin`, press *Update the gateway* and pick its serial port.

- It takes the complete image (`firmware/VescBLEBridge_esp32s3_merged.bin`, written at `0x0`) or the
  application alone (`build/VescBLEBridge.bin`, written at `0x10000`); it tells them apart, shows
  the project name, version and build date found in the file, and refuses anything that is not an
  ESP32-S3 application.
- It talks to the chip's ROM loader ([`src/web/esp_flash.js`](src/web/esp_flash.js), a port of
  esptool's no-stub path): reset into the loader through DTR/RTS (native USB port or USB-serial
  bridge), erase, write, MD5 check of what the flash holds, restart.
- The data partitions (`nvs`, `phy_init`) are not written, read from the image's own partition
  table: Bluetooth pairings survive, with the merged image too.
- If the board does not answer: hold BOOT, press and release RESET, release BOOT, start again.
- **Validation status**: tested against a simulated ROM loader which the real esptool also flashes
  successfully (`tests/check_fake_rom.sh`). **Not run on the board yet.**

## Tests

```bash
bash tests/run.sh                                         # C core on the PC, then the page scripts
bash tests/check_fake_rom.sh build/VescBLEBridge.bin      # the simulated ROM loader, driven by esptool
bash tests/browser/shoot.sh logger.html downloaded fr 390 # a page in headless Chrome, JSON + screenshot
```

The analysis page is tested on synthetic captures only (`tests/test_analysis.js`): the real captures
are not published in this repository.

`tests/run.sh` needs `gcc` and Node.js 20 or later, no ESP-IDF; `check_fake_rom.sh` uses the esptool
of ESP-IDF, `shoot.sh` the Windows Chrome seen from WSL2. It builds the logger core
(`main/vesc_frame.c`, `main/logger.c`, `main/logger_proto.c`) for the PC, runs its unit tests, then
runs the page scripts against a simulated gateway built from that same C code and against a
simulated ROM loader. These are simulations: they say nothing about the radio, the UART timing or
the board. The publication workflow runs them before every deployment.

## License

[MIT](LICENSE)
