#include <stdint.h>
#include <stddef.h>
#include <wasm_simd128.h>
#include "../../engine/blink/blink/cordial_web_host.h"

static char hex_digit(unsigned value) {
  return (char)(value < 10 ? '0' + value : 'a' + value - 10);
}

/* Exercises wasm i64 parameters, host import, and exported linear memory. */
__attribute__((visibility("default")))
uint64_t cordial_abi_probe(uint64_t left, uint64_t right) {
  char frame[33];
  for (unsigned i = 0; i < 16; ++i) {
    uint8_t byte = (uint8_t)((i < 8 ? left : right) >> ((i % 8) * 8));
    frame[i * 2] = hex_digit(byte >> 4);
    frame[i * 2 + 1] = hex_digit(byte & 15);
  }
  frame[32] = 0;
  (void)CordialWebHostPostJson(frame);
  return left ^ right;
}

__attribute__((visibility("default")))
uint32_t cordial_atomic_add(uint32_t *value, uint32_t delta) {
  return __atomic_fetch_add(value, delta, __ATOMIC_SEQ_CST);
}

/* Verifies that the optimized build really emits/accepts Wasm SIMD rather
 * than merely passing -msimd128 as an unused build flag. */
__attribute__((visibility("default")))
void cordial_simd_probe(const int32_t *left, const int32_t *right,
                        int32_t *output) {
  v128_t a = wasm_v128_load(left);
  v128_t b = wasm_v128_load(right);
  wasm_v128_store(output, wasm_i32x4_add(a, b));
}
