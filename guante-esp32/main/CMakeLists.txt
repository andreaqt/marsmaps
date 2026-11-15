# ruta base del SDK de Edge Impulse
set(EI_SDK_PATH "${CMAKE_CURRENT_LIST_DIR}/../components/edge-impulse/edge-impulse-sdk")

idf_component_register(
    SRCS "mqtt.cpp" "main.cpp"
    INCLUDE_DIRS "."
    # El gestor ya inyecta esp-dsp él solo gracias al archivo .yml creado
    REQUIRES edge-impulse driver nvs_flash esp_wifi esp_event mqtt esp_netif
)

# silencia los warnings 
target_compile_options(${COMPONENT_LIB} PRIVATE 
    "-w"
    "-Wno-error"
    "-Wno-deprecated-declarations"
)