// Real APK/XAPK validation and x86-64 extraction for the browser version store.
//
// Native Cordial's version store accepts a Roblox package only after it has been
// opened, identified, signature-checked and unpacked. This module does the same
// inside the browser, streaming from and to OPFS so that a 300 MB package never
// needs to exist in memory:
//
//   1. ZIP: end-of-central-directory, central directory, CRC-32 on every entry.
//   2. AndroidManifest.xml (binary AXML): package, versionCode, versionName.
//   3. Signature: APK Signature Scheme v2/v3 are verified cryptographically with
//      WebCrypto (signature over signed data, signed-data digest against the
//      real chunked content digest of the archive, certificate/public-key match).
//      A v1-only (META-INF) APK is reported as unverified and rejected.
//   4. XAPK: manifest.json plus split APKs; every split must carry the same
//      package and the same signing certificate as the base.
//   5. Extraction of lib/x86_64/** and assets/** into
//        builds/.incoming/<sha256>/{lib/x86_64,assets}
//      followed by the metadata transition pending-validation -> validated-x86_64.
//
// Limits are deliberate: ZIP64 is refused, and per-entry/total sizes are capped.

import { BUILD_ROOT } from './browser-store.js';

export const ALLOWED_PACKAGES = ['com.roblox.client'];
export const MAX_ENTRY_BYTES = 1.5 * 1024 ** 3;
export const MAX_TOTAL_BYTES = 3 * 1024 ** 3;

export class ApkError extends Error {
  constructor(code, message) { super(message); this.name = 'ApkError'; this.code = code; }
}

const le16 = (v, o) => v.getUint16(o, true);
const le32 = (v, o) => v.getUint32(o, true);
const le64 = (v, o) => Number(v.getBigUint64(o, true));
const textDecoder = new TextDecoder('utf-8');

// ---------------------------------------------------------------- CRC-32 ----
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
export class Crc32 {
  constructor() { this.state = 0xffffffff; }
  update(bytes) { let c = this.state; for (let i = 0; i < bytes.length; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8); this.state = c; }
  value() { return (this.state ^ 0xffffffff) >>> 0; }
}

// ------------------------------------------------------------------ ZIP -----
export class ZipReader {
  constructor(blob) { this.blob = blob; this.entries = []; this.byName = new Map(); }

