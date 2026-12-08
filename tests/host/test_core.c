/* Tests du cœur C de la passerelle, compilés et exécutés sur PC (tests/run.sh). */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "fake_values.h"
#include "logger.h"
#include "logger_proto.h"
#include "vesc_frame.h"

static int s_failed;
static int s_checks;

#define CHECK(cond)                                                        \
    do {                                                                   \
        s_checks++;                                                        \
        if (!(cond)) {                                                     \
            s_failed++;                                                    \
            printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);         \
        }                                                                  \
    } while (0)

/* Générateur déterministe : les tests sont reproductibles. */
static uint32_t s_rand = 12345;
static uint32_t rnd(uint32_t n)
{
    s_rand = s_rand * 1664525u + 1013904223u;
    return (s_rand >> 8) % n;
}

/* ------------------------------------------------------------------ */
/*  Collecte de ce que rend le splitter                                 */
/* ------------------------------------------------------------------ */
typedef struct {
    uint8_t all[70000];     /* tout ce qui sort, dans l'ordre */
    size_t  all_len;
    uint8_t raw[70000];     /* seulement les octets hors trame */
    size_t  raw_len;
    int     frames;
    size_t  last_payload_len;
    uint8_t last_payload[VESC_MAX_PAYLOAD];
} sink_t;

static void sink_cb(void *ctx, const uint8_t *bytes, size_t len, const uint8_t *payload, size_t plen)
{
    sink_t *s = ctx;
    memcpy(s->all + s->all_len, bytes, len);
    s->all_len += len;
    if (payload != NULL) {
        s->frames++;
        s->last_payload_len = plen;
        memcpy(s->last_payload, payload, plen);
    } else {
        memcpy(s->raw + s->raw_len, bytes, len);
        s->raw_len += len;
    }
}

static void test_crc_and_encode(void)
{
    CHECK(vesc_crc16((const uint8_t *)"123456789", 9) == 0x31C3);

    /* COMM_FW_VERSION : la trame que le pont envoie déjà au démarrage (uart_bridge.c). */
    const uint8_t fw[] = { 0x02, 0x01, 0x00, 0x00, 0x00, 0x03 };
    uint8_t out[VESC_MAX_FRAME];
    const uint8_t cmd = 0;
    CHECK(vesc_frame_encode(&cmd, 1, out, sizeof(out)) == sizeof(fw));
    CHECK(memcmp(out, fw, sizeof(fw)) == 0);

    uint8_t big[VESC_MAX_PAYLOAD];
    for (size_t i = 0; i < sizeof(big); i++) {
        big[i] = (uint8_t)i;
    }
    CHECK(vesc_frame_encode(big, 255, out, sizeof(out)) == 2 + 255 + 3);
    CHECK(out[0] == 2 && out[1] == 255);
    CHECK(vesc_frame_encode(big, 256, out, sizeof(out)) == 3 + 256 + 3);
    CHECK(out[0] == 3 && out[1] == 1 && out[2] == 0);
    CHECK(vesc_frame_encode(big, 512, out, sizeof(out)) == VESC_MAX_FRAME);
    CHECK(vesc_frame_encode(big, 513, out, sizeof(out)) == 0);
    CHECK(vesc_frame_encode(big, 0, out, sizeof(out)) == 0);
    CHECK(vesc_frame_encode(big, 10, out, 14) == 0);
}

