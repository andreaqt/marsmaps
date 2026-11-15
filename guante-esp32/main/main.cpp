/** @file main.c
 *
 * @brief Entry point and task orchestration for the MPU-6050 + Edge Impulse
 *        inference system with MQTT reporting.
 *
 * @par
 * COPYRIGHT NOTICE: (c) 2024. All rights reserved.
 */

#include <stdio.h>
#include <string.h>
#include <math.h>

#include "esp_log.h"
#include "driver/i2c.h"
#include "driver/gpio.h"
#include "edge-impulse-sdk/classifier/ei_run_classifier.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/semphr.h"

#include "mqtt.h"

/* I2C bus configuration. */
#define I2C_MASTER_SCL_IO    9
#define I2C_MASTER_SDA_IO    8
#define I2C_MASTER_NUM       I2C_NUM_0
#define I2C_MASTER_FREQ_HZ   400000

/* MPU-6050 register map. */
#define MPU6050_ADDR         0x68
#define MPU6050_PWR_MGMT_1   0x6B
#define MPU6050_ACCEL_XOUT_H 0x3B

#define BUFFER_SIZE          (EI_CLASSIFIER_DSP_INPUT_FRAME_SIZE)

/* Emergency push button: wired between GPIO 4 and GND (internal pull-up,
 * so the pin reads 1 at rest and 0 while pressed). */
#define EMERGENCY_BTN_IO     GPIO_NUM_4

static char const * const TAG = "MAIN_AI";

static SemaphoreHandle_t   s_data_ready_semaphore = NULL;
static portMUX_TYPE        s_sensor_data_mux       = portMUX_INITIALIZER_UNLOCKED;
static portMUX_TYPE        s_ai_result_mux         = portMUX_INITIALIZER_UNLOCKED;

/* Shared accelerometer readings (g-force per axis). */
float   g_sensor_data[3] = { 0.0f, 0.0f, 0.0f };

/* Shared AI result; default is class 2 (REPOSO). */
uint8_t g_ai_result = 2u;

static float    s_features_buffer[BUFFER_SIZE];
static int32_t  s_buf_idx  = 0;
static bool     s_buf_full = false;

/* Private function prototypes. */
static void     task_sensor    (void * p_parameters);
static void     task_inference (void * p_parameters);
static void     task_mqtt      (void * p_parameters);
static void     task_button    (void * p_parameters);
static bool     read_accel_raw (float * p_ax, float * p_ay, float * p_az);
static int      ei_get_data    (size_t offset, size_t length, float * out_ptr);

esp_err_t mpu6050_init(void);
esp_err_t mpu6050_wake(void);


/*!
 * @brief Read raw accelerometer data from the MPU-6050 and convert to g-force.
 *
 * @param[out] p_ax  Acceleration on the X axis in g.
 * @param[out] p_ay  Acceleration on the Y axis in g.
 * @param[out] p_az  Acceleration on the Z axis in g.
 *
 * @return true on success, false if the I2C transaction failed.
 */
static bool
read_accel_raw (float * p_ax, float * p_ay, float * p_az)
{
    uint8_t   data[6];
    uint8_t   reg = MPU6050_ACCEL_XOUT_H;
    esp_err_t ret = i2c_master_write_read_device(
                        I2C_MASTER_NUM,
                        MPU6050_ADDR,
                        &reg, 1,
                        data, 6,
                        1000 / portTICK_PERIOD_MS);

    if (ESP_OK != ret)
    {
        return false;
    }

    int16_t x_raw = (int16_t)((data[0] << 8) | data[1]);
    int16_t y_raw = (int16_t)((data[2] << 8) | data[3]);
    int16_t z_raw = (int16_t)((data[4] << 8) | data[5]);

    /* NOTE: Divisor 16384.0f corresponds to ±2 g full-scale range. */
    *p_ax = (float)x_raw / 16384.0f;
    *p_ay = (float)y_raw / 16384.0f;
    *p_az = (float)z_raw / 16384.0f;

    return true;
}


/*!
 * @brief Edge Impulse mandatory callback to copy a window of feature data.
 *
 * @param[in]  offset   Starting index within s_features_buffer.
 * @param[in]  length   Number of float samples to copy.
 * @param[out] out_ptr  Destination buffer provided by the SDK.
 *
 * @return Always 0 (success).
 */
