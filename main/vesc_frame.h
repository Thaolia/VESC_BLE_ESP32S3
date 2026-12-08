#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/*
 * Trames du protocole VESC (firmware 6.05 : comm/packet.c, util/crc.c).
 * C pur, sans dépendance ESP-IDF : compilé aussi sur PC par tests/host.
 *
 *   [0x02][len]          [payload][crc_hi][crc_lo][0x03]    payload <= 255 o
 *   [0x03][len_hi][len_lo][payload][crc_hi][crc_lo][0x03]   payload <= 512 o
 */
#define VESC_MAX_PAYLOAD 512    /* PACKET_MAX_PL_LEN côté VESC */
#define VESC_MAX_FRAME   (3 + VESC_MAX_PAYLOAD + 3)

/* CRC-16/XMODEM. */
uint16_t vesc_crc16(const uint8_t *data, size_t len);

/* Encode `payload` dans `out` ; renvoie la taille de la trame, 0 si elle ne tient pas. */
size_t vesc_frame_encode(const uint8_t *payload, size_t len, uint8_t *out, size_t out_size);

/*
 * Découpe un flux d'octets en trames valides et en octets hors trame, sans rien perdre ni
 * réordonner : la concaténation de tout ce que reçoit le callback redonne le flux d'entrée.
 * Le premier paquet complet au CRC valide l'emporte, où qu'il commence.
 */
typedef struct {
    uint8_t buf[VESC_MAX_FRAME];
    size_t  len;
} vesc_splitter_t;

/* `payload` non NULL : `bytes` est une trame valide. NULL : octets hors trame. */
typedef void (*vesc_split_cb_t)(void *ctx, const uint8_t *bytes, size_t len,
                                const uint8_t *payload, size_t payload_len);

void vesc_splitter_feed(vesc_splitter_t *s, const uint8_t *data, size_t len,
                        vesc_split_cb_t cb, void *ctx);

/* Rend en octets hors trame ce qui attend encore la fin d'une trame (flux au repos). */
void vesc_splitter_flush(vesc_splitter_t *s, vesc_split_cb_t cb, void *ctx);

/*
 * Suit les trames qu'un client écrit vers le VESC, par morceaux quelconques, pour savoir si
 * l'on est entre deux trames : c'est le seul moment où une autre trame peut être insérée.
 */
typedef struct {
    uint16_t remaining;     /* octets restants de la trame en cours, CRC et fin compris */
    uint16_t payload_len;
    uint8_t  head_left;     /* octets de longueur encore attendus */
} vesc_tx_tracker_t;

void vesc_tx_tracker_feed(vesc_tx_tracker_t *t, const uint8_t *data, size_t len);
bool vesc_tx_tracker_mid_frame(const vesc_tx_tracker_t *t);
void vesc_tx_tracker_reset(vesc_tx_tracker_t *t);
