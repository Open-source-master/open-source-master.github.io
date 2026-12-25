import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { SharedHostResponseRing } from '../host-bridge.js';

const bytes = await readFile(new URL('../build/cordial-abi-probe.wasm', import.meta.url));
let memory;
let received;
const imports = {
  cordial_host: {
    post(pointer) {
      const heap = new Uint8Array(memory.buffer);
      let end = pointer;
      while (heap[end] !== 0) end++;
      received = new TextDecoder().decode(heap.subarray(pointer, end));
      return 0;
    },
  },
};
const { instance } = await WebAssembly.instantiate(bytes, imports);
memory = instance.exports.memory;
assert(memory instanceof WebAssembly.Memory, 'module should export linear memory');
assert(memory.buffer instanceof SharedArrayBuffer, 'memory should be shared for worker/thread compatibility');
assert.equal(instance.exports.CordialWebHostIsAvailable(), 1, 'Wasm host adapter should advertise availability');

const simdLeft = 512;
const simdRight = 528;
const simdOut = 544;
const int32 = new Int32Array(memory.buffer);
int32.set([1, 2, 3, 4], simdLeft / 4);
int32.set([5, 6, 7, 8], simdRight / 4);
instance.exports.cordial_simd_probe(simdLeft, simdRight, simdOut);
assert.deepEqual(Array.from(int32.slice(simdOut / 4, simdOut / 4 + 4)), [6, 8, 10, 12],
  'Wasm SIMD i32x4 addition should run on the host implementation');
const left = 0x1122334455667788n;
const right = 0x8877665544332211n;
const result = instance.exports.cordial_abi_probe(left, right);
assert.equal(result, BigInt.asIntN(64, left ^ right), 'i64 ABI must preserve all 64 bits');
assert.equal(received, '88776655443322111122334455667788', 'C bridge should deliver the guest frame to the host import');

const data = new TextEncoder().encode('{"type":"response","request_id":5}');
const heap = new Uint8Array(memory.buffer);
const src = 256;
const dst = 2048;
heap.set(data, src);
assert.equal(instance.exports.CordialWebHostQueueResponse(src, data.length), 0);
const length = instance.exports.CordialWebHostTryReceive(dst, 1024);
assert.equal(length, data.length);
assert.equal(new TextDecoder().decode(heap.subarray(dst, dst + length)), new TextDecoder().decode(data));
assert.equal(instance.exports.CordialWebHostTryReceive(dst, 1024), 0, 'queue should be empty after pop');

// Main-thread JavaScript writes directly into Blink's shared linear memory.
// The same C consumer must observe the response without a worker message event.
const ring = new SharedHostResponseRing({
  buffer: memory.buffer,
  address: instance.exports.CordialWebHostSharedRingAddress(),
  capacity: instance.exports.CordialWebHostSharedRingCapacity(),
  frameMax: instance.exports.CordialWebHostSharedRingFrameMax(),
});
const hostEvent = { type: 'response', data: { request_id: 9, result: { type: 'unit' } } };
assert.equal(ring.enqueue(hostEvent), true, 'main thread should enqueue response in shared memory');
const hostLength = instance.exports.CordialWebHostTryReceive(dst, 1024);
assert.ok(hostLength > 0);
assert.deepEqual(JSON.parse(new TextDecoder().decode(heap.subarray(dst, dst + hostLength))), hostEvent);

const slot = 64;
new DataView(memory.buffer).setUint32(slot, 9, true);
assert.equal(instance.exports.cordial_atomic_add(slot, 4), 9, 'atomic add returns previous value');
assert.equal(new DataView(memory.buffer).getUint32(slot, true), 13, 'atomic add stores updated value');
console.log('Wasm host ABI/SIMD: PASS (i64, shared memory, atomics, import, SIMD i32x4, shared JS-to-C response ring)');
