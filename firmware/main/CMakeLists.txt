idf_component_register(
    SRCS "main.c" "acquisition.c" "telemetry.c" "sensor.c" "link_ble.c" "update.c"
    INCLUDE_DIRS "."
    REQUIRES app_update esp_app_format esp_partition esp_timer esp_hw_support
             esp_driver_usb_serial_jtag esp_driver_i2c esp_driver_gpio mbedtls nvs_flash bt
)
