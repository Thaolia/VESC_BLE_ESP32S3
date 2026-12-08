#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "logger.h"

/*
 * Protocole du service GATT « loggeur », indépendant de la pile BLE : compilé aussi sur PC
 * par tests/host, où il sert de passerelle simulée aux tests de la page web.
 * Tous les entiers sont little-endian.
 *
 * Commande (écriture) :
 *   START  [01][masque u32][cadence Hz u16][options u8]   option bit 0 : buffer circulaire
 *   STOP   [02]
 *   CLEAR  [03]                                            arrête et efface
 *   READ   [04][premier numéro u32][nombre u32]            lance un envoi
 *   CANCEL [05]                                            interrompt l'envoi
 *
 * État (lecture), LOGGER_STATUS_FIXED octets puis la version du firmware en ASCII :
 *   [0] version du protocole   [1] état (logger_state_t)   [2] drapeaux   [3] dernière erreur
 *   [4] cadence u16            [6] taille d'un enregistrement u16
 *   [8] masque u32             [12] capacité u32           [16] nombre présent u32
 *   [20] premier numéro u32    [24] prochain numéro u32    [28] ticks manqués u32
 *   [32] instant courant u32 (LOGGER_TIME_UNIT_US)         [36] taille du buffer u32 (octets)
 *
 * Données (notification) : [numéro du premier enregistrement u32][enregistrements entiers].
 * Un morceau réduit à son en-tête termine l'envoi ; son numéro est celui qui suit le dernier
 * enregistrement envoyé, ou celui du plus ancien encore présent si la plage a été écrasée.
 */
#define LOGGER_PROTO_VERSION 1
#define LOGGER_STATUS_FIXED  40
#define LOGGER_VERSION_MAX   24
#define LOGGER_STATUS_MAX    (LOGGER_STATUS_FIXED + LOGGER_VERSION_MAX)
#define LOGGER_CHUNK_HEADER  4

enum {
    LOGGER_OP_START = 1,
    LOGGER_OP_STOP = 2,
    LOGGER_OP_CLEAR = 3,
    LOGGER_OP_READ = 4,
    LOGGER_OP_CANCEL = 5,
};

enum {
    LOGGER_FLAG_RING = 1 << 0,
    LOGGER_FLAG_BUFFER = 1 << 1,    /* le buffer d'enregistrement existe */
    LOGGER_FLAG_SENDING = 1 << 2,
};

enum {
    LOGGER_ERR_NONE = 0,
    LOGGER_ERR_COMMAND = 1,     /* commande inconnue ou de mauvaise longueur */
    LOGGER_ERR_NO_BUFFER = 2,
    LOGGER_ERR_PARAMS = 3,
    LOGGER_ERR_MTU = 4,         /* un enregistrement ne tient pas dans une notification */
};

typedef struct {
    logger_t log;
    uint8_t  last_error;
    bool     sending;
    uint32_t send_seq;      /* prochain enregistrement à envoyer */
    uint32_t send_end;      /* numéro qui suit le dernier à envoyer */
} logger_proto_t;

void logger_proto_init(logger_proto_t *p, uint8_t *buf, size_t buf_size);

/*
 * Applique une commande. `chunk_max` est la charge utile d'une notification (MTU - 3).
 * Renvoie le code d'erreur, mémorisé aussi pour l'état.
 */
uint8_t logger_proto_control(logger_proto_t *p, const uint8_t *cmd, size_t len, size_t chunk_max);

/* Sérialise l'état dans `out` (LOGGER_STATUS_MAX octets au moins) ; renvoie sa taille. */
size_t logger_proto_status(const logger_proto_t *p, uint32_t now, const char *version, uint8_t *out);

/*
 * Prépare le morceau suivant de l'envoi en cours ; renvoie sa taille, 0 s'il n'y a pas d'envoi.
 * Un morceau de LOGGER_CHUNK_HEADER octets est le dernier.
 */
size_t logger_proto_chunk(logger_proto_t *p, uint8_t *out, size_t chunk_max);
