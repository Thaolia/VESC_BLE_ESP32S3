#include "logger_svc.h"
#include "bridge_config.h"
#include "ble_bridge.h"
#include "logger_port.h"
#include "logger_proto.h"

#include <stdint.h>

#include "esp_log.h"
#include "host/ble_hs.h"
#include "host/ble_att.h"
#include "host/ble_uuid.h"
#include "os/os_mbuf.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

static const char *TAG = "logger_svc";

/* Erreurs applicatives ATT (0x80–0x9F) : 0x80 + code de logger_proto.h. */
#define LOGGER_ATT_ERR_BASE 0x80
/* Plus longue commande : READ, 9 octets. */
#define LOGGER_CONTROL_MAX  9

enum { CHR_CONTROL, CHR_STATUS, CHR_DATA };

static const ble_uuid128_t s_svc_uuid = BLE_UUID128_INIT(LOG_SVC_UUID_BYTES);
static const ble_uuid128_t s_control_uuid = BLE_UUID128_INIT(LOG_CHR_UUID_BYTES(0x01));
static const ble_uuid128_t s_status_uuid = BLE_UUID128_INIT(LOG_CHR_UUID_BYTES(0x02));
static const ble_uuid128_t s_data_uuid = BLE_UUID128_INIT(LOG_CHR_UUID_BYTES(0x03));

static uint16_t s_data_val_handle;
static TaskHandle_t s_send_task;

/* Charge utile d'une notification sur cette connexion, 0 sans connexion. */
static size_t chunk_max(uint16_t conn_handle)
{
    uint16_t mtu = conn_handle == BLE_HS_CONN_HANDLE_NONE ? 0 : ble_att_mtu(conn_handle);
    return mtu > 3 ? (size_t)(mtu - 3) : 0;
}

static int logger_svc_access(uint16_t conn_handle, uint16_t attr_handle,
                             struct ble_gatt_access_ctxt *ctxt, void *arg)
{
    switch ((uintptr_t)arg) {
    case CHR_CONTROL: {
        if (ctxt->op != BLE_GATT_ACCESS_OP_WRITE_CHR) {
            return BLE_ATT_ERR_UNLIKELY;
        }
        uint8_t cmd[LOGGER_CONTROL_MAX];
        uint16_t len = 0;
        if (ble_hs_mbuf_to_flat(ctxt->om, cmd, sizeof(cmd), &len) != 0) {
            return BLE_ATT_ERR_INVALID_ATTR_VALUE_LEN;
        }
        uint8_t err = logger_port_control(cmd, len, chunk_max(conn_handle));
        if (err != LOGGER_ERR_NONE) {
            return LOGGER_ATT_ERR_BASE + err;
        }
        if (cmd[0] == LOGGER_OP_READ) {
            xTaskNotifyGive(s_send_task);
        }
        return 0;
    }

    case CHR_STATUS: {
        if (ctxt->op != BLE_GATT_ACCESS_OP_READ_CHR) {
            return BLE_ATT_ERR_UNLIKELY;
        }
        uint8_t status[LOGGER_STATUS_MAX];
        size_t n = logger_port_status(status);
        return os_mbuf_append(ctxt->om, status, n) == 0 ? 0 : BLE_ATT_ERR_INSUFFICIENT_RES;
    }

    default:
        /* Données : NOTIFY seulement. */
        return BLE_ATT_ERR_UNLIKELY;
    }
}

static const struct ble_gatt_svc_def s_logger_svcs[] = {
    {
        .type = BLE_GATT_SVC_TYPE_PRIMARY,
        .uuid = &s_svc_uuid.u,
        .characteristics = (struct ble_gatt_chr_def[]) {
            {
                /* Avec réponse : un refus revient au client comme une erreur ATT. */
                .uuid      = &s_control_uuid.u,
                .access_cb = logger_svc_access,
                .arg       = (void *)(uintptr_t)CHR_CONTROL,
                .flags     = BLE_GATT_CHR_F_WRITE,
            },
            {
                .uuid      = &s_status_uuid.u,
                .access_cb = logger_svc_access,
                .arg       = (void *)(uintptr_t)CHR_STATUS,
                .flags     = BLE_GATT_CHR_F_READ,
            },
            {
                .uuid       = &s_data_uuid.u,
                .access_cb  = logger_svc_access,
                .arg        = (void *)(uintptr_t)CHR_DATA,
                .val_handle = &s_data_val_handle,
                .flags      = BLE_GATT_CHR_F_NOTIFY,
            },
            {
                0, /* fin des caractéristiques */
            }
        },
    },
    {
        0, /* fin des services */
    },
};

/* Envoie un morceau, en réessayant tant que la connexion tient. Faux si elle est perdue. */
static bool send_chunk(uint16_t conn_handle, const uint8_t *data, size_t len)
{
    while (g_conn_handle == conn_handle) {
        /* La pile manque de mbufs quand la radio ne suit pas : c'est elle qui donne le rythme. */
        if (os_msys_num_free() >= BRIDGE_LOG_MIN_MBUF) {
            struct os_mbuf *om = ble_hs_mbuf_from_flat(data, len);
            /* ble_gatts_notify_custom consomme le mbuf dans tous les cas. */
            if (om != NULL && ble_gatts_notify_custom(conn_handle, s_data_val_handle, om) == 0) {
                return true;
            }
        }
        vTaskDelay(1);
    }
    return false;
}

/* Vide l'envoi demandé par READ, un morceau par notification. */
static void send_task(void *arg)
{
    /* Buffer de notification pré-alloué — jamais dans la boucle */
    static uint8_t s_chunk[BRIDGE_PREFERRED_MTU];

    while (1) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);

        while (1) {
            uint16_t conn_handle = g_conn_handle;
            size_t max = chunk_max(conn_handle);
            if (max > sizeof(s_chunk)) {
                max = sizeof(s_chunk);
            }
            size_t len = max > 0 ? logger_port_chunk(s_chunk, max) : 0;
            if (max > 0 && len == 0) {
                /* Envoi terminé. Rien à annuler : un nouveau READ a pu arriver entre-temps. */
                break;
            }
            if (max == 0 || !send_chunk(conn_handle, s_chunk, len)) {
                /* Connexion perdue : le client redemandera ce qui lui manque. */
                logger_port_cancel_send();
                break;
            }
            if (BRIDGE_DEBUG) {
                ESP_LOGI(TAG, "morceau de %d o", (int)len);
            }
        }
    }
}

int logger_svc_init(void)
{
    int rc = ble_gatts_count_cfg(s_logger_svcs);
    if (rc != 0) {
        ESP_LOGE(TAG, "ble_gatts_count_cfg échoué : %d", rc);
        return rc;
    }

    rc = ble_gatts_add_svcs(s_logger_svcs);
    if (rc != 0) {
        ESP_LOGE(TAG, "ble_gatts_add_svcs échoué : %d", rc);
        return rc;
    }

    /* Priorité 8 sur CPU1 : l'envoi des traces passe après le pont et la cadence. */
    if (xTaskCreatePinnedToCore(send_task, "logger_tx", 4096, NULL, 8, &s_send_task, 1) != pdPASS) {
        ESP_LOGE(TAG, "création de la tâche d'envoi échouée");
        return BLE_HS_ENOMEM;
    }
    return 0;
}