static void test_splitter_every_cut(void)
{
    uint8_t stream[2000];
    size_t n = 0;
    uint8_t payload[VESC_MAX_PAYLOAD];
    const size_t sizes[] = { 1, 5, 78, 255, 256, 512 };
    for (size_t k = 0; k < sizeof(sizes) / sizeof(sizes[0]); k++) {
        for (size_t i = 0; i < sizes[k]; i++) {
            payload[i] = (uint8_t)rnd(256);
        }
        n += vesc_frame_encode(payload, sizes[k], stream + n, sizeof(stream) - n);
    }
    /* Coupure du flux en deux à chaque position : six trames, rien hors trame. */
    for (size_t cut = 0; cut <= n; cut++) {
        static sink_t sink;
        memset(&sink, 0, sizeof(sink));
        vesc_splitter_t sp = { .len = 0 };
        vesc_splitter_feed(&sp, stream, cut, sink_cb, &sink);
        vesc_splitter_feed(&sp, stream + cut, n - cut, sink_cb, &sink);
        if (sink.frames != 6 || sink.raw_len != 0 || sp.len != 0 || sink.all_len != n ||
            memcmp(sink.all, stream, n) != 0) {
            CHECK(!"splitter: cut");
            printf("  cut=%zu frames=%d raw=%zu held=%zu\n", cut, sink.frames, sink.raw_len, sp.len);
            return;
        }
    }
    CHECK(1);
}

static void test_splitter_noise(void)
{
    /* Bruit, trame abîmée, puis trame valide : la valide sort comme trame, le reste tel quel. */
    uint8_t stream[400];
    size_t n = 0;
    const uint8_t noise[] = { 0x55, 0x02, 0xAA, 0x03, 0x00, 0x02 };
    memcpy(stream, noise, sizeof(noise));
    n += sizeof(noise);
    uint8_t payload[40];
    for (size_t i = 0; i < sizeof(payload); i++) {
        payload[i] = (uint8_t)(i * 5);
    }
    size_t bad_at = n;
    n += vesc_frame_encode(payload, sizeof(payload), stream + n, sizeof(stream) - n);
    stream[bad_at + 10] ^= 0x40;
    size_t good_at = n;
    payload[0] = 99;
    n += vesc_frame_encode(payload, sizeof(payload), stream + n, sizeof(stream) - n);

    static sink_t sink;
    memset(&sink, 0, sizeof(sink));
    vesc_splitter_t sp = { .len = 0 };
    for (size_t i = 0; i < n; i++) {
        vesc_splitter_feed(&sp, stream + i, 1, sink_cb, &sink);
    }
    CHECK(sink.frames == 1);
    CHECK(sink.last_payload_len == sizeof(payload) && sink.last_payload[0] == 99);
    CHECK(sink.raw_len == good_at);
    CHECK(sink.all_len == n && memcmp(sink.all, stream, n) == 0);
    CHECK(sp.len == 0);
}

static void test_splitter_property(void)
{
    /* Flux aléatoire de trames et de bruit, découpé au hasard : rien de perdu, rien de déplacé. */
    for (int round = 0; round < 300; round++) {
        static uint8_t stream[60000];
        size_t n = 0;
        int frames = 0;
        int items = 1 + (int)rnd(12);
        for (int i = 0; i < items; i++) {
            if (rnd(3) == 0) {
                size_t len = 1 + rnd(30);
                for (size_t j = 0; j < len; j++) {
                    /* Bruit riche en octets de début et de fin de trame. */
                    stream[n++] = rnd(2) ? (uint8_t)(2 + rnd(2)) : (uint8_t)rnd(256);
                }
            } else {
                uint8_t payload[VESC_MAX_PAYLOAD];
                size_t len = 1 + rnd(rnd(4) == 0 ? 512 : 90);
                for (size_t j = 0; j < len; j++) {
                    payload[j] = (uint8_t)rnd(256);
                }
                n += vesc_frame_encode(payload, len, stream + n, sizeof(stream) - n);
                frames++;
            }
        }
        static sink_t sink;
        memset(&sink, 0, sizeof(sink));
        vesc_splitter_t sp = { .len = 0 };
        size_t at = 0;
        while (at < n) {
            size_t step = 1 + rnd(rnd(2) ? 8 : 700);
            if (step > n - at) {
                step = n - at;
            }
            vesc_splitter_feed(&sp, stream + at, step, sink_cb, &sink);
            at += step;
        }
        vesc_splitter_flush(&sp, sink_cb, &sink);
        /* Le bruit peut masquer une trame qui le suit, jamais en créer une de plus. */
        if (sink.all_len != n || memcmp(sink.all, stream, n) != 0 || sink.frames > frames || sp.len != 0) {
            CHECK(!"splitter: property");
            printf("  round=%d n=%zu out=%zu frames=%d/%d\n", round, n, sink.all_len, sink.frames, frames);
            return;
        }
    }
    CHECK(1);
}

