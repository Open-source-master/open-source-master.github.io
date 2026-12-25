#!/usr/bin/env python3
"""Generate the APK/XAPK fixtures used by web/apk-installer.test.mjs.

The signing code below follows the public "APK Signature Scheme v2/v3" layout:
signing block before the central directory, chunked (1 MiB) content digest, and
a signature over the signed-data field. Keys are throwaway test keys.
"""
import hashlib, io, struct, sys, zipfile, datetime, json, os
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa, ec, padding
from cryptography.x509.oid import NameOID

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)))

# ---- binary AndroidManifest.xml ------------------------------------------------
def axml(pkg, version_code, version_name, split=None, utf8=False):
    strings = ['manifest', 'package', 'versionCode', 'versionName', 'split', pkg, version_name] + ([split] if split else [])
    def enc(s):
        if utf8:
            b = s.encode(); return bytes([len(s), len(b)]) + b + b'\0'
        return struct.pack('<H', len(s)) + s.encode('utf-16-le') + b'\0\0'
    data = b''; offsets = []
    for s in strings:
        offsets.append(len(data)); data += enc(s)
    while len(data) % 4: data += b'\0'
    hs = 28; table = struct.pack('<%dI' % len(strings), *offsets)
    pool = struct.pack('<HHIIIIII', 1, hs, hs + len(table) + len(data), len(strings), 0, 0x100 if utf8 else 0, hs + len(table), 0) + table + data
    attrs = [(1, 5, 3, 5), (2, -1, 0x10, version_code), (3, 6, 3, 6)] + ([(4, 7, 3, 7)] if split else [])
    body = b''.join(struct.pack('<iiiHBBI', -1, n, raw, 8, 0, t, d if t != 3 else d) for n, raw, t, d in attrs)
    start = struct.pack('<HHIII', 0x102, 16, 36 + len(body), 1, -1 & 0xffffffff) + struct.pack('<iiHHHHHH', -1, 0, 20, 20, len(attrs), 0, 0, 0) + body
    end = struct.pack('<HHIII', 0x103, 16, 24, 1, -1 & 0xffffffff) + struct.pack('<ii', -1, 0)
    total = 8 + len(pool) + len(start) + len(end)
    return struct.pack('<HHI', 3, 8, total) + pool + start + end

# ---- signing -------------------------------------------------------------------
def lp(b): return struct.pack('<I', len(b)) + b
def seq(items): return b''.join(lp(i) for i in items)

def make_key(kind):
    key = rsa.generate_private_key(65537, 2048) if kind == 'rsa' else ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'Cordial test signer')])
    now = datetime.datetime(2026, 1, 1)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(1234).not_valid_before(now).not_valid_after(now + datetime.timedelta(days=9000))
            .sign(key, hashes.SHA256()))
    return key, cert.public_bytes(serialization.Encoding.DER), key.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)

def content_digest(zip_bytes, cd_off):
    eocd_pos = zip_bytes.rfind(b'PK\x05\x06')
    sections = [zip_bytes[:cd_off], zip_bytes[cd_off:eocd_pos], zip_bytes[eocd_pos:]]
    digests = []
    for sec in sections:
        for i in range(0, len(sec), 1 << 20):
            chunk = sec[i:i + (1 << 20)]
            digests.append(hashlib.sha256(b'\xa5' + struct.pack('<I', len(chunk)) + chunk).digest())
    return hashlib.sha256(b'\x5a' + struct.pack('<I', len(digests)) + b''.join(digests)).digest()