static int
ei_get_data (size_t offset, size_t length, float * out_ptr)
{
    memcpy(out_ptr, s_features_buffer + offset, length * sizeof(float));

    return 0;
}


/*!
 * @brief Configure the I2C bus and wake the MPU-6050 from sleep mode.
 *
 * @return ESP_OK on success, or an ESP-IDF error code on failure.
 */
esp_err_t
mpu6050_init (void)
{
    i2c_config_t conf     = {};
    conf.mode             = I2C_MODE_MASTER;
    conf.sda_io_num       = I2C_MASTER_SDA_IO;
    conf.sda_pullup_en    = GPIO_PULLUP_ENABLE;
    conf.scl_io_num       = I2C_MASTER_SCL_IO;
    conf.scl_pullup_en    = GPIO_PULLUP_ENABLE;
    conf.master.clk_speed = I2C_MASTER_FREQ_HZ;
    conf.clk_flags        = 0;

    i2c_param_config(I2C_MASTER_NUM, &conf);
    i2c_driver_install(I2C_MASTER_NUM, conf.mode, 0, 0, 0);

    /* NOTE: The MPU-6050 needs some time after power-up before it accepts
     * commands. If the wake-up write arrives too early it is lost, the chip
     * stays asleep and every axis reads 0.00, so retry a few times. */
    esp_err_t ret = ESP_FAIL;

    for (int32_t attempt = 0; (attempt < 5) && (ESP_OK != ret); attempt++)
    {
        vTaskDelay(pdMS_TO_TICKS(100));
        ret = mpu6050_wake();
    }

    return ret;
}


/*!
 * @brief Take the MPU-6050 out of sleep mode.
 *
 * @return ESP_OK on success, or an ESP-IDF error code on failure.
 */
esp_err_t
mpu6050_wake (void)
{
    /* Writing 0x00 to PWR_MGMT_1 disables sleep mode. */
    uint8_t data[] = { MPU6050_PWR_MGMT_1, 0x00 };

    return i2c_master_write_to_device(I2C_MASTER_NUM,
                                      MPU6050_ADDR,
                                      data,
                                      sizeof(data),
                                      1000 / portTICK_PERIOD_MS);
}


/*!
 * @brief Application entry point: initialize hardware and launch tasks.
 */
extern "C" void
app_main (void)
{
    ESP_LOGI(TAG, "Iniciando Hardware...");

    if (ESP_OK != mpu6050_init())
    {
        ESP_LOGE(TAG, "ERROR: No se pudo encontrar el MPU6050.");
    }

    s_data_ready_semaphore = xSemaphoreCreateBinary();

    xTaskCreatePinnedToCore(task_sensor,    "task_sensor",    4096, NULL, 5, NULL, 0);
    xTaskCreatePinnedToCore(task_inference, "task_inference", 8192, NULL, 6, NULL, 1);
    xTaskCreatePinnedToCore(task_mqtt,      "task_mqtt",      4096, NULL, 4, NULL, 0);
    xTaskCreatePinnedToCore(task_button,    "task_button",    3072, NULL, 7, NULL, 0);

    for (;;)
    {
        vTaskDelay(pdMS_TO_TICKS(10000));
    }
}


/*!
 * @brief Sensor task: samples the accelerometer at 50 Hz (every 20 ms).
 *
 * @param[in] p_parameters  Unused FreeRTOS task parameter.
 */
