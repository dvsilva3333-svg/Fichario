(function(){
'use strict';
const APP_VERSION = '1.0.0';
const DB_NAME = '__SLUG__';
const DAY = 86400000;

// ---------- what a record holds ----------
// Each field becomes a form input; tipo: texto, numero, data, lista (with opcoes) or nota.
// A new field added later needs a `padrao`, so records saved before it still open.
const CAMPOS = [
  { id:'titulo', rotulo:'Título', tipo:'texto', obrigatorio:true, padrao:'' },
  { id:'data', rotulo:'Data', tipo:'data', padrao:() => hoje() },
  { id:'nota', rotulo:'Nota', tipo:'nota', padrao:'' }
];
// The line each record shows in the list
function resumo(r){
  return { titulo: r.titulo || 'Sem título', sub: [dataBr(r.data), r.nota].filter(Boolean).join(' · ') };
}

const $ = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const hoje = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
const dataBr = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '') ? s.split('-').reverse().join('/') : (s || '');
const novoId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

// ---------- storage (IndexedDB; memory if the browser blocks it) ----------
const Store = (function(){
  let db = null, mem = null;
  const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const done = t => new Promise((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error('Transação cancelada')); });
  async function open(){
    try {
      if (!window.indexedDB) throw new Error('sem IndexedDB');
      // Raising this number runs onupgradeneeded: only ever add stores there, never drop data.
      const r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = () => {
        const d = r.result, has = n => d.objectStoreNames.contains(n);
        if (!has('itens')) d.createObjectStore('itens', { keyPath:'id' });
        if (!has('kv')) d.createObjectStore('kv');
      };
      db = await req(r);
      try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch(e){}
      return true;
    } catch(e) {
      mem = { itens:new Map(), kv:new Map() };
      return false;
    }
  }
  return {
    open,
    async all(){ return mem ? [...mem.itens.values()] : req(db.transaction('itens').objectStore('itens').getAll()); },
    async put(recs){
      if (mem) { for (const r of recs) mem.itens.set(r.id, r); return; }
      const t = db.transaction('itens', 'readwrite'); for (const r of recs) t.objectStore('itens').put(r); return done(t);
    },
    async del(id){
      if (mem) { mem.itens.delete(id); return; }
      const t = db.transaction('itens', 'readwrite'); t.objectStore('itens').delete(id); return done(t);
    },
    async getKv(k){ return mem ? mem.kv.get(k) : req(db.transaction('kv').objectStore('kv').get(k)); },
    async setKv(k, v){
      if (mem) { mem.kv.set(k, v); return; }
      const t = db.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); return done(t);
    }
  };
})();

// ---------- small UI helpers ----------
let toastTimer = 0;
function toast(msg){
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}
function confirmar(msg, sim = 'Apagar'){
  return new Promise(res => {
    const d = $('confirm');
    $('confirmMsg').textContent = msg; $('confirmYes').textContent = sim;
    const fim = v => { d.close(); $('confirmYes').onclick = $('confirmNo').onclick = null; res(v); };
    $('confirmYes').onclick = () => fim(true);
    $('confirmNo').onclick = () => fim(false);
    d.oncancel = () => fim(false);
    d.showModal();
  });
}
const padrao = c => typeof c.padrao === 'function' ? c.padrao() : (c.padrao ?? '');
const completar = r => { for (const c of CAMPOS) if (r[c.id] === undefined) r[c.id] = padrao(c); return r; };

// ---------- screens ----------
const TITULOS = { home:'__NOME__', form:'', settings:'Ajustes' };
let atual = 'home', editando = null;
function mostrar(id, titulo, empilhar = true){
  document.querySelectorAll('.view').forEach(v => { v.hidden = v.id !== id; });
  atual = id;
  $('title').textContent = titulo || TITULOS[id] || '__NOME__';
  $('backBtn').hidden = id === 'home';
  $('settingsBtn').hidden = id !== 'home';
  if (empilhar && id !== 'home') history.pushState({ v:id }, '');
  window.scrollTo(0, 0);
}
window.addEventListener('popstate', () => { if (atual !== 'home') { mostrar('home', null, false); render(); } });
$('backBtn').onclick = () => history.back();

async function render(){
  const itens = (await Store.all()).map(completar).sort((a, b) => String(b.data).localeCompare(String(a.data)) || (b.criado || 0) - (a.criado || 0));
  $('lista').innerHTML = itens.map(r => {
    const s = resumo(r);
    return `<li><button type="button" data-id="${esc(r.id)}"><b>${esc(s.titulo)}</b>${s.sub ? `<small>${esc(s.sub)}</small>` : ''}</button></li>`;
  }).join('');
  $('vazio').hidden = itens.length > 0;
  const ultimo = await Store.getKv('ultimoBackup');
  const velho = itens.length && (!ultimo || Date.now() - ultimo > 7 * DAY);
  $('bkAviso').hidden = !velho;
  if (velho) $('bkAviso').textContent = ultimo ? `Último backup há ${Math.floor((Date.now() - ultimo) / DAY)} dias. Faça um em Ajustes.` : 'Você ainda não fez backup. Faça um em Ajustes.';
}
$('lista').onclick = async e => {
  const b = e.target.closest('button[data-id]'); if (!b) return;
  const r = (await Store.all()).find(x => x.id === b.dataset.id);
  if (r) abrirForm(completar(r));
};

// ---------- form ----------
function campoHtml(c, v){
  const id = 'f_' + c.id, req = c.obrigatorio ? ' required' : '';
  let input;
  if (c.tipo === 'nota') input = `<textarea id="${id}" name="${c.id}"${req}>${esc(v)}</textarea>`;
  else if (c.tipo === 'lista') input = `<select id="${id}" name="${c.id}"${req}>${(c.opcoes || []).map(o => `<option${o === v ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
  else {
    const tipo = { numero:'number', data:'date' }[c.tipo] || 'text';
    const extra = c.tipo === 'numero' ? ' inputmode="decimal" step="any"' : '';
    input = `<input id="${id}" name="${c.id}" type="${tipo}"${extra} value="${esc(v)}"${req}>`;
  }
  return `<label class="campo" for="${id}"><span>${esc(c.rotulo)}</span>${input}</label>`;
}
function abrirForm(r){
  editando = r || null;
  const base = r || completar({});
  $('formEl').innerHTML = CAMPOS.map(c => campoHtml(c, base[c.id])).join('');
  $('delBtn').hidden = !r;
  mostrar('form', r ? 'Editar' : 'Adicionar');
}
$('addBtn').onclick = () => abrirForm(null);
$('formEl').onsubmit = async e => {
  e.preventDefault();
  const f = $('formEl');
  const falta = CAMPOS.find(c => c.obrigatorio && !String(f.elements[c.id].value).trim());
  if (falta) { toast(`Preencha ${falta.rotulo.toLowerCase()}.`); f.elements[falta.id].focus(); return; }
  const r = editando ? { ...editando } : { id: novoId(), criado: Date.now() };
  for (const c of CAMPOS) {
    const v = f.elements[c.id].value;
    r[c.id] = c.tipo === 'numero' ? (v === '' ? null : Number(v)) : v.trim();
  }
  r.alterado = Date.now();
  await Store.put([r]);
  toast('Salvo');
  history.back();
};
$('delBtn').onclick = async () => {
  if (!editando || !await confirmar('Apagar este registro? Não dá para desfazer.')) return;
  await Store.del(editando.id);
  toast('Apagado');
  history.back();
};

// ---------- settings: backup, restore, theme ----------
$('settingsBtn').onclick = async () => {
  const ultimo = await Store.getKv('ultimoBackup');
  $('bkSub').textContent = ultimo ? 'Último: ' + new Date(ultimo).toLocaleDateString('pt-BR') : 'Nenhum ainda';
  $('tema').value = localStorage.getItem('tema') || '';
  $('verNum').textContent = 'Versão ' + APP_VERSION;
  mostrar('settings');
};
$('bkBtn').onclick = async () => {
  const dados = { app: DB_NAME, versao: APP_VERSION, feito: new Date().toISOString(), itens: await Store.all() };
  const blob = new Blob([JSON.stringify(dados, null, 1)], { type:'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${DB_NAME}-backup-${hoje()}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  await Store.setKv('ultimoBackup', Date.now());
  $('bkSub').textContent = 'Último: ' + new Date().toLocaleDateString('pt-BR');
  toast('Backup pronto. Guarde o arquivo num lugar seguro.');
};
$('restoreBtn').onclick = () => $('restoreFile').click();
$('restoreFile').onchange = async e => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  try {
    const dados = JSON.parse(await file.text());
    if (dados.app !== DB_NAME || !Array.isArray(dados.itens)) throw new Error('formato');
    if (!await confirmar(`Restaurar ${dados.itens.length} registros? Os que também estão neste aparelho são trocados pela versão do backup; os outros ficam.`, 'Restaurar')) return;
    await Store.put(dados.itens.filter(r => r && r.id));
    toast('Backup restaurado');
  } catch(err) {
    toast('Esse arquivo não é um backup deste app.');
  }
};
function aplicarTema(){
  const t = localStorage.getItem('tema');
  if (t) document.documentElement.setAttribute('data-theme', t); else document.documentElement.removeAttribute('data-theme');
}
$('tema').onchange = e => { if (e.target.value) localStorage.setItem('tema', e.target.value); else localStorage.removeItem('tema'); aplicarTema(); };

// ---------- start ----------
(async function(){
  aplicarTema();
  const ok = await Store.open();
  if (!ok) toast('Este navegador não deixa guardar dados. O que você fizer some ao fechar.');
  await render();
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
})();
