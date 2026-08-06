#pragma once

#include "host/ble_uuid.h"
#include "driver/uart.h"

/* ------------------------------------------------------------------ */
/*  Identité BLE                                                        */
/* ------------------------------------------------------------------ */
#define DEVICE_NAME "VescBLE_S3"

/*
 * Nordic UART Service (NUS) — UUIDs 128-bit en ordre little-endian
 * (octets inversés par rapport à la chaîne canonique big-endian).
 *
 * Service   : 6E400001-B5A3-F393-E0A9-E50E24DCCA9E
 * RX (WRITE): 6E400002-B5A3-F393-E0A9-E50E24DCCA9E
 * TX (NOTIFY): 6E400003-B5A3-F393-E0A9-E50E24DCCA9E
 */
#define NUS_SVC_UUID_BYTES \
    0x9E, 0xCA, 0xDC, 0x24, 0x0E, 0xE5, 0xA9, 0xE0, \
    0x93, 0xF3, 0xA3, 0xB5, 0x01, 0x00, 0x40, 0x6E

#define NUS_CHR_RX_UUID_BYTES \
    0x9E, 0xCA, 0xDC, 0x24, 0x0E, 0xE5, 0xA9, 0xE0, \
    0x93, 0xF3, 0xA3, 0xB5, 0x02, 0x00, 0x40, 0x6E

#define NUS_CHR_TX_UUID_BYTES \
    0x9E, 0xCA, 0xDC, 0x24, 0x0E, 0xE5, 0xA9, 0xE0, \
    0x93, 0xF3, 0xA3, 0xB5, 0x03, 0x00, 0x40, 0x6E

/* ------------------------------------------------------------------ */
/*  UART vers le VESC                                                   */
/* ------------------------------------------------------------------ */
#define BRIDGE_UART_NUM      UART_NUM_1
#define BRIDGE_UART_TX_PIN   44 /* D7 */
#define BRIDGE_UART_RX_PIN   43 /* D6 */
#define BRIDGE_UART_BAUD     115200
#define BRIDGE_UART_RX_BUF   2048   /* ring buffer RX driver (>= FIFO 128 o) */
#define BRIDGE_UART_TX_BUF   2048   /* ring buffer TX driver */
#define BRIDGE_UART_QUEUE    20     /* évènements queue */

/* StreamBuffer entre uart_rx_task et notify_task */
#define BRIDGE_STREAM_BUF_SZ 4096

/* ------------------------------------------------------------------ */
/*  Paramètres BLE performance                                          */
/* ------------------------------------------------------------------ */
#define BRIDGE_PREFERRED_MTU   512
#define BRIDGE_DLE_TX_OCTETS   251
#define BRIDGE_DLE_TX_TIME     2120
/* Intervalle de connexion BLE — unités de 1.25 ms.
 * 6 = 7.5 ms (minimum spec BLE), 12 = 15 ms. Levier #1 du débit/latence.
 * Le central peut renégocier : la demande est consultative. */
#define BRIDGE_CONN_ITVL_MIN   6     /* 7.5 ms */
#define BRIDGE_CONN_ITVL_MAX   12    /* 15 ms  */
#define BRIDGE_CONN_LATENCY    0     /* slave latency = 0 → réactivité max */
#define BRIDGE_CONN_TIMEOUT    400   /* supervision : unités 10 ms = 4 s */
/* Nombre minimum de mbufs libres avant de tenter ble_hs_mbuf_from_flat */
#define BRIDGE_MIN_MBUF        2

/* ------------------------------------------------------------------ */
/*  Debug                                                               */
/* ------------------------------------------------------------------ */
/* Mettre à true uniquement en développement — print bloque le buffer TX UART */
#define BRIDGE_DEBUG           false
