#include "ble_bridge.h"
#include "gatt_svr.h"
#include "uart_bridge.h"
#include "bridge_config.h"

#include <string.h>
#include <assert.h>

#include "esp_log.h"
#include "nimble/nimble_port.h"
#include "nimble/nimble_port_freertos.h"
#include "host/ble_hs.h"
#include "host/ble_gap.h"
#include "host/ble_att.h"
#include "host/util/util.h"
#include "host/ble_esp_gap.h"   /* ble_hs_hci_util_set_data_len */
#include "host/ble_store.h"     /* ble_store_util_delete_peer */
#include "nimble/hci_common.h"  /* BLE_HCI_LE_PHY_2M_PREF_MASK */
#include "os/os_mbuf.h"         /* os_msys_num_free() est déclaré ici */
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/stream_buffer.h"

/* Déclaration anticipée (do_advertise → gap_event_cb, défini plus bas) */
int gap_event_cb(struct ble_gap_event *event, void *arg);

static const char *TAG = "ble_bridge";

/* ------------------------------------------------------------------ */
/*  État global partagé                                                 */
/* ------------------------------------------------------------------ */
SemaphoreHandle_t g_notify_sem  = NULL;
uint16_t          g_conn_handle = BLE_HS_CONN_HANDLE_NONE;
uint16_t          g_ble_mtu     = BRIDGE_PREFERRED_MTU;

/* Type d'adresse locale déterminé dans on_sync */
static uint8_t s_addr_type;

/* ------------------------------------------------------------------ */
/*  Advertising                                                         */
/* ------------------------------------------------------------------ */
static void do_advertise(void)
{
    struct ble_hs_adv_fields fields;
    struct ble_gap_adv_params adv_params;
    int rc;

    memset(&fields, 0, sizeof(fields));
    fields.flags           = BLE_HS_ADV_F_DISC_GEN | BLE_HS_ADV_F_BREDR_UNSUP;
    fields.tx_pwr_lvl_is_present = 1;
    fields.tx_pwr_lvl      = BLE_HS_ADV_TX_PWR_LVL_AUTO;
    fields.name            = (uint8_t *)DEVICE_NAME;
    fields.name_len        = strlen(DEVICE_NAME);
    fields.name_is_complete = 1;

    rc = ble_gap_adv_set_fields(&fields);
    if (rc != 0) {
        ESP_LOGE(TAG, "ble_gap_adv_set_fields échoué : %d", rc);
        return;
    }

    /* Scan response : UUID 128-bit du service NUS.
     * VESC Tool (Android/Linux/macOS) filtre la liste de scan sur cet UUID ;
     * sans lui, le device n'apparaît pas dans l'app officielle.
     * L'UUID ne tient pas dans les 31 o du paquet ADV avec le nom complet,
     * d'où le scan response — même approche que le firmware nrf51_vesc. */
    static const ble_uuid128_t s_nus_svc_uuid = BLE_UUID128_INIT(NUS_SVC_UUID_BYTES);
    struct ble_hs_adv_fields rsp_fields;
    memset(&rsp_fields, 0, sizeof(rsp_fields));
    rsp_fields.uuids128             = (ble_uuid128_t *)&s_nus_svc_uuid;
    rsp_fields.num_uuids128         = 1;
    rsp_fields.uuids128_is_complete = 1;

    rc = ble_gap_adv_rsp_set_fields(&rsp_fields);
    if (rc != 0) {
        ESP_LOGE(TAG, "ble_gap_adv_rsp_set_fields échoué : %d", rc);
        return;
    }

    memset(&adv_params, 0, sizeof(adv_params));
    adv_params.conn_mode = BLE_GAP_CONN_MODE_UND;
    adv_params.disc_mode = BLE_GAP_DISC_MODE_GEN;

    rc = ble_gap_adv_start(s_addr_type, NULL, BLE_HS_FOREVER,
                           &adv_params, gap_event_cb, NULL);
    if (rc != 0) {
        ESP_LOGE(TAG, "ble_gap_adv_start échoué : %d", rc);
    }
}