  async open() {
    const size = this.blob.size;
    if (size < 22) throw new ApkError('not-a-zip', 'The file is too small to be an APK.');
    const tailLength = Math.min(size, 65557);
    const tailStart = size - tailLength;
    const tail = new Uint8Array(await this.blob.slice(tailStart, size).arrayBuffer());
    const view = new DataView(tail.buffer);
    let eocd = -1;
    for (let i = tailLength - 22; i >= 0; i -= 1) if (le32(view, i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new ApkError('not-a-zip', 'Not a ZIP/APK archive: no end-of-central-directory record.');
    const total = le16(view, eocd + 10);
    const cdSize = le32(view, eocd + 12);
    const cdOffset = le32(view, eocd + 16);
    if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new ApkError('zip64', 'ZIP64 archives are not supported.');
    if (cdOffset + cdSize > tailStart + eocd) throw new ApkError('corrupt', 'The central directory lies outside the archive.');
    this.eocdOffset = tailStart + eocd;
    this.eocdBytes = tail.slice(eocd);
    this.cdOffset = cdOffset;
    this.cdSize = cdSize;
    const cd = new Uint8Array(await this.blob.slice(cdOffset, cdOffset + cdSize).arrayBuffer());
    const cv = new DataView(cd.buffer);
    let p = 0;
    for (let i = 0; i < total; i += 1) {
      if (p + 46 > cd.length || le32(cv, p) !== 0x02014b50) throw new ApkError('corrupt', 'Malformed central directory.');
      const nameLength = le16(cv, p + 28), extraLength = le16(cv, p + 30), commentLength = le16(cv, p + 32);
      const entry = {
        flags: le16(cv, p + 8), method: le16(cv, p + 10), crc: le32(cv, p + 16),
        compressedSize: le32(cv, p + 20), size: le32(cv, p + 24), localOffset: le32(cv, p + 42),
        name: textDecoder.decode(cd.subarray(p + 46, p + 46 + nameLength)),
      };
      this.entries.push(entry);
      this.byName.set(entry.name, entry);
      p += 46 + nameLength + extraLength + commentLength;
    }
    return this;
  }

  get(name) { return this.byName.get(name) || null; }

  async rawStream(entry) {
    const header = new DataView(await this.blob.slice(entry.localOffset, entry.localOffset + 30).arrayBuffer());
    if (header.byteLength < 30 || le32(header, 0) !== 0x04034b50) throw new ApkError('corrupt', `Bad local header for ${entry.name}.`);
    const start = entry.localOffset + 30 + le16(header, 26) + le16(header, 28);
    const compressed = this.blob.slice(start, start + entry.compressedSize).stream();
    if (entry.method === 0) return compressed;
    if (entry.method === 8) return compressed.pipeThrough(new DecompressionStream('deflate-raw'));
    throw new ApkError('unsupported', `Unsupported compression method ${entry.method} for ${entry.name}.`);
  }

  /** Stream an entry into `writable`, checking size and CRC-32 as it passes. */
  async extractTo(entry, writable, budget = { remaining: MAX_TOTAL_BYTES }) {
    if (entry.size > MAX_ENTRY_BYTES) throw new ApkError('too-large', `${entry.name} is larger than the per-file limit.`);
    const crc = new Crc32();
    let written = 0;
    const tap = new TransformStream({
      transform(chunk, controller) {
        written += chunk.length; budget.remaining -= chunk.length;
        if (written > entry.size || budget.remaining < 0) throw new ApkError('too-large', `${entry.name} expands beyond its declared size.`);
        crc.update(chunk); controller.enqueue(chunk);
      },
      flush() {
        if (written !== entry.size || crc.value() !== entry.crc) throw new ApkError('corrupt', `${entry.name} failed its CRC-32 check.`);
      },
    });
    await (await this.rawStream(entry)).pipeThrough(tap).pipeTo(writable);
  }

  async readBytes(entry, limit = 8 * 1024 * 1024) {
    if (entry.size > limit) throw new ApkError('too-large', `${entry.name} is unexpectedly large.`);
    const chunks = []; let n = 0;
    const sink = new WritableStream({ write(chunk) { chunks.push(chunk.slice()); n += chunk.length; } });
    await this.extractTo(entry, sink, { remaining: limit });
    const out = new Uint8Array(n); let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
  }
}

// ------------------------------------------------------- binary manifest ----
function readStringPool(view, bytes, base, headerSize) {
  const count = le32(view, base + 8), flags = le32(view, base + 16), stringsStart = le32(view, base + 20);
  const utf8 = (flags & 0x100) !== 0;
  const out = new Array(count);
  for (let i = 0; i < count; i += 1) {
    let p = base + stringsStart + le32(view, base + headerSize + i * 4);
    if (utf8) {
      let chars = bytes[p++]; if (chars & 0x80) { chars = ((chars & 0x7f) << 8) | bytes[p++]; }
      let length = bytes[p++]; if (length & 0x80) { length = ((length & 0x7f) << 8) | bytes[p++]; }
      out[i] = textDecoder.decode(bytes.subarray(p, p + length));
    } else {
      let length = le16(view, p); p += 2;
      if (length & 0x8000) { length = ((length & 0x7fff) << 16) | le16(view, p); p += 2; }
      out[i] = String.fromCharCode(...new Uint16Array(bytes.slice(p, p + length * 2).buffer));
    }
  }
  return out;
}

/** Parse the root <manifest> element of a binary AndroidManifest.xml. */
export function parseAndroidManifest(bytes) {
  if (bytes.length < 8) throw new ApkError('bad-manifest', 'AndroidManifest.xml is empty.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (le16(view, 0) !== 0x0003) throw new ApkError('bad-manifest', 'AndroidManifest.xml is not binary XML.');
  let strings = [];
  let offset = le16(view, 2);
  const end = Math.min(le32(view, 4), bytes.length);
  while (offset + 8 <= end) {
    const type = le16(view, offset), headerSize = le16(view, offset + 2), size = le32(view, offset + 4);
    if (size < 8 || offset + size > bytes.length) break;
    if (type === 0x0001) strings = readStringPool(view, bytes, offset, headerSize);
    else if (type === 0x0102) {
      const name = strings[view.getInt32(offset + 20, true)];
      if (name !== 'manifest') throw new ApkError('bad-manifest', 'The root element is not <manifest>.');
      const attrStart = offset + 16 + le16(view, offset + 24), attrSize = le16(view, offset + 26), attrCount = le16(view, offset + 28);
      const result = { package: null, versionCode: null, versionName: null, split: null };
      for (let i = 0; i < attrCount; i += 1) {
        const a = attrStart + i * attrSize;
        const attrName = strings[view.getInt32(a + 4, true)];
        const raw = view.getInt32(a + 8, true), dataType = bytes[a + 15], data = le32(view, a + 16);
        const text = raw >= 0 ? strings[raw] : dataType === 0x03 ? strings[data] : null;
        if (attrName === 'package') result.package = text;
        else if (attrName === 'versionCode') result.versionCode = data;
        else if (attrName === 'versionName') result.versionName = text;
        else if (attrName === 'split') result.split = text;
      }
      if (!result.package) throw new ApkError('bad-manifest', 'The manifest has no package name.');
      return result;
    }
    offset += size;
  }
  throw new ApkError('bad-manifest', 'No <manifest> element found.');
}

// ------------------------------------------------------------- signatures ---
const SIG_BLOCK_MAGIC = 'APK Sig Block 42';
const SCHEME_V2 = 0x7109871a, SCHEME_V3 = 0xf05368c0, SCHEME_V31 = 0x1b93ad61;
const subtle = () => (globalThis.crypto && globalThis.crypto.subtle) || (() => { throw new ApkError('no-crypto', 'WebCrypto is unavailable.'); })();
const concat = (...parts) => { const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
const u32le = n => new Uint8Array([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]);
const hex = bytes => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');

class Cursor {
  constructor(bytes) { this.bytes = bytes; this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); this.pos = 0; }
  get done() { return this.pos >= this.bytes.length; }
  u32() { if (this.pos + 4 > this.bytes.length) throw new ApkError('bad-signature', 'Truncated signing block.'); const v = le32(this.view, this.pos); this.pos += 4; return v; }
  lp() { const n = this.u32(); if (this.pos + n > this.bytes.length) throw new ApkError('bad-signature', 'Truncated signing block field.'); const out = this.bytes.subarray(this.pos, this.pos + n); this.pos += n; return out; }
}

const ALGORITHMS = {
  0x0101: { kind: 'pss', hash: 'SHA-256', salt: 32, chunk: 'SHA-256' },
  0x0102: { kind: 'pss', hash: 'SHA-512', salt: 64, chunk: 'SHA-512' },
  0x0103: { kind: 'pkcs1', hash: 'SHA-256', chunk: 'SHA-256' },
  0x0104: { kind: 'pkcs1', hash: 'SHA-512', chunk: 'SHA-512' },
  0x0201: { kind: 'ecdsa', hash: 'SHA-256', chunk: 'SHA-256' },
  0x0202: { kind: 'ecdsa', hash: 'SHA-512', chunk: 'SHA-512' },
};
const PREFERENCE = [0x0202, 0x0104, 0x0102, 0x0201, 0x0103, 0x0101];

function derRead(bytes, pos) {
  const tag = bytes[pos]; let length = bytes[pos + 1]; let p = pos + 2;
  if (length & 0x80) { const n = length & 0x7f; length = 0; for (let i = 0; i < n; i += 1) length = length * 256 + bytes[p++]; }
  return { tag, start: p, end: p + length, next: p + length, headerStart: pos };
}
/** SubjectPublicKeyInfo bytes of an X.509 certificate. */
function certificateSpki(cert) {
  const certificate = derRead(cert, 0); const tbs = derRead(cert, certificate.start);
  let p = tbs.start; let item = derRead(cert, p);
  if (item.tag === 0xa0) { p = item.next; item = derRead(cert, p); } // [0] version
  for (let skip = 0; skip < 5; skip += 1) { p = item.next; item = derRead(cert, p); } // serial, sigalg, issuer, validity, subject
  return cert.subarray(item.headerStart, item.next);
}
function ecdsaDerToRaw(sig, size) {
  const seq = derRead(sig, 0); const r = derRead(sig, seq.start); const s = derRead(sig, r.next);
  const fit = (item) => { let v = sig.subarray(item.start, item.end); while (v.length > size && v[0] === 0) v = v.subarray(1); const out = new Uint8Array(size); out.set(v, size - v.length); return out; };
  return concat(fit(r), fit(s));
}
function curveOf(spki) {
  const has = oid => { outer: for (let i = 0; i + oid.length <= spki.length; i += 1) { for (let j = 0; j < oid.length; j += 1) if (spki[i + j] !== oid[j]) continue outer; return true; } return false; };
  if (has([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07])) return { name: 'P-256', size: 32 };
  if (has([0x2b, 0x81, 0x04, 0x00, 0x22])) return { name: 'P-384', size: 48 };
  if (has([0x2b, 0x81, 0x04, 0x00, 0x23])) return { name: 'P-521', size: 66 };
  throw new ApkError('bad-signature', 'Unsupported signing key curve.');
}

async function verifySignature(algorithm, spki, data, signature) {
  const s = subtle();
  if (algorithm.kind === 'ecdsa') {
    const curve = curveOf(spki);
    const key = await s.importKey('spki', spki, { name: 'ECDSA', namedCurve: curve.name }, false, ['verify']);
    return s.verify({ name: 'ECDSA', hash: algorithm.hash }, key, ecdsaDerToRaw(signature, curve.size), data);
  }
  if (algorithm.kind === 'pss') {
    const key = await s.importKey('spki', spki, { name: 'RSA-PSS', hash: algorithm.hash }, false, ['verify']);
    return s.verify({ name: 'RSA-PSS', saltLength: algorithm.salt }, key, signature, data);
  }
  const key = await s.importKey('spki', spki, { name: 'RSASSA-PKCS1-v1_5', hash: algorithm.hash }, false, ['verify']);
  return s.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, signature, data);
}

async function findSigningBlock(zip) {
  const cd = zip.cdOffset;
  if (cd < 32) return null;
  const footer = new Uint8Array(await zip.blob.slice(cd - 24, cd).arrayBuffer());
  if (textDecoder.decode(footer.subarray(8)) !== SIG_BLOCK_MAGIC) return null;
  const blockSize = le64(new DataView(footer.buffer), 0);
  const start = cd - blockSize - 8;
  if (start < 0) throw new ApkError('bad-signature', 'The APK signing block is malformed.');
  const body = new Uint8Array(await zip.blob.slice(start + 8, cd - 24).arrayBuffer());
  const pairs = new Map(); const view = new DataView(body.buffer); let p = 0;
  while (p + 12 <= body.length) {
    const length = le64(view, p); const id = le32(view, p + 8);
    if (length < 4 || p + 8 + length > body.length) throw new ApkError('bad-signature', 'Malformed signing-block pair.');
    pairs.set(id, body.subarray(p + 12, p + 8 + length)); p += 8 + length;
  }
  return { start, pairs };
}

async function contentDigest(zip, sigStart, hashName) {
  const s = subtle();
  const digests = [];
  const section = async (from, to) => {
    for (let at = from; at < to; at += 1048576) {
      const bytes = new Uint8Array(await zip.blob.slice(at, Math.min(to, at + 1048576)).arrayBuffer());
      digests.push(new Uint8Array(await s.digest(hashName, concat(new Uint8Array([0xa5]), u32le(bytes.length), bytes))));
    }
  };
  await section(0, sigStart);
  await section(zip.cdOffset, zip.cdOffset + zip.cdSize);
  const eocd = zip.eocdBytes.slice(); new DataView(eocd.buffer).setUint32(16, sigStart, true); // cd offset := signing block start
  digests.push(new Uint8Array(await s.digest(hashName, concat(new Uint8Array([0xa5]), u32le(eocd.length), eocd))));
  return new Uint8Array(await s.digest(hashName, concat(new Uint8Array([0x5a]), u32le(digests.length), ...digests)));
}

/**
 * Verify APK Signature Scheme v2/v3. Returns { schemes, certSha256, verified }
 * or throws ApkError. Rejects unsigned and v1-only packages: v1 alone does not
 * protect the bytes the client actually executes.
 */
export async function verifyApkSignature(zip) {
  const block = await findSigningBlock(zip);
  const hasV1 = zip.entries.some(e => /^META-INF\/[^/]+\.(RSA|DSA|EC)$/i.test(e.name));
  if (!block) throw new ApkError('unsigned', hasV1
    ? 'Only a v1 (JAR) signature is present. v2 or newer is required so the whole archive is covered.'
    : 'The package has no signature.');
  const schemes = []; let certSha = null;
  for (const [id, label] of [[SCHEME_V2, 'v2'], [SCHEME_V3, 'v3'], [SCHEME_V31, 'v3.1']]) {
    const value = block.pairs.get(id);
    if (!value) continue;
    const signers = new Cursor(new Cursor(value).lp());
    let count = 0;
    while (!signers.done) {
      const signer = new Cursor(signers.lp()); count += 1;
      const signedData = signer.lp();
      if (id !== SCHEME_V2) { signer.u32(); signer.u32(); } // minSdk, maxSdk
      const signatureList = new Cursor(signer.lp());
      const publicKey = signer.lp();
      const sigs = new Map();
      while (!signatureList.done) { const rec = new Cursor(signatureList.lp()); const alg = rec.u32(); sigs.set(alg, rec.lp()); }
      const chosen = PREFERENCE.find(alg => sigs.has(alg));
      if (!chosen) throw new ApkError('bad-signature', 'No supported signature algorithm.');
      const algorithm = ALGORITHMS[chosen];
      if (!(await verifySignature(algorithm, publicKey, signedData, sigs.get(chosen)))) throw new ApkError('bad-signature', `The ${label} signature does not verify.`);
      const sd = new Cursor(signedData); const digests = new Cursor(sd.lp()); const certs = new Cursor(sd.lp());
      let expected = null;
      while (!digests.done) { const rec = new Cursor(digests.lp()); const alg = rec.u32(); const d = rec.lp(); if (alg === chosen) expected = d; }
      if (!expected) throw new ApkError('bad-signature', 'The signed data has no digest for the signing algorithm.');
      const firstCert = certs.lp();
      if (hex(certificateSpki(firstCert)) !== hex(publicKey)) throw new ApkError('bad-signature', 'The certificate does not match the signing key.');
      const actual = await contentDigest(zip, block.start, algorithm.chunk);
      if (hex(actual) !== hex(expected)) throw new ApkError('tampered', 'The package contents do not match the signed digest: the archive was modified after signing.');
      const fingerprint = hex(new Uint8Array(await subtle().digest('SHA-256', firstCert)));
      if (certSha && certSha !== fingerprint) throw new ApkError('bad-signature', 'Signers disagree on the certificate.');
      certSha = fingerprint;
    }
    if (count === 0) throw new ApkError('bad-signature', `The ${label} signing block has no signers.`);
    schemes.push(label);
  }
  if (!schemes.length) throw new ApkError('unsigned', 'The signing block has no v2 or v3 signature.');
  return { schemes, certSha256: certSha, verified: true };
}

// ------------------------------------------------------------ installation --
const safeRelative = name => {
  if (!name || name.startsWith('/') || name.includes('\\') || name.split('/').some(part => part === '..' || part === '')) return null;
  return name;
};

async function openBlob(store, path) { return (await (await store.fileHandle(path)).getFile()); }
async function writableFor(store, path) { return (await store.fileHandle(path, true)).createWritable({ keepExistingData: false }); }

async function analyseApk(blob, label) {
  const zip = await new ZipReader(blob).open();
  const manifestEntry = zip.get('AndroidManifest.xml');
  if (!manifestEntry) throw new ApkError('bad-manifest', `${label} has no AndroidManifest.xml.`);
  const manifest = parseAndroidManifest(await zip.readBytes(manifestEntry));
  const signature = await verifyApkSignature(zip);
  const libs = zip.entries.filter(e => e.name.startsWith('lib/x86_64/') && !e.name.endsWith('/'));
  return { zip, manifest, signature, libs };
}

/**
 * Validate and unpack the imported package `sha256` and flip its metadata to
 * `validated-x86_64`. `onProgress(stage, detail)` is optional. On any failure the
 * metadata becomes `rejected` (with the reason) and nothing half-extracted stays.
 */
export async function installPackage(store, sha256, { onProgress = () => {}, allowedPackages = ALLOWED_PACKAGES, pinnedCerts = [] } = {}) {
  const root = `${BUILD_ROOT}/.incoming/${sha256}`;
  const meta = await store.readJson(`${root}/metadata.json`, null);
  if (!meta || meta.sha256 !== sha256) throw new ApkError('missing', 'The imported package is missing from browser storage.');
  if (meta.status === 'validated-x86_64' && meta.launchable === true) return meta;
  const extension = meta.original_name?.toLowerCase().endsWith('.xapk') ? 'xapk' : 'apk';
  const cleanup = async () => { for (const dir of ['lib', 'assets', 'splits']) { try { await store.remove(`${root}/${dir}`, true); } catch {} } };
  try {
    await cleanup();
    onProgress('open', 'Opening package');
    const archive = await openBlob(store, `${root}/original.${extension}`);
    const budget = { remaining: MAX_TOTAL_BYTES };
    const parts = [];
    let xapkManifest = null;

    if (extension === 'xapk') {
      const outer = await new ZipReader(archive).open();
      const m = outer.get('manifest.json');
      if (m) { try { xapkManifest = JSON.parse(textDecoder.decode(await outer.readBytes(m, 1 << 20))); } catch { throw new ApkError('bad-manifest', 'The XAPK manifest.json is not valid JSON.'); } }
      const apks = outer.entries.filter(e => /\.apk$/i.test(e.name) && safeRelative(e.name));
      if (!apks.length) throw new ApkError('bad-manifest', 'The XAPK contains no APK files.');
      for (const entry of apks) {
        onProgress('unpack', `Unpacking ${entry.name}`);
        const path = `${root}/splits/${entry.name.replace(/\//g, '_')}`;
        await outer.extractTo(entry, await writableFor(store, path), budget);
        parts.push({ name: entry.name, path });
      }
    } else parts.push({ name: 'base.apk', path: `${root}/original.apk`, direct: archive });

    const analysed = [];
    for (const part of parts) {
      onProgress('verify', `Verifying ${part.name}`);
      const blob = part.direct || await openBlob(store, part.path);
      analysed.push({ part, ...(await analyseApk(blob, part.name)) });
    }
    const base = analysed.find(a => !a.manifest.split) || analysed[0];
    if (!allowedPackages.includes(base.manifest.package)) throw new ApkError('wrong-package', `Package ${base.manifest.package} is not an accepted Roblox client.`);
    for (const a of analysed) {
      if (a.manifest.package !== base.manifest.package) throw new ApkError('mismatch', `${a.part.name} belongs to a different package.`);
      if (a.signature.certSha256 !== base.signature.certSha256) throw new ApkError('mismatch', `${a.part.name} is signed by a different certificate than the base APK.`);
    }
    if (pinnedCerts.length && !pinnedCerts.includes(base.signature.certSha256)) throw new ApkError('untrusted-signer', 'The signing certificate is not one of the pinned Roblox certificates.');
    const libs = analysed.flatMap(a => a.libs.map(entry => ({ a, entry })));
    if (!libs.some(l => l.entry.name === 'lib/x86_64/libroblox.so')) {
      throw new ApkError('no-x86_64', 'This package has no x86-64 build (lib/x86_64/libroblox.so is missing). Install the x86_64 APK or XAPK.');
    }

    let fileCount = 0;
    for (const { a, entry } of libs) {
      const name = safeRelative(entry.name); if (!name) continue;
      onProgress('extract', entry.name);
      await a.zip.extractTo(entry, await writableFor(store, `${root}/${name}`), budget); fileCount += 1;
    }
    for (const a of analysed) {
      for (const entry of a.zip.entries) {
        if (!entry.name.startsWith('assets/') || entry.name.endsWith('/')) continue;
        const name = safeRelative(entry.name); if (!name) continue;
        await a.zip.extractTo(entry, await writableFor(store, `${root}/${name}`), budget); fileCount += 1;
      }
      onProgress('extract', `assets from ${a.part.name}`);
    }
    for (const part of parts) if (!part.direct) { try { await store.remove(part.path); } catch {} }
    try { await store.remove(`${root}/splits`, true); } catch {}

    const validated = {
      ...meta, status: 'validated-x86_64', launchable: true, validated_at: new Date().toISOString(),
      package: base.manifest.package, version_code: base.manifest.versionCode, version_name: base.manifest.versionName,
      abis: ['x86_64'], extracted_files: fileCount, split_count: parts.length - (extension === 'xapk' ? 0 : 1),
      signing: { schemes: base.signature.schemes, cert_sha256: base.signature.certSha256, verified: true },
      xapk: xapkManifest ? { package_name: xapkManifest.package_name ?? null, version_name: xapkManifest.version_name ?? null } : null,
      note: 'Validated in the browser: ZIP/CRC integrity, APK Signature Scheme verification, x86-64 libraries extracted.',
    };
    delete validated.reject_reason;
    await store.writeJson(`${root}/metadata.json`, validated);
    onProgress('done', `Validated ${validated.package} ${validated.version_name || validated.version_code}`);
    return validated;
  } catch (error) {
    await cleanup();
    const rejected = { ...meta, status: 'rejected', launchable: false, reject_reason: { code: error.code || 'error', message: error.message }, validated_at: null };
    try { await store.writeJson(`${root}/metadata.json`, rejected); } catch {}
    throw error instanceof ApkError ? error : new ApkError('error', error.message);
  }
}
