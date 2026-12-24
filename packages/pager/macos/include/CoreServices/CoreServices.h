/* Written for this build. Not Apple code: only the clock call that jitterentropy uses. */
#pragma once
#include <stdint.h>
uint64_t mach_absolute_time(void);
