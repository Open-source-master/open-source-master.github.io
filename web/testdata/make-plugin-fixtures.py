#!/usr/bin/env python3
"""Plugin archive fixtures (.tar.zst) for web/plugin-host.test.mjs, including hostile ones."""
import io, json, os, subprocess, tarfile
OUT = os.path.dirname(os.path.abspath(__file__))
def tar(entries):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w', format=tarfile.USTAR_FORMAT) as t:
        for e in entries:
            info = tarfile.TarInfo(e['name']); info.mode = e.get('mode', 0o644); info.type = e.get('type', tarfile.REGTYPE)
            data = e.get('data', b''); info.size = len(data) if info.type == tarfile.REGTYPE else 0
            if 'link' in e: info.linkname = e['link']
            t.addfile(info, io.BytesIO(data) if info.type == tarfile.REGTYPE else None)
    return buf.getvalue()
def zst(data): return subprocess.run(['zstd', '-q', '-c', '-19'], input=data, capture_output=True, check=True).stdout
def write(name, entries): open(f'{OUT}/{name}', 'wb').write(zst(tar(entries)))
manifest = {'id': 'hello-plugin', 'name': 'Hello Plugin', 'version': '1.2.0', 'entry': 'main.js',
            'capabilities': ['log', 'flags.read', 'settings.read'],
            'preferences': [{'key': 'loud', 'type': 'bool', 'title': 'Be loud', 'default': False},
                            {'key': 'level', 'type': 'int', 'title': 'Level', 'default': 3, 'minimum': 1, 'maximum': 10, 'group': 'Tuning'},
                            {'key': 'mode', 'type': 'choice', 'title': 'Mode', 'default': 'a', 'options': [{'value': 'a', 'label': 'A'}, {'value': 'b', 'label': 'B'}]}]}
main = b"""const enc = new TextEncoder(), dec = new TextDecoder();
let id = 1; const pending = new Map();
(async () => { let buf = ''; for await (const chunk of Deno.stdin.readable) { buf += dec.decode(chunk); let i;
  while ((i = buf.indexOf('\\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue; const m = JSON.parse(line);
    if (typeof m.id === 'number' && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } } } })();
const call = (method, params = {}) => { const n = id++; const p = new Promise(r => pending.set(n, r)); Deno.stdout.write(enc.encode(JSON.stringify({ id: n, method, params }) + '\\n')); return p; };
await call('log.write', { message: 'hello from the sandbox' });
"""
files = [{'name': 'plugin.json', 'data': json.dumps(manifest).encode()}, {'name': 'main.js', 'data': main}]
write('plugin-good.tar.zst', files)
write('plugin-nested.tar.zst', [{'name': 'hello-plugin/plugin.json', 'data': json.dumps(manifest).encode()}, {'name': 'hello-plugin/main.js', 'data': main}])
write('plugin-symlink.tar.zst', files + [{'name': 'evil', 'type': tarfile.SYMTYPE, 'link': '../../../etc/passwd'}])
write('plugin-dotdot.tar.zst', files + [{'name': '../escape.txt', 'data': b'x'}])
write('plugin-absolute.tar.zst', files + [{'name': '/etc/cron.d/x', 'data': b'x'}])
write('plugin-setuid.tar.zst', files + [{'name': 'su', 'data': b'x', 'mode': 0o4755}])
write('plugin-bomb.tar.zst', files + [{'name': 'zeros.bin', 'data': b'\0' * (15 * 1024 * 1024)}] * 6)
bad = dict(manifest, capabilities=['log', 'root.access'])
write('plugin-badcap.tar.zst', [{'name': 'plugin.json', 'data': json.dumps(bad).encode()}, {'name': 'main.js', 'data': main}])
write('plugin-noentry.tar.zst', [{'name': 'plugin.json', 'data': json.dumps(manifest).encode()}])
ts = dict(manifest, id='ts-plugin', entry='main.ts')
write('plugin-ts.tar.zst', [{'name': 'plugin.json', 'data': json.dumps(ts).encode()}, {'name': 'main.ts', 'data': b'const x: number = 1;'}])
print('plugin fixtures written')
