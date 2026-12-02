#ifndef RHARNESS_PLUGIN_H
#define RHARNESS_PLUGIN_H
#include <stdint.h>
#include <stddef.h>
#ifdef __cplusplus
extern "C" {
#endif
/* Synchronous C ABI, version 1. UTF-8 JSON bytes are borrowed for the call.
   Write exactly one JSON reply before returning. Return zero on success.
   Neither side retains or frees the other side's buffer. */
typedef int (*rh_write_fn)(void *state, const uint8_t *data, size_t size);
uint32_t rh_plugin_version(void);
int rh_plugin_call(const uint8_t *request, size_t size, void *state, rh_write_fn write);
#ifdef __cplusplus
}
#endif
#endif