/* ------------------------------------------------------------------ */
/*  GAP event handler                                                   */
/* ------------------------------------------------------------------ */
int gap_event_cb(struct ble_gap_event *event, void *arg)
{
    int rc;

    switch (event->type) {

    case BLE_GAP_EVENT_CONNECT:
        if (event->connect.status == 0) {
            /* Connexion établie */
            g_conn_handle = event->connect.conn_handle;
            ESP_LOGI(TAG, "connecté — handle=%d", g_conn_handle);

            /* Négociation performances dans l'ordre recommandé */
            rc = ble_att_set_preferred_mtu(BRIDGE_PREFERRED_MTU);
            if (rc != 0) {
                ESP_LOGE(TAG, "ble_att_set_preferred_mtu échoué : %d", rc);
            }

            /* DLE : idiome officiel ESP-IDF (ble_esp_gap.h) */
            rc = ble_hs_hci_util_set_data_len(g_conn_handle,
                                              BRIDGE_DLE_TX_OCTETS,
                                              BRIDGE_DLE_TX_TIME);
            if (rc != 0) {
                ESP_LOGE(TAG, "set_data_len échoué : %d", rc);
            }

            /* 2M PHY — nom avec faute d'orthographe à respecter tel quel,
             * 4 paramètres, phy_opts=0 pour 1M/2M non-coded. */
            rc = ble_gap_set_prefered_le_phy(g_conn_handle,
                                             BLE_HCI_LE_PHY_2M_PREF_MASK,
                                             BLE_HCI_LE_PHY_2M_PREF_MASK,
                                             0);
            if (rc != 0) {
                ESP_LOGE(TAG, "set_prefered_le_phy échoué : %d", rc);
            }

            /* Intervalle de connexion rapide : levier #1 du débit/latence BLE.
             * MTU/DLE/PHY restent sous-exploités si l'intervalle est lent
             * (défaut central souvent 30–50 ms). Demande consultative — le
             * central peut renégocier ou refuser (comportement alors inchangé). */
            struct ble_gap_upd_params upd = {
                .itvl_min            = BRIDGE_CONN_ITVL_MIN,
                .itvl_max            = BRIDGE_CONN_ITVL_MAX,
                .latency             = BRIDGE_CONN_LATENCY,
                .supervision_timeout = BRIDGE_CONN_TIMEOUT,
                .min_ce_len          = 0,
                .max_ce_len          = 0,
            };
            rc = ble_gap_update_params(g_conn_handle, &upd);
            if (rc != 0) {
                ESP_LOGE(TAG, "ble_gap_update_params échoué : %d", rc);
            }
        } else {
            /* Tentative échouée → relance advertising */
            ESP_LOGE(TAG, "connexion échouée — status=%d", event->connect.status);
            do_advertise();
        }
        return 0;

    case BLE_GAP_EVENT_DISCONNECT:
        ESP_LOGI(TAG, "déconnecté — raison=%d", event->disconnect.reason);
        g_conn_handle = BLE_HS_CONN_HANDLE_NONE;
        g_ble_mtu     = BRIDGE_PREFERRED_MTU;
        /* Reconnexion silencieuse : relance l'advertising immédiatement */
        do_advertise();
        return 0;

    case BLE_GAP_EVENT_MTU:
        g_ble_mtu = event->mtu.value;
        ESP_LOGI(TAG, "MTU négocié : %d", g_ble_mtu);
        return 0;

    case BLE_GAP_EVENT_NOTIFY_TX:
        /* Les notifications du loggeur ne comptent pas dans la back-pressure du pont. */
        if (event->notify_tx.attr_handle != g_tx_val_handle) {
            return 0;
        }
        /* status 0 ou BLE_HS_EDONE = notification remise au contrôleur.
         * Ce signal sert de proxy de back-pressure (pas de confirmation radio). */
        if (event->notify_tx.status == 0 ||
            event->notify_tx.status == BLE_HS_EDONE) {
            xSemaphoreGive(g_notify_sem);
        } else {
            ESP_LOGE(TAG, "NOTIFY_TX erreur status=%d", event->notify_tx.status);
        }
        return 0;

    case BLE_GAP_EVENT_SUBSCRIBE:
        ESP_LOGI(TAG, "subscribe — notify=%d handle=%d",
                 event->subscribe.cur_notify, event->subscribe.attr_handle);
        return 0;

    case BLE_GAP_EVENT_CONN_UPDATE: {
        struct ble_gap_conn_desc desc;
        if (ble_gap_conn_find(g_conn_handle, &desc) == 0) {
            ESP_LOGI(TAG, "conn_update status=%d — itvl=%d (%.2f ms) latency=%d",
                     event->conn_update.status, desc.conn_itvl,
                     desc.conn_itvl * 1.25f, desc.conn_latency);
        }
        return 0;
    }

    case BLE_GAP_EVENT_REPEAT_PAIRING: {
        /* Windows re-appaire alors qu'un bond existe déjà (LTK obsolète) :
         * supprimer l'ancien bond et laisser la procédure se rejouer. */
        struct ble_gap_conn_desc desc;
        if (ble_gap_conn_find(event->repeat_pairing.conn_handle, &desc) == 0) {
            ble_store_util_delete_peer(&desc.peer_id_addr);
        }
        return BLE_GAP_REPEAT_PAIRING_RETRY;
    }

    case BLE_GAP_EVENT_ENC_CHANGE:
        ESP_LOGI(TAG, "enc_change status=%d", event->enc_change.status);
        return 0;

    case BLE_GAP_EVENT_ADV_COMPLETE:
        /* L'advertising a expiré sans connexion — relancer */
        do_advertise();
        return 0;

    default:
        return 0;
    }
}

/* ------------------------------------------------------------------ */
/*  Callbacks host NimBLE                                               */
/* ------------------------------------------------------------------ */
static void on_sync(void)
{
    int rc = ble_hs_id_infer_auto(0, &s_addr_type);
    assert(rc == 0);
    ESP_LOGI(TAG, "host synchronisé — début advertising");
    do_advertise();
}

