/*
 * Passerelle simulée pour les tests de la page web : le même cœur C que le firmware
 * (vesc_frame, logger, logger_proto) derrière un dialogue par lignes sur stdin/stdout.
 * La pile BLE, les tâches et l'UART sont remplacés par tests/sim_gateway.js et par un VESC
 * factice (fake_values.h).
 *
 *   init <octets>            crée le loggeur avec un buffer de cette taille (0 : sans buffer)
 *   control <hex> <max>      commande écrite, charge utile maximale d'une notification -> err <code>
 *   status                   -> status <hex>
 *   run <ticks> <perdu>      fait tourner la cadence ; une réponse du VESC sur <perdu> manque (0 : aucune)
 *   chunk <max>              morceau suivant de l'envoi -> chunk <hex>, ou chunk - sans envoi
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "fake_values.h"
#include "logger_proto.h"
#include "vesc_frame.h"

static logger_proto_t s_proto;
static vesc_splitter_t s_splitter;
static uint32_t s_now = 5000;       /* horloge de la passerelle, en LOGGER_TIME_UNIT_US */
static uint32_t s_sample;           /* numéro de la prochaine réponse du VESC factice */

static void on_split(void *ctx, const uint8_t *bytes, size_t len, const uint8_t *payload, size_t plen)
{
    (void)ctx;
    (void)bytes;
    (void)len;
    if (payload != NULL) {
        logger_claim(&s_proto.log, payload, plen, s_now);
    }
}

static void print_hex(const char *word, const uint8_t *data, size_t len)
{
    printf("%s ", word);
    for (size_t i = 0; i < len; i++) {
        printf("%02x", data[i]);
    }
    printf("\n");
}

static size_t parse_hex(const char *text, uint8_t *out, size_t out_size)
{
    size_t n = 0;
    unsigned byte;
    while (n < out_size && sscanf(text + 2 * n, "%2x", &byte) == 1) {
        out[n++] = (uint8_t)byte;
    }
    return n;
}

static void run(unsigned ticks, unsigned lost_every)
{
    uint8_t request[LOGGER_REQUEST_SIZE];
    uint8_t reply[VESC_MAX_FRAME];
    for (unsigned t = 0; t < ticks; t++) {
        uint32_t rate = s_proto.log.rate_hz ? s_proto.log.rate_hz : 100;
        s_now += 1000000 / LOGGER_TIME_UNIT_US / rate;
        if (logger_tick(&s_proto.log, true, request) == 0) {
            continue;
        }
        uint32_t index = s_sample++;
        if (lost_every != 0 && index % lost_every == lost_every - 1) {
            continue;
        }
        size_t n = fake_values_frame(s_proto.log.mask, index, reply, sizeof(reply));
        vesc_splitter_feed(&s_splitter, reply, n, on_split, NULL);
    }
}

int main(void)
{
    static char line[256];
    static uint8_t bytes[600];
    static uint8_t *buf;

    logger_proto_init(&s_proto, NULL, 0);
    while (fgets(line, sizeof(line), stdin) != NULL) {
        char hex[64];
        unsigned a, b;
        if (sscanf(line, "init %u", &a) == 1) {
            free(buf);
            buf = a > 0 ? malloc(a) : NULL;
            logger_proto_init(&s_proto, buf, a);
            s_sample = 0;
            printf("ok\n");
        } else if (sscanf(line, "control %63s %u", hex, &a) == 2) {
            size_t n = parse_hex(hex, bytes, sizeof(bytes));
            printf("err %u\n", logger_proto_control(&s_proto, bytes, n, a));
        } else if (strncmp(line, "status", 6) == 0) {
            print_hex("status", bytes, logger_proto_status(&s_proto, s_now, "sim-1.0", bytes));
        } else if (sscanf(line, "run %u %u", &a, &b) == 2) {
            run(a, b);
            printf("ok\n");
        } else if (sscanf(line, "chunk %u", &a) == 1 && a <= sizeof(bytes)) {
            size_t n = logger_proto_chunk(&s_proto, bytes, a);
            if (n == 0) {
                printf("chunk -\n");
            } else {
                print_hex("chunk", bytes, n);
            }
        } else {
            printf("? %s", line);
        }
        fflush(stdout);
    }
    free(buf);
    return 0;
}
