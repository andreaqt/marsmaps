// Botón de emergencia del guante (ESP32-S3-WROOM, ESP-IDF 5.x).
//
// Cableado: un pulsador entre GPIO 4 y GND. No hace falta resistencia: se usa el pull-up interno,
// así que el pin está a 1 en reposo y baja a 0 al pulsar.
//
// Al pulsar publica "EMERGENCIA" en el mismo topic que los gestos (DELANTE / REPOSO / GOLPE).
// La web lo recibe y dispara la alarma en control de misión y en el móvil del astronauta.
//
// Uso, en tu app_main, después de esp_mqtt_client_start(client):
//     emergencia_init(client);
// y añade este archivo a SRCS en el CMakeLists.txt de main.

#include "driver/gpio.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "mqtt_client.h"

#ifndef MQTT_TOPIC
#define MQTT_TOPIC "prueba/luisa"
#endif
#define BTN_EMERGENCIA   GPIO_NUM_4
#define REBOTE_MS        30          // antirrebote del pulsador
#define REPETICION_US    1000000     // como mucho un aviso por segundo aunque se aporree el botón

static QueueHandle_t s_cola;
static esp_mqtt_client_handle_t s_cliente;

// La interrupción solo avisa a la tarea: publicar por MQTT desde una ISR no está permitido.
static void IRAM_ATTR boton_isr(void *arg)
{
    uint32_t pin = (uint32_t)arg;
    xQueueSendFromISR(s_cola, &pin, NULL);
}

static void boton_task(void *arg)
{
    uint32_t pin;
    int64_t ultimo = -REPETICION_US;
    for (;;) {
        if (!xQueueReceive(s_cola, &pin, portMAX_DELAY)) continue;
        vTaskDelay(pdMS_TO_TICKS(REBOTE_MS));
        if (gpio_get_level(BTN_EMERGENCIA) != 0) continue;       // era un rebote: ya no está pulsado
        int64_t ahora = esp_timer_get_time();
        if (ahora - ultimo < REPETICION_US) continue;
        ultimo = ahora;
        // QoS 1: una emergencia no se puede perder si el Wi-Fi parpadea.
        esp_mqtt_client_publish(s_cliente, MQTT_TOPIC, "EMERGENCIA", 0, 1, 0);
    }
}

void emergencia_init(esp_mqtt_client_handle_t cliente)
{
    s_cliente = cliente;
    s_cola = xQueueCreate(4, sizeof(uint32_t));

    gpio_config_t cfg = {
        .pin_bit_mask = 1ULL << BTN_EMERGENCIA,
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_NEGEDGE,                          // flanco de bajada = se acaba de pulsar
    };
    gpio_config(&cfg);
    gpio_install_isr_service(0);                                 // si ya estaba instalado devuelve error y no pasa nada
    gpio_isr_handler_add(BTN_EMERGENCIA, boton_isr, (void *)BTN_EMERGENCIA);
    xTaskCreate(boton_task, "emergencia", 3072, NULL, 10, NULL);
}