static void test_splitter_never_stalls(void)
{
    /* Un flux qui ressemble sans fin à un début de trame longue ne bloque ni ne déborde. */
    static uint8_t stream[20000];
    for (size_t i = 0; i < sizeof(stream); i++) {
        stream[i] = (i % 3 == 0) ? 3 : (i % 3 == 1) ? 1 : 0xF0;
    }
    static sink_t sink;
    memset(&sink, 0, sizeof(sink));
    vesc_splitter_t sp = { .len = 0 };
    vesc_splitter_feed(&sp, stream, sizeof(stream), sink_cb, &sink);
    CHECK(sp.len <= VESC_MAX_FRAME);
    CHECK(sink.all_len + sp.len == sizeof(stream));
    CHECK(sink.frames == 0);
}

static void test_tx_tracker(void)
{
    vesc_tx_tracker_t t;
    vesc_tx_tracker_reset(&t);
    CHECK(!vesc_tx_tracker_mid_frame(&t));

    uint8_t payload[300];
    memset(payload, 0x02, sizeof(payload));    /* des octets de start dans le payload */
    uint8_t frame[VESC_MAX_FRAME];
    const size_t sizes[] = { 1, 20, 255, 256, 300 };
    for (size_t k = 0; k < sizeof(sizes) / sizeof(sizes[0]); k++) {
        size_t n = vesc_frame_encode(payload, sizes[k], frame, sizeof(frame));
        for (size_t i = 0; i < n; i++) {
            vesc_tx_tracker_feed(&t, frame + i, 1);
            CHECK(vesc_tx_tracker_mid_frame(&t) == (i + 1 < n));
        }
    }
    /* Hors trame, des octets quelconques ne font pas croire à une trame en cours. */
    const uint8_t junk[] = { 0x00, 0xFF, 0x10 };
    vesc_tx_tracker_feed(&t, junk, sizeof(junk));
    CHECK(!vesc_tx_tracker_mid_frame(&t));
    /* Longueur nulle : pas une trame. */
    const uint8_t empty[] = { 0x02, 0x00 };
    vesc_tx_tracker_feed(&t, empty, sizeof(empty));
    CHECK(!vesc_tx_tracker_mid_frame(&t));
    /* Trame coupée en route : le reset la fait oublier. */
    vesc_tx_tracker_feed(&t, frame, 5);
    CHECK(vesc_tx_tracker_mid_frame(&t));
    vesc_tx_tracker_reset(&t);
    CHECK(!vesc_tx_tracker_mid_frame(&t));
}

/* ------------------------------------------------------------------ */
/*  Loggeur                                                             */
/* ------------------------------------------------------------------ */
#define MASK_TEST ((1u << 0) | (1u << 8) | (1u << 18))  /* 2 + 2 + 6 = 10 octets */

/* Un tick suivi de la réponse du VESC factice ; renvoie vrai si la réponse a été retenue. */
static bool poll_once(logger_t *l, uint32_t index, uint32_t now)
{
    uint8_t frame[LOGGER_REQUEST_SIZE];
    if (logger_tick(l, true, frame) == 0) {
        return false;
    }
    uint8_t payload[5 + 73];
    size_t n = fake_values_payload(l->mask, index, payload);
    return logger_claim(l, payload, n, now);
}

