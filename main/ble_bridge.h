#pragma once

#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

/*
 * Sémaphore de back-pressure pour notify_task.
 * Incrémenté par BLE_GAP_EVENT_NOTIFY_TX (status 0 ou BLE_HS_EDONE).
 * Décrémenté avant chaque appel à ble_gatts_notify_custom.
 * Créé dans ble_host_task avant nimble_port_run().
 */
extern SemaphoreHandle_t g_notify_sem;

/* Handle de connexion courant (BLE_HS_CONN_HANDLE_NONE si déconnecté) */
extern uint16_t g_conn_handle;

/* MTU effectif mis à jour sur BLE_GAP_EVENT_MTU */
extern uint16_t g_ble_mtu;

/*
 * Configure ble_hs_cfg (sync_cb, reset_cb).
 * Appeler après nimble_port_init() et avant nimble_port_freertos_init().
 */
void ble_bridge_configure(void);

/* Tâche host NimBLE — passée à nimble_port_freertos_init() */
void ble_host_task(void *param);

/* Tâche d'envoi des notifications UART→BLE — à créer via xTaskCreatePinnedToCore */
void notify_task(void *arg);
