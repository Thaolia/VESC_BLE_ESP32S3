#include "uart_bridge.h"
#include "bridge_config.h"

#include "esp_log.h"
#include "driver/uart.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/stream_buffer.h"

static const char *TAG = "uart_bridge";

StreamBufferHandle_t g_uart_to_ble_sb = NULL;

/* Queue d'évènements UART créée par uart_driver_install */
static QueueHandle_t s_uart_queue = NULL;

/* Buffer de lecture pré-alloué — jamais dans la boucle (règle mémoire) */
static uint8_t s_rx_buf[BRIDGE_UART_RX_BUF];

esp_err_t uart_bridge_init(void)
{
    /* Config port UART */
    const uart_config_t cfg = {
        .baud_rate  = BRIDGE_UART_BAUD,
        .data_bits  = UART_DATA_8_BITS,
        .parity     = UART_PARITY_DISABLE,
        .stop_bits  = UART_STOP_BITS_1,
        .flow_ctrl  = UART_HW_FLOWCTRL_DISABLE,
        .source_clk = UART_SCLK_DEFAULT,
    };

    esp_err_t r = uart_driver_install(BRIDGE_UART_NUM,
                                      BRIDGE_UART_RX_BUF,
                                      BRIDGE_UART_TX_BUF,
                                      BRIDGE_UART_QUEUE,
                                      &s_uart_queue,
                                      0);
    if (r != ESP_OK) {
        ESP_LOGE(TAG, "uart_driver_install échoué : %d", r);
        return r;
    }

    r = uart_param_config(BRIDGE_UART_NUM, &cfg);
    if (r != ESP_OK) {
        ESP_LOGE(TAG, "uart_param_config échoué : %d", r);
        return r;
    }

    r = uart_set_pin(BRIDGE_UART_NUM,
                     BRIDGE_UART_TX_PIN, BRIDGE_UART_RX_PIN,
                     UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE);
    if (r != ESP_OK) {
        ESP_LOGE(TAG, "uart_set_pin échoué : %d", r);
        return r;
    }

    /* StreamBuffer byte-oriented entre uart_rx_task et notify_task.
     * xTriggerLevelBytes = 1 : réveille le consumer dès le premier octet. */
    g_uart_to_ble_sb = xStreamBufferCreate(BRIDGE_STREAM_BUF_SZ, 1);
    if (g_uart_to_ble_sb == NULL) {
        ESP_LOGE(TAG, "xStreamBufferCreate échoué (mémoire insuffisante)");
        return ESP_ERR_NO_MEM;
    }

    ESP_LOGI(TAG, "UART%d initialisé — TX=GPIO%d RX=GPIO%d %d baud",
             BRIDGE_UART_NUM, BRIDGE_UART_TX_PIN, BRIDGE_UART_RX_PIN,
             BRIDGE_UART_BAUD);
    return ESP_OK;
}

void vesc_probe_log(void)
{
    /* Paquet COMM_FW_VERSION (cmd=0x00, payload 1 octet).
     * CRC16([0x00]) avec poly 0x1021, init 0 = 0x0000 → hardcodé. */
    static const uint8_t req[] = { 0x02, 0x01, 0x00, 0x00, 0x00, 0x03 };
    uart_write_bytes(BRIDGE_UART_NUM, req, sizeof(req));

    uint8_t buf[80];
    int n = uart_read_bytes(BRIDGE_UART_NUM, buf, sizeof(buf) - 1,
                            pdMS_TO_TICKS(500));
    if (n < 7) {
        ESP_LOGW(TAG, "VESC probe : pas de réponse (n=%d) — VESC connecté ?", n);
        return;
    }

    /* Détermine l'offset payload selon le type de paquet (court/long) */
    int idx;
    if (buf[0] == 0x02) {
        idx = 2;        /* start + len */
    } else if (buf[0] == 0x03) {
        idx = 3;        /* start + len_hi + len_lo */
    } else {
        ESP_LOGW(TAG, "VESC probe : trame invalide (start=0x%02x)", buf[0]);
        return;
    }

    if (idx + 2 >= n || buf[idx] != 0x00) {
        ESP_LOGW(TAG, "VESC probe : réponse inattendue (cmd=0x%02x)", buf[idx]);
        return;
    }

    uint8_t fw_major = buf[idx + 1];
    uint8_t fw_minor = buf[idx + 2];
    idx += 3;

    /* HW name : chaîne terminée par '\0' */
    char hw[32] = "(inconnu)";
    int hw_len = 0;
    while (idx < n - 3 && hw_len < (int)sizeof(hw) - 1 && buf[idx] != '\0') {
        hw[hw_len++] = (char)buf[idx++];
    }
    hw[hw_len] = '\0';

    ESP_LOGI(TAG, "VESC détecté — FW v%d.%d — HW: %s", fw_major, fw_minor, hw);
}

void uart_rx_task(void *arg)
{
    uart_event_t ev;

    while (1) {
        if (!xQueueReceive(s_uart_queue, &ev, portMAX_DELAY)) {
            continue;
        }

        switch (ev.type) {
        case UART_DATA: {
            /* Lit les octets disponibles dans le buffer pré-alloué */
            int n = uart_read_bytes(BRIDGE_UART_NUM, s_rx_buf,
                                    ev.size, portMAX_DELAY);
            if (n > 0 && g_uart_to_ble_sb != NULL) {
                /* Pousse vers notify_task sans bloquer (timeout 0) ;
                 * si le StreamBuffer est plein on perd ces octets plutôt
                 * que de bloquer la réception UART. */
                size_t sent = xStreamBufferSend(g_uart_to_ble_sb,
                                                s_rx_buf, n, 0);
                if (sent < (size_t)n) {
                    ESP_LOGE(TAG, "StreamBuffer plein — %d octets perdus",
                             n - (int)sent);
                }
            }
            break;
        }

        case UART_FIFO_OVF:
            ESP_LOGE(TAG, "FIFO overflow — vidange RX");
            uart_flush_input(BRIDGE_UART_NUM);
            xQueueReset(s_uart_queue);
            break;

        case UART_BUFFER_FULL:
            ESP_LOGE(TAG, "Buffer RX plein — vidange RX");
            uart_flush_input(BRIDGE_UART_NUM);
            xQueueReset(s_uart_queue);
            break;

        default:
            if (BRIDGE_DEBUG) {
                ESP_LOGI(TAG, "UART event type=%d", ev.type);
            }
            break;
        }
    }
}
