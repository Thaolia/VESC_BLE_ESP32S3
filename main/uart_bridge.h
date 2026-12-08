#pragma once

#include "esp_err.h"
#include "freertos/FreeRTOS.h"
#include "freertos/stream_buffer.h"

/* StreamBuffer partagé : uart_rx_task (producer) → notify_task (consumer) */
extern StreamBufferHandle_t g_uart_to_ble_sb;

/*
 * Initialise le driver UART, alloue les buffers et le StreamBuffer.
 * Doit être appelé avant nimble_port_init().
 */
esp_err_t uart_bridge_init(void);

/*
 * Envoie COMM_FW_VERSION au VESC et logue la version firmware + nom hardware.
 * Appeler avant la création de uart_rx_task (pas de concurrence sur le ring
 * buffer UART). Non bloquant au-delà de 500 ms si le VESC ne répond pas.
 */
void vesc_probe_log(void);

/*
 * Pousse des octets reçus du VESC vers notify_task, sans bloquer : si le StreamBuffer est
 * plein ils sont perdus plutôt que de retarder la réception UART.
 */
void uart_bridge_forward(const uint8_t *data, size_t len);

/* Task UART RX — épinglée sur CPU1, à créer via xTaskCreatePinnedToCore. */
void uart_rx_task(void *arg);
