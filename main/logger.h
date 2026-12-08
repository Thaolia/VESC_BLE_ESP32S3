#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/*
 * Loggeur RAM : la passerelle interroge elle-même le VESC à cadence fixe et garde les réponses.
 * C pur, sans dépendance ESP-IDF ni verrou : l'appelant sérialise les accès.
 *
 * Demande : COMM_GET_VALUES_SELECTIVE avec un masque de champs. C'est ce masque qui distingue
 * les réponses du loggeur de celles destinées à un client du pont (VESC Tool emploie
 * COMM_GET_VALUES et COMM_GET_VALUES_SETUP_SELECTIVE).
 *
 * Enregistrement, de taille fixe pour une session :
 *   [u32 instant, little-endian, en LOGGER_TIME_UNIT_US][valeurs telles que le VESC les envoie]
 */
#define LOGGER_COMM_GET_VALUES_SELECTIVE 50
#define LOGGER_VALUES_BITS  22
#define LOGGER_MASK_ALL     ((1u << LOGGER_VALUES_BITS) - 1)
#define LOGGER_RATE_MAX_HZ  100
#define LOGGER_TIME_UNIT_US 100
#define LOGGER_STAMP_SIZE   4
/* Demande encodée : 2 o d'en-tête, 5 o de payload, 3 o de fin. */
#define LOGGER_REQUEST_SIZE 10
/* Durée pendant laquelle on attend une réponse avant de redemander. */
#define LOGGER_REPLY_WAIT_MS 100

typedef enum {
    LOGGER_IDLE = 0,
    LOGGER_RUNNING = 1,
    LOGGER_FULL = 2,        /* arrêté parce que le buffer est plein (mode non circulaire) */
} logger_state_t;

typedef struct {
    uint8_t *buf;
    size_t   buf_size;
    uint8_t  state;
    bool     ring;
    uint16_t rate_hz;
    uint32_t mask;
    uint16_t record_size;
    uint32_t capacity;      /* en enregistrements */
    uint32_t count;         /* enregistrements présents */
    uint32_t next_seq;      /* numéro du prochain enregistrement ; le plus ancien = next_seq - count */
    uint32_t head;          /* emplacement du prochain enregistrement dans le buffer */
    uint32_t missed;        /* ticks sans réponse reçue à temps */
    bool     awaiting;      /* une demande est partie, sa réponse n'est pas arrivée */
    uint16_t waited_ticks;
} logger_t;

/* Taille des valeurs renvoyées par le VESC pour ce masque (sans l'en-tête de 5 octets). */
size_t logger_values_size(uint32_t mask);

/* `buf` NULL ou trop petit : le loggeur existe mais refuse de démarrer. */
void logger_init(logger_t *l, uint8_t *buf, size_t buf_size);

/* Efface puis démarre. Faux si les paramètres sont invalides ou s'il n'y a pas de buffer. */
bool logger_start(logger_t *l, uint32_t mask, uint16_t rate_hz, bool ring);
void logger_stop(logger_t *l);
void logger_clear(logger_t *l);

/*
 * Vrai tant que le flux venant du VESC doit passer par logger_claim : en marche, ou arrêté
 * avec une réponse encore attendue (elle ne doit pas partir vers le client du pont).
 */
static inline bool logger_listening(const logger_t *l)
{
    return l->state == LOGGER_RUNNING || l->awaiting;
}

/*
 * À appeler à chaque tick de la cadence, tant que logger_listening est vrai. Renvoie
 * LOGGER_REQUEST_SIZE et remplit `frame` s'il faut envoyer une demande, 0 sinon (arrêté,
 * réponse précédente encore attendue, ou ligne occupée par une trame d'un client :
 * `line_free` faux).
 */
size_t logger_tick(logger_t *l, bool line_free, uint8_t frame[LOGGER_REQUEST_SIZE]);

/*
 * Vrai si ce payload reçu du VESC est la réponse attendue par le loggeur : il est enregistré
 * (ou seulement retenu si le loggeur vient d'être arrêté) et ne doit pas être retransmis.
 */
bool logger_claim(logger_t *l, const uint8_t *payload, size_t len, uint32_t now);

/*
 * Copie jusqu'à `max_records` enregistrements à partir du numéro `*seq`. Si les plus anciens
 * ont été écrasés, `*seq` est avancé au premier encore présent. Renvoie le nombre copié.
 */
uint32_t logger_read(const logger_t *l, uint32_t *seq, uint32_t max_records, uint8_t *out);

static inline uint32_t logger_first_seq(const logger_t *l)
{
    return l->next_seq - l->count;
}