def sign(zip_bytes, key, cert, spki, kind, scheme):
    eocd = zip_bytes.rfind(b'PK\x05\x06')
    cd_off, = struct.unpack('<I', zip_bytes[eocd + 16:eocd + 20])
    digest = content_digest(zip_bytes, cd_off)
    alg = 0x0103 if kind == 'rsa' else 0x0201
    digests = lp(struct.pack('<I', alg) + lp(digest))
    signed = lp(digests) + lp(lp(cert)) + (struct.pack('<II', 24, 0x7fffffff) if scheme == 3 else b'') + lp(b'')
    if kind == 'rsa': sig = key.sign(signed, padding.PKCS1v15(), hashes.SHA256())
    else: sig = key.sign(signed, ec.ECDSA(hashes.SHA256()))
    signer = lp(signed) + (struct.pack('<II', 24, 0x7fffffff) if scheme == 3 else b'') + lp(lp(struct.pack('<I', alg) + lp(sig))) + lp(spki)
    value = lp(lp(signer))
    pid = 0x7109871a if scheme == 2 else 0xf05368c0
    pair = struct.pack('<QI', len(value) + 4, pid) + value
    size = len(pair) + 24
    block = struct.pack('<Q', size) + pair + struct.pack('<Q', size) + b'APK Sig Block 42'
    out = bytearray(zip_bytes[:cd_off] + block + zip_bytes[cd_off:])
    new_eocd = out.rfind(b'PK\x05\x06')
    out[new_eocd + 16:new_eocd + 20] = struct.pack('<I', cd_off + len(block))
    return bytes(out)

def build_zip(files, store_all=True):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        for name, data in files.items():
            info = zipfile.ZipInfo(name, (2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_STORED if (store_all or name.endswith('.so')) else zipfile.ZIP_DEFLATED
            z.writestr(info, data)
    return buf.getvalue()

def apk(pkg='com.roblox.client', libs=True, signed=True, kind='rsa', scheme=2, utf8=False, split=None, key=None, vcode=2700, vname='2.700.0', extra=None):
    files = {'AndroidManifest.xml': axml(pkg, vcode, vname, split, utf8)}
    if libs:
        files['lib/x86_64/libroblox.so'] = b'\x7fELF' + b'cordial-test-engine' * 200
        files['lib/x86_64/libc++_shared.so'] = b'\x7fELF' + b'libcxx' * 50
    files['assets/content/hello.txt'] = b'hello from assets\n' * 20
    files.update(extra or {})
    # Deflate assets (exercises raw-deflate path), store libs.
    raw = build_zip(files, store_all=False)
    if not signed: return raw
    k, cert, spki = key or make_key(kind)
    return sign(raw, k, cert, spki, kind, scheme)

def main():
    rsa_key = make_key('rsa')
    good = apk(key=rsa_key)
    open(f'{OUT}/good-v2-rsa.apk', 'wb').write(good)
    open(f'{OUT}/good-v3-ec-utf8.apk', 'wb').write(apk(kind='ec', scheme=3, utf8=True))
    tampered = bytearray(good); i = tampered.find(b'cordial-test-engine') + 40; tampered[i] ^= 0xff
    open(f'{OUT}/tampered.apk', 'wb').write(bytes(tampered))
    open(f'{OUT}/unsigned.apk', 'wb').write(apk(signed=False))
    open(f'{OUT}/arm-only.apk', 'wb').write(apk(libs=False, extra={'lib/arm64-v8a/libroblox.so': b'\x7fELF' + b'arm' * 100}, key=rsa_key))
    open(f'{OUT}/wrong-package.apk', 'wb').write(apk(pkg='com.example.not.roblox', key=rsa_key))
    base = apk(libs=False, key=rsa_key)
    split = apk(split='config.x86_64', key=rsa_key, extra={})
    other = apk(split='config.x86_64', kind='rsa')  # different key
    def xapk(parts):
        files = {'manifest.json': json.dumps({'package_name': 'com.roblox.client', 'version_name': '2.700.0', 'split_apks': [{'file': n, 'id': n} for n in parts]}).encode()}
        files.update(parts)
        return build_zip(files)
    open(f'{OUT}/good.xapk', 'wb').write(xapk({'com.roblox.client.apk': base, 'config.x86_64.apk': split}))
    open(f'{OUT}/mixed-signers.xapk', 'wb').write(xapk({'com.roblox.client.apk': base, 'config.x86_64.apk': other}))
    print('fixtures written to', OUT)

main()