static void test_logger_basics(void)
{
    static uint8_t buf[14 * 5];
    logger_t l;
    logger_init(&l, buf, sizeof(buf));

    CHECK(logger_values_size(LOGGER_MASK_ALL) == 73);
    CHECK(logger_values_size(MASK_TEST) == 10);
    CHECK(!logger_start(&l, 0, 50, false));
    CHECK(!logger_start(&l, 1u << 22, 50, false));
    CHECK(!logger_start(&l, MASK_TEST, 0, false));
    CHECK(!logger_start(&l, MASK_TEST, LOGGER_RATE_MAX_HZ + 1, false));
    CHECK(!logger_start(&l, LOGGER_MASK_ALL, 50, false));      /* 77 octets > 70 */
    CHECK(l.state == LOGGER_IDLE && !logger_listening(&l));

    uint8_t frame[LOGGER_REQUEST_SIZE];
    CHECK(logger_tick(&l, true, frame) == 0);

    CHECK(logger_start(&l, MASK_TEST, 50, false));
    CHECK(l.record_size == 14 && l.capacity == 5 && l.state == LOGGER_RUNNING);

    /* La demande est une trame COMM_GET_VALUES_SELECTIVE valide portant le masque. */
    CHECK(logger_tick(&l, true, frame) == LOGGER_REQUEST_SIZE);
    const uint8_t expected[5] = { 50, 0x00, 0x04, 0x01, 0x01 };
    uint8_t check[LOGGER_REQUEST_SIZE];
    CHECK(vesc_frame_encode(expected, 5, check, sizeof(check)) == LOGGER_REQUEST_SIZE);
    CHECK(memcmp(frame, check, LOGGER_REQUEST_SIZE) == 0);

    /* Ce qui n'est pas la réponse attendue reste au client du pont. */
    uint8_t payload[5 + 73];
    size_t n = fake_values_payload(MASK_TEST, 0, payload);
    CHECK(!logger_claim(&l, payload, n - 1, 1));
    CHECK(!logger_claim(&l, payload, n + 1, 1));
    uint8_t other[5 + 73];
    memcpy(other, payload, n);
    other[0] = 4;
    CHECK(!logger_claim(&l, other, n, 1));
    memcpy(other, payload, n);
    other[4] ^= 2;
    CHECK(!logger_claim(&l, other, n, 1));
    CHECK(l.count == 0);

    CHECK(logger_claim(&l, payload, n, 0x01020304));
    CHECK(l.count == 1 && l.next_seq == 1);
    CHECK(buf[0] == 0x04 && buf[1] == 0x03 && buf[2] == 0x02 && buf[3] == 0x01);
    CHECK(memcmp(buf + 4, payload + 5, 10) == 0);
    /* Sans demande en attente, la même réponse appartient à quelqu'un d'autre. */
    CHECK(!logger_claim(&l, payload, n, 2));

    /* Arrêt quand le buffer est plein. */
    for (uint32_t i = 1; i < 5; i++) {
        CHECK(poll_once(&l, i, i * 200));
    }
    CHECK(l.state == LOGGER_FULL && l.count == 5 && l.next_seq == 5 && !logger_listening(&l));
    CHECK(logger_tick(&l, true, frame) == 0);

    uint8_t out[14 * 5];
    uint32_t seq = 0;
    CHECK(logger_read(&l, &seq, 99, out) == 5 && seq == 0);
    CHECK(memcmp(out, buf, sizeof(out)) == 0);
    seq = 3;
    CHECK(logger_read(&l, &seq, 1, out) == 1 && out[4] == fake_value_byte(3, 0, 0));
    seq = 5;
    CHECK(logger_read(&l, &seq, 9, out) == 0 && seq == 5);
    seq = 77;   /* hors fenêtre : ramené au début */
    CHECK(logger_read(&l, &seq, 1, out) == 1 && seq == 0);

    logger_clear(&l);
    CHECK(l.state == LOGGER_IDLE && l.count == 0 && l.next_seq == 0);
}

