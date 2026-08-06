#pragma once

#include <stdint.h>
#include "host/ble_gatt.h"

/* Handle de la caractéristique TX (NOTIFY) — renseigné par la pile GATT
 * lors de ble_gatts_add_svcs, utilisé ensuite par notify_task. */
extern uint16_t g_tx_val_handle;

/* Initialise le serveur GATT (services GAP + GATT + NUS).
 * Appeler avant nimble_port_freertos_init(). */
int gatt_svr_init(void);

/* Callback d'enregistrement GATT (optionnel, branché sur ble_hs_cfg) */
void gatt_svr_register_cb(struct ble_gatt_register_ctxt *ctxt, void *arg);
