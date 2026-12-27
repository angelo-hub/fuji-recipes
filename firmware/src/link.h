// The phone app link: Bluetooth LE + the Fuji Link protocol (see link.c).
#pragma once

#include "esp_err.h"

// Starts Bluetooth and the protocol task. Call after recipes_load() and ptp_start().
esp_err_t link_start(void);