static void
task_sensor (void * p_parameters)
{
    for (;;)
    {
        float ax = 0.0f;
        float ay = 0.0f;
        float az = 0.0f;

        if (!read_accel_raw(&ax, &ay, &az))
        {
            /* Without this log a dead sensor is silent: no samples reach the
             * classifier and the device stays on REPOSO forever. */
            static int32_t s_read_errors = 0;

            if (0 == (s_read_errors++ % 50))
            {
                ESP_LOGE(TAG, "MPU6050 sin respuesta por I2C (SDA=%d SCL=%d): no hay datos para la IA.",
                         I2C_MASTER_SDA_IO, I2C_MASTER_SCL_IO);
            }

            vTaskDelay(pdMS_TO_TICKS(20));
            continue;
        }

        /* The three axes at exactly 0 is not a real reading (gravity alone is
         * 1 g): the chip answers on the bus but is asleep, e.g. after a brief
         * power glitch on its supply wire. Wake it up again and skip the sample. */
        static int32_t s_zero_samples = 0;

        if ((0.0f == ax) && (0.0f == ay) && (0.0f == az))
        {
            if (++s_zero_samples >= 10)
            {
                s_zero_samples = 0;
                ESP_LOGW(TAG, "MPU6050 dormido (X=Y=Z=0): se le manda despertar. %s",
                         (ESP_OK == mpu6050_wake()) ? "OK" : "No responde: revisa alimentacion y cables.");
                vTaskDelay(pdMS_TO_TICKS(100));
            }

            vTaskDelay(pdMS_TO_TICKS(20));
            continue;
        }

        s_zero_samples = 0;

        taskENTER_CRITICAL(&s_sensor_data_mux);
        g_sensor_data[0] = ax;
        g_sensor_data[1] = ay;
        g_sensor_data[2] = az;
        taskEXIT_CRITICAL(&s_sensor_data_mux);

        xSemaphoreGive(s_data_ready_semaphore);
        vTaskDelay(pdMS_TO_TICKS(20));
    }
}


/*!
 * @brief Inference task: manages the sliding feature window and runs the
 *        Edge Impulse classifier.
 *
 * @param[in] p_parameters  Unused FreeRTOS task parameter.
 */
static void
task_inference (void * p_parameters)
{
    /* NOTE: Value 3 is used as a sentinel meaning "no previous class". */
    uint8_t last_ai_change   = 3u;
    int32_t stability_counter = 0;

    /* Consecutive high-confidence predictions required before accepting. */
    const int32_t SAMPLES_NEEDED        = 6;
    const float   CONFIDENCE_THRESHOLD  = 0.96f;

    TickType_t    lock_until  = 0;

    /* NOTE: 1200 ms lock prevents burst re-triggering after a gesture. */
    const int32_t LOCK_TIME_MS = 1200;

    float   nx            = 0.0f;
    float   ny            = 0.0f;
    float   nz            = 0.0f;
    int32_t print_counter = 0;

    memset(s_features_buffer, 0, sizeof(s_features_buffer));
    s_buf_idx  = 0;
    s_buf_full = false;

    for (;;)
    {
        if (pdTRUE == xSemaphoreTake(s_data_ready_semaphore, portMAX_DELAY))
        {
            /* Wait for the network to be ready before filling the buffer. */
            if (!g_wifi_mqtt_ok)
            {
                s_buf_idx  = 0;
                s_buf_full = false;
                continue;
            }

            taskENTER_CRITICAL(&s_sensor_data_mux);
            nx = g_sensor_data[0];
            ny = g_sensor_data[1];
            nz = g_sensor_data[2];
            taskEXIT_CRITICAL(&s_sensor_data_mux);

            /* Discard samples during the post-gesture lock period. */
            if (xTaskGetTickCount() < lock_until)
            {
                last_ai_change    = 3u;
                stability_counter = 0;
                s_buf_idx         = 0;
                s_buf_full        = false;
                continue;
            }

            /* Fill the buffer until it holds a full classifier window. */
            if (!s_buf_full)
            {
                if (s_buf_idx <= (BUFFER_SIZE - 3))
                {
                    s_features_buffer[s_buf_idx]     = nx;
                    s_features_buffer[s_buf_idx + 1] = ny;
                    s_features_buffer[s_buf_idx + 2] = nz;
                    s_buf_idx += 3;
                }

                if (s_buf_idx >= BUFFER_SIZE)
                {
                    s_buf_full = true;
                }
            }
            else
            {
                /* Slide the window by one sample (3 floats). */
                memmove(&s_features_buffer[0],
                        &s_features_buffer[3],
                        (BUFFER_SIZE - 3) * sizeof(float));

                s_features_buffer[BUFFER_SIZE - 3] = nx;
                s_features_buffer[BUFFER_SIZE - 2] = ny;
                s_features_buffer[BUFFER_SIZE - 1] = nz;
            }

            if (!s_buf_full)
            {
                continue;
            }

            signal_t sig;
            sig.total_length = BUFFER_SIZE;
            sig.get_data     = &ei_get_data;

            ei_impulse_result_t ei_result    = { 0 };
            EI_IMPULSE_ERROR    ei_ret       = run_classifier(&sig,
                                                              &ei_result,
                                                              false);

            if (EI_IMPULSE_OK != ei_ret)
            {
                continue;
            }

            float   max_val             = 0.0f;

            /* NOTE: Default to class 2 (REPOSO) when no class wins. */
            uint8_t predicted_label_idx = 2u;

            for (size_t idx = 0u; idx < EI_CLASSIFIER_LABEL_COUNT; idx++)
            {
                if (ei_result.classification[idx].value > max_val)
                {
                    max_val             = ei_result.classification[idx].value;
                    predicted_label_idx = (uint8_t)idx;
                }
            }

            print_counter++;

            if (print_counter >= 5)
            {
                printf("X:%.2f Y:%.2f Z:%.2f | PRED:%d Conf:%.2f\n",
                       nx, ny, nz, predicted_label_idx, max_val);
                print_counter = 0;
            }

            /* Apply stability filter: require SAMPLES_NEEDED consecutive
             * high-confidence predictions of the same class. */
            if (max_val >= CONFIDENCE_THRESHOLD)
            {
                if (predicted_label_idx == last_ai_change)
                {
                    stability_counter++;

                    if (stability_counter >= SAMPLES_NEEDED)
                    {
                        taskENTER_CRITICAL(&s_ai_result_mux);
                        g_ai_result = predicted_label_idx;
                        taskEXIT_CRITICAL(&s_ai_result_mux);

                        /* Lock out further detections for dynamic gestures. */
                        if ((0u == predicted_label_idx) ||
                            (1u == predicted_label_idx))
                        {
                            lock_until = xTaskGetTickCount()
                                         + pdMS_TO_TICKS(LOCK_TIME_MS);

                            s_buf_idx         = 0;
                            s_buf_full        = false;
                            last_ai_change    = 3u;
                            stability_counter = 0;
                        }
                    }
                }
                else
                {
                    last_ai_change    = predicted_label_idx;
                    stability_counter = 1;
                }
            }
        }
    }
}


