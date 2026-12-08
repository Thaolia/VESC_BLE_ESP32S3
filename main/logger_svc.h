#pragma once

/*
 * Service GATT du loggeur RAM (commande, état, données) et tâche d'envoi des traces.
 * Appeler après gatt_svr_init() et avant nimble_port_freertos_init().
 */
int logger_svc_init(void);