static void test_logger_ring(void)
{
    static uint8_t buf[14 * 5 + 3];     /* 3 octets en trop : ignorés */
    logger_t l;
    logger_init(&l, buf, sizeof(buf));
    CHECK(logger_start(&l, MASK_TEST, 100, true));
    CHECK(l.capacity == 5);
    for (uint32_t i = 0; i < 12; i++) {
        CHECK(poll_once(&l, i, i));
    }
    CHECK(l.state == LOGGER_RUNNING && l.count == 5 && l.next_seq == 12 && logger_first_seq(&l) == 7);

    uint8_t out[14 * 5];
    uint32_t seq = 2;       /* écrasé : la lecture repart du plus ancien présent */
    CHECK(logger_read(&l, &seq, 99, out) == 5 && seq == 7);
    for (uint32_t i = 0; i < 5; i++) {
        CHECK(out[i * 14] == 7 + i);                            /* instant = numéro */
        CHECK(out[i * 14 + 4] == fake_value_byte(7 + i, 0, 0));
    }
    seq = 10;
    CHECK(logger_read(&l, &seq, 99, out) == 2 && out[0] == 10 && out[14] == 11);

    /* Numéros proches de 2^32 : les distances restent justes après le retour à zéro. */
    l.next_seq = 0xFFFFFFFEu;
    for (uint32_t i = 0; i < 4; i++) {
        CHECK(poll_once(&l, 100 + i, 100 + i));
    }
    CHECK(l.next_seq == 2 && logger_first_seq(&l) == 0xFFFFFFFDu);
    seq = 0xFFFFFFFFu;
    CHECK(logger_read(&l, &seq, 99, out) == 3 && seq == 0xFFFFFFFFu);
    CHECK(out[0] == 101 && out[14] == 102 && out[28] == 103);
}

static void test_logger_missed_and_drain(void)
{
    static uint8_t buf[14 * 50];
    logger_t l;
    logger_init(&l, buf, sizeof(buf));
    CHECK(logger_start(&l, MASK_TEST, 50, false));

    /* VESC muet : une demande par LOGGER_REPLY_WAIT_MS (5 ticks à 50 Hz), les ticks sont comptés. */
    uint8_t frame[LOGGER_REQUEST_SIZE];
    int sent = 0;
    for (int tick = 0; tick < 21; tick++) {
        sent += logger_tick(&l, true, frame) > 0;
    }
    CHECK(sent == 5);
    CHECK(l.missed == 20);

    /* Ligne occupée par un client : rien n'est envoyé, le tick est compté. */
    uint8_t payload[5 + 73];
    size_t n = fake_values_payload(MASK_TEST, 0, payload);
    CHECK(logger_claim(&l, payload, n, 1));
    uint32_t missed = l.missed;
    CHECK(logger_tick(&l, false, frame) == 0);
    CHECK(l.missed == missed + 1 && !l.awaiting);

    /* Arrêt avec une réponse en route : elle est retenue sans être enregistrée. */
    CHECK(logger_tick(&l, true, frame) == LOGGER_REQUEST_SIZE);
    logger_stop(&l);
    CHECK(l.state == LOGGER_IDLE && logger_listening(&l));
    CHECK(logger_claim(&l, payload, n, 2));
    CHECK(l.count == 1 && !logger_listening(&l));

    /* Arrêt sans réponse : l'écoute cesse d'elle-même après l'attente. */
    CHECK(logger_start(&l, MASK_TEST, 50, false));
    CHECK(logger_tick(&l, true, frame) == LOGGER_REQUEST_SIZE);
    logger_stop(&l);
    for (int tick = 0; tick < 4; tick++) {
        CHECK(logger_tick(&l, true, frame) == 0 && logger_listening(&l));
    }
    CHECK(logger_tick(&l, true, frame) == 0 && !logger_listening(&l));

    logger_t none;
    logger_init(&none, NULL, 1000);
    CHECK(!logger_start(&none, MASK_TEST, 50, false));
}

/* Réponses du loggeur et trames d'un client mêlées dans le même flux, comme sur l'UART. */
typedef struct {
    logger_t *log;
    uint8_t   client[4000];
    size_t    client_len;
    uint32_t  now;
} route_t;

static void route_cb(void *ctx, const uint8_t *bytes, size_t len, const uint8_t *payload, size_t plen)
{
    route_t *r = ctx;
    if (payload != NULL && logger_claim(r->log, payload, plen, r->now)) {
        return;
    }
    memcpy(r->client + r->client_len, bytes, len);
    r->client_len += len;
}