static void on_reset(int reason)
{
    ESP_LOGE(TAG, "host reset — raison=%d", reason);
}

/* ------------------------------------------------------------------ */
/*  Configuration des callbacks host (appel depuis main.c)             */
/* ------------------------------------------------------------------ */
void ble_bridge_configure(void)
{
    ble_hs_cfg.sync_cb  = on_sync;
    ble_hs_cfg.reset_cb = on_reset;

    /* Pairing « Just Works » bondable — requis par l'appairage Windows 11.
     * NO_INPUT_OUTPUT = pas de PIN ni de confirmation ; sm_mitm=0 cohérent.
     * Android et MicroPython se connectent sans pairing (chars non chiffrées) :
     * ce paramétrage ne casse pas leur compatibilité. */
    ble_hs_cfg.sm_io_cap         = BLE_HS_IO_NO_INPUT_OUTPUT;
    ble_hs_cfg.sm_bonding        = 1;
    ble_hs_cfg.sm_sc             = 1;   /* LE Secure Connections */
    ble_hs_cfg.sm_mitm           = 0;
    ble_hs_cfg.sm_our_key_dist   = BLE_SM_PAIR_KEY_DIST_ENC | BLE_SM_PAIR_KEY_DIST_ID;
    ble_hs_cfg.sm_their_key_dist = BLE_SM_PAIR_KEY_DIST_ENC | BLE_SM_PAIR_KEY_DIST_ID;
}

/* ------------------------------------------------------------------ */
/*  Host task                                                           */
/* ------------------------------------------------------------------ */
void ble_host_task(void *param)
{
    ESP_LOGI(TAG, "BLE host task démarrée");
    /* Sémaphore de comptage : permet jusqu'à 100 notifications en vol */
    g_notify_sem = xSemaphoreCreateCounting(100, 0);
    assert(g_notify_sem != NULL);

    nimble_port_run(); /* bloque jusqu'à nimble_port_stop() */

    vSemaphoreDelete(g_notify_sem);
    nimble_port_freertos_deinit();
}

/* ------------------------------------------------------------------ */
/*  Notify task : UART → BLE notifications                             */
/* ------------------------------------------------------------------ */
void notify_task(void *arg)
{
    /* Buffer de notification pré-alloué — jamais dans la boucle */
    static uint8_t s_chunk[BRIDGE_PREFERRED_MTU];

    while (1) {
        /* Attend des données depuis uart_rx_task.
         * Bloc complet possible : jusqu'à mtu-3 octets par notification. */
        size_t payload_max = (size_t)(g_ble_mtu > 3 ? g_ble_mtu - 3 : 1);
        if (payload_max > sizeof(s_chunk)) {
            payload_max = sizeof(s_chunk);
        }

        size_t n = xStreamBufferReceive(g_uart_to_ble_sb, s_chunk,
                                        payload_max, portMAX_DELAY);
        if (n == 0) {
            continue;
        }

        /* Pas de connexion active → on consomme quand même pour vider le buffer */
        if (g_conn_handle == BLE_HS_CONN_HANDLE_NONE) {
            continue;
        }

        /* Garde-fou anti-ENOMEM : vérifier la disponibilité des mbufs
         * avant de les allouer (plus fiable qu'attraper BLE_HS_ENOMEM après coup) */
        while (os_msys_num_free() < BRIDGE_MIN_MBUF) {
            ESP_LOGE(TAG, "mbufs insuffisants — attente");
            vTaskDelay(pdMS_TO_TICKS(10));
        }

        /* Back-pressure : attend que la pile signale qu'elle a remis la
         * notification précédente au contrôleur. */
        if (!xSemaphoreTake(g_notify_sem, pdMS_TO_TICKS(100))) {
            /* Timeout : la connexion est peut-être perdue ou le contrôleur
             * est bloqué. On restitue le sémaphore et on continue. */
            xSemaphoreGive(g_notify_sem);
        }

        struct os_mbuf *om = ble_hs_mbuf_from_flat(s_chunk, n);
        if (om == NULL) {
            /* Plus de mbuf malgré le check — restitue le sémaphore */
            ESP_LOGE(TAG, "ble_hs_mbuf_from_flat NULL malgré check");
            xSemaphoreGive(g_notify_sem);
            vTaskDelay(pdMS_TO_TICKS(10));
            continue;
        }

        if (BRIDGE_DEBUG) {
            ESP_LOGI(TAG, "UART→BLE notify %d o", (int)n);
        }

        /* ble_gatts_notify_custom consomme le mbuf dans tous les cas —
         * ne jamais le libérer ni le réutiliser après cet appel. */
        int rc = ble_gatts_notify_custom(g_conn_handle, g_tx_val_handle, om);
        if (rc != 0) {
            ESP_LOGE(TAG, "notify_custom échoué : %d — restitution sémaphore", rc);
            /* Le mbuf est déjà consommé même en erreur */
            xSemaphoreGive(g_notify_sem);
        }
        /* En succès : le sémaphore sera redonné par BLE_GAP_EVENT_NOTIFY_TX */
    }
}
