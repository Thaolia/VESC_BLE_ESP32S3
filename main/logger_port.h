#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"

/*
 * Loggeur RAM côté ESP-IDF : buffer en PSRAM, cadence, partage de l'UART avec le pont.
 * Toutes les fonctions sont appelables depuis n'importe quelle tâche.
 */

/* Alloue le buffer et crée la tâche de cadence. À appeler après uart_bridge_init(). */
esp_err_t logger_port_init(void);

/* Écrit vers le VESC ce qu'un client du pont a envoyé. */
void logger_port_client_tx(const uint8_t *data, size_t len);

/*
 * Octets reçus du VESC, à n'appeler que depuis uart_rx_task. Vrai : le loggeur est à
 * l'écoute et s'en est chargé (ce qui n'est pas à lui est retransmis). Faux : à l'appelant
 * de les retransmettre.
 */
bool logger_port_rx(const uint8_t *data, size_t len);

/* Les trois opérations du service GATT (logger_proto.h), sous verrou. */
uint8_t logger_port_control(const uint8_t *cmd, size_t len, size_t chunk_max);
size_t logger_port_status(uint8_t *out);
size_t logger_port_chunk(uint8_t *out, size_t chunk_max);

/* Abandonne l'envoi en cours (connexion perdue), sans toucher au code d'erreur de l'état. */
void logger_port_cancel_send(void);