static void test_logger_shares_the_line(void)
{
    static uint8_t buf[14 * 50];
    static route_t route;
    logger_t l;
    logger_init(&l, buf, sizeof(buf));
    CHECK(logger_start(&l, MASK_TEST, 50, false));
    memset(&route, 0, sizeof(route));
    route.log = &l;

    static uint8_t stream[4000];
    static uint8_t expected[4000];
    size_t n = 0, expected_len = 0;
    for (uint32_t i = 0; i < 20; i++) {
        /* Réponse à un client : COMM_GET_VALUES complet, puis la même commande 50 avec un autre masque. */
        uint8_t payload[80];
        payload[0] = 4;
        for (size_t j = 1; j < 74; j++) {
            payload[j] = (uint8_t)(i + j);
        }
        size_t f = vesc_frame_encode(payload, 74, stream + n, sizeof(stream) - n);
        memcpy(expected + expected_len, stream + n, f);
        expected_len += f;
        n += f;
        f = fake_values_frame(1u << 7, i, stream + n, sizeof(stream) - n);
        memcpy(expected + expected_len, stream + n, f);
        expected_len += f;
        n += f;
        n += fake_values_frame(MASK_TEST, i, stream + n, sizeof(stream) - n);
    }

    vesc_splitter_t sp = { .len = 0 };
    uint8_t frame[LOGGER_REQUEST_SIZE];
    size_t at = 0;
    while (at < n) {
        size_t step = 1 + rnd(120);
        if (step > n - at) {
            step = n - at;
        }
        logger_tick(&l, true, frame);
        route.now++;
        vesc_splitter_feed(&sp, stream + at, step, route_cb, &route);
        at += step;
    }
    /* Le client reçoit ses trames intactes et dans l'ordre ; le loggeur garde les siennes. */
    CHECK(route.client_len == expected_len);
    CHECK(memcmp(route.client, expected, expected_len) == 0);
    CHECK(l.count > 0 && l.count <= 20);
}

/* ------------------------------------------------------------------ */
/*  Protocole du service                                                */
/* ------------------------------------------------------------------ */
static uint32_t u32_at(const uint8_t *b)
{
    return (uint32_t)b[0] | (uint32_t)b[1] << 8 | (uint32_t)b[2] << 16 | (uint32_t)b[3] << 24;
}

static uint8_t send_read(logger_proto_t *p, uint32_t first, uint32_t count, size_t chunk_max)
{
    uint8_t cmd[9] = { LOGGER_OP_READ };
    for (int i = 0; i < 4; i++) {
        cmd[1 + i] = (uint8_t)(first >> (8 * i));
        cmd[5 + i] = (uint8_t)(count >> (8 * i));
    }
    return logger_proto_control(p, cmd, sizeof(cmd), chunk_max);
}

