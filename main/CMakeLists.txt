idf_component_register(
    SRCS "main.c" "ble_bridge.c" "gatt_svr.c" "uart_bridge.c"
    PRIV_REQUIRES bt nvs_flash esp_driver_uart
    INCLUDE_DIRS ".")
