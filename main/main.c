#include "bridge_config.h"
#include "uart_bridge.h"
#include "gatt_svr.h"
#include "ble_bridge.h"
#include "logger_port.h"
#include "logger_svc.h"

#include <assert.h>

#include "esp_log.h"
#include "nvs_flash.h"
#include "nimble/nimble_port.h"
#include "nimble/nimble_port_freertos.h"
#include "host/ble_hs.h"
#include "host/util/util.h"
#include "services/gap/ble_svc_gap.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

/* Pas de header public dans le port ESP-IDF — déclaration externe comme dans l'exemple bleprph. */
void ble_store_config_init(void);

static const char *TAG = "main";

void app_main(void)
{
    /* NVS requis pour la calibration PHY et éventuellement le bonding */
    esp_err_t ret = nvs_flash_init();
    if (ret == ESP_ERR_NVS_NO_FREE_PAGES ||
        ret == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        ret = nvs_flash_init();
    }
    ESP_ERROR_CHECK(ret);

    /* Driver UART + StreamBuffer — avant la pile BLE */
    ESP_ERROR_CHECK(uart_bridge_init());

    /* Identifie le VESC connecté avant que uart_rx_task démarre */
    vesc_probe_log();

    /* Loggeur RAM : buffer PSRAM et tâche de cadence. Si le buffer ne peut pas être
     * alloué, le pont marche sans lui. */
    ESP_ERROR_CHECK(logger_port_init());

    /* Initialise la pile NimBLE (contrôleur + host) */
    ret = nimble_port_init();
    if (ret != ESP_OK) {
        ESP_LOGE(TAG, "nimble_port_init échoué : %d", ret);
        return;
    }

    /* Callbacks host (sync_cb, reset_cb, gatts_register_cb, store_status_cb) */
    ble_bridge_configure();
    ble_hs_cfg.gatts_register_cb = gatt_svr_register_cb;
    ble_hs_cfg.store_status_cb   = ble_store_util_status_rr;

    /* Service GATT NUS */
    int rc = gatt_svr_init();
    assert(rc == 0);

    /* Service du loggeur, après le NUS : les handles du NUS ne changent pas pour
     * les clients qui ont gardé la table GATT en cache. */
    rc = logger_svc_init();
    assert(rc == 0);

    rc = ble_svc_gap_device_name_set(DEVICE_NAME);
    assert(rc == 0);

    /* Enregistre le magasin de clés NVS — requis pour pairing/bonding.
     * Non appelé automatiquement par le port ESP-IDF. */
    ble_store_config_init();

    /* Task notify (UART→BLE) épinglée sur CPU1, priorité 10 */
    xTaskCreatePinnedToCore(notify_task, "notify", 4096, NULL, 10, NULL, 1);

    /* Task UART RX épinglée sur CPU1, priorité 11 (légèrement plus haute
     * pour que la réception UART ne soit pas retardée par notify_task) */
    xTaskCreatePinnedToCore(uart_rx_task, "uart_rx", 4096, NULL, 11, NULL, 1);

    /* Démarre la host task NimBLE (crée le sémaphore, puis nimble_port_run) */
    nimble_port_freertos_init(ble_host_task);
}