static void test_proto(void)
{
    static uint8_t buf[14 * 10];
    logger_proto_t p;
    logger_proto_init(&p, buf, sizeof(buf));
    uint8_t status[LOGGER_STATUS_MAX];
    uint8_t chunk[600];

    CHECK(logger_proto_control(&p, NULL, 0, 100) == LOGGER_ERR_COMMAND);
    const uint8_t unknown[] = { 9 };
    CHECK(logger_proto_control(&p, unknown, 1, 100) == LOGGER_ERR_COMMAND);
    const uint8_t short_start[] = { LOGGER_OP_START, 1, 0, 0 };
    CHECK(logger_proto_control(&p, short_start, sizeof(short_start), 100) == LOGGER_ERR_COMMAND);
    const uint8_t long_stop[] = { LOGGER_OP_STOP, 0 };
    CHECK(logger_proto_control(&p, long_stop, sizeof(long_stop), 100) == LOGGER_ERR_COMMAND);
    CHECK(send_read(&p, 0, 1, 100) == LOGGER_ERR_PARAMS);      /* rien n'a jamais été enregistré */
    const uint8_t bad_rate[] = { LOGGER_OP_START, 0x01, 0x01, 0x04, 0x00, 0, 0, 0 };
    CHECK(logger_proto_control(&p, bad_rate, sizeof(bad_rate), 100) == LOGGER_ERR_PARAMS);
    CHECK(logger_proto_chunk(&p, chunk, 100) == 0);

    /* START masque 0x00040101, 50 Hz, circulaire. */
    const uint8_t start[] = { LOGGER_OP_START, 0x01, 0x01, 0x04, 0x00, 50, 0, 1 };
    CHECK(logger_proto_control(&p, start, sizeof(start), 100) == LOGGER_ERR_NONE);
    CHECK(p.log.state == LOGGER_RUNNING && p.log.mask == MASK_TEST && p.log.rate_hz == 50 && p.log.ring);
    for (uint32_t i = 0; i < 13; i++) {
        CHECK(poll_once(&p.log, i, 1000 + i));
    }

    size_t n = logger_proto_status(&p, 0xA1B2C3D4, "v1.2-test", status);
    CHECK(n == LOGGER_STATUS_FIXED + 9);
    CHECK(status[0] == LOGGER_PROTO_VERSION && status[1] == LOGGER_RUNNING);
    CHECK(status[2] == (LOGGER_FLAG_RING | LOGGER_FLAG_BUFFER) && status[3] == LOGGER_ERR_NONE);
    CHECK(status[4] == 50 && status[5] == 0 && status[6] == 14 && status[7] == 0);
    CHECK(u32_at(status + 8) == MASK_TEST && u32_at(status + 12) == 10 && u32_at(status + 16) == 10);
    CHECK(u32_at(status + 20) == 3 && u32_at(status + 24) == 13 && u32_at(status + 28) == 0);
    CHECK(u32_at(status + 32) == 0xA1B2C3D4 && u32_at(status + 36) == sizeof(buf));
    CHECK(memcmp(status + LOGGER_STATUS_FIXED, "v1.2-test", 9) == 0);
    n = logger_proto_status(&p, 0, "une-version-beaucoup-trop-longue-pour-tenir", status);
    CHECK(n == LOGGER_STATUS_MAX);

    /* Lecture de tout, 3 enregistrements par morceau (4 + 3 * 14 = 46 <= 50). */
    CHECK(send_read(&p, 14, 1, 50) == LOGGER_ERR_PARAMS);          /* en avance sur le prochain */
    CHECK(send_read(&p, 3, 0, 50) == LOGGER_ERR_PARAMS);
    /* 0 à 2 sont écrasés : l'envoi repart du plus ancien présent et s'arrête à la fin demandée. */
    CHECK(send_read(&p, 0, 5, 50) == LOGGER_ERR_NONE);
    CHECK(logger_proto_chunk(&p, chunk, 50) == 4 + 2 * 14 && u32_at(chunk) == 3);
    CHECK(logger_proto_chunk(&p, chunk, 50) == LOGGER_CHUNK_HEADER && u32_at(chunk) == 5);
    CHECK(send_read(&p, 3, 100, 17) == LOGGER_ERR_MTU);            /* 4 + 14 > 17 */
    CHECK(p.last_error == LOGGER_ERR_MTU && !p.sending);
    CHECK(send_read(&p, 3, 100, 50) == LOGGER_ERR_NONE);
    logger_proto_status(&p, 0, "", status);
    CHECK(status[2] & LOGGER_FLAG_SENDING);
    uint32_t next = 3;
    int chunks = 0;
    for (;;) {
        n = logger_proto_chunk(&p, chunk, 50);
        CHECK(n >= LOGGER_CHUNK_HEADER && (n - LOGGER_CHUNK_HEADER) % 14 == 0);
        CHECK(u32_at(chunk) == next);
        if (n == LOGGER_CHUNK_HEADER) {
            break;
        }
        for (size_t r = 0; r < (n - LOGGER_CHUNK_HEADER) / 14; r++) {
            CHECK(u32_at(chunk + 4 + r * 14) == 1000 + next);
            CHECK(chunk[4 + r * 14 + 4] == fake_value_byte(next, 0, 0));
            next++;
        }
        chunks++;
    }
    CHECK(next == 13 && chunks == 4 && !p.sending);
    CHECK(logger_proto_chunk(&p, chunk, 50) == 0);

    /* Lecture partielle, puis annulation. */
    CHECK(send_read(&p, 5, 2, 500) == LOGGER_ERR_NONE);
    n = logger_proto_chunk(&p, chunk, 500);
    CHECK(n == 4 + 2 * 14 && u32_at(chunk) == 5);
    CHECK(logger_proto_chunk(&p, chunk, 500) == LOGGER_CHUNK_HEADER && u32_at(chunk) == 7);
    CHECK(send_read(&p, 5, 2, 500) == LOGGER_ERR_NONE);
    const uint8_t cancel[] = { LOGGER_OP_CANCEL };
    CHECK(logger_proto_control(&p, cancel, 1, 500) == LOGGER_ERR_NONE);
    CHECK(logger_proto_chunk(&p, chunk, 500) == 0);

    /* Le début demandé est écrasé pendant l'envoi : le morceau annonce d'où il repart. */
    CHECK(send_read(&p, 3, 4, 500) == LOGGER_ERR_NONE);
    for (uint32_t i = 13; i < 15; i++) {
        CHECK(poll_once(&p.log, i, 1000 + i));
    }
    n = logger_proto_chunk(&p, chunk, 500);
    CHECK(n == 4 + 2 * 14 && u32_at(chunk) == 5);
    CHECK(logger_proto_chunk(&p, chunk, 500) == LOGGER_CHUNK_HEADER && u32_at(chunk) == 7);
    /* Toute la plage demandée est écrasée : fin immédiate, qui dit où reprennent les données. */
    CHECK(send_read(&p, 5, 2, 500) == LOGGER_ERR_NONE);
    for (uint32_t i = 15; i < 25; i++) {
        CHECK(poll_once(&p.log, i, 1000 + i));
    }
    CHECK(logger_proto_chunk(&p, chunk, 500) == LOGGER_CHUNK_HEADER && u32_at(chunk) == 15);
    CHECK(!p.sending);

    /* Lire juste après le dernier : envoi vide, pas une erreur. */
    CHECK(send_read(&p, 25, 10, 500) == LOGGER_ERR_NONE);
    CHECK(logger_proto_chunk(&p, chunk, 500) == LOGGER_CHUNK_HEADER && u32_at(chunk) == 25);

    const uint8_t stop[] = { LOGGER_OP_STOP };
    CHECK(logger_proto_control(&p, stop, 1, 500) == LOGGER_ERR_NONE);
    CHECK(p.log.state == LOGGER_IDLE && p.log.count == 10);
    CHECK(send_read(&p, 15, 10, 500) == LOGGER_ERR_NONE);
    const uint8_t clear[] = { LOGGER_OP_CLEAR };
    CHECK(logger_proto_control(&p, clear, 1, 500) == LOGGER_ERR_NONE);
    CHECK(p.log.count == 0 && !p.sending);

    logger_proto_t none;
    logger_proto_init(&none, NULL, 0);
    CHECK(logger_proto_control(&none, start, sizeof(start), 100) == LOGGER_ERR_NO_BUFFER);
    logger_proto_status(&none, 0, "", status);
    CHECK(status[2] == 0 && status[3] == LOGGER_ERR_NO_BUFFER);
}

int main(void)
{
    test_crc_and_encode();
    test_splitter_every_cut();
    test_splitter_noise();
    test_splitter_property();
    test_splitter_never_stalls();
    test_tx_tracker();
    test_logger_basics();
    test_logger_ring();
    test_logger_missed_and_drain();
    test_logger_shares_the_line();
    test_proto();
    printf("%d checks, %d failed\n", s_checks, s_failed);
    return s_failed == 0 ? EXIT_SUCCESS : EXIT_FAILURE;
}
