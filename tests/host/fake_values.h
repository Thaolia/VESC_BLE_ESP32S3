#pragma once

#include <stddef.h>
#include <stdint.h>

#include "logger.h"
#include "vesc_frame.h"

/*
 * Réponse d'un VESC factice à COMM_GET_VALUES_SELECTIVE : chaque octet dépend du numéro de
 * l'échantillon, du bit du masque et de sa position, pour que les tests retrouvent quelle
 * réponse est rangée où. tests/sim_gateway.js calcule les mêmes octets.
 */
static inline uint8_t fake_value_byte(uint32_t index, int bit, int pos)
{
    return (uint8_t)(index * 7 + (uint32_t)bit * 13 + (uint32_t)pos * 3 + (index >> 8));
}

static const uint8_t FAKE_FIELD_SIZE[LOGGER_VALUES_BITS] = {
    2, 2, 4, 4, 4, 4, 2, 4, 2, 4, 4, 4, 4, 4, 4, 1, 4, 1, 6, 4, 4, 1,
};

/* Écrit le payload de la réponse ; renvoie sa taille. */
static inline size_t fake_values_payload(uint32_t mask, uint32_t index, uint8_t *out)
{
    size_t n = 0;
    out[n++] = LOGGER_COMM_GET_VALUES_SELECTIVE;
    out[n++] = (uint8_t)(mask >> 24);
    out[n++] = (uint8_t)(mask >> 16);
    out[n++] = (uint8_t)(mask >> 8);
    out[n++] = (uint8_t)mask;
    for (int bit = 0; bit < LOGGER_VALUES_BITS; bit++) {
        if (mask >> bit & 1) {
            for (int pos = 0; pos < FAKE_FIELD_SIZE[bit]; pos++) {
                out[n++] = fake_value_byte(index, bit, pos);
            }
        }
    }
    return n;
}

static inline size_t fake_values_frame(uint32_t mask, uint32_t index, uint8_t *out, size_t out_size)
{
    uint8_t payload[5 + 73];
    size_t n = fake_values_payload(mask, index, payload);
    return vesc_frame_encode(payload, n, out, out_size);
}
