#include "vesc_frame.h"

#include <string.h>

uint16_t vesc_crc16(const uint8_t *data, size_t len)
{
    uint16_t crc = 0;
    for (size_t i = 0; i < len; i++) {
        crc ^= (uint16_t)data[i] << 8;
        for (int bit = 0; bit < 8; bit++) {
            crc = (crc & 0x8000) ? (uint16_t)((crc << 1) ^ 0x1021) : (uint16_t)(crc << 1);
        }
    }
    return crc;
}

size_t vesc_frame_encode(const uint8_t *payload, size_t len, uint8_t *out, size_t out_size)
{
    if (len == 0 || len > VESC_MAX_PAYLOAD) {
        return 0;
    }
    size_t head = len <= 255 ? 2 : 3;
    if (head + len + 3 > out_size) {
        return 0;
    }
    if (head == 2) {
        out[0] = 2;
        out[1] = (uint8_t)len;
    } else {
        out[0] = 3;
        out[1] = (uint8_t)(len >> 8);
        out[2] = (uint8_t)len;
    }
    memcpy(out + head, payload, len);
    uint16_t crc = vesc_crc16(payload, len);
    out[head + len] = (uint8_t)(crc >> 8);
    out[head + len + 1] = (uint8_t)crc;
    out[head + len + 2] = 3;
    return head + len + 3;
}

static void splitter_drop(vesc_splitter_t *s, size_t n)
{
    memmove(s->buf, s->buf + n, s->len - n);
    s->len -= n;
}

/* Sort toutes les trames complètes du buffer, puis les octets qui ne peuvent plus en commencer une. */
static void splitter_process(vesc_splitter_t *s, vesc_split_cb_t cb, void *ctx)
{
    for (;;) {
        /* Premier début de trame encore plausible mais incomplet : on garde à partir de là. */
        size_t hold = s->len;
        size_t start, head = 0, plen = 0;
        bool   found = false;

        for (start = 0; start < s->len; start++) {
            uint8_t b = s->buf[start];
            if (b != 2 && b != 3) {
                continue;
            }
            head = b;   /* octet de start + 1 ou 2 octets de longueur */
            if (start + head > s->len) {
                if (hold == s->len) {
                    hold = start;
                }
                continue;
            }
            plen = b == 2 ? s->buf[start + 1]
                          : ((size_t)s->buf[start + 1] << 8) | s->buf[start + 2];
            if (plen == 0 || plen > VESC_MAX_PAYLOAD) {
                continue;
            }
            size_t end = start + head + plen + 3;
            if (end > s->len) {
                if (hold == s->len) {
                    hold = start;
                }
                continue;
            }
            if (s->buf[end - 1] != 3) {
                continue;
            }
            uint16_t crc = (uint16_t)((s->buf[end - 3] << 8) | s->buf[end - 2]);
            if (crc == vesc_crc16(s->buf + start + head, plen)) {
                found = true;
                break;
            }
        }

        if (!found) {
            if (hold > 0) {
                cb(ctx, s->buf, hold, NULL, 0);
                splitter_drop(s, hold);
            }
            return;
        }
        if (start > 0) {
            cb(ctx, s->buf, start, NULL, 0);
        }
        size_t size = head + plen + 3;
        cb(ctx, s->buf + start, size, s->buf + start + head, plen);
        splitter_drop(s, start + size);
    }
}

void vesc_splitter_feed(vesc_splitter_t *s, const uint8_t *data, size_t len,
                        vesc_split_cb_t cb, void *ctx)
{
    while (len > 0) {
        /* Buffer plein = un début de trame complet en tête : process en libère toujours. */
        size_t n = sizeof(s->buf) - s->len;
        if (n > len) {
            n = len;
        }
        memcpy(s->buf + s->len, data, n);
        s->len += n;
        data += n;
        len -= n;
        splitter_process(s, cb, ctx);
    }
}

void vesc_splitter_flush(vesc_splitter_t *s, vesc_split_cb_t cb, void *ctx)
{
    if (s->len > 0) {
        cb(ctx, s->buf, s->len, NULL, 0);
        s->len = 0;
    }
}

void vesc_tx_tracker_feed(vesc_tx_tracker_t *t, const uint8_t *data, size_t len)
{
    for (size_t i = 0; i < len; i++) {
        uint8_t b = data[i];
        if (t->remaining > 0) {
            t->remaining--;
        } else if (t->head_left > 0) {
            t->payload_len = (uint16_t)((t->payload_len << 8) | b);
            if (--t->head_left == 0 && t->payload_len > 0 && t->payload_len <= VESC_MAX_PAYLOAD) {
                t->remaining = (uint16_t)(t->payload_len + 3);
            }
        } else if (b == 2 || b == 3) {
            t->head_left = (uint8_t)(b - 1);
            t->payload_len = 0;
        }
    }
}

bool vesc_tx_tracker_mid_frame(const vesc_tx_tracker_t *t)
{
    return t->remaining > 0 || t->head_left > 0;
}

void vesc_tx_tracker_reset(vesc_tx_tracker_t *t)
{
    memset(t, 0, sizeof(*t));
}
