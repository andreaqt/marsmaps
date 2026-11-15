# 1. Buscar fuentes principales
file(GLOB_RECURSE SOURCES 
    "edge-impulse-sdk/*.cpp"
    "edge-impulse-sdk/*.c"
    "edge-impulse-sdk/*.cc"
    "tflite-model/*.cpp"
)

# 2. Escaneo automático de archivos de porting (DSP/NN)
file(GLOB_RECURSE PORTING_SOURCES 
    "edge-impulse-sdk/porting/espressif/*.c"
    "edge-impulse-sdk/porting/espressif/*.cpp"
)
list(APPEND SOURCES ${PORTING_SOURCES})

# 3. Definir rutas de cabeceras
set(EI_INCLUDE_DIRS
    "."
    "model-parameters"
    "tflite-model"
    "edge-impulse-sdk"
    "edge-impulse-sdk/classifier"
    "edge-impulse-sdk/dsp"
    "edge-impulse-sdk/dsp/kissfft"
    "edge-impulse-sdk/tensorflow"
    "edge-impulse-sdk/third_party"
    "edge-impulse-sdk/third_party/flatbuffers/include"
    "edge-impulse-sdk/third_party/gemmlowp"
    "edge-impulse-sdk/third_party/ruy"
)

# Inclusión automática de carpetas include de porting
file(GLOB_RECURSE PORT_INCS LIST_DIRECTORIES true "edge-impulse-sdk/porting/espressif/*/include")
list(APPEND EI_INCLUDE_DIRS ${PORT_INCS})

# 4. Registro del componente
idf_component_register(
    SRCS ${SOURCES}
    INCLUDE_DIRS "." "model-parameters" "tflite-model" "edge-impulse-sdk" 
    REQUIRES esp_nn esp_timer esp-dsp
)

# 5. Flags y Definiciones
target_compile_options(${COMPONENT_LIB} PRIVATE "-Wno-error" "-Wno-maybe-uninitialized" "-fno-rtti")
target_compile_definitions(${COMPONENT_LIB} PRIVATE "EI_PORTING_ESP32=1" "ESP_NN=1" "MTK_THOR_ACCELERATOR=1" EI_CLASSIFIER_TFLITE_ENABLE_ESP_NN=1)