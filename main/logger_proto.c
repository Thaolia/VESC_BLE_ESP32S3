#include "logger_proto.h"

#include <string.h>

static uint32_t get_u32(const uint8_t *b)
{
    return (uint32_t)b[0] | (uint32_t)b[1] << 8 | (uint32_t)b[2] << 16 | (uint32_t)b[3] << 24;
}

static void put_u16(uint8_t *b, uint16_t v)
{
    b[0] = (uint8_t)v;
    b[1] = (uint8_t)(v >> 8);
}

static void put_u32(uint8_t *b, uint32_t v)
{
    put_u16(b, (uint16_t)v);
    put_u16(b + 2, (uint16_t)(v >> 16));
}

void logger_proto_init(logger_proto_t *p, uint8_t *buf, size_t buf_size)
{
    memset(p, 0, sizeof(*p));
    logger_init(&p->log, buf, buf_size);
}

static uint8_t control(logger_proto_t *p, const uint8_t *cmd, size_t len, size_t chunk_max)
{
    if (len == 0) {
        return LOGGER_ERR_COMMAND;
    }
    switch (cmd[0]) {
    case LOGGER_OP_START:
        if (len != 8) {
            return LOGGER_ERR_COMMAND;
        }
        if (p->log.buf_size == 0) {
            return LOGGER_ERR_NO_BUFFER;
        }
        /* Les numéros repartent de zéro : un envoi en cours n'a plus de sens. */
        p->sending = false;
        if (!logger_start(&p->log, get_u32(cmd + 1), (uint16_t)(cmd[5] | cmd[6] << 8), cmd[7] & 1)) {
            return LOGGER_ERR_PARAMS;
        }
        return LOGGER_ERR_NONE;

    case LOGGER_OP_STOP:
        if (len != 1) {
            return LOGGER_ERR_COMMAND;
        }
        logger_stop(&p->log);
        return LOGGER_ERR_NONE;

    case LOGGER_OP_CLEAR:
        if (len != 1) {
            return LOGGER_ERR_COMMAND;
        }
        p->sending = false;
        logger_stop(&p->log);
        logger_clear(&p->log);
        return LOGGER_ERR_NONE;

    case LOGGER_OP_READ: {
        if (len != 9) {
            return LOGGER_ERR_COMMAND;
        }
        uint32_t first = get_u32(cmd + 1);
        uint32_t count = get_u32(cmd + 5);
        /* Distance modulo 2^32 : `first` ne peut pas être en avance sur le prochain numéro.
         * Plus ancien que le premier présent, il est accepté : le début a pu être écrasé
         * depuis que le client a lu l'état, et l'envoi repart alors du plus ancien. */
        if (p->log.record_size == 0 || count == 0 || p->log.next_seq - first > UINT32_MAX / 2) {
            return LOGGER_ERR_PARAMS;
        }
        if (chunk_max < (size_t)LOGGER_CHUNK_HEADER + p->log.record_size) {
            return LOGGER_ERR_MTU;
        }
        uint32_t available = p->log.next_seq - first;
        p->send_seq = first;
        p->send_end = first + (count < available ? count : available);
        p->sending = true;
        return LOGGER_ERR_NONE;
    }

    case LOGGER_OP_CANCEL:
        if (len != 1) {
            return LOGGER_ERR_COMMAND;
        }
        p->sending = false;
        return LOGGER_ERR_NONE;

    default:
        return LOGGER_ERR_COMMAND;
    }
}

uint8_t logger_proto_control(logger_proto_t *p, const uint8_t *cmd, size_t len, size_t chunk_max)
{
    p->last_error = control(p, cmd, len, chunk_max);
    return p->last_error;
}

size_t logger_proto_status(const logger_proto_t *p, uint32_t now, const char *version, uint8_t *out)
{
    const logger_t *l = &p->log;
    out[0] = LOGGER_PROTO_VERSION;
    out[1] = l->state;
    out[2] = (uint8_t)((l->ring ? LOGGER_FLAG_RING : 0) |
                       (l->buf_size > 0 ? LOGGER_FLAG_BUFFER : 0) |
                       (p->sending ? LOGGER_FLAG_SENDING : 0));
    out[3] = p->last_error;
    put_u16(out + 4, l->rate_hz);
    put_u16(out + 6, l->record_size);
    put_u32(out + 8, l->mask);
    put_u32(out + 12, l->capacity);
    put_u32(out + 16, l->count);
    put_u32(out + 20, logger_first_seq(l));
    put_u32(out + 24, l->next_seq);
    put_u32(out + 28, l->missed);
    put_u32(out + 32, now);
    put_u32(out + 36, (uint32_t)l->buf_size);
    size_t n = strnlen(version, LOGGER_VERSION_MAX);
    memcpy(out + LOGGER_STATUS_FIXED, version, n);
    return LOGGER_STATUS_FIXED + n;
}

size_t logger_proto_chunk(logger_proto_t *p, uint8_t *out, size_t chunk_max)
{
    if (!p->sending) {
        return 0;
    }
    uint32_t seq = p->send_seq;
    uint32_t n = 0;
    if (chunk_max >= (size_t)LOGGER_CHUNK_HEADER + p->log.record_size) {
        uint32_t fit = (uint32_t)((chunk_max - LOGGER_CHUNK_HEADER) / p->log.record_size);
        /* Lecture à blanc : ramène `seq` au plus ancien présent si le début a été écrasé. */
        logger_read(&p->log, &seq, 0, out);
        uint32_t left = p->send_end - seq;
        /* Distance modulo 2^32 : au-delà de la capacité, `seq` a dépassé la fin demandée. */
        if (left <= p->log.capacity) {
            n = logger_read(&p->log, &seq, left < fit ? left : fit, out + LOGGER_CHUNK_HEADER);
        }
    }
    put_u32(out, seq);
    p->send_seq = seq + n;
    if (n == 0) {
        p->sending = false;
    }
    return LOGGER_CHUNK_HEADER + (size_t)n * p->log.record_size;
}
