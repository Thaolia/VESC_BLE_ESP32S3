idf_component_register(
    SRCS "main.c" "ble_bridge.c" "gatt_svr.c" "uart_bridge.c"
         "vesc_frame.c" "logger.c" "logger_proto.c" "logger_port.c" "logger_svc.c"
    PRIV_REQUIRES bt nvs_flash esp_driver_uart esp_timer esp_app_format
    INCLUDE_DIRS ".")
