import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { BUILD_ROOT } from './browser-store.js';
import { installPackage, parseAndroidManifest, ApkError, Crc32 } from './apk-installer.js';

// A store with real Blobs and WritableStreams, so the streaming paths (slice().stream(),
// DecompressionStream, pipeTo) are exercised exactly as OPFS would.
class MemStore {
  constructor() { this.files = new Map(); }
  async readJson(path, fallback) { const b = this.files.get(path); return b ? JSON.parse(new TextDecoder().decode(b)) : fallback; }
  async writeJson(path, value) { this.files.set(path, new TextEncoder().encode(JSON.stringify(value))); }
  async fileHandle(path, create = false) {
    if (!create && !this.files.has(path)) throw new DOMException('Missing', 'NotFoundError');
    const files = this.files;
    return {
      async getFile() { return new Blob([files.get(path)]); },
      async createWritable() {
        const chunks = [];
        return new WritableStream({
          write(chunk) { chunks.push(chunk.slice()); },
          close() { files.set(path, Buffer.concat(chunks)); },
        });
      },
    };
  }
  async remove(path, recursive = false) {
    let hit = this.files.delete(path);
    if (recursive) for (const key of [...this.files.keys()]) if (key.startsWith(path + '/')) { this.files.delete(key); hit = true; }
    if (!hit) throw new DOMException('Missing', 'NotFoundError');
  }
}

async function stage(name, ext = 'apk') {
  const bytes = await readFile(new URL(`./testdata/${name}`, import.meta.url));
  const sha = createHash('sha256').update(bytes).digest('hex');
  const store = new MemStore();
  const root = `${BUILD_ROOT}/.incoming/${sha}`;
  store.files.set(`${root}/original.${ext}`, bytes);
  await store.writeJson(`${root}/metadata.json`, { schema: 1, sha256: sha, original_name: name, status: 'pending-validation', launchable: false });
  return { store, sha, root, bytes };
}
const reject = async (name, code, ext = 'apk', options) => {
  const { store, sha, root } = await stage(name, ext);
  await assert.rejects(() => installPackage(store, sha, options), error => error instanceof ApkError && error.code === code, `${name} -> ${code}`);
  const meta = await store.readJson(`${root}/metadata.json`);
  assert.equal(meta.status, 'rejected'); assert.equal(meta.launchable, false); assert.equal(meta.reject_reason.code, code);
  assert.ok(![...store.files.keys()].some(k => k.startsWith(`${root}/lib/`)), 'nothing half-extracted remains');
};

test('CRC-32 matches the standard check value', () => {
  const crc = new Crc32(); crc.update(new TextEncoder().encode('123456789'));
  assert.equal(crc.value(), 0xcbf43926);
});

test('a v2 RSA-signed APK is verified, unpacked and marked validated-x86_64', async () => {
  const { store, sha, root } = await stage('good-v2-rsa.apk');
  const stages = [];
  const meta = await installPackage(store, sha, { onProgress: s => stages.push(s) });
  assert.equal(meta.status, 'validated-x86_64'); assert.equal(meta.launchable, true);
  assert.equal(meta.package, 'com.roblox.client'); assert.equal(meta.version_code, 2700); assert.equal(meta.version_name, '2.700.0');
  assert.deepEqual(meta.signing.schemes, ['v2']); assert.match(meta.signing.cert_sha256, /^[0-9a-f]{64}$/);
  const lib = store.files.get(`${root}/lib/x86_64/libroblox.so`);
  assert.ok(lib && lib.length > 100 && lib[0] === 0x7f && lib[1] === 0x45, 'libroblox.so extracted intact');
  assert.equal(Buffer.from(store.files.get(`${root}/assets/content/hello.txt`)).toString().slice(0, 16), 'hello from asset');
  assert.deepEqual(await store.readJson(`${root}/metadata.json`), meta);
  assert.ok(stages.includes('verify') && stages.includes('extract') && stages.at(-1) === 'done');
  assert.deepEqual(await installPackage(store, sha), meta, 'an already validated package is a no-op');
});

test('a v3 ECDSA-signed APK with a UTF-8 manifest string pool validates', async () => {
  const { store, sha } = await stage('good-v3-ec-utf8.apk');
  const meta = await installPackage(store, sha);
  assert.deepEqual(meta.signing.schemes, ['v3']); assert.equal(meta.version_name, '2.700.0');
});

test('modifying one byte after signing is rejected as tampered', () => reject('tampered.apk', 'tampered'));
test('an unsigned APK is rejected', () => reject('unsigned.apk', 'unsigned'));
test('an ARM-only APK is rejected with a clear x86-64 error', () => reject('arm-only.apk', 'no-x86_64'));
test('a package that is not the Roblox client is rejected', () => reject('wrong-package.apk', 'wrong-package'));
test('a certificate that is not pinned is rejected when pins are configured', () => reject('good-v2-rsa.apk', 'untrusted-signer', 'apk', { pinnedCerts: ['0'.repeat(64)] }));

test('an XAPK merges x86-64 libraries from the config split and drops the temp splits', async () => {
  const { store, sha, root } = await stage('good.xapk', 'xapk');
  const meta = await installPackage(store, sha);
  assert.equal(meta.status, 'validated-x86_64'); assert.equal(meta.split_count, 2);
  assert.ok(store.files.has(`${root}/lib/x86_64/libroblox.so`));
  assert.ok(![...store.files.keys()].some(k => k.includes('/splits/')), 'splits removed');
});
test('an XAPK whose split is signed by a different key is rejected', () => reject('mixed-signers.xapk', 'mismatch', 'xapk'));

test('parseAndroidManifest rejects non-binary XML', () => {
  assert.throws(() => parseAndroidManifest(new TextEncoder().encode('<manifest package="x"/>')), /binary XML/);
});
