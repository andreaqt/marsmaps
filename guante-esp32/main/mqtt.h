/** @file mqtt.h
 *
 * @brief MQTT and Wi-Fi network services public interface.
 *
 * @par
 * COPYRIGHT NOTICE: (c) 2024. All rights reserved.
 */

#ifndef MQTT_H
#define MQTT_H

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Global flag indicating Wi-Fi and MQTT are both ready. */
extern bool g_wifi_mqtt_ok;

/*!
 * @brief Initialize network stack and connect to the MQTT broker.
 */
void mqtt_init(void);

/*!
 * @brief Publish the AI-classified result index as a text label.
 *
 * @param[in] result  Numeric class index produced by the classifier.
 */
void mqtt_publish_result(int32_t result);

/*!
 * @brief Publish the EMERGENCIA message (physical emergency button pressed).
 *
 * @return true if the message was handed to the MQTT client.
 */
bool mqtt_publish_emergency(void);

#ifdef __cplusplus
}
#endif

#endif /* MQTT_H */

/*** end of file ***/