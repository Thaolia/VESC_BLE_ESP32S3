#include "logger_port.h"
#include "bridge_config.h"
#include "uart_bridge.h"
#include "logger_proto.h"
#include "vesc_frame.h"

#include "esp_app_desc.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "driver/uart.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

static const char *TAG = "logger";

/* Protège s_proto, s_tracker, s_client_tx_us et le timer de cadence. */
static SemaphoreHandle_t s_lock;
static logger_proto_t s_proto;
static vesc_tx_tracker_t s_tracker;
static int64_t s_client_tx_us;
static esp_timer_handle_t s_timer;
static TaskHandle_t s_poll_task;

/* Découpe du flux venant du VESC — uart_rx_task uniquement. */
static vesc_splitter_t s_splitter;
static int64_t s_rx_us;

/* Copie de logger_listening() lisible sans verrou par uart_rx_task. */
static volatile bool s_listening;

static uint32_t now_units(void)
{
    return (uint32_t)(esp_timer_get_time() / LOGGER_TIME_UNIT_US);
}

/* À appeler sous verrou après tout changement d'état du loggeur. */
static void update_listening(void)
{
    s_listening = logger_listening(&s_proto.log);
    if (!s_listening) {
        /* ESP_ERR_INVALID_STATE si la cadence est déjà arrêtée : sans importance. */
        esp_timer_stop(s_timer);
    }
}

static void on_timer(void *arg)
{
    xTaskNotifyGive(s_poll_task);
}

/* Envoie la demande de chaque tick. Hors de la tâche esp_timer : uart_write_bytes peut bloquer. */
static void poll_task(void *arg)
{
    uint8_t frame[LOGGER_REQUEST_SIZE];

    while (1) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);

        xSemaphoreTake(s_lock, portMAX_DELAY);
        /* Un client parti au milieu d'une trame ne bloque pas le loggeur indéfiniment. */
        if (vesc_tx_tracker_mid_frame(&s_tracker) &&
            esp_timer_get_time() - s_client_tx_us > BRIDGE_LOG_FRAME_GAP_MS * 1000) {
            vesc_tx_tracker_reset(&s_tracker);
        }
        size_t n = logger_tick(&s_proto.log, !vesc_tx_tracker_mid_frame(&s_tracker), frame);
        if (n > 0) {
            uart_write_bytes(BRIDGE_UART_NUM, frame, n);
        }
        update_listening();
        xSemaphoreGive(s_lock);
    }
}

esp_err_t logger_port_init(void)
{
    s_lock = xSemaphoreCreateMutex();
    if (s_lock == NULL) {
        return ESP_ERR_NO_MEM;
    }

    /* Vérifie ce que la PSRAM peut donner avant d'allouer ; sans buffer, pas de loggeur. */
    size_t size = heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM);
    if (size > BRIDGE_LOG_BUF_SZ) {
        size = BRIDGE_LOG_BUF_SZ;
    }
    uint8_t *buf = size > 0 ? heap_caps_malloc(size, MALLOC_CAP_SPIRAM) : NULL;
    if (buf == NULL) {
        ESP_LOGE(TAG, "buffer PSRAM non alloué — loggeur désactivé");
        size = 0;
    } else {
        ESP_LOGI(TAG, "buffer d'enregistrement : %u octets en PSRAM", (unsigned)size);
    }
    logger_proto_init(&s_proto, buf, size);

    const esp_timer_create_args_t timer_args = {
        .callback = on_timer,
        .name = "logger",
    };
    esp_err_t r = esp_timer_create(&timer_args, &s_timer);
    if (r != ESP_OK) {
        return r;
    }

    /* Priorité 9 sur CPU1 : juste sous notify_task (10) et uart_rx_task (11). */
    if (xTaskCreatePinnedToCore(poll_task, "logger", 3072, NULL, 9, &s_poll_task, 1) != pdPASS) {
        return ESP_ERR_NO_MEM;
    }
    return ESP_OK;
}

void logger_port_client_tx(const uint8_t *data, size_t len)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    uart_write_bytes(BRIDGE_UART_NUM, data, len);
    vesc_tx_tracker_feed(&s_tracker, data, len);
    s_client_tx_us = esp_timer_get_time();
    xSemaphoreGive(s_lock);
}

static void on_split(void *ctx, const uint8_t *bytes, size_t len,
                     const uint8_t *payload, size_t payload_len)
{
    if (payload != NULL) {
        xSemaphoreTake(s_lock, portMAX_DELAY);
        bool claimed = logger_claim(&s_proto.log, payload, payload_len, now_units());
        xSemaphoreGive(s_lock);
        if (claimed) {
            return;
        }
    }
    uart_bridge_forward(bytes, len);
}

bool logger_port_rx(const uint8_t *data, size_t len)
{
    int64_t now = esp_timer_get_time();
    /* Ce qui attendait la fin d'une trame repart tel quel : avant le chemin brut, ou quand
     * la suite n'est jamais venue. */
    if (!s_listening || now - s_rx_us > BRIDGE_LOG_FRAME_GAP_MS * 1000) {
        vesc_splitter_flush(&s_splitter, on_split, NULL);
    }
    s_rx_us = now;
    if (!s_listening) {
        return false;
    }
    vesc_splitter_feed(&s_splitter, data, len, on_split, NULL);
    return true;
}

uint8_t logger_port_control(const uint8_t *cmd, size_t len, size_t chunk_max)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    uint8_t err = logger_proto_control(&s_proto, cmd, len, chunk_max);
    if (err == LOGGER_ERR_NONE && cmd[0] == LOGGER_OP_START) {
        esp_timer_stop(s_timer);
        esp_err_t r = esp_timer_start_periodic(s_timer, 1000000 / s_proto.log.rate_hz);
        if (r != ESP_OK) {
            ESP_LOGE(TAG, "esp_timer_start_periodic échoué : %d", r);
            logger_stop(&s_proto.log);
        }
    }
    update_listening();
    xSemaphoreGive(s_lock);
    return err;
}

size_t logger_port_status(uint8_t *out)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    size_t n = logger_proto_status(&s_proto, now_units(), esp_app_get_description()->version, out);
    xSemaphoreGive(s_lock);
    return n;
}

size_t logger_port_chunk(uint8_t *out, size_t chunk_max)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    size_t n = logger_proto_chunk(&s_proto, out, chunk_max);
    xSemaphoreGive(s_lock);
    return n;
}

void logger_port_cancel_send(void)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_proto.sending = false;
    xSemaphoreGive(s_lock);
}