/*!
 * @brief MQTT task: publishes a new result only when the AI class changes.
 *
 * @param[in] p_parameters  Unused FreeRTOS task parameter.
 */
static void
task_mqtt (void * p_parameters)
{
    uint8_t local_result     = 0u;
    uint8_t last_sent_result = 255u;

    mqtt_init();

    for (;;)
    {
        taskENTER_CRITICAL(&s_ai_result_mux);
        local_result = g_ai_result;
        taskEXIT_CRITICAL(&s_ai_result_mux);

        if (g_wifi_mqtt_ok && (local_result != last_sent_result))
        {
            mqtt_publish_result((int32_t)local_result);
            last_sent_result = local_result;
        }

        vTaskDelay(pdMS_TO_TICKS(40));
    }
}


/*!
 * @brief Button task: polls the emergency push button and publishes
 *        EMERGENCIA once per press.
 *
 * NOTE: Polling every 10 ms with a 30 ms debounce is enough for a push button
 * and avoids publishing from an ISR. Independent from the AI tasks, so it
 * works even if the accelerometer or the classifier fail.
 *
 * @param[in] p_parameters  Unused FreeRTOS task parameter.
 */
static void
task_button (void * p_parameters)
{
    gpio_config_t cfg = {};
    cfg.pin_bit_mask  = (1ULL << EMERGENCY_BTN_IO);
    cfg.mode          = GPIO_MODE_INPUT;
    cfg.pull_up_en    = GPIO_PULLUP_ENABLE;
    cfg.pull_down_en  = GPIO_PULLDOWN_DISABLE;
    cfg.intr_type     = GPIO_INTR_DISABLE;
    gpio_config(&cfg);

    int32_t low_count = 0;      /* consecutive 10 ms polls reading "pressed" */
    bool    pending   = false;  /* pressed while MQTT was down: retry later  */

    for (;;)
    {
        if (0 == gpio_get_level(EMERGENCY_BTN_IO))
        {
            low_count++;

            if (3 == low_count)     /* 30 ms stable low = a real press */
            {
                ESP_LOGW(TAG, "Boton de EMERGENCIA pulsado (GPIO %d).", (int)EMERGENCY_BTN_IO);
                pending = true;
            }
        }
        else
        {
            low_count = 0;
        }

        if (pending && mqtt_publish_emergency())
        {
            pending = false;
        }

        vTaskDelay(pdMS_TO_TICKS(pending ? 250 : 10));
    }
}

/*** end of file ***/