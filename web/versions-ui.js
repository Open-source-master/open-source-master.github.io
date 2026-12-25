// Settings → Roblox: the browser version manager. Lists every imported build in the
// version store (builds/.incoming/<sha256>), shows its validation state, and lets the
// user pick the one to launch, re-run validation, or remove it.
import { BUILD_ROOT } from './browser-store.js';

const mib = bytes => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GiB` : `${(bytes / 1024 ** 2).toFixed(bytes < 10 * 1024 ** 2 ? 1 : 0)} MiB`;
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) { if (v == null || v === false) continue; if (k === 'text') e.textContent = v; else if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v === true ? '' : v); }
  for (const kid of kids.flat()) if (kid != null) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return e;
}

export async function listBuilds(store) {
  let entries = []; try { entries = await store.list(`${BUILD_ROOT}/.incoming`); } catch { return []; }
  const out = [];
  for (const entry of entries) {
    if (entry.kind !== 'directory' || !/^[0-9a-f]{64}$/.test(entry.name)) continue;
    const meta = await store.readJson(`${BUILD_ROOT}/.incoming/${entry.name}/metadata.json`, null).catch(() => null);
    if (meta?.sha256 === entry.name) out.push(meta);
  }
  return out.sort((a, b) => String(b.imported_at || b.validated_at || '').localeCompare(String(a.imported_at || a.validated_at || '')));
}

export function describeBuild(meta) {
  const name = meta.package ? `${meta.package} ${meta.version_name || meta.version_code || ''}`.trim() : (meta.original_name || meta.sha256.slice(0, 12));
  let state;
  if (meta.status === 'validated-x86_64') state = `Ready · x86-64 · ${meta.signing?.schemes?.join('+') || 'signed'} signature verified`;
  else if (meta.status === 'rejected') state = `Rejected: ${meta.reject_reason?.message || 'validation failed'}`;
  else state = 'Imported, not validated yet';
  return { name, state, detail: `${meta.original_name || ''} · SHA-256 ${meta.sha256.slice(0, 12)}…${meta.signing?.cert_sha256 ? ` · signer ${meta.signing.cert_sha256.slice(0, 12)}…` : ''}` };
}

export function createVersionsUi({ store, $, toast, getSelected, selectBuild, revalidate, isRunning, requestImport }) {
  async function directoryBytes(path) {
    let total = 0, entries;
    try { entries = await store.list(path); } catch { return 0; }
    for (const e of entries) {
      const child = `${path}/${e.name}`;
      if (e.kind === 'directory') total += await directoryBytes(child);
      else { try { total += (await (await store.fileHandle(child)).getFile()).size; } catch {} }
    }
    return total;
  }
  async function remove(meta) {
    if (isRunning()) { toast('Stop the game before removing a build.'); return; }
    if (!confirm(`Remove ${describeBuild(meta).name} from this browser? The imported package and its extracted files are deleted.`)) return;
    await store.remove(`${BUILD_ROOT}/.incoming/${meta.sha256}`, true);
    if (getSelected()?.sha256 === meta.sha256) await selectBuild(null);
    toast('Build removed.'); await refresh();
  }
  let busy = false;
  async function refresh() {
    if (busy) return; busy = true;
    try {
      const builds = await listBuilds(store); const selected = getSelected();
      const list = $('#build-list'); list.replaceChildren();
      $('#build-empty').hidden = builds.length > 0;
      for (const meta of builds) {
        const info = describeBuild(meta); const size = mib(await directoryBytes(`${BUILD_ROOT}/.incoming/${meta.sha256}`));
        const ready = meta.status === 'validated-x86_64';
        list.append(el('div', { class: 'preference-row build-row' },
          el('input', { type: 'radio', name: 'build-select', class: 'adw-radio', checked: selected?.sha256 === meta.sha256, 'aria-label': `Use ${info.name}`, onchange: async () => { await selectBuild(meta); toast(`${info.name} selected.`); await refresh(); } }),
          el('span', {}, el('strong', { text: info.name }), el('small', { text: `${info.state} · ${size}` }), el('small', { class: 'build-detail', text: info.detail })),
          ready ? null : el('button', { class: 'pill-button secondary-button', type: 'button', text: meta.status === 'rejected' ? 'Check again' : 'Validate', onclick: async () => { await selectBuild(meta); await revalidate(); await refresh(); } }),
          el('button', { class: 'pill-button secondary-button destructive', type: 'button', text: 'Remove', onclick: () => void remove(meta) })));
      }
    } catch (error) { $('#build-list').replaceChildren(el('div', { class: 'empty-row', text: `Builds could not be listed: ${error.message}` })); }
    busy = false;
  }
  $('#versions-import').addEventListener('click', requestImport);
  return { refresh };
}
