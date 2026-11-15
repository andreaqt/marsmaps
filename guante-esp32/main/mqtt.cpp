/** @file mqtt.c
 *
 * @brief MQTT and Wi-Fi network services implementation.
 *
 * @par
 * COPYRIGHT NOTICE: (c) 2024. All rights reserved.
 */

#include "mqtt.h"

#include <stdio.h>

#include "esp_wifi.h"
#include "esp_event.h"
#include "esp_log.h"
#include "nvs_flash.h"
#include "mqtt_client.h"

#define WIFI_SSID   "TU_WIFI"
#define WIFI_PASS   "TU_CONTRASENA"
#define MQTT_URI    "mqtt://broker.emqx.io"
#define MQTT_TOPIC  "prueba/luisa"

static char const * const TAG = "MQTT_MODULE";

static esp_mqtt_client_handle_t s_client = NULL;

/* Global flag: true when both Wi-Fi and MQTT are connected. */
bool g_wifi_mqtt_ok = false;


/*!
 * @brief Handle MQTT connection and disconnection events.
 *
 * @param[in] handler_args  Unused user-data pointer.
 * @param[in] base          Event base identifier.
 * @param[in] event_id      Specific event within the base.
 * @param[in] event_data    Event-specific payload pointer.
 */
static void
mqtt_event_handler (void * handler_args,
                    esp_event_base_t base,
                    int32_t event_id,
                    void * event_data)
{
    switch (event_id)
    {
        case MQTT_EVENT_CONNECTED:
        {
            ESP_LOGI(TAG, "MQTT conectado con exito!");
            g_wifi_mqtt_ok = true;
        break;
        }

        case MQTT_EVENT_DISCONNECTED:
        {
            ESP_LOGW(TAG, "MQTT desconectado.");
            g_wifi_mqtt_ok = false;
        break;
        }

        default:
        {
        break;
        }
    }
}


/*!
 * @brief Handle Wi-Fi and IP stack events.
 *
 * NOTE: The MQTT client is started here, once the IP address is assigned,
 * to ensure DNS resolution works. Starting it before IP_EVENT_STA_GOT_IP
 * causes getaddrinfo() to fail with error 202.
 *
 * @param[in] handler_args  Unused user-data pointer.
 * @param[in] base          Event base identifier.
 * @param[in] event_id      Specific event within the base.
 * @param[in] event_data    Event-specific payload pointer.
 */
static void
wifi_event_handler (void * handler_args,
                    esp_event_base_t base,
                    int32_t event_id,
                    void * event_data)
{
    if ((WIFI_EVENT == base) && (WIFI_EVENT_STA_DISCONNECTED == event_id))
    {
        ESP_LOGW(TAG, "Wi-Fi desconectado, reconectando...");
        g_wifi_mqtt_ok = false;
        esp_wifi_connect();
    }
    else if ((IP_EVENT == base) && (IP_EVENT_STA_GOT_IP == event_id))
    {
        ESP_LOGI(TAG, "IP obtenida, arrancando cliente MQTT.");
        esp_mqtt_client_start(s_client);
    }
}


/*!
 * @brief Initialize the network stack and the MQTT client.
 *
 * NOTE: esp_mqtt_client_start() is NOT called here. It is deferred to
 * wifi_event_handler() upon IP_EVENT_STA_GOT_IP so that DNS is available.
 */
void
mqtt_init (void)
{
    /* Initialize NVS; erase and reinitialize if the partition is full
     * or a new version is found. */
    esp_err_t ret = nvs_flash_init();

    if ((ESP_ERR_NVS_NO_FREE_PAGES == ret) ||
        (ESP_ERR_NVS_NEW_VERSION_FOUND == ret))
    {
        ESP_ERROR_CHECK(nvs_flash_erase());
        ret = nvs_flash_init();
    }

    esp_netif_init();
    esp_event_loop_create_default();
    esp_netif_create_default_wifi_sta();

    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    esp_wifi_init(&cfg);

    /* Register Wi-Fi and IP events before starting the driver. */
    esp_event_handler_register(WIFI_EVENT,
                                ESP_EVENT_ANY_ID,
                                wifi_event_handler,
                                NULL);
    esp_event_handler_register(IP_EVENT,
                                IP_EVENT_STA_GOT_IP,
                                wifi_event_handler,
                                NULL);

    wifi_config_t wifi_config = {};
    sprintf((char *)wifi_config.sta.ssid,     WIFI_SSID);
    sprintf((char *)wifi_config.sta.password, WIFI_PASS);

    esp_wifi_set_mode(WIFI_MODE_STA);
    esp_wifi_set_config(WIFI_IF_STA, &wifi_config);
    esp_wifi_start();
    esp_wifi_connect();

    /* Prepare the MQTT client but do NOT start it yet.
     * It will be started in wifi_event_handler() once an IP is assigned. */
    esp_mqtt_client_config_t mqtt_cfg = {};
    mqtt_cfg.broker.address.uri       = MQTT_URI;

    s_client = esp_mqtt_client_init(&mqtt_cfg);
    esp_mqtt_client_register_event(s_client,
                                   (esp_mqtt_event_id_t)ESP_EVENT_ANY_ID,
                                   mqtt_event_handler,
                                   NULL);
}


/*!
 * @brief Publish the exact movement label for the AI result over MQTT.
 *
 * @param[in] result  Class index (0 = DELANTE, 1 = GOLPE, 2 = REPOSO).
 */
void
mqtt_publish_result (int32_t result)
{
    char const * p_label = "desconocido";

    switch (result)
    {
        case 0:
        {
            p_label = "DELANTE";
        break;
        }

        case 1:
        {
            p_label = "GOLPE";
        break;
        }

        case 2:
        {
            p_label = "REPOSO";
        break;
        }

        default:
        {
            p_label = "error_ia";
        break;
        }
    }

    if (NULL != s_client)
    {
        esp_mqtt_client_publish(s_client, MQTT_TOPIC, p_label, 0, 0, 0);
        ESP_LOGI(TAG, "Estado enviado: %s", p_label);
    }
}


/*!
 * @brief Publish "EMERGENCIA" on the same topic as the gestures.
 *
 * NOTE: QoS 1, so the broker acknowledges it; an emergency must not be lost
 * on a brief Wi-Fi glitch. The web app reacts to this exact text.
 *
 * @return true if the message was handed to the MQTT client.
 */
bool
mqtt_publish_emergency (void)
{
    if ((NULL == s_client) || !g_wifi_mqtt_ok)
    {
        ESP_LOGW(TAG, "EMERGENCIA pulsada pero MQTT no esta conectado.");

        return false;
    }

    int msg_id = esp_mqtt_client_publish(s_client, MQTT_TOPIC, "EMERGENCIA", 0, 1, 0);
    ESP_LOGW(TAG, "EMERGENCIA enviada (msg_id=%d)", msg_id);

    return (msg_id >= 0);
}

/*** end of file ***/