#include "gatt_svr.h"
#include "bridge_config.h"
#include "uart_bridge.h"
#include "logger_port.h"

#include <assert.h>
#include <string.h>

#include "esp_log.h"
#include "host/ble_hs.h"
#include "host/ble_uuid.h"
#include "services/gap/ble_svc_gap.h"
#include "services/gatt/ble_svc_gatt.h"
#include "driver/uart.h"

static const char *TAG = "gatt_svr";

/* ------------------------------------------------------------------ */
/*  UUIDs NUS (Nordic UART Service)                                     */
/* ------------------------------------------------------------------ */
static const ble_uuid128_t s_svc_uuid =
    BLE_UUID128_INIT(NUS_SVC_UUID_BYTES);

static const ble_uuid128_t s_chr_rx_uuid =
    BLE_UUID128_INIT(NUS_CHR_RX_UUID_BYTES);

static const ble_uuid128_t s_chr_tx_uuid =
    BLE_UUID128_INIT(NUS_CHR_TX_UUID_BYTES);

/* Handle de la caractéristique TX, exposé aux autres modules */
uint16_t g_tx_val_handle;

/* Buffer plat pré-alloué pour ble_hs_mbuf_to_flat dans l'access_cb */
static uint8_t s_rx_flat_buf[BRIDGE_PREFERRED_MTU];

/* ------------------------------------------------------------------ */
/*  Access callback                                                     */
/* ------------------------------------------------------------------ */
static int gatt_svr_access(uint16_t conn_handle, uint16_t attr_handle,
                           struct ble_gatt_access_ctxt *ctxt, void *arg)
{
    if (ctxt->op != BLE_GATT_ACCESS_OP_WRITE_CHR) {
        /* TX est NOTIFY — les lectures ne passent pas par ici en pratique */
        return BLE_ATT_ERR_UNLIKELY;
    }

    uint16_t out_len = 0;
    int rc = ble_hs_mbuf_to_flat(ctxt->om, s_rx_flat_buf,
                                  sizeof(s_rx_flat_buf), &out_len);
    if (rc != 0) {
        ESP_LOGE(TAG, "ble_hs_mbuf_to_flat échoué : %d", rc);
        return BLE_ATT_ERR_UNLIKELY;
    }

    if (out_len > 0) {
        if (BRIDGE_DEBUG) {
            ESP_LOGI(TAG, "BLE→UART %d o", out_len);
        }
        /* Écriture directe : le ring TX du driver absorbe sans bloquer la
         * host task pour le trafic VESC habituel (commandes < MTU). Elle passe
         * par le loggeur, qui ne doit pas insérer sa demande dans une trame. */
        logger_port_client_tx(s_rx_flat_buf, out_len);
    }

    return 0;
}

/* ------------------------------------------------------------------ */
/*  Définition du service NUS                                           */
/* ------------------------------------------------------------------ */
static const struct ble_gatt_svc_def s_gatt_svcs[] = {
    {
        .type = BLE_GATT_SVC_TYPE_PRIMARY,
        .uuid = &s_svc_uuid.u,
        .characteristics = (struct ble_gatt_chr_def[]) {
            {
                /* Caractéristique TX : le VESC envoie → BLE notify vers l'app */
                .uuid       = &s_chr_tx_uuid.u,
                .access_cb  = gatt_svr_access,
                .val_handle = &g_tx_val_handle,
                .flags      = BLE_GATT_CHR_F_NOTIFY,
                /* Le CCCD est ajouté automatiquement par NimBLE pour NOTIFY */
            },
            {
                /* Caractéristique RX : l'app écrit → transmis à l'UART VESC.
                 * WRITE_NO_RSP : pas d'accusé applicatif par paquet (débit max) */
                .uuid      = &s_chr_rx_uuid.u,
                .access_cb = gatt_svr_access,
                .flags     = BLE_GATT_CHR_F_WRITE | BLE_GATT_CHR_F_WRITE_NO_RSP,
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

/* ------------------------------------------------------------------ */
/*  Callback d'enregistrement (debug)                                   */
/* ------------------------------------------------------------------ */
void gatt_svr_register_cb(struct ble_gatt_register_ctxt *ctxt, void *arg)
{
    if (!BRIDGE_DEBUG) {
        return;
    }
    char buf[BLE_UUID_STR_LEN];
    switch (ctxt->op) {
    case BLE_GATT_REGISTER_OP_SVC:
        ESP_LOGI(TAG, "service enregistré %s handle=%d",
                 ble_uuid_to_str(ctxt->svc.svc_def->uuid, buf),
                 ctxt->svc.handle);
        break;
    case BLE_GATT_REGISTER_OP_CHR:
        ESP_LOGI(TAG, "caract. enregistrée %s def=%d val=%d",
                 ble_uuid_to_str(ctxt->chr.chr_def->uuid, buf),
                 ctxt->chr.def_handle, ctxt->chr.val_handle);
        break;
    default:
        break;
    }
}

/* ------------------------------------------------------------------ */
/*  Initialisation                                                      */
/* ------------------------------------------------------------------ */
int gatt_svr_init(void)
{
    ble_svc_gap_init();
    ble_svc_gatt_init();

    int rc = ble_gatts_count_cfg(s_gatt_svcs);
    if (rc != 0) {
        ESP_LOGE(TAG, "ble_gatts_count_cfg échoué : %d", rc);
        return rc;
    }

    rc = ble_gatts_add_svcs(s_gatt_svcs);
    if (rc != 0) {
        ESP_LOGE(TAG, "ble_gatts_add_svcs échoué : %d", rc);
        return rc;
    }

    return 0;
}
