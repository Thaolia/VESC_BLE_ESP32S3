#include "logger.h"

#include <string.h>

#include "vesc_frame.h"

/* Taille de chaque champ de COMM_GET_VALUES, dans l'ordre des bits du masque (commands.c). */
static const uint8_t s_field_size[LOGGER_VALUES_BITS] = {
    2, 2, 4, 4, 4, 4, 2, 4, 2, 4, 4, 4, 4, 4, 4, 1, 4, 1, 6, 4, 4, 1,
};

size_t logger_values_size(uint32_t mask)
{
    size_t size = 0;
    for (int bit = 0; bit < LOGGER_VALUES_BITS; bit++) {
        if (mask >> bit & 1) {
            size += s_field_size[bit];
        }
    }
    return size;
}

void logger_init(logger_t *l, uint8_t *buf, size_t buf_size)
{
    memset(l, 0, sizeof(*l));
    l->buf = buf;
    l->buf_size = buf == NULL ? 0 : buf_size;
}

void logger_clear(logger_t *l)
{
    l->count = 0;
    l->next_seq = 0;
    l->head = 0;
    l->missed = 0;
    if (l->state == LOGGER_FULL) {
        l->state = LOGGER_IDLE;
    }
}

bool logger_start(logger_t *l, uint32_t mask, uint16_t rate_hz, bool ring)
{
    if (mask == 0 || (mask & ~LOGGER_MASK_ALL) != 0 || rate_hz == 0 || rate_hz > LOGGER_RATE_MAX_HZ) {
        return false;
    }
    size_t record_size = LOGGER_STAMP_SIZE + logger_values_size(mask);
    if (l->buf_size < record_size) {
        return false;
    }
    l->state = LOGGER_IDLE;
    logger_clear(l);
    l->awaiting = false;
    l->waited_ticks = 0;
    l->mask = mask;
    l->rate_hz = rate_hz;
    l->ring = ring;
    l->record_size = (uint16_t)record_size;
    l->capacity = (uint32_t)(l->buf_size / record_size);
    l->state = LOGGER_RUNNING;
    return true;
}

void logger_stop(logger_t *l)
{
    if (l->state == LOGGER_RUNNING) {
        l->state = LOGGER_IDLE;
    }
}

/* Nombre de ticks pendant lesquels on attend une réponse. */
static uint32_t reply_wait_ticks(const logger_t *l)
{
    return (uint32_t)l->rate_hz * LOGGER_REPLY_WAIT_MS / 1000;
}

size_t logger_tick(logger_t *l, bool line_free, uint8_t frame[LOGGER_REQUEST_SIZE])
{
    if (l->state != LOGGER_RUNNING) {
        if (l->awaiting && ++l->waited_ticks >= reply_wait_ticks(l)) {
            l->awaiting = false;
        }
        return 0;
    }
    if (!line_free) {
        l->missed++;
        return 0;
    }
    if (l->awaiting) {
        l->missed++;
        /* Un VESC muet ne reçoit qu'une demande par LOGGER_REPLY_WAIT_MS, pas une par tick. */
        if (++l->waited_ticks < reply_wait_ticks(l)) {
            return 0;
        }
    }
    const uint8_t payload[5] = {
        LOGGER_COMM_GET_VALUES_SELECTIVE,
        (uint8_t)(l->mask >> 24), (uint8_t)(l->mask >> 16), (uint8_t)(l->mask >> 8), (uint8_t)l->mask,
    };
    l->awaiting = true;
    l->waited_ticks = 0;
    return vesc_frame_encode(payload, sizeof(payload), frame, LOGGER_REQUEST_SIZE);
}

bool logger_claim(logger_t *l, const uint8_t *payload, size_t len, uint32_t now)
{
    if (!l->awaiting || len != (size_t)(5 + l->record_size - LOGGER_STAMP_SIZE) ||
        payload[0] != LOGGER_COMM_GET_VALUES_SELECTIVE) {
        return false;
    }
    uint32_t mask = (uint32_t)payload[1] << 24 | (uint32_t)payload[2] << 16 |
                    (uint32_t)payload[3] << 8 | payload[4];
    if (mask != l->mask) {
        return false;
    }
    l->awaiting = false;
    if (l->state != LOGGER_RUNNING) {
        return true;
    }

    uint8_t *record = l->buf + (size_t)l->head * l->record_size;
    record[0] = (uint8_t)now;
    record[1] = (uint8_t)(now >> 8);
    record[2] = (uint8_t)(now >> 16);
    record[3] = (uint8_t)(now >> 24);
    memcpy(record + LOGGER_STAMP_SIZE, payload + 5, l->record_size - LOGGER_STAMP_SIZE);
    l->next_seq++;
    l->head = (l->head + 1) % l->capacity;
    if (l->count < l->capacity) {
        l->count++;
    }
    if (!l->ring && l->count == l->capacity) {
        l->state = LOGGER_FULL;
    }
    return true;
}

uint32_t logger_read(const logger_t *l, uint32_t *seq, uint32_t max_records, uint8_t *out)
{
    uint32_t first = logger_first_seq(l);
    /* Distance modulo 2^32 : un numéro hors de la fenêtre présente est ramené à son début. */
    if (*seq - first > l->count) {
        *seq = first;
    }
    uint32_t available = l->next_seq - *seq;
    uint32_t n = available < max_records ? available : max_records;
    for (uint32_t i = 0; i < n; i++) {
        /* L'enregistrement de numéro next_seq - k est k emplacements avant `head`. */
        uint32_t back = available - i;
        uint32_t slot = (l->head + l->capacity - back) % l->capacity;
        memcpy(out + (size_t)i * l->record_size, l->buf + (size_t)slot * l->record_size,
               l->record_size);
    }
    return n;
}
