(function(){
'use strict';
const C = window.FichCore;
const CDN = {
  fsrs: 'vendor/ts-fsrs.umd.js',
  jszip: 'vendor/jszip.min.js',
  fzstd: 'vendor/fzstd.js',
  sql: 'vendor/sql-asm.js'
};
const ROLLOVER_H = 4;
const LEARN_AHEAD = 20 * 60000;
const BUCKETS = 16;
const DAY = 86400000;
const $ = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const plainText = s => C.stripHtml(String(s || '').replace(/\{\{c\d+::([\s\S]*?)(?:::[\s\S]*?)?\}\}/g, '$1').replace(/<br\s*\/?>/gi, ' ')).replace(/\s+/g, ' ').trim();

// ---------- script loading ----------
const loaded = {};
function loadScript(url){
  if (loaded[url]) return loaded[url];
  loaded[url] = new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = url; s.async = true;
    s.onload = () => res();
    s.onerror = () => { delete loaded[url]; rej(new Error('Não consegui baixar um componente do app. Confira a internet e tente de novo.')); };
    document.head.appendChild(s);
  });
  return loaded[url];
}

// ---------- saving files ----------
// Inside Claude the host saves text files; anywhere else (GitHub Pages, installed app) the browser does it.
// On a phone the share sheet is the way to put a file in Arquivos or hand it to Anki.
async function saveFile(filename, data, mime){
  if (typeof data === 'string' && window.claude && window.claude.use) {
    const dl = await window.claude.use('downloads').catch(() => null);
    if (dl) { await dl.save({ filename, data }); return; }
  }
  const blob = data instanceof Blob ? data : new Blob([data], { type: mime || 'application/octet-stream' });
  let file = null;
  try { file = new File([blob], filename, { type: blob.type }); } catch(e) {}
  const phone = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/i.test(navigator.platform || ''));
  if (phone && file && navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; }
    catch(e) { if (e && e.name === 'AbortError') { const err = new Error('cancelado'); err.code = 'declined'; throw err; } }
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url; link.download = filename; link.rel = 'noopener'; link.style.display = 'none';
  document.body.appendChild(link); link.click();
  setTimeout(() => { URL.revokeObjectURL(url); link.remove(); }, 15000);
}

// ---------- storage ----------
const Store = (function(){
  let db = null, mem = null;
  const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const done = t => new Promise((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error('Transação cancelada')); });
  const KEY = { pkgs:'id', notes:'id', cards:'id', media:'key', revlog:'id', errors:'id' };
  async function open(){
    try {
      if (!window.indexedDB) throw new Error('sem IndexedDB');
      const r = indexedDB.open('fichario', 3);
      r.onupgradeneeded = () => {
        const d = r.result, has = n => d.objectStoreNames.contains(n);
        if (!has('pkgs')) d.createObjectStore('pkgs', { keyPath:'id' });
        if (!has('notes')) d.createObjectStore('notes', { keyPath:'id' }).createIndex('pkg', 'pkg');
        if (!has('cards')) d.createObjectStore('cards', { keyPath:'id' }).createIndex('pkg', 'pkg');
        if (!has('media')) d.createObjectStore('media', { keyPath:'key' }).createIndex('pkg', 'pkg');
        if (!has('states')) d.createObjectStore('states');
        if (!has('kv')) d.createObjectStore('kv');
        if (!has('revlog')) d.createObjectStore('revlog', { keyPath:'id' }).createIndex('pkg', 'pkg');
        if (!has('errors')) d.createObjectStore('errors', { keyPath:'id' });
      };
      db = await req(r);
      try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch(e){}
      return true;
    } catch(e) {
      mem = { pkgs:new Map(), notes:new Map(), cards:new Map(), media:new Map(), states:new Map(), kv:new Map(), revlog:new Map(), errors:new Map() };
      return false;
    }
  }
  async function getAll(store){ if (mem) return [...mem[store].values()]; return req(db.transaction(store).objectStore(store).getAll()); }
  async function get(store, key){ if (mem) return mem[store].get(key); return req(db.transaction(store).objectStore(store).get(key)); }
  async function getByIndex(store, pkg){
    if (mem) return [...mem[store].values()].filter(v => v.pkg === pkg);
    return req(db.transaction(store).objectStore(store).index('pkg').getAll(IDBKeyRange.only(pkg)));
  }
  async function putMany(store, recs){
    if (!recs.length) return;
    if (mem) { for (const r of recs) mem[store].set(r[KEY[store]], r); return; }
    const t = db.transaction(store, 'readwrite'); const os = t.objectStore(store);
    for (const r of recs) os.put(r);
    return done(t);
  }
  async function deleteMany(store, keys){
    if (!keys.length) return;
    if (mem) { for (const k of keys) mem[store].delete(k); return; }
    const t = db.transaction(store, 'readwrite'); const os = t.objectStore(store);
    for (const k of keys) os.delete(k);
    return done(t);
  }
  async function allStates(){
    const out = new Map();
    if (mem) { for (const [k,v] of mem.states) out.set(k, v); return out; }
    const os = db.transaction('states').objectStore('states');
    const [keys, vals] = await Promise.all([req(os.getAllKeys()), req(os.getAll())]);
    keys.forEach((k, i) => out.set(k, vals[i]));
    return out;
  }
  async function putStates(entries){
    if (!entries.length) return;
    if (mem) { for (const [k,v] of entries) mem.states.set(k, v); return; }
    const t = db.transaction('states', 'readwrite'); const os = t.objectStore('states');
    for (const [k,v] of entries) os.put(v, k);
    return done(t);
  }
  async function delState(k){ if (mem) { mem.states.delete(k); return; } const t = db.transaction('states', 'readwrite'); t.objectStore('states').delete(k); return done(t); }
  async function kvGet(k){ return get('kv', k); }
  async function kvSet(k, v){ if (mem) { mem.kv.set(k, v); return; } const t = db.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); return done(t); }
  function wipe(t, store, pkg, keepLocal){
    return new Promise((res, rej) => {
      const r = t.objectStore(store).index('pkg').openCursor(IDBKeyRange.only(pkg));
      r.onsuccess = () => { const c = r.result; if (!c) return res(); if (!(keepLocal && c.value && c.value.local)) c.delete(); c.continue(); };
      r.onerror = () => rej(r.error);
    });
  }
  async function removePkg(pkg){
    if (mem) { mem.pkgs.delete(pkg); for (const s of ['notes','cards','media','revlog']) for (const [k,v] of mem[s]) if (v.pkg === pkg) mem[s].delete(k); return; }
    const t = db.transaction(['pkgs','notes','cards','media','revlog'], 'readwrite');
    t.objectStore('pkgs').delete(pkg);
    await Promise.all(['notes','cards','media','revlog'].map(s => wipe(t, s, pkg, false)));
    return done(t);
  }
  async function importPkg(pkg, notes, cards, media, merge){
    if (mem) {
      if (!merge) for (const s of ['notes','cards','media']) for (const [k,v] of mem[s]) if (v.pkg === pkg.id && !v.local) mem[s].delete(k);
      mem.pkgs.set(pkg.id, pkg);
      for (const n of notes) mem.notes.set(n.id, n);
      for (const c of cards) mem.cards.set(c.id, c);
      for (const m of media) mem.media.set(m.key, m);
      return;
    }
    const t = db.transaction(['pkgs','notes','cards','media'], 'readwrite');
    if (!merge) await Promise.all(['notes','cards','media'].map(s => wipe(t, s, pkg.id, true)));
    t.objectStore('pkgs').put(pkg);
    const ns = t.objectStore('notes'), cs = t.objectStore('cards'), ms = t.objectStore('media');
    for (const n of notes) ns.put(n);
    for (const c of cards) cs.put(c);
    for (const m of media) ms.put(m);
    return done(t);
  }
  const ALL = ['pkgs','notes','cards','media','states','kv','revlog','errors'];
  async function clearAll(){
    if (mem) { for (const n of ALL) mem[n].clear(); return; }
    const t = db.transaction(ALL, 'readwrite'); for (const n of ALL) t.objectStore(n).clear(); return done(t);
  }
  async function allKv(){
    const out = {};
    if (mem) { for (const [k, v] of mem.kv) out[k] = v; return out; }
    const os = db.transaction('kv').objectStore('kv');
    const [keys, vals] = await Promise.all([req(os.getAllKeys()), req(os.getAll())]);
    keys.forEach((k, i) => { out[k] = vals[i]; });
    return out;
  }
  return { open, getAll, get, getByIndex, putMany, deleteMany, allStates, putStates, delState, kvGet, kvSet, importPkg, removePkg, clearAll, allKv, isMemory: () => !!mem };
})();

// ---------- app state ----------
const A = {
  pkgs: new Map(), cards: new Map(), states: new Map(), errors: new Map(), syncU: new Map(), expanded: {},
  prefs: { retention: 0.9, newPerDay: 20, colors: null, u: 0 },
  daily: { day: '', n: {} },
  stats: {},
  fsrs: null, view: 'home', noteCache: new Map(), aliases: {}
};
const dayKey = t => C.dayKeyOf(t || Date.now());
function dayStart(t){ const d = new Date((t || Date.now()) - ROLLOVER_H * 3600e3); d.setHours(0,0,0,0); return d.getTime() + ROLLOVER_H * 3600e3; }
const nextCutoff = t => dayStart(t) + DAY;
function newDone(pkg){ return A.daily.day === dayKey() ? (A.daily.n[pkg] || 0) : 0; }
function bumpNew(pkg, delta){
  const k = dayKey();
  if (A.daily.day !== k) A.daily = { day: k, n: {} };
  A.daily.n[pkg] = Math.max(0, (A.daily.n[pkg] || 0) + delta);
  A.prefs.u = Date.now();
  Store.kvSet('daily', A.daily).catch(()=>{});
  Store.kvSet('prefs', A.prefs).catch(()=>{});
  R.prefsDirty = true; scheduleSync();
}
function makeFsrs(){
  const F = window.FSRS; if (!F) return null;
  A.fsrs = F.fsrs(F.generatorParameters({
    request_retention: A.prefs.retention, maximum_interval: 36500, enable_fuzz: true, enable_short_term: true,
    learning_steps: ['1m','10m'], relearning_steps: ['10m']
  }));
  return A.fsrs;
}
function hashStr(s){ let h = 2166136261; for (let i = 0; i < s.length; i++){ h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
const bucketOf = cid => hashStr(String(cid)) % BUCKETS;
function randGuid(){ const a = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!#$%&()*+,-./:;<=>?@[]^_`{|}~'; let s = ''; const r = crypto.getRandomValues(new Uint8Array(10)); for (const x of r) s += a[x % a.length]; return s; }

// ---------- caderno de erros: constants ----------
const AREAS = [['CM','Clínica Médica','Clínica'],['CIR','Cirurgia','Cirurgia'],['GO','Ginecologia e Obstetrícia','GO'],['PED','Pediatria','Pediatria'],['PREV','Medicina Preventiva','Preventiva']];
const areaName = k => (AREAS.find(a => a[0] === k) || [k, k || 'Sem área'])[1];
const areaShort = k => (AREAS.find(a => a[0] === k) || [k, '', k || 'Sem área'])[2];
function areaFromText(t){ const n = norm(t || ''); if (!n) return ''; const a = AREAS.find(x => norm(x[1]) === n || norm(x[2]) === n || norm(x[0]) === n) || AREAS.find(x => n.includes(norm(x[2])) || norm(x[1]).includes(n)); return a ? a[0] : ''; }
// Versão: MAIOR.MENOR.CORREÇÃO. MENOR sobe a cada leva de funções novas; CORREÇÃO, a cada ajuste.
const APP_VERSION = '1.19.1';
const CHANGES = [
  ['1.19.1', '18/12/2026', 'Revisão de acessibilidade: cores de texto com contraste certo no claro e no escuro, campos e barras com nome para leitor de tela'],
  ['1.19.0', '18/12/2026', 'Ícones novos e padronizados em todo o app (Tabler Icons)'],
  ['1.18.4', '18/12/2026', 'Cronograma: todo tema começa como novo nas questões; o desempenho de 2026 só conta se ligado nos ajustes'],
  ['1.18.3', '18/12/2026', 'Cronograma: com 80% ou mais no dever, tema já estudado pula a revisão de 1 semana (tema novo continua com ela)'],
  ['1.18.2', '18/12/2026', 'Cronograma: a semana pode começar em qualquer dia (ex.: sábado da aula do MEDCURSO)'],
  ['1.18.1', '18/12/2026', 'Janelas compridas (como a ficha do tema) agora rolam no iPhone'],
  ['1.18.0', '18/12/2026', 'Cronograma: temas do MEDCURSO por semana, dever de questões no dia seguinte à aula e revisões de 1 semana a 6 meses, com desempenho por área'],
  ['1.17.0', '10/12/2026', 'Controle de carga no Plano de estudo: simula as respostas por dia com 0, 10, 20, 30 ou 40 novos; aviso de dia pesado na tela inicial'],
  ['1.16.0', '07/12/2026', 'Lupa na tela inicial para buscar cards em todos os decks de uma vez'],
  ['1.15.0', '07/12/2026', 'Quadro Hoje com tempo estimado e Estudar tudo; tela do deck mais enxuta com Gerenciar deck; cards confortáveis no modo escuro'],
  ['1.14.0', '07/12/2026', 'Estatísticas: evolução da semana e do mês comparada com o período anterior, constância (sequência, recorde, dias por semana) e tendência por área'],
  ['1.13.3', '07/12/2026', 'Novos primeiro: novos, depois vermelhos, depois verdes. Vermelhos primeiro: vermelhos, depois novos, depois verdes. Contador volta a ser o do Anki'],
  ['1.13.2', '07/12/2026', 'No estudo, o número vermelho mostra só os que dá para fazer agora; os que voltam daqui a pouco aparecem à parte'],
  ['1.13.1', '07/12/2026', 'Vermelhos primeiro agora traz todos os vermelhos do dia logo de cara; Misturado alterna de verdade entre os tipos'],
  ['1.13.0', '07/12/2026', 'Ordem da revisão: padrão, novos primeiro, vermelhos primeiro ou tudo misturado'],
  ['1.12.0', '07/12/2026', 'Mover um deck para dentro de outro, pôr um deck numa pasta nova e tirar uma pasta para virar deck próprio'],
  ['1.11.0', '01/12/2026', 'Apagar pastas (subbaralhos) com cards; toda exclusão pede confirmação numa janela'],
  ['1.10.0', '26/11/2026', 'Provas por banca: edições por ano, bancas prioritárias, acerto por banca e selo da prova no card'],
  ['1.9.0', '26/11/2026', 'Estudo filtrado (pasta, caderno de erros, banca, tag, mais errados), lista dos cards que você mais erra e juntar pastas parecidas'],
  ['1.8.0', '26/11/2026', 'Imagem do card abre em tela cheia com zoom'],
  ['1.7.0', '25/11/2026', 'Backup em .apkg, que também abre no Anki'],
  ['1.6.0', '18/11/2026', 'Editor com itálico, sublinhado, marca-texto e paletas de cores'],
  ['1.5.0', '16/11/2026', 'Importa decks .zip (AnkiApp); desafios proporcionais; importar no Mac'],
  ['1.4.0', '16/11/2026', 'Plano de estudo, desempenho, desafios do dia e bloco de notas'],
  ['1.3.0', '16/11/2026', 'Backup e restauração; importar soma ao deck em vez de substituir'],
  ['1.2.0', '16/11/2026', 'Múltipla escolha, heatmap e Foco (Pomodoro e tarefas)'],
  ['1.1.0', '16/11/2026', 'XP, níveis, sequência de dias e visual novo'],
  ['1.0.0', '15/11/2026', 'Primeira versão no GitHub: importar, criar e exportar .apkg']
];
const MOTIVOS = { conteudo:'Conteúdo', raciocinio:'Raciocínio', leitura:'Leitura', acertei:'Acertei com dúvida' };
const PADROES = [['comando','Comando invertido (exceto, incorreta)'],['dado','Dado do enunciado ignorado'],['pressa','Li rápido e assumi o caso'],['marcacao','Marquei ou troquei a alternativa'],['outro','Outro']];
const padraoName = k => (PADROES.find(p => p[0] === k) || [k, 'Sem tipo'])[1];
const DEFAULT_COLOR_MEANINGS = { '#D0312D':'alerta, contraindicação', '#1F5FBF':'diagnóstico, conceito-chave', '#23843F':'conduta, tratamento', '#D9730D':'números, doses, critérios', '#7B3FB6':'pegadinha de prova' };
function colorMeaning(c){ const m = A.prefs.colors && A.prefs.colors[c]; return (m && String(m).trim()) || DEFAULT_COLOR_MEANINGS[c] || ''; }
const ERR_BUCKETS = 8;
const errBucket = id => hashStr(String(id)) % ERR_BUCKETS;
const newErrId = () => 'e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const fmtDate = t => { const d = new Date(t); return String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0') + '/' + String(d.getFullYear()).slice(2); };
function liveErrors(){ return [...A.errors.values()].filter(e => !e.del).sort((a, b) => b.t - a.t); }
function saveError(rec){
  rec.u = Date.now();
  A.errors.set(rec.id, rec);
  Store.putMany('errors', [rec]).catch(() => toast('Não consegui salvar o registro neste aparelho.'));
  R.errDirty.add(errBucket(rec.id)); scheduleSync();
  return rec;
}
const ERR_TEXT = ['q', 'a', 'why'];
function trimErr(e){
  const o = { id:e.id, t:e.t, u:e.u, area:e.area || '', tema:e.tema || '', fonte:e.fonte || '', motivo:e.motivo || '', padrao:e.padrao || '', nota:(e.nota || '').slice(0, 240), pkg:e.pkg || '', cards:e.cards || [], del:!!e.del };
  o.q = (e.q || '').slice(0, 280); o.a = (e.a || '').slice(0, 200); o.why = (e.why || '').slice(0, 200);
  return o;
}
function mergeRemoteErrors(c, changed){
  for (const id in c) {
    const r = c[id]; const l = A.errors.get(id);
    if (l && (r.u || 0) <= (l.u || 0)) continue;
    let m;
    if (l) { m = Object.assign({}, l); for (const k in r) if (!ERR_TEXT.includes(k) || !l[k]) m[k] = r[k]; }
    else m = Object.assign({}, r, { trim:true });
    A.errors.set(id, m); changed.push(m);
  }
}

// ---------- baralho do zero ----------
const NT_BASE_CSS = '.card {\n  font-family: arial;\n  font-size: 20px;\n  text-align: center;\n  color: black;\n  background-color: white;\n}\n';
function scratchNotetypes(){
  return {
    fc: { name: 'Omissão de Palavras', kind: 1, css: NT_BASE_CSS + '\n.cloze {\n  font-weight: bold;\n  color: blue;\n}\n', flds: ['Texto', 'Verso Extra'], tmpls: [{ name: 'Omissão de Palavras', q: '{{cloze:Texto}}', a: '{{cloze:Texto}}<br>\n{{Verso Extra}}' }], scratch: true },
    fb: { name: 'Básico', kind: 0, css: NT_BASE_CSS, flds: ['Frente', 'Verso'], tmpls: [{ name: 'Cartão 1', q: '{{Frente}}', a: '{{FrontSide}}\n\n<hr id=answer>\n\n{{Verso}}' }], scratch: true }
  };
}
async function createScratchPkg(name, opts){
  opts = opts || {};
  const id = 'p' + hashStr(name).toString(36);
  if (A.pkgs.has(id)) return { id, existed: true };
  const now = opts.createdAt || Date.now();
  const pkg = { id, name, notetypes: opts.notetypes || scratchNotetypes(), decks: {}, customDecks: {}, importedAt: now, createdAt: now, count: 0, hist: {}, ntUse: {}, pending: 0, scratch: true };
  if (!opts.remote) { const did = customDid(id, [name]); pkg.decks[did] = [name]; pkg.customDecks[did] = { path: [name], u: now }; }
  A.pkgs.set(id, pkg);
  await Store.putMany('pkgs', [pkg]);
  if (!opts.remote) { R.pkgsDirty = true; R.decksDirty = true; scheduleSync(); }
  return { id, existed: false };
}
function openScratchCreate(){
  $('fsHead').textContent = 'Novo baralho';
  $('fsBody').innerHTML =
    '<label for="scName" style="font-weight:700">Nome do baralho</label><input class="inp" id="scName" value="MEDPRO" autocomplete="off">' +
    '<p class="note" style="margin-top:6px">Use o mesmo nome do baralho no Anki do computador. Se um dia você importar esse .apkg, os dois se juntam e nada criado aqui se perde.</p>' +
    '<div class="stack"><button class="primary" id="scGo">Criar baralho</button><button class="textbtn" id="scCancel" style="justify-self:center">Cancelar</button></div>';
  $('fsheet').hidden = false;
  $('scCancel').addEventListener('click', closeFolderSheet);
  const go_ = async () => {
    const name = $('scName').value.trim().replace(/\s*::\s*/g, ' ').replace(/\s+/g, ' ');
    if (!name) { toast('Dê um nome para o baralho.'); return; }
    const r = await createScratchPkg(name);
    closeFolderSheet();
    toast(r.existed ? 'Esse baralho já existe aqui.' : 'Baralho criado. Agora crie as pastas e os cards.');
    go('deck', { pkg: r.id }, { reset:true }); NAV.unshift({ name: 'home', params: {} });
  };
  $('scGo').addEventListener('click', go_);
  $('scName').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); go_(); } });
  setTimeout(() => { const i = $('scName'); if (i) { i.focus(); i.select(); } }, 50);
}
$('scratchBtn').addEventListener('click', openScratchCreate);
$('scratchBtn2').addEventListener('click', openScratchCreate);
function mergeRemotePkgs(rp){
  const created = [];
  for (const id in rp) {
    const r = rp[id]; if (!r || r.del) continue;
    const p = A.pkgs.get(id);
    if (!p) { created.push(createScratchPkg(r.name, { remote: true, notetypes: r.notetypes, createdAt: r.createdAt })); continue; }
    let ch = false;
    for (const mid in (r.notetypes || {})) if (!p.notetypes[mid]) { p.notetypes[mid] = r.notetypes[mid]; ch = true; }
    if (ch) Store.putMany('pkgs', [p]).catch(()=>{});
  }
  for (const [id, p] of A.pkgs) { const mine = Object.entries(p.notetypes).filter(([, nt]) => nt.scratch); if (mine.length && !rp[id]) R.pkgsDirty = true; }
  return Promise.all(created).then(x => x.length);
}
async function pullPkgs(){
  if (!R.db) return 0;
  const snap = await R.db.doc('data/users/' + R.uid + '/pkgs').get();
  return mergeRemotePkgs(snap.exists ? ((snap.data() || {}).p || {}) : {});
}

// ---------- pastas (decks criados no app) ----------
function cmpPath(a, b){ for (let i = 0; i < Math.min(a.length, b.length); i++) { const c = a[i].localeCompare(b[i], 'pt-BR', { sensitivity:'base', numeric:true }); if (c) return c; } return a.length - b.length; }
const customDid = (pkg, path) => 'c' + hashStr(pkg + '\x1f' + path.join('\x1f')).toString(36);
function deckIdByPath(pkg, path){ const k = path.join('::'); const o = deckOptions(pkg).find(x => x.path === k); return o ? o.id : null; }
async function ensureDeck(pkg, path){
  const p = A.pkgs.get(pkg); const now = Date.now();
  p.customDecks = p.customDecks || {};
  let did = null, created = 0;
  for (let i = 1; i <= path.length; i++) {
    const sub = path.slice(0, i);
    did = deckIdByPath(pkg, sub);
    if (!did) { did = customDid(pkg, sub); p.decks[did] = sub; p.customDecks[did] = { path: sub, u: now }; created++; }
  }
  if (created) { await Store.putMany('pkgs', [p]); R.decksDirty = true; scheduleSync(); }
  return { did, created };
}
function folderHasCards(pkg, path){ const k = path.join('::'); return pkgCards(pkg).some(c => { const ps = deckPathStr(pkg, c.did); return ps === k || ps.startsWith(k + '::'); }); }
async function deleteFolder(pkg, path){
  const p = A.pkgs.get(pkg); const k = path.join('::'); const now = Date.now();
  for (const did of Object.keys(p.customDecks || {})) {
    const d = p.customDecks[did]; if (d.del || d.anki) continue;
    const ps = d.path.join('::');
    if (ps === k || ps.startsWith(k + '::')) { p.customDecks[did] = { path: d.path, u: now, del: true }; delete p.decks[did]; }
  }
  await Store.putMany('pkgs', [p]); R.decksDirty = true; scheduleSync();
}
function isCustomFolder(pkg, path){ const p = A.pkgs.get(pkg); const k = path.join('::'); const ids = Object.entries(p.decks).filter(([, ps]) => ps.join('::') === k).map(([id]) => id); return ids.length > 0 && ids.every(id => p.customDecks && p.customDecks[id] && !p.customDecks[id].del && !p.customDecks[id].anki); }
function expandedSet(pkg, tree){ if (!A.expanded[pkg]) A.expanded[pkg] = new Set((tree || deckTree(pkg)).filter(n => n.path.length === 1).map(n => n.path.join('\x1f'))); return A.expanded[pkg]; }
function saveExpanded(pkg, set){ A.expanded[pkg] = set; Store.kvSet('expanded', Object.fromEntries(Object.entries(A.expanded).map(([k, v]) => [k, [...v]]))).catch(()=>{}); }
function revealDeck(pkg, did){ const path = A.pkgs.get(pkg).decks[did]; if (!path) return; const ex = expandedSet(pkg); for (let i = 1; i < path.length; i++) ex.add(path.slice(0, i).join('\x1f')); saveExpanded(pkg, ex); }
const CHEV = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6l-6 6"/></svg>';
function drawTree(pkg, tree){
  $('subtree').hidden = !tree.length; $('deckLegend').hidden = !tree.length;
  const keys = tree.map(n => n.path.join('\x1f'));
  const ex = expandedSet(pkg, tree);
  const hasKids = i => keys.some(k => k.startsWith(keys[i] + '\x1f'));
  let html = '';
  tree.forEach((n, i) => {
    for (let d = 1; d < n.path.length; d++) { const k = n.path.slice(0, d).join('\x1f'); if (keys.includes(k) && !ex.has(k)) return; }
    const depth = n.path.length - 1, kids = hasKids(i), open = ex.has(keys[i]);
    html += '<li><div class="trow" style="padding-left:' + (4 + depth * 16) + 'px">' +
      '<button class="tog' + (kids ? '' : ' leaf') + '" data-tog="' + i + '" aria-expanded="' + open + '" aria-label="' + (open ? 'Fechar ' : 'Abrir ') + esc(n.path[depth]) + '"' + (kids ? '' : ' tabindex="-1"') + '>' + CHEV + '</button>' +
      '<button class="deckrow" data-i="' + i + '"><span class="nm"><b>' + esc(n.path[depth]) + '</b>' + (n.total ? '' : '<span class="empty-folder">pasta vazia</span>') + '</span><span class="counts">' + (n.total ? countsHtml(n) : '') + '</span></button>' +
      '<button class="more" data-more="' + i + '" aria-label="Opções de ' + esc(n.path[depth]) + '">⋯</button></div></li>';
  });
  $('subtree').innerHTML = html;
  $('subtree')._tree = tree;
}
const FOLDER_SUGG = {
  '': ['Clínica Médica', 'Cirurgia', 'Ginecologia e Obstetrícia', 'Pediatria', 'Medicina Preventiva'],
  'clinica medica': ['Cardiologia', 'Pneumologia', 'Gastroenterologia', 'Hepatologia', 'Nefrologia', 'Endocrinologia', 'Hematologia', 'Infectologia', 'Reumatologia', 'Neurologia'],
  'cirurgia': ['Cirurgia geral', 'Trauma', 'Cirurgia vascular', 'Urologia', 'Coloproctologia', 'Cirurgia torácica'],
  'ginecologia e obstetricia': ['Ginecologia', 'Obstetrícia', 'Mastologia'],
  'pediatria': ['Neonatologia', 'Puericultura', 'Infectologia pediátrica', 'Emergências pediátricas'],
  'medicina preventiva': ['Epidemiologia', 'Bioestatística', 'SUS e políticas de saúde', 'Ética médica', 'Saúde do trabalhador'],
  'cardiologia': ['Insuficiência cardíaca', 'Síndrome coronariana aguda', 'Arritmias', 'Hipertensão arterial', 'Valvopatias', 'Endocardite']
};
function suggestionsFor(pkg, parent){
  const p = A.pkgs.get(pkg);
  const last = parent.length ? norm(parent[parent.length - 1]) : '';
  const list = FOLDER_SUGG[parent.length <= 1 ? (parent.length === 1 && FOLDER_SUGG[last] ? last : '') : last] || [];
  const taken = new Set(Object.values(p.decks).filter(ps => ps.length === parent.length + 1 && ps.slice(0, parent.length).join('::') === parent.join('::')).map(ps => norm(ps[parent.length])));
  return list.filter(x => !taken.has(norm(x)));
}
function ensureAnkiPaths(p){
  if (p.ankiPaths) return;
  p.ankiPaths = {};
  for (const did in p.decks) { const cd = p.customDecks && p.customDecks[did]; if (!cd || cd.anki) p.ankiPaths[did] = (cd && cd.anki && cd.from ? cd.from : p.decks[did]).slice(); }
}
function pendingMoves(p){
  return Object.entries(p.customDecks || {}).filter(([did, cd]) => cd.anki && !cd.del && p.ankiPaths && p.ankiPaths[did] && p.ankiPaths[did].join('::') !== cd.path.join('::'))
    .map(([did, cd]) => ({ did, from: p.ankiPaths[did].join('::'), to: cd.path.join('::') }));
}
function allFolderPaths(pkg){
  const p = A.pkgs.get(pkg); const seen = new Map();
  for (const path of Object.values(p.decks)) for (let i = 1; i <= path.length; i++) { const sub = path.slice(0, i); seen.set(sub.join('::'), sub); }
  return [...seen.values()].sort(cmpPath);
}
async function moveFolder(pkg, oldPath, newPath){
  const p = A.pkgs.get(pkg);
  const ok = oldPath.join('::'), nk = newPath.join('::');
  if (ok === nk) return 'same';
  if (nk.startsWith(ok + '::')) return 'inside';
  if (allFolderPaths(pkg).some(x => x.join('::') === nk)) return 'exists';
  ensureAnkiPaths(p);
  p.customDecks = p.customDecks || {};
  const now = Date.now();
  for (const did of Object.keys(p.decks)) {
    const path = p.decks[did]; const ps = path.join('::');
    if (ps !== ok && !ps.startsWith(ok + '::')) continue;
    const np = newPath.concat(path.slice(oldPath.length));
    p.decks[did] = np;
    const cd = p.customDecks[did];
    p.customDecks[did] = cd && !cd.anki ? { path: np, u: now } : { path: np, u: now, anki: true };
  }
  await Store.putMany('pkgs', [p]);
  if (newPath.length > 1) await ensureDeck(pkg, newPath.slice(0, -1));
  R.decksDirty = true; scheduleSync();
  for (const n of await Store.getByIndex('notes', pkg)) if (syncable(n)) markNote(n);
  return 'ok';
}
function openFolderMove(pkg, path){
  const options = allFolderPaths(pkg).filter(x => { const k = x.join('::'); return k !== path.join('::') && !k.startsWith(path.join('::') + '::'); });
  const cur = path.slice(0, -1).join('::');
  $('fsHead').textContent = 'Mover ou renomear';
  $('fsBody').innerHTML =
    '<p class="note" style="margin:0 0 12px">' + esc(path.join(' › ')) + '</p>' +
    '<label for="fmParent" style="font-weight:700">Dentro de</label><select class="inp" id="fmParent">' +
      '<optgroup label="Neste deck">' + options.map((o, i) => '<option value="' + i + '"' + (o.join('::') === cur ? ' selected' : '') + '>' + esc('\u2003'.repeat(o.length - 1) + o[o.length - 1]) + '</option>').join('') + '</optgroup>' +
      [...A.pkgs.values()].filter(x => x.id !== pkg).map(o => '<optgroup label="Em outro deck: ' + esc(o.name) + '">' + allFolderPaths(o.id).map(f => '<option value="x' + o.id + '|' + esc(f.join('::')) + '">' + esc('\u2003'.repeat(f.length - 1) + f[f.length - 1]) + '</option>').join('') + '</optgroup>').join('') +
      '<optgroup label="Fora deste deck"><option value="new">Virar um deck separado</option></optgroup></select>' +
    '<label for="fmName" style="display:block;font-weight:700;margin-top:14px">Nome</label><input class="inp" id="fmName" value="' + esc(path[path.length - 1]) + '" autocomplete="off">' +
    '<p class="note" style="margin-top:6px">Para criar níveis novos no caminho, use /. Ex.: Ginecologia e Obstetrícia / Ginecologia / Vulvovaginites</p>' +
    '<p class="note" style="margin-top:6px">Subpastas e cards vão junto. No Anki do computador, a mudança entra pelo botão "Exportar progresso e pastas" do deck.</p>' +
    '<div class="stack"><button class="primary" id="fmGo">Mover</button><button class="textbtn" id="fmCancel" style="justify-self:center">Cancelar</button></div>';
  $('fsheet').hidden = false;
  $('fmCancel').addEventListener('click', closeFolderSheet);
  $('fmGo').addEventListener('click', async () => {
    const sel = $('fmParent').value;
    if (sel === 'new' || sel[0] === 'x') {
      const nm = $('fmName').value.trim().replace(/\s*(::|\/)\s*/g, ' ') || path[path.length - 1];
      try {
        const r = sel === 'new' ? await moveSubtree(pkg, path, null, [], nm, nm)
          : await moveSubtree(pkg, path, sel.slice(1, sel.indexOf('|')), sel.slice(sel.indexOf('|') + 1).split('::'), null, nm);
        closeFolderSheet();
        toast(nm + (sel === 'new' ? ' virou um deck separado' : ' foi para ' + A.pkgs.get(r.pkg).name) + ' (' + plural(r.moved, 'card', 'cards') + ').' + (r.left ? ' ' + plural(r.left, 'card ficou', 'cards ficaram') + ' porque divide a nota com cards de outras pastas.' : ''));
        RENDER.deck({ pkg, back: true });
      } catch(e) { toast((e && e.message) || 'Não consegui mover.'); }
      return;
    }
    const parts = $('fmName').value.split(/\s*(?:\/|::)\s*/).map(x => x.trim().replace(/\s+/g, ' ')).filter(Boolean);
    if (!parts.length) { toast('Dê um nome para a pasta.'); return; }
    const dest = options[Number($('fmParent').value)] || [];
    const np = dest.concat(parts);
    const r = await moveFolder(pkg, path, np);
    if (r === 'exists') {
      const go_ = $('fmGo');
      if (go_.dataset.armed !== np.join('::')) { go_.dataset.armed = np.join('::'); go_.textContent = 'Já existe: toque para juntar as duas'; return; }
      const n = await mergeFolder(pkg, path, np);
      closeFolderSheet(); toast(n + (n === 1 ? ' card foi' : ' cards foram') + ' para ' + np.join(' › ') + '.'); RENDER.deck({ pkg, back:true }); return;
    }
    if (r === 'inside') { toast('Uma pasta não pode ir para dentro dela mesma.'); return; }
    closeFolderSheet();
    if (r === 'ok') { revealDeck(pkg, deckIdByPath(pkg, np)); toast('Pasta agora em: ' + np.join(' › ')); }
    RENDER.deck({ pkg, back:true });
  });
}
// ---------- confirmação antes de apagar ----------
// Janela que sempre aparece antes de qualquer exclusão. Começa com o foco em Cancelar;
// Esc, tocar fora ou Cancelar desistem. Devolve true só se a pessoa tocar no botão vermelho.
function confirmDelete({ title, message, confirm = 'Apagar', backupTip = false }){
  return new Promise(resolve => {
    const box = $('cfm'), prevFocus = document.activeElement;
    $('cfmTitle').textContent = title;
    $('cfmMsg').textContent = message || '';
    $('cfmTip').hidden = !backupTip;
    $('cfmOk').textContent = confirm;
    box.hidden = false; document.documentElement.classList.add('lbopen');
    $('cfmNo').focus({ preventScroll: true });
    const finish = ok => {
      box.hidden = true; document.documentElement.classList.remove('lbopen');
      $('cfmOk').removeEventListener('click', yes); $('cfmNo').removeEventListener('click', no);
      box.removeEventListener('click', outside); window.removeEventListener('keydown', key, true);
      try { prevFocus && prevFocus.focus && prevFocus.focus({ preventScroll: true }); } catch(e) {}
      resolve(ok);
    };
    const yes = () => finish(true), no = () => finish(false);
    const outside = e => { if (e.target === box) finish(false); };
    const key = e => {
      e.stopImmediatePropagation();
      if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      else if (e.key === 'Tab') { e.preventDefault(); (document.activeElement === $('cfmNo') ? $('cfmOk') : $('cfmNo')).focus(); }
    };
    $('cfmOk').addEventListener('click', yes); $('cfmNo').addEventListener('click', no);
    box.addEventListener('click', outside); window.addEventListener('keydown', key, true);
  });
}
const plural = (n, um, varios) => n + ' ' + (n === 1 ? um : varios);
// Apaga uma pasta inteira: subpastas, cards e as notas que ficarem sem card. O progresso fica
// guardado, então os cards voltam com o histórico se você importar um .apkg que os tenha.
async function deleteFolderAll(pkg, path){
  const p = A.pkgs.get(pkg), k = path.join('::'), now = Date.now();
  const under = ps => ps === k || ps.startsWith(k + '::');
  const gone = pkgCards(pkg).filter(c => under(deckPathStr(pkg, c.did)));
  const goneIds = new Set(gone.map(c => c.id)), nids = new Set(gone.map(c => c.nid));
  const keepNote = new Set(); for (const c of pkgCards(pkg)) if (!goneIds.has(c.id) && nids.has(c.nid)) keepNote.add(c.nid);
  const dropNotes = [...nids].filter(n => !keepNote.has(n));
  p.customDecks = p.customDecks || {};
  for (const did of Object.keys(p.decks)) {
    if (!under(p.decks[did].join('::'))) continue;
    const cd = p.customDecks[did];
    p.customDecks[did] = { path: p.decks[did], u: now, del: true, anki: !!(cd ? cd.anki : !cd) };
    delete p.decks[did];
  }
  for (const did of Object.keys(p.customDecks)) { const d = p.customDecks[did]; if (!d.del && under(d.path.join('::'))) p.customDecks[did] = { path: d.path, u: now, del: true, anki: !!d.anki }; }
  await Store.deleteMany('cards', [...goneIds]);
  await Store.deleteMany('notes', dropNotes);
  for (const id of goneIds) A.cards.delete(id);
  A.noteCache.delete(pkg);
  p.count = pkgCards(pkg).length;
  await Store.putMany('pkgs', [p]); R.decksDirty = true; scheduleSync();
  return gone.length;
}
function closeFolderSheet(){ $('fsheet').hidden = true; $('fsBody').innerHTML = ''; delete $('fsBody').dataset.cr; document.documentElement.classList.remove('sheetopen'); }
$('fsheet').addEventListener('click', e => { if (e.target === $('fsheet')) closeFolderSheet(); });
function openFolderActions(pkg, node){
  const path = node.path; const did = deckIdByPath(pkg, path);
  const k = countsFor(pkgCards(pkg).filter(c => { const ps = deckPathStr(pkg, c.did); return ps === path.join('::') || ps.startsWith(path.join('::') + '::'); }), pkg);
  const due = k.n + k.l + k.r;
  const canDel = path.length > 1;
  $('fsHead').textContent = 'Pasta';
  $('fsBody').innerHTML = '<h3 style="margin:0 0 4px">' + esc(path[path.length - 1]) + '</h3><p class="note" style="margin:0 0 14px">' + esc(path.join(' › ')) + '</p><div class="stack" style="margin-top:0">' +
    (node.total ? '<button class="primary" data-fa="study"' + (due ? '' : ' disabled') + '>' + (due ? 'Estudar esta pasta' : 'Nada para hoje nesta pasta') + '</button>' : '') +
    '<button class="secondary" data-fa="sub">Nova subpasta</button>' +
    '<div class="row2"><button class="secondary" data-fa="card">Novo card aqui</button><button class="secondary" data-fa="lesson">Cards de uma aula aqui</button></div>' +
    (path.length > 1 ? '<button class="secondary" data-fa="move">Mover ou renomear</button>' : '') +
    (canDel ? '<button class="danger" data-fa="del">Apagar pasta</button>' : '') +
    '<button class="textbtn" data-fa="close" style="justify-self:center">Cancelar</button></div>';
  $('fsheet').hidden = false;
  $('fsBody').querySelectorAll('[data-fa]').forEach(b => b.addEventListener('click', async () => {
    const a = b.dataset.fa;
    if (a === 'close') return closeFolderSheet();
    if (a === 'study') { closeFolderSheet(); return startStudy({ pkg, path }); }
    if (a === 'sub') return openFolderCreate(pkg, path, nd => { revealDeck(pkg, nd); RENDER.deck({ pkg, back:true }); });
    if (a === 'card') { closeFolderSheet(); NC[pkg] = Object.assign({}, NC[pkg] || {}, { did }); return go('newcard', { pkg }); }
    if (a === 'lesson') { closeFolderSheet(); LS[pkg] = did; return go('lesson', { pkg }); }
    if (a === 'move') return openFolderMove(pkg, path);
    if (a === 'del') {
      const k = path.join('::'), cards = pkgCards(pkg).filter(c => { const ps = deckPathStr(pkg, c.did); return ps === k || ps.startsWith(k + '::'); });
      const subs = allFolderPaths(pkg).filter(f => f.join('::').startsWith(k + '::')).length;
      const ok = await confirmDelete({
        title: 'Apagar a pasta “' + path[path.length - 1] + '”?',
        message: cards.length ? 'Saem deste aparelho ' + plural(cards.length, 'card', 'cards') + (subs ? ' e ' + plural(subs, 'subpasta', 'subpastas') : '') + '. Não dá para desfazer aqui; o progresso fica guardado e volta se você importar esses cards de novo.' : 'A pasta está vazia' + (subs ? ' (tem ' + plural(subs, 'subpasta', 'subpastas') + ' vazias)' : '') + '.',
        confirm: cards.length ? 'Apagar pasta e ' + plural(cards.length, 'card', 'cards') : 'Apagar pasta',
        backupTip: cards.length > 0
      });
      if (!ok) return;
      const n = await deleteFolderAll(pkg, path); closeFolderSheet();
      toast(n ? 'Pasta apagada, com ' + plural(n, 'card', 'cards') + '.' : 'Pasta apagada.'); RENDER.deck({ pkg, back:true });
    }
  }));
}
function openFolderCreate(pkg, parent, onCreated, trail){
  let par = parent.slice();
  const tr = (trail && trail.length >= par.length ? trail : par).slice();
  $('fsHead').textContent = 'Nova pasta';
  const draw = () => {
    const sugg = suggestionsFor(pkg, par);
    $('fsBody').innerHTML =
      '<div class="lbl" style="font-weight:700">Dentro de</div><div class="crumbs">' +
        '<button class="chip" data-lv="0" aria-pressed="' + (par.length === 0) + '">Início</button>' +
        tr.map((x, i) => '<span>›</span><button class="chip" data-lv="' + (i + 1) + '" aria-pressed="' + (i === par.length - 1) + '">' + esc(x) + '</button>').join('') + '</div>' +
      '<label for="fsName" style="font-weight:700">Nome</label>' +
      '<input class="inp" id="fsName" placeholder="Ex.: Insuficiência cardíaca" autocomplete="off">' +
      '<p class="note" style="margin-top:6px">Para criar mais de um nível de uma vez, separe com /. Ex.: Cardiologia / Insuficiência cardíaca</p>' +
      (sugg.length ? '<div class="chips" id="fsSugg">' + sugg.map(x => '<button class="chip" data-sg="' + esc(x) + '">' + esc(x) + '</button>').join('') + '</div>' : '') +
      '<div class="stack"><button class="primary" id="fsCreate">Criar pasta</button><button class="textbtn" id="fsCancel" style="justify-self:center">Cancelar</button></div>';
    $('fsBody').querySelectorAll('[data-lv]').forEach(b => b.addEventListener('click', () => { const v = $('fsName').value; par = tr.slice(0, Number(b.dataset.lv)); draw(); $('fsName').value = v; }));
    $('fsBody').querySelectorAll('[data-sg]').forEach(b => b.addEventListener('click', () => { $('fsName').value = b.dataset.sg; $('fsName').focus(); }));
    $('fsCancel').addEventListener('click', closeFolderSheet);
    const create = async () => {
      const parts = $('fsName').value.split(/\s*(?:\/|::)\s*/).map(x => x.trim().replace(/\s+/g, ' ')).filter(Boolean);
      if (!parts.length) { toast('Dê um nome para a pasta.'); $('fsName').focus(); return; }
      const full = par.concat(parts);
      const existed = deckIdByPath(pkg, full);
      const { did } = await ensureDeck(pkg, full);
      closeFolderSheet();
      toast(existed ? 'Essa pasta já existia: ' + full.join(' › ') : 'Pasta criada: ' + full.join(' › '));
      onCreated && onCreated(did);
    };
    $('fsCreate').addEventListener('click', create);
    $('fsName').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); create(); } });
  };
  draw();
  $('fsheet').hidden = false;
  setTimeout(() => { const i = $('fsName'); if (i) i.focus(); }, 50);
}
function deckSelectHtml(pkg, cur){ return deckOptions(pkg).map(o => '<option value="' + esc(o.id) + '"' + (o.id === cur ? ' selected' : '') + '>' + esc(o.path) + '</option>').join('') + '<option value="__new">+ Nova pasta…</option>'; }
function wireDeckSelect(sel, pkg){
  if (!sel || sel._wired) return; sel._wired = true;
  if (![...sel.options].some(o => o.value === '__new')) sel.insertAdjacentHTML('beforeend', '<option value="__new">+ Nova pasta…</option>');
  sel._prev = sel.value;
  sel.addEventListener('change', () => {
    if (sel.value !== '__new') { sel._prev = sel.value; return; }
    sel.value = sel._prev;
    const base = A.pkgs.get(pkg).decks[sel._prev] || [];
    openFolderCreate(pkg, base.length > 1 ? base.slice(0, -1) : base, did => { revealDeck(pkg, did); sel.innerHTML = deckSelectHtml(pkg, did); sel.value = did; sel.dispatchEvent(new Event('change')); }, base);
  });
}
function mergeRemoteDecks(rp){
  const changed = new Set();
  for (const [pid, p] of A.pkgs) {
    const r = rp[pid] || {}; p.customDecks = p.customDecks || {};
    for (const did in r) {
      const rd = r[did], ld = p.customDecks[did];
      if (ld && (rd.u || 0) <= (ld.u || 0)) continue;
      if (rd.anki) { ensureAnkiPaths(p); if (!p.decks[did]) continue; }
      p.customDecks[did] = rd;
      if (rd.del) { if (!pkgCards(pid).some(c => c.did === did)) delete p.decks[did]; }
      else p.decks[did] = rd.path.slice();
      changed.add(pid);
    }
    for (const did in p.customDecks) if (!r[did] || (p.customDecks[did].u || 0) > (r[did].u || 0)) R.decksDirty = true;
  }
  return changed;
}
async function pullDecks(){
  if (!R.db) return 0;
  const snap = await R.db.doc('data/users/' + R.uid + '/decks').get();
  const changed = mergeRemoteDecks(snap.exists ? ((snap.data() || {}).p || {}) : {});
  if (changed.size) await Store.putMany('pkgs', [...changed].map(id => A.pkgs.get(id)));
  return changed.size;
}

// ---------- note sync (cards created or edited on any device) ----------
const NOTE_BUCKETS = 16;
const noteBucket = id => hashStr('n' + id) % NOTE_BUCKETS;
const syncable = n => !!(n && (n.local || n.dirty || n.exportedAt));
const noteU = n => Math.max(n.mt || 0, n.exportedAt || 0);
let syncUTimer = null;
function saveSyncU(){ clearTimeout(syncUTimer); syncUTimer = setTimeout(() => Store.kvSet('syncU', [...A.syncU.entries()]).catch(()=>{}), 300); }
function markNote(n){
  if (!syncable(n)) return;
  A.syncU.set(n.id, { u: noteU(n), pkg: n.pkg });
  saveSyncU();
  R.noteDirty.add(noteBucket(n.id)); scheduleSync();
}
function localImgNames(n){ const out = new Set(); for (const f of n.flds || []) for (const m of String(f).matchAll(/src="([^"]+)"/g)) out.add(m[1]); return [...out]; }
async function noteRecord(n, cardsByNid){
  if (R.assets) {
    let changed = false;
    for (const name of localImgNames(n)) {
      if (n.assets && n.assets[name]) continue;
      const m = await Store.get('media', n.pkg + '/' + name);
      if (!m || !m.local || !m.blob) continue;
      try { const up = await R.assets.upload(m.blob); n.assets = Object.assign({}, n.assets || {}, { [name]: up.id }); changed = true; } catch(e) {}
    }
    if (changed) await Store.putMany('notes', [n]);
  }
  return { id: n.id, pkg: n.pkg, guid: n.guid, mid: n.mid, flds: n.flds, tags: n.tags || '', local: !!n.local, dirty: !!n.dirty, mt: n.mt || 0, exportedAt: n.exportedAt || 0,
    assets: n.assets || {}, cards: (cardsByNid.get(n.id) || []).map(c => ({ id: c.id, did: c.did, dpath: deckPathStr(n.pkg, c.did), ord: c.ord, pos: c.pos, susp: !!c.susp })), u: noteU(n) };
}
async function recomputePending(pkg){
  const p = A.pkgs.get(pkg); if (!p) return;
  p.pending = (await Store.getByIndex('notes', pkg)).filter(n => n.dirty).length;
  await Store.putMany('pkgs', [p]);
}
async function applyRemoteNotes(recs){
  const byPkg = new Map();
  for (const r of recs) { if (!A.pkgs.has(r.pkg)) continue; if (!byPkg.has(r.pkg)) byPkg.set(r.pkg, []); byPkg.get(r.pkg).push(r); }
  let applied = 0;
  for (const [pkg, list] of byPkg) {
    const p = A.pkgs.get(pkg);
    const existing = await Store.getByIndex('notes', pkg);
    const byId = new Map(existing.map(n => [n.id, n])), guidOf = new Map(existing.map(n => [n.guid, n.id]));
    const notes = [], cards = [], media = [];
    for (const r of list) {
      const l = byId.get(r.id);
      if (l && noteU(l) >= r.u) continue;
      if (!l && guidOf.has(r.guid)) continue;
      if (!p.notetypes[r.mid]) continue;
      const n = Object.assign({}, l || {}, { id: r.id, guid: r.guid, mid: r.mid, flds: r.flds, tags: r.tags, pkg, local: r.local, dirty: r.dirty, mt: r.mt, exportedAt: r.exportedAt, assets: r.assets || {} });
      delete n._norm; notes.push(n);
      for (const rc of r.cards || []) {
        const ex = A.cards.get(rc.id);
        let did = rc.did;
        if (!p.decks[did] && rc.dpath) did = deckIdByPath(pkg, rc.dpath.split('::')) || (await ensureDeck(pkg, rc.dpath.split('::'))).did;
        const c = Object.assign({}, ex || {}, { id: rc.id, nid: r.id, did, ord: rc.ord, pos: rc.pos, susp: !!rc.susp, pkg, tags: r.tags, local: !!r.local });
        if (!ex) p.count++;
        A.cards.set(c.id, c); cards.push(c);
      }
      for (const name in (r.assets || {})) {
        const key = pkg + '/' + name;
        if (await Store.get('media', key)) continue;
        try { const res = await fetch('/_blob/' + r.assets[name]); if (res.ok) { media.push({ key, pkg, blob: await res.blob(), local: true }); mediaCache.delete(key); } } catch(e) {}
      }
      A.syncU.set(r.id, { u: r.u, pkg });
      applied++;
    }
    if (notes.length) {
      await Store.putMany('notes', notes); await Store.putMany('cards', cards); await Store.putMany('media', media);
      A.noteCache.delete(pkg);
      await recomputePending(pkg);
    }
  }
  if (applied) saveSyncU();
  return applied;
}
async function pullNotes(){
  if (!R.db) return 0;
  const snaps = await Promise.all([...Array(NOTE_BUCKETS)].map((_, i) => R.db.doc('data/users/' + R.uid + '/n' + i).get()));
  const remote = snaps.map(s => (s.exists && s.data() && s.data().c) || {});
  const newer = [];
  remote.forEach(c => { for (const id in c) { const l = A.syncU.get(id); if (!l || (c[id].u || 0) > (l.u || 0)) newer.push(c[id]); } });
  for (const [id, l] of A.syncU) { const b = noteBucket(id); const rv = remote[b][id]; if (!rv || (l.u || 0) > (rv.u || 0)) R.noteDirty.add(b); }
  return applyRemoteNotes(newer);
}
async function flushNotes(){
  const b = R.noteDirty.values().next().value; R.noteDirty.delete(b);
  const ref = R.db.doc('data/users/' + R.uid + '/n' + b);
  const snap = await ref.get();
  const c = Object.assign({}, snap.exists ? ((snap.data() || {}).c || {}) : {});
  const newer = Object.values(c).filter(r => { const l = A.syncU.get(r.id); return !l || (r.u || 0) > (l.u || 0); });
  if (newer.length) await applyRemoteNotes(newer);
  const ids = [...A.syncU.keys()].filter(id => noteBucket(id) === b);
  const cardsByNid = new Map();
  for (const cd of A.cards.values()) if (ids.includes(cd.nid)) { if (!cardsByNid.has(cd.nid)) cardsByNid.set(cd.nid, []); cardsByNid.get(cd.nid).push(cd); }
  for (const id of ids) {
    const n = await Store.get('notes', id);
    if (!n || !syncable(n)) continue;
    const rv = c[id];
    if (rv && (rv.u || 0) > noteU(n)) continue;
    c[id] = await noteRecord(n, cardsByNid);
  }
  const body = { c, u: Date.now() };
  if (JSON.stringify(body).length > 250000) { setStatus('full'); return; }
  await ref.set(body);
}

// ---------- stats ----------
function statAdd(pkg, prev, g, wasNew, sign){
  const day = dayKey();
  const p = A.stats[pkg] || (A.stats[pkg] = {});
  const a = p[day] || (p[day] = [0,0,0,0,0]);
  a[0] += sign;
  if (prev && prev.st === 2) { a[1] += sign; if (g > 1) a[2] += sign; }
  if (wasNew) a[3] += sign;
  if (g === 1) a[4] += sign;
  for (let i = 0; i < 5; i++) a[i] = Math.max(0, a[i]);
  Store.kvSet('stats', A.stats).catch(()=>{});
  R.statsDirty = true; scheduleSync();
}
function pruneStats(){
  const cut = Date.now() - 420 * DAY;
  for (const pkg in A.stats) for (const d in A.stats[pkg]) { const [y,m,dd] = d.split('-').map(Number); if (new Date(y, m-1, dd).getTime() < cut) delete A.stats[pkg][d]; }
}

// ---------- remote sync ----------
const R = { db:null, uid:null, assets:null, decksDirty:false, pkgsDirty:false, dirty:new Set(), errDirty:new Set(), noteDirty:new Set(), prefsDirty:false, statsDirty:false, timer:null, busy:false, status:'starting' };
function setStatus(s){
  R.status = s;
  const map = {
    starting: '',
    local: Store.isMemory() ? 'Este navegador não deixa salvar dados. O progresso some ao fechar a página.' : 'Progresso salvo neste aparelho.',
    synced: 'Progresso salvo na sua conta.',
    saving: 'Salvando progresso…',
    offline: 'Sem conexão agora. O progresso fica salvo aqui e sobe depois.',
    full: 'O espaço de sincronização encheu. O progresso segue salvo neste aparelho.'
  };
  for (const id of ['syncStatus','syncStatus2','syncStatus3']) { const el = $(id); if (el) el.textContent = map[s] || ''; }
}
function scheduleSync(ms){ if (!R.db) return; clearTimeout(R.timer); R.timer = setTimeout(flush, ms == null ? 4000 : ms); }
function mergeRemoteBucket(c, changed){
  for (const cid in c) {
    const rs = C.unpackState(c[cid]); const ls = A.states.get(cid);
    if (!ls || (rs.u || 0) > (ls.u || 0)) { A.states.set(cid, rs); changed.push([cid, rs]); }
  }
}
function mergeStats(remote){
  let changed = false, needPush = false;
  for (const pkg in remote) for (const d in remote[pkg]) {
    const ra = remote[pkg][d]; const p = A.stats[pkg] || (A.stats[pkg] = {}); const la = p[d];
    if (!la) { p[d] = ra.slice(); changed = true; continue; }
    for (let i = 0; i < 5; i++) { if ((ra[i]||0) > (la[i]||0)) { la[i] = ra[i]; changed = true; } else if ((la[i]||0) > (ra[i]||0)) needPush = true; }
  }
  for (const pkg in A.stats) for (const d in A.stats[pkg]) if (!remote[pkg] || !remote[pkg][d]) needPush = true;
  return { changed, needPush };
}
async function pullAll(){
  if (!R.db) return 0;
  const snaps = [];
  for (let i = 0; i < BUCKETS; i += 4) snaps.push(...await Promise.all([0,1,2,3].map(j => R.db.doc('data/users/' + R.uid + '/s' + (i + j)).get())));
  const changed = [], remote = [];
  snaps.forEach((snap, i) => { const c = (snap.exists && snap.data() && snap.data().c) || {}; remote[i] = c; mergeRemoteBucket(c, changed); });
  for (const [cid, st] of A.states) { const b = bucketOf(cid); const rv = remote[b] && remote[b][cid]; if (!rv || (st.u || 0) > (rv[10] || 0)) R.dirty.add(b); }
  if (changed.length) await Store.putStates(changed);
  const p = await R.db.doc('data/users/' + R.uid + '/prefs').get();
  if (p.exists) {
    const d = p.data() || {};
    if ((d.u || 0) > (A.prefs.u || 0)) {
      A.prefs = Object.assign({}, A.prefs, { retention: d.retention || 0.9, newPerDay: d.newPerDay == null ? 20 : d.newPerDay, colors: d.colors || A.prefs.colors || null, u: d.u });
      if (d.daily && d.daily.day) A.daily = d.daily;
      await Store.kvSet('prefs', A.prefs); await Store.kvSet('daily', A.daily);
      makeFsrs();
    } else if ((d.u || 0) < (A.prefs.u || 0)) R.prefsDirty = true;
  } else if (A.prefs.u) R.prefsDirty = true;
  const st = await R.db.doc('data/users/' + R.uid + '/stats').get();
  const m = mergeStats(st.exists ? ((st.data() || {}).p || {}) : {});
  if (m.changed) await Store.kvSet('stats', A.stats);
  if (m.needPush) R.statsDirty = true;
  const es = await Promise.all([...Array(ERR_BUCKETS)].map((_, i) => R.db.doc('data/users/' + R.uid + '/e' + i).get()));
  const eChanged = [], eRemote = [];
  es.forEach((snap, i) => { const c = (snap.exists && snap.data() && snap.data().c) || {}; eRemote[i] = c; mergeRemoteErrors(c, eChanged); });
  for (const [id, e] of A.errors) { const b = errBucket(id); const rv = eRemote[b] && eRemote[b][id]; if (!rv || (e.u || 0) > (rv.u || 0)) R.errDirty.add(b); }
  if (eChanged.length) await Store.putMany('errors', eChanged);
  const pApplied = await pullPkgs();
  const dApplied = await pullDecks();
  const nApplied = await pullNotes();
  return changed.length + (m.changed ? 1 : 0) + eChanged.length + nApplied + dApplied + pApplied;
}
function handleRemoteError(e){
  const code = e && e.code;
  if (code === 'unavailable' || code === 'resource_exhausted') { setStatus('offline'); return 'retry'; }
  if (code === 'quota_exceeded') { setStatus('full'); return 'stop'; }
  R.db = null; setStatus('local'); return 'stop';
}
async function flush(){
  if (!R.db || R.busy) return;
  if (!R.dirty.size && !R.errDirty.size && !R.noteDirty.size && !R.decksDirty && !R.pkgsDirty && !R.prefsDirty && !R.statsDirty) return;
  R.busy = true; setStatus('saving');
  let retry = false;
  try {
    while (R.dirty.size && R.db) {
      const b = R.dirty.values().next().value; R.dirty.delete(b);
      const ref = R.db.doc('data/users/' + R.uid + '/s' + b);
      try {
        const snap = await ref.get(); const changed = [];
        if (snap.exists) mergeRemoteBucket((snap.data() || {}).c || {}, changed);
        if (changed.length) await Store.putStates(changed);
        const c = {};
        for (const [cid, st] of A.states) if (bucketOf(cid) === b) c[cid] = C.packState(st);
        const body = { c, u: Date.now() };
        if (JSON.stringify(body).length > 250000) { setStatus('full'); continue; }
        await ref.set(body);
      } catch(e) { const act = handleRemoteError(e); if (act === 'retry') { R.dirty.add(b); retry = true; } break; }
    }
    if (R.db && R.pkgsDirty && !retry) {
      R.pkgsDirty = false;
      try {
        const ref = R.db.doc('data/users/' + R.uid + '/pkgs');
        const snap = await ref.get(); const rp = snap.exists ? ((snap.data() || {}).p || {}) : {};
        await mergeRemotePkgs(rp); R.pkgsDirty = false;
        const out = Object.assign({}, rp);
        for (const [id, p] of A.pkgs) {
          const nts = {}; for (const [mid, nt] of Object.entries(p.notetypes)) if (nt.scratch) nts[mid] = nt;
          if (Object.keys(nts).length) out[id] = { name: p.name, notetypes: Object.assign({}, (rp[id] || {}).notetypes || {}, nts), createdAt: p.createdAt || p.importedAt, u: Date.now() };
        }
        await ref.set({ p: out, u: Date.now() });
      } catch(e) { R.pkgsDirty = true; if (handleRemoteError(e) === 'retry') retry = true; }
    }
    if (R.db && R.decksDirty && !retry) {
      R.decksDirty = false;
      try {
        const ref = R.db.doc('data/users/' + R.uid + '/decks');
        const snap = await ref.get(); const rp = snap.exists ? ((snap.data() || {}).p || {}) : {};
        const ch = mergeRemoteDecks(rp); R.decksDirty = false;
        if (ch.size) await Store.putMany('pkgs', [...ch].map(id => A.pkgs.get(id)));
        const out = Object.assign({}, rp);
        for (const [pid, p] of A.pkgs) if (p.customDecks && Object.keys(p.customDecks).length) out[pid] = Object.assign({}, rp[pid] || {}, p.customDecks);
        await ref.set({ p: out, u: Date.now() });
      } catch(e) { R.decksDirty = true; if (handleRemoteError(e) === 'retry') retry = true; }
    }
    while (R.noteDirty.size && R.db && !retry) {
      const b = R.noteDirty.values().next().value;
      try { await flushNotes(); }
      catch(e) { const act = handleRemoteError(e); if (act === 'retry') { R.noteDirty.add(b); retry = true; } break; }
    }
    while (R.errDirty.size && R.db && !retry) {
      const b = R.errDirty.values().next().value; R.errDirty.delete(b);
      const ref = R.db.doc('data/users/' + R.uid + '/e' + b);
      try {
        const snap = await ref.get(); const changed = [];
        if (snap.exists) mergeRemoteErrors((snap.data() || {}).c || {}, changed);
        if (changed.length) await Store.putMany('errors', changed);
        const c = {};
        for (const [id, e] of A.errors) if (errBucket(id) === b) c[id] = trimErr(e);
        const body = { c, u: Date.now() };
        if (JSON.stringify(body).length > 250000) { setStatus('full'); continue; }
        await ref.set(body);
      } catch(e) { const act = handleRemoteError(e); if (act === 'retry') { R.errDirty.add(b); retry = true; } break; }
    }
    if (R.db && R.prefsDirty && !retry) {
      R.prefsDirty = false;
      try { await R.db.doc('data/users/' + R.uid + '/prefs').set({ retention: A.prefs.retention, newPerDay: A.prefs.newPerDay, colors: A.prefs.colors || null, daily: A.daily, u: A.prefs.u || Date.now() }); }
      catch(e) { R.prefsDirty = true; if (handleRemoteError(e) === 'retry') retry = true; }
    }
    if (R.db && R.statsDirty && !retry) {
      R.statsDirty = false;
      try {
        const ref = R.db.doc('data/users/' + R.uid + '/stats');
        const snap = await ref.get();
        if (snap.exists) mergeStats((snap.data() || {}).p || {});
        pruneStats();
        await ref.set({ p: A.stats, u: Date.now() });
      } catch(e) { R.statsDirty = true; if (handleRemoteError(e) === 'retry') retry = true; }
    }
    if (R.db && !retry && R.status !== 'full') setStatus('synced');
  } finally {
    R.busy = false;
    if (R.db && (R.dirty.size || R.errDirty.size || R.noteDirty.size || R.decksDirty || R.pkgsDirty || R.prefsDirty || R.statsDirty)) scheduleSync(retry ? 15000 : 1500);
  }
}
async function initRemote(){
  try {
    if (!window.claude || typeof window.claude.use !== 'function') { setStatus('local'); return; }
    const db = await window.claude.use('db');
    if (!db) { setStatus('local'); return; }
    const user = await window.claude.use('user');
    const uid = user ? await user.id() : null;
    if (!uid) { setStatus('local'); return; }
    R.db = db; R.uid = uid;
    try { R.assets = await window.claude.use('assets'); } catch(e) { R.assets = null; }
    setStatus('saving');
    const n = await pullAll();
    setStatus('synced');
    if (R.dirty.size || R.errDirty.size || R.noteDirty.size || R.decksDirty || R.pkgsDirty || R.prefsDirty || R.statsDirty) scheduleSync(800);
    if (n) { if (A.view === 'empty') go('home', {}, { reset:true }); else refresh(); }
  } catch(e) { handleRemoteError(e); if (R.db) scheduleSync(15000); }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { if (R.db) { clearTimeout(R.timer); flush(); } }
  else if (R.db && !R.busy && A.view !== 'study' && A.view !== 'edit' && A.view !== 'wrong') pullAll().then(n => { if (n) refresh(); }).catch(()=>{});
});

function setState(cid, st){ A.states.set(cid, st); Store.putStates([[cid, st]]).catch(()=>{}); R.dirty.add(bucketOf(cid)); scheduleSync(); }
function clearState(cid){ A.states.delete(cid); Store.delState(cid).catch(()=>{}); R.dirty.add(bucketOf(cid)); scheduleSync(); }

// ---------- deck math ----------
function pkgCards(pkg){ const out = []; for (const c of A.cards.values()) if (c.pkg === pkg) out.push(c); return out; }
function classify(c, now, cutoff){
  if (c.susp) return null;
  const st = A.states.get(c.id);
  if (!st || st.st === 0) return 'n';
  if (st.st === 2) return st.d < cutoff ? 'r' : null;
  return st.d < cutoff ? 'l' : null;
}
function countsFor(cards, pkg){
  const now = Date.now(), cutoff = nextCutoff(now);
  const k = { n:0, l:0, r:0 };
  for (const c of cards) { const t = classify(c, now, cutoff); if (t) k[t]++; }
  k.n = Math.min(k.n, Math.max(0, A.prefs.newPerDay - newDone(pkg)));
  if (PLAN.maxRev) k.r = Math.min(k.r, Math.max(0, PLAN.maxRev - revDone(pkg)));
  return k;
}
function countsHtml(k, cur){
  const span = (cls, v) => '<span class="' + (v ? cls : 'z') + (cur === cls ? ' cur' : '') + '">' + v + '</span>';
  return span('n', k.n) + span('l', k.l) + span('r', k.r);
}
const tagList = c => (c.tags || '').split(/\s+/).filter(Boolean);
// "Mais errados": cards que você já esqueceu 3 vezes ou mais depois de aprender.
const LEECH_MIN = 3;
const lapsesOf = c => { const st = A.states.get(c.id); return (st && st.l) || 0; };
const isLeech = c => !c.susp && lapsesOf(c) >= LEECH_MIN;
function hasTag(c, tag){ const t = norm(tag); return tagList(c).some(x => { const y = norm(x); return y === t || y.startsWith(t + '::'); }); }
function deckPathStr(pkg, did){ const p = A.pkgs.get(pkg); return ((p && p.decks[did]) || []).join('::'); }
function deckOptions(pkg){
  const p = A.pkgs.get(pkg);
  const byPath = new Map();
  for (const [id, path] of Object.entries(p.decks)) {
    const k = path.join('::'); const cur = byPath.get(k);
    const custom = !!(p.customDecks && p.customDecks[id]);
    if (!cur || (cur.custom && !custom)) byPath.set(k, { id, path: k, custom });
  }
  return [...byPath.values()].sort((a,b) => cmpPath(a.path.split('::'), b.path.split('::')));
}
function mostUsedDeck(pkg){
  const cnt = {}; for (const c of pkgCards(pkg)) cnt[c.did] = (cnt[c.did] || 0) + 1;
  let best = null, bv = -1; for (const d in cnt) if (cnt[d] > bv) { bv = cnt[d]; best = d; }
  return best || Object.keys(A.pkgs.get(pkg).decks)[0];
}
function stateLabel(c){
  if (c.susp) return 'suspenso';
  const st = A.states.get(c.id);
  if (!st || st.st === 0) return 'novo';
  if (st.st !== 2) return 'aprendendo';
  const days = Math.round((dayStart(st.d) - dayStart()) / DAY);
  if (days < 0) return 'atrasado ' + (-days) + ' d';
  if (days === 0) return 'vence hoje';
  return 'vence em ' + days + ' d';
}

// ---------- navigation ----------
const NAV = [];
const RENDER = {};
function go(name, params, opts){
  opts = opts || {};
  if (opts.reset) NAV.length = 0;
  if (opts.replace) NAV.pop();
  NAV.push({ name, params: params || {} });
  RENDER[name](params || {});
}
function back(){
  const cur = NAV.pop();
  if (cur && cur.name === 'study') endStudy();
  const prev = NAV.pop();
  if (!prev) { go('home', {}, { reset:true }); return; }
  go(prev.name, Object.assign({}, prev.params, { back:true }));
}
function refresh(){ const top = NAV[NAV.length - 1]; if (!top) return; if (['home','deck','manage','tags','stats','errors'].includes(top.name)) RENDER[top.name](Object.assign({}, top.params, { back:true })); }
function show(view, title, small){
  try { if (LB.open) lbClose(); } catch(e) {}
  A.view = view;
  for (const v of ['home','empty','deck','manage','tags','browse','edit','wrong','study','stats','settings','errors','errdetail','newcard','lesson','mcq','focus','plan','bancas','crono']) $(v).hidden = v !== view;
  const root = view === 'home' || view === 'empty';
  $('backBtn').hidden = root;
  $('settingsBtn').hidden = !(root || view === 'deck');
  $('statsBtn').hidden = !(view === 'home' || view === 'deck');
  $('searchBtn').hidden = view !== 'home';
  $('undoBtn').hidden = view !== 'study';
  $('editBtn').hidden = view !== 'study';
  document.body.classList.toggle('in-study', view === 'study');
  $('title').textContent = title || 'Fichário';
  $('title').classList.toggle('small', !!small);
  if (view !== 'study') renderBar(null);
  window.scrollTo(0, 0);
}
$('backBtn').addEventListener('click', back);
$('settingsBtn').addEventListener('click', () => go('settings'));
$('searchBtn').addEventListener('click', () => go('browse', { pkg: '', all: true, fresh: true }));
$('statsBtn').addEventListener('click', () => go('stats', { pkg: A.view === 'deck' ? curDeck() : '' }));
const curDeck = () => { const top = NAV[NAV.length - 1]; return top && top.params.pkg; };

// ---------- toast & overlay ----------
let toastTimer = null;
function toast(msg){ const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => t.hidden = true, 3800); }
function progress(msg, head){ $('overlay').hidden = false; $('ovHead').textContent = head || 'Importando'; $('ovActions').hidden = true; $('ovMsg').className = 'msg'; $('ovMsg').innerHTML = '<span class="spinner" aria-hidden="true"></span>' + esc(msg); }
function progressError(msg){ $('overlay').hidden = false; $('ovActions').hidden = false; $('ovMsg').className = 'msg err'; $('ovMsg').textContent = msg; $('ovClose').focus(); }
const progressHide = () => { $('overlay').hidden = true; };
$('ovClose').addEventListener('click', progressHide);

// ---------- home ----------
function homeOrder(){ return [...A.pkgs.values()].sort((a,b) => a.name.localeCompare(b.name, 'pt-BR')); }
// ritmo real: segundos por resposta nos últimos 30 dias (cada resposta conta no máximo 60 s, como no Anki)
async function loadPace(){
  try {
    const since = Date.now() - 30 * DAY, l = (await Store.getAll('revlog')).filter(r => r.id > since && r.time > 0);
    A.pace = l.length >= 20 ? l.reduce((s, r) => s + Math.min(r.time, 60000), 0) / l.length / 1000 : 0;
  } catch(e) { A.pace = 0; }
}
function todayBoxHtml(){
  let n = 0, l = 0, r = 0; const firstWith = [];
  for (const p of homeOrder()) { const k = countsFor(pkgCards(p.id), p.id); n += k.n; l += k.l; r += k.r; if (k.n + k.l + k.r) firstWith.push(p.id); }
  const total = n + l + r;
  if (!total) return '<div class="todaybox done"><b>Tudo em dia hoje ✓</b><span>Nada mais vence até amanhã.</span></div>';
  // estimativa: um novo costuma levar umas 2 respostas até sair do vermelho
  const answers = n * 2 + l + r, mins = A.pace ? Math.max(1, Math.round(answers * A.pace / 60)) : 0;
  const tm = !mins ? '' : ' · uns ' + (mins >= 90 ? (Math.round(mins / 6) / 10).toFixed(1).replace('.', ',').replace(',0', '') + ' h' : mins + ' min');
  const part = (v, cls, um, varios) => v ? '<i class="' + cls + '">' + v + ' ' + (v === 1 ? um : varios) + '</i>' : '';
  const fc = forecast(8).slice(1), avg7 = fc.reduce((s, x) => s + x, 0) / 7, hi = fc.indexOf(Math.max(...fc));
  const warn = fc[hi] >= 100 && fc[hi] >= avg7 * 1.4 ? '<p class="tbwarn">Atenção: ' + new Date(dayStart() + (hi + 1) * DAY + 12 * 3600e3).toLocaleDateString('pt-BR', { weekday: 'long' }) + ' vai ter umas ' + fc[hi] + ' revisões. Vale adiantar um pouco ou abrir menos novos.</p>' : '';
  return '<div class="todaybox"><div class="tbtop"><span class="tblbl">Hoje</span><b>' + plural(total, 'card', 'cards') + tm + '</b></div>' +
    '<div class="tbparts">' + [part(n, 'n', 'novo', 'novos'), part(l, 'l', 'vermelho', 'vermelhos'), part(r, 'r', 'verde', 'verdes')].filter(Boolean).join('<span>·</span>') + '</div>' +
    warn + '<button class="primary" id="studyEverything" data-first="' + esc(firstWith[0]) + '">' + (firstWith.length > 1 ? 'Estudar tudo' : 'Estudar') + '</button></div>';
}
RENDER.home = function(){
  drawGame(); drawHeat(); drawBkBanner(); bkStatus();
  if (!A.pkgs.size) { show('empty'); return; }
  show('home');
  const pk = homeOrder();
  if (A.pace == null) { A.pace = 0; loadPace().then(() => { if (A.view === 'home') RENDER.home(); }); }
  let html = todayBoxHtml() + cronoHomeHtml() + '<div class="legend" style="margin-top:14px"><i class="n">novos</i><i class="l">aprendendo</i><i class="r">revisar</i></div><ul class="decks">';
  for (const p of pk) {
    const k = countsFor(pkgCards(p.id), p.id);
    const pend = p.pending ? ', ' + p.pending + ' para levar ao Anki' : '';
    html += '<li><button class="deckrow" data-pkg="' + esc(p.id) + '"><span class="tile-ic" style="--h:' + (hashStr(p.name) % 360) + '">' + esc((p.name.trim()[0] || '?').toUpperCase()) + '</span><span class="nm"><b>' + esc(p.name) + '</b><span>' + p.count + ' cards' + pend + '</span></span><span class="counts">' + countsHtml(k) + '</span></button></li>';
  }
  $('homeList').innerHTML = html + '</ul>';
  setStatus(R.status);
};
RENDER.empty = RENDER.home;
$('homeList').addEventListener('click', e => { const b = e.target.closest('#studyEverything'); if (b) { e.stopPropagation(); startStudy({ pkg: b.dataset.first, all: true }); } }, true);
$('homeList').addEventListener('click', e => { const b = e.target.closest('[data-pkg]'); if (b) go('deck', { pkg: b.dataset.pkg }); });
$('wrongBtnHome').addEventListener('click', () => go('wrong', { pkg: [...A.pkgs.keys()][0], fresh:true }));

// ---------- jogo: XP, níveis e sequência de dias ----------
// Cada resposta vale XP; o total define o nível. Fica guardado no aparelho (kv 'game').
const XP_GRADE = [0, 3, 7, 10, 12];           // errei, difícil, bom, fácil
const XP_NEW = 5, XP_CRAM = 2, XP_CREATE = 5, GOALS = [150, 300, 500, 1000, 2000, 3000];
const dailyGoal = () => (A.game && A.game.goal) || 500;
// Os níveis não têm teto; os títulos são marcos espaçados para durar anos de uso.
const RANKS = [[1,'Calouro'],[15,'Ciclo básico'],[50,'Ciclo clínico'],[120,'Interno'],[250,'Formando'],[400,'Médico'],[500,'R1'],[650,'R2'],[800,'R3'],[1000,'Preceptor'],[1300,'Chefe de serviço'],[1700,'Professor titular']];
// XP total em que o nível L começa. O 1º nível pede 150 XP e cada um pede 3 a mais que o anterior.
// Calibrado para ~650 XP por dia (60 respostas): nível 500 em cerca de 1,9 ano, nível 1000 em cerca de 7 anos.
const lvlStart = L => 150 * (L - 1) + 1.5 * (L - 1) * (L - 2);
function levelOf(xp){ let L = Math.max(1, 1 + Math.floor((-148.5 + Math.sqrt(148.5 * 148.5 + 6 * xp)) / 3)); while (lvlStart(L + 1) <= xp) L++; while (L > 1 && lvlStart(L) > xp) L--; return L; }
const rankOf = L => { let r = RANKS[0][1]; for (const [n, name] of RANKS) if (L >= n) r = name; return r; };
const nextRank = L => RANKS.find(([n]) => n > L) || null;
function gameInfo(){
  const g = A.game, now = Date.now();
  const level = levelOf(g.xp), base = lvlStart(level), need = lvlStart(level + 1) - base, into = g.xp - base;
  const today = g.days[C.dayKeyOf(now)] || 0;
  let streak = 0;
  for (let i = today > 0 ? 0 : 1; i < 3650; i++) { if ((g.days[C.dayKeyOf(now - i * DAY)] || 0) > 0) streak++; else break; }
  return { xp: g.xp, level, rank: rankOf(level), next: nextRank(level), into, need, pct: Math.floor(into / need * 100), today, streak, goal: dailyGoal(), goalPct: Math.min(100, Math.round(today / dailyGoal() * 100)) };
}
const FLAME = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2c1 3.2 4.8 5 4.8 9.6 0 1-.3 1.9-.7 2.6.9-.4 1.6-1.3 1.9-2.4 1 1.300 1.500 2.800 1.500 4.200A7.500 7.500 0 0 1 4.500 16c0-3 1.700-5 3.200-6.800.2 1.500.9 2.600 1.900 3.200C9.200 8.600 10.300 5 12 2z"/></svg>';
function drawGame(){
  if (!A.game) return;
  const i = gameInfo();
  const hero = '<div class="hero" role="group" aria-label="Seu progresso no jogo">' +
    '<div class="ring' + (i.level > 999 ? ' big4' : i.level > 99 ? ' big' : '') + '" style="--p:' + i.pct + '"><b>' + i.level + '</b><small>nível</small></div>' +
    '<div class="hinfo"><div class="rank">Nível ' + i.level.toLocaleString('pt-BR') + '</div><div class="title">' + esc(i.rank) + (i.next ? ' · ' + esc(i.next[1]) + ' no nível ' + i.next[0] : '') + '</div>' +
      '<div class="xpbar" role="progressbar" aria-label="XP até o próximo nível" aria-valuemin="0" aria-valuemax="' + i.need + '" aria-valuenow="' + i.into + '"><i style="width:' + i.pct + '%"></i></div>' +
      '<div class="xpnum">' + Math.floor(i.into).toLocaleString('pt-BR') + ' / ' + i.need.toLocaleString('pt-BR') + ' XP · total ' + i.xp.toLocaleString('pt-BR') + '</div></div>' +
    '<div class="chips"><span class="chip' + (i.streak ? ' fire' : '') + '">' + FLAME + (i.streak ? i.streak + (i.streak === 1 ? ' dia seguido' : ' dias seguidos') : 'Comece sua sequência hoje') + '</span>' +
      '<span class="chip goal' + (i.goalPct >= 100 ? ' hit' : '') + '"><span class="gbar"><i style="width:' + i.goalPct + '%"></i></span>' + (i.goalPct >= 100 ? 'Meta do dia batida · ' + i.today.toLocaleString('pt-BR') + ' XP' : 'Hoje ' + i.today.toLocaleString('pt-BR') + ' / ' + i.goal.toLocaleString('pt-BR') + ' XP') + '</span></div></div>';
  for (const el of document.querySelectorAll('.gamehero')) el.innerHTML = hero;
  drawChallenges();
  const strip = $('xpStrip');
  if (strip) strip.innerHTML = '<span class="lv">Nv ' + i.level + '</span><span class="xpbar"><i style="width:' + i.pct + '%"></i></span><span class="tx">' + i.today + ' XP hoje</span>';
}
let gameTimer = null;
function addXp(n){
  if (!n || !A.game) return;
  const g = A.game, before = levelOf(g.xp), key = C.dayKeyOf(Date.now());
  const hadGoal = (g.days[key] || 0) >= dailyGoal();
  g.xp = Math.max(0, g.xp + n);
  g.days[key] = Math.max(0, (g.days[key] || 0) + n);
  if (typeof S !== 'undefined' && S) S.xpGain = Math.max(0, (S.xpGain || 0) + n);
  clearTimeout(gameTimer); gameTimer = setTimeout(() => Store.kvSet('game', g).catch(()=>{}), 250);
  drawGame();
  if (n > 0) {
    checkChallenges();
    xpPop('+' + n + ' XP');
    const after = levelOf(g.xp);
    if (after > before) levelUp(after);
    else if (!hadGoal && g.days[key] >= dailyGoal()) toast('Meta do dia batida: ' + dailyGoal().toLocaleString('pt-BR') + ' XP.');
  }
}
function xpPop(text){
  const host = $('xpStrip'); if (!host || !host.offsetParent) return;
  const el = document.createElement('span'); el.className = 'xppop'; el.textContent = text; el.setAttribute('aria-hidden', 'true');
  host.appendChild(el); setTimeout(() => el.remove(), 900);
}
function levelUp(level){
  const old = document.getElementById('lvlUp'); if (old) old.remove();
  const box = document.createElement('div'); box.id = 'lvlUp'; box.setAttribute('role', 'status');
  const colors = ['#FFC53D', '#FF6B6B', '#5EEAD4', '#A78BFA', '#60A5FA', '#F9A8D4'];
  let conf = '';
  for (let k = 0; k < 28; k++) conf += '<i style="left:' + (4 + (k * 37) % 92) + '%;background:' + colors[k % colors.length] + ';animation-delay:' + ((k * 53) % 400) + 'ms;--r:' + ((k * 71) % 360) + 'deg"></i>';
  box.innerHTML = '<div class="conf" aria-hidden="true">' + conf + '</div><div class="lvcard"><small>' + (RANKS.some(([n]) => n === level) ? 'Novo título' : 'Subiu de nível') + '</small><b>' + level + '</b><span>' + esc(rankOf(level)) + '</span></div>';
  document.body.appendChild(box);
  const close = () => box.remove();
  box.addEventListener('click', close); setTimeout(close, 2600);
}

$('goalSel').addEventListener('change', e => { A.game.goal = Number(e.target.value) || 500; Store.kvSet('game', A.game).catch(()=>{}); drawGame(); });

// ---------- múltipla escolha ----------
// Tipo de nota próprio; o destaque do gabarito é feito só com CSS, então funciona igual no Anki.
const MCQ_ID = 'fm';
const MCQ_CSS = '.card {\n  font-family: -apple-system, "Helvetica Neue", Arial, sans-serif;\n  font-size: 19px;\n  line-height: 1.45;\n  text-align: left;\n  color: #1c1c1e;\n  background-color: #ffffff;\n}\n.card.nightMode, .card.night_mode { color: #f2f2f7; background-color: #1c1c1e; }\n' +
  '.mcq-q { margin: 0 0 14px; }\n.opt { display: flex; gap: 10px; align-items: flex-start; padding: 11px 12px; margin: 8px 0; border-radius: 12px; border: 1.5px solid rgba(128,128,128,.4); cursor: pointer; }\n' +
  '.opt b { flex: none; width: 26px; height: 26px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; background: rgba(128,128,128,.22); font-size: 15px; }\n' +
  '.mcq-back .opt { cursor: default; }\n.mcq-back .opt.picked { border-color: #e03131; background: rgba(224,49,49,.16); }\n.mcq-back .opt.picked b { background: #e03131; color: #fff; }\n' +
  ['A','B','C','D','E'].map(k => '.mcq-back .mcq[data-ans="' + k + '"] .opt[data-k="' + k + '"]').join(',\n') + ' { border-color: #2f9e44; background: rgba(47,158,68,.18); }\n' +
  ['A','B','C','D','E'].map(k => '.mcq-back .mcq[data-ans="' + k + '"] .opt[data-k="' + k + '"] b').join(',\n') + ' { background: #2f9e44; color: #fff; }\n' +
  '.mcq-ans { font-weight: 700; margin: 14px 0 8px; }\n.mcq-exp { padding: 12px; border-radius: 12px; background: rgba(128,128,128,.16); }\n';
const mcqNotetype = () => ({
  name: 'Múltipla Escolha (Fichário)', kind: 0, css: MCQ_CSS, mcq: true,
  flds: ['Pergunta', 'A', 'B', 'C', 'D', 'E', 'Correta', 'Comentário'],
  tmpls: [{ name: 'Questão',
    q: '<div class="mcq" data-ans="{{text:Correta}}">\n<div class="mcq-q">{{Pergunta}}</div>\n' + ['A','B','C','D','E'].map(k => '{{#' + k + '}}<div class="opt" data-k="' + k + '"><b>' + k + '</b><span>{{' + k + '}}</span></div>{{/' + k + '}}').join('\n') + '\n</div>',
    a: '<div class="mcq-back">{{FrontSide}}</div>\n\n<hr id=answer>\n\n<div class="mcq-ans">Gabarito: {{text:Correta}}</div>\n{{#Comentário}}<div class="mcq-exp">{{Comentário}}</div>{{/Comentário}}' }]
});
async function ensureMcqNt(pkg){
  const p = A.pkgs.get(pkg);
  if (!p.notetypes[MCQ_ID]) { p.notetypes[MCQ_ID] = mcqNotetype(); await Store.putMany('pkgs', [p]); }
  return p.notetypes[MCQ_ID];
}
const textToHtml = s => esc(String(s || '').trim()).replace(/\n/g, '<br>');
const MQ = { pkg: null };
RENDER.mcq = function(params){
  const p = A.pkgs.get(params.pkg);
  if (!p) { go('home', {}, { reset:true }); return; }
  show('mcq', 'Múltipla escolha', true);
  if (params.back && MQ.pkg === p.id) return;
  MQ.pkg = p.id;
  const cur = mostUsedDeck(p.id);
  $('mqDeck').innerHTML = deckOptions(p.id).map(o => '<option value="' + esc(o.id) + '"' + (o.id === cur ? ' selected' : '') + '>' + esc(o.path) + '</option>').join('');
  $('mqDeck')._wired = false; wireDeckSelect($('mqDeck'), p.id);
  mcqClear(true);
};
function mcqClear(all){
  for (const id of ['mqStem','mqA','mqB','mqC','mqD','mqE','mqExp']) $(id).value = '';
  if (all) { $('mqPaste').value = ''; $('mqTags').value = ''; }
  for (const r of document.querySelectorAll('input[name=mqAns]')) r.checked = false;
}
$('mqSplit').addEventListener('click', () => {
  const r = C.parseMcq($('mqPaste').value);
  const n = Object.keys(r.opts).length;
  if (!r.stem && !n) { toast('Cole a questão no campo acima primeiro.'); return; }
  $('mqStem').value = r.stem;
  for (const k of ['A','B','C','D','E']) $('mq' + k).value = r.opts[k] || '';
  $('mqExp').value = r.exp || '';
  for (const el of document.querySelectorAll('input[name=mqAns]')) el.checked = el.value === r.ans;
  toast(n < 2 ? 'Não achei as alternativas. Confira se elas começam com A), B), C)…' : n + ' alternativas separadas' + (r.ans ? ', gabarito ' + r.ans + '.' : '. Marque o gabarito.'));
  $('mqStem').scrollIntoView({ block: 'center', behavior: 'smooth' });
});
$('mqSave').addEventListener('click', async () => {
  const pkg = MQ.pkg; if (!pkg) return;
  const stem = $('mqStem').value.trim();
  const opts = ['A','B','C','D','E'].map(k => $('mq' + k).value.trim());
  const picked = document.querySelector('input[name=mqAns]:checked');
  if (!stem) { toast('Escreva o enunciado.'); return; }
  if (opts.filter(Boolean).length < 2) { toast('Preencha pelo menos duas alternativas.'); return; }
  if (!picked) { toast('Marque qual alternativa é a correta.'); return; }
  if (!opts['ABCDE'.indexOf(picked.value)]) { toast('A alternativa marcada como correta está vazia.'); return; }
  const did = $('mqDeck').value;
  if (!did || did === '__new') { toast('Escolha o baralho.'); return; }
  try {
    await ensureMcqNt(pkg);
    const flds = [textToHtml(stem)].concat(opts.map(textToHtml), [picked.value, textToHtml($('mqExp').value)]);
    await saveNewNote(pkg, { mid: MCQ_ID, flds, tags: $('mqTags').value.trim().split(/\s+/).filter(Boolean).join(' '), did });
    mcqClear(false); $('mqPaste').value = '';
    toast('Questão salva. Pode colar a próxima.');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch(e) { toast((e && e.message) || 'Não consegui salvar a questão.'); }
});
$('mcqBtn').addEventListener('click', () => go('mcq', { pkg: curDeck() }));

// ---------- heatmap ----------
const HEAT_STEPS = [1, 20, 60, 120];   // respostas no dia: até 19, 20–59, 60–119, 120+
function drawHeat(){
  const el = $('heat'); if (!el) return;
  const hist = histFor([...A.pkgs.keys()]);
  const now = Date.now();
  const today = new Date(now - ROLLOVER_H * 3600e3); today.setHours(12, 0, 0, 0);
  const WEEKS = 53, cell = 13, gap = 3, left = 18, top = 16;
  const start = new Date(today); start.setDate(start.getDate() - today.getDay() - (WEEKS - 1) * 7);
  const months = ['jan','fev','mar','abr','mai','jun','jul','ago','set','out','nov','dez'];
  let rects = '', labels = '', total = 0, active = 0, best = 0, lastMonth = -1;
  for (let w = 0; w < WEEKS; w++) {
    for (let d = 0; d < 7; d++) {
      const day = new Date(start); day.setDate(start.getDate() + w * 7 + d);
      if (day > today) continue;
      const key = day.getFullYear() + '-' + (day.getMonth() + 1) + '-' + day.getDate();
      const n = (hist[key] || [0])[0] || 0;
      if (n) { total += n; active++; best = Math.max(best, n); }
      const lvl = n >= HEAT_STEPS[3] ? 4 : n >= HEAT_STEPS[2] ? 3 : n >= HEAT_STEPS[1] ? 2 : n >= HEAT_STEPS[0] ? 1 : 0;
      rects += '<rect class="h' + lvl + '" x="' + (left + w * (cell + gap)) + '" y="' + (top + d * (cell + gap)) + '" width="' + cell + '" height="' + cell + '" rx="3" data-d="' + day.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short', year: 'numeric' }) + '" data-n="' + n + '"/>';
      if (d === 0 && day.getMonth() !== lastMonth && day.getDate() <= 7) { lastMonth = day.getMonth(); labels += '<text x="' + (left + w * (cell + gap)) + '" y="10">' + months[lastMonth] + '</text>'; }
    }
  }
  const W = left + WEEKS * (cell + gap), H = top + 7 * (cell + gap);
  const wd = ['S','T','Q'].map((t, i) => '<text x="0" y="' + (top + (1 + i * 2) * (cell + gap) + 10) + '">' + t + '</text>').join('');
  const sum = total ? total.toLocaleString('pt-BR') + (total === 1 ? ' resposta' : ' respostas') + ' em ' + active + (active === 1 ? ' dia' : ' dias') + ' no último ano · média de ' + Math.round(total / active) + ' por dia estudado · recorde ' + best : 'Suas revisões de cada dia vão aparecer aqui.';
  el.innerHTML = '<div class="paper heat"><div class="head"><span>Revisões por dia</span><span class="heatleg"><i class="h0"></i><i class="h1"></i><i class="h2"></i><i class="h3"></i><i class="h4"></i></span></div>' +
    '<div class="heatscroll" tabindex="0" role="img" aria-label="Mapa de calor das revisões do último ano. ' + esc(sum) + '"><svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '">' + labels + wd + rects + '</svg></div>' +
    '<p class="heatsum" id="heatSum" aria-live="polite">' + esc(sum) + '</p></div>';
  const sc = el.querySelector('.heatscroll'); sc.scrollLeft = sc.scrollWidth;
  sc.addEventListener('click', e => {
    const r = e.target.closest('rect'); if (!r) return;
    for (const x of sc.querySelectorAll('rect.sel')) x.classList.remove('sel');
    r.classList.add('sel');
    const n = Number(r.dataset.n);
    $('heatSum').textContent = r.dataset.d + ': ' + (n ? n + (n === 1 ? ' resposta' : ' respostas') : 'nenhuma resposta');
  });
}

// ---------- foco: pomodoro e tarefas ----------
const FOCUS_XP = 25;
const F = { work: 25, brk: 5, long: 15, every: 4, mode: 'work', endAt: 0, left: 0, cycle: 0, day: '', doneToday: 0, tasks: [], cur: null };
let focusAudio = null, wakeLock = null;
const saveFocus = () => Store.kvSet('focus', F).catch(()=>{});
const focusDur = m => Math.max(1, Number(m === 'work' ? F.work : m === 'long' ? F.long : F.brk) || 1) * 60000;
const focusLeft = () => F.endAt ? Math.max(0, F.endAt - Date.now()) : (F.left || focusDur(F.mode));
const fmtClock = ms => { const s = Math.ceil(ms / 1000); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); };
const focusLabel = m => m === 'work' ? 'Foco' : m === 'long' ? 'Pausa longa' : 'Pausa';
function focusBeep(){
  try {
    const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return;
    focusAudio = focusAudio || new AC();
    if (focusAudio.state === 'suspended') focusAudio.resume();
    [0, 0.28, 0.56].forEach((t, i) => {
      const o = focusAudio.createOscillator(), g = focusAudio.createGain();
      o.type = 'sine'; o.frequency.value = [660, 880, 1100][i];
      g.gain.setValueAtTime(0.0001, focusAudio.currentTime + t);
      g.gain.exponentialRampToValueAtTime(0.25, focusAudio.currentTime + t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, focusAudio.currentTime + t + 0.24);
      o.connect(g); g.connect(focusAudio.destination); o.start(focusAudio.currentTime + t); o.stop(focusAudio.currentTime + t + 0.26);
    });
  } catch(e) {}
}
async function focusWake(on){
  try {
    if (on && navigator.wakeLock && !wakeLock && document.visibilityState === 'visible') { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); }
    else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch(e) { wakeLock = null; }
}
function focusFinish(completed){
  const was = F.mode;
  F.endAt = 0; F.left = 0;
  if (was === 'work') {
    if (completed) {
      const today = dayKey(); if (F.day !== today) { F.day = today; F.doneToday = 0; }
      F.cycle++; F.doneToday++;
      const t = F.tasks.find(x => x.id === F.cur); if (t) t.pomos = (t.pomos || 0) + 1;
      addXp(FOCUS_XP);
    }
    F.mode = completed && F.cycle % Math.max(1, F.every) === 0 ? 'long' : 'brk';
  } else F.mode = 'work';
  saveFocus(); focusWake(false);
  if (completed) checkChallenges();
  if (completed) {
    focusBeep(); try { navigator.vibrate && navigator.vibrate([200, 100, 200]); } catch(e) {}
    toast(was === 'work' ? 'Ciclo de foco concluído: +' + FOCUS_XP + ' XP. Hora da ' + focusLabel(F.mode).toLowerCase() + '.' : 'Pausa encerrada. Bora para o próximo ciclo.');
  }
  drawFocus();
}
function focusTick(){
  if (F.endAt && Date.now() >= F.endAt) { focusFinish(true); return; }
  const pill = $('focusPill');
  pill.hidden = !F.endAt || A.view === 'focus';
  if (F.endAt) pill.textContent = fmtClock(focusLeft());
  if (A.view === 'focus') drawFocusClock();
}
function drawFocusClock(){
  const left = focusLeft(), total = focusDur(F.mode), R0 = 104, CIRC = 2 * Math.PI * R0;
  $('fcTime').textContent = fmtClock(left);
  $('fcMode').textContent = focusLabel(F.mode);
  $('fcArc').style.strokeDasharray = CIRC;
  $('fcArc').style.strokeDashoffset = CIRC * (1 - Math.min(1, left / total));
  $('fcRing').classList.toggle('rest', F.mode !== 'work');
  $('fcStart').textContent = F.endAt ? 'Pausar' : (F.left ? 'Continuar' : 'Começar');
}
function drawFocus(){
  if (A.view !== 'focus') { focusTick(); return; }
  if (F.day !== dayKey()) { F.day = dayKey(); F.doneToday = 0; }
  drawFocusClock();
  const t = F.tasks.find(x => x.id === F.cur && !x.done);
  $('fcInfo').textContent = (F.doneToday ? F.doneToday + (F.doneToday === 1 ? ' ciclo hoje' : ' ciclos hoje') : 'Nenhum ciclo hoje ainda') + (t ? ' · em: ' + t.text : '');
  for (const [id, k] of [['fcWork','work'],['fcBrk','brk'],['fcLong','long']]) if (document.activeElement !== $(id)) $(id).value = F[k];
  const open = F.tasks.filter(x => !x.done), done = F.tasks.filter(x => x.done);
  const row = x => '<li class="task' + (x.done ? ' done' : '') + (x.id === F.cur && !x.done ? ' cur' : '') + '" data-id="' + x.id + '">' +
    '<button class="tk" data-act="check" role="checkbox" aria-checked="' + (x.done ? 'true' : 'false') + '" aria-label="' + (x.done ? 'Reabrir' : 'Concluir') + ': ' + esc(x.text) + '"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12l5 5l10 -10"/></svg></button>' +
    '<button class="tt" data-act="pick"' + (x.done ? ' disabled' : '') + '><span>' + esc(x.text) + '</span>' + (x.pomos ? '<small>' + x.pomos + (x.pomos === 1 ? ' ciclo' : ' ciclos') + '</small>' : '') + '</button>' +
    '<button class="tx" data-act="del" aria-label="Apagar tarefa: ' + esc(x.text) + '">×</button></li>';
  $('taskList').innerHTML = open.concat(done).map(row).join('') || '<li class="taskempty">Nenhuma tarefa. Escreva acima o que vai estudar agora.</li>';
  $('taskClear').hidden = !done.length;
}
RENDER.focus = function(){ show('focus', 'Foco', true); drawFocus(); $('focusPill').hidden = true; if (document.activeElement !== $('fcNotes')) $('fcNotes').value = F.notes || ''; };
let notesTimer = null;
$('fcNotes').addEventListener('input', e => { F.notes = e.target.value.slice(0, 20000); clearTimeout(notesTimer); notesTimer = setTimeout(saveFocus, 500); });
$('fcStart').addEventListener('click', () => {
  if (F.endAt) { F.left = Math.max(1000, F.endAt - Date.now()); F.endAt = 0; focusWake(false); }
  else { F.endAt = Date.now() + (F.left || focusDur(F.mode)); F.left = 0; focusBeepPrime(); focusWake(true); }
  saveFocus(); drawFocus();
});
function focusBeepPrime(){ try { const AC = window.AudioContext || window.webkitAudioContext; if (AC) { focusAudio = focusAudio || new AC(); if (focusAudio.state === 'suspended') focusAudio.resume(); } } catch(e) {} }
$('fcReset').addEventListener('click', () => { F.endAt = 0; F.left = 0; focusWake(false); saveFocus(); drawFocus(); });
$('fcSkip').addEventListener('click', () => focusFinish(false));
for (const [id, k] of [['fcWork','work'],['fcBrk','brk'],['fcLong','long']]) $(id).addEventListener('change', e => {
  F[k] = Math.min(180, Math.max(1, Math.round(Number(e.target.value)) || 1)); e.target.value = F[k];
  if (!F.endAt) F.left = 0;
  saveFocus(); drawFocus();
});
$('taskForm').addEventListener('submit', e => {
  e.preventDefault();
  const text = $('taskIn').value.trim(); if (!text) return;
  const t = { id: 't' + Date.now().toString(36), text: text.slice(0, 200), done: false, pomos: 0 };
  F.tasks.push(t); if (!F.tasks.some(x => x.id === F.cur && !x.done)) F.cur = t.id;
  $('taskIn').value = ''; saveFocus(); drawFocus();
});
$('taskList').addEventListener('click', e => {
  const b = e.target.closest('[data-act]'); if (!b) return;
  const id = b.closest('li').dataset.id, t = F.tasks.find(x => x.id === id); if (!t) return;
  if (b.dataset.act === 'check') { t.done = !t.done; const cs = chState(); cs.tasks = Math.max(0, (cs.tasks || 0) + (t.done ? 1 : -1)); if (t.done) checkChallenges(); if (t.done && F.cur === id) { const n = F.tasks.find(x => !x.done); F.cur = n ? n.id : null; } }
  else if (b.dataset.act === 'pick') F.cur = id;
  else if (b.dataset.act === 'del') {
    confirmDelete({ title: 'Apagar a tarefa?', message: '“' + t.text + '”' + (t.pomos ? ', com ' + plural(t.pomos, 'ciclo', 'ciclos') + ' registrados' : '') + '.', confirm: 'Apagar tarefa' }).then(ok => {
      if (!ok) return; F.tasks = F.tasks.filter(x => x.id !== id); if (F.cur === id) F.cur = null; saveFocus(); drawFocus();
    });
    return;
  }
  saveFocus(); drawFocus();
});
$('taskClear').addEventListener('click', async () => {
  const n = F.tasks.filter(x => x.done).length;
  if (!(await confirmDelete({ title: 'Apagar as tarefas concluídas?', message: 'Saem da lista ' + plural(n, 'tarefa concluída', 'tarefas concluídas') + '.', confirm: 'Apagar ' + n })) ) return;
  F.tasks = F.tasks.filter(x => !x.done); saveFocus(); drawFocus();
});
$('focusBtnHome').addEventListener('click', () => go('focus'));
$('focusPill').addEventListener('click', () => { if (A.view !== 'focus') go('focus'); });
setInterval(focusTick, 1000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { focusTick(); if (F.endAt && A.view === 'focus') focusWake(true); } });

// ---------- cópia de segurança ----------
// Um único arquivo .zip com tudo o que o app guarda neste aparelho: decks, cards, imagens,
// progresso, histórico, caderno de erros, XP, tarefas e ajustes.
const BK = { blob: null, name: '', pending: null, at: 0 };
const BK_DAYS = 7;
function bkEncode(v, files, pre){
  if (v instanceof Blob) { const f = (pre || '') + 'b/' + files.length; files.push([f, v]); return { __blob: f, type: v.type }; }
  if (Array.isArray(v)) return v.map(x => bkEncode(x, files, pre));
  if (v && typeof v === 'object') { const o = {}; for (const k in v) o[k] = bkEncode(v[k], files, pre); return o; }
  return v;
}
async function bkDecode(v, zip){
  if (Array.isArray(v)) { const out = []; for (const x of v) out.push(await bkDecode(x, zip)); return out; }
  if (v && typeof v === 'object') {
    if (typeof v.__blob === 'string') { const f = zip.file(v.__blob); return f ? new Blob([await f.async('uint8array')], { type: v.type || '' }) : null; }
    const o = {}; for (const k in v) o[k] = await bkDecode(v[k], zip); return o;
  }
  return v;
}
function bkStatus(){
  const el = $('bkStatus'); if (!el) return;
  el.textContent = BK.at ? 'Último backup feito neste aparelho: ' + new Date(BK.at).toLocaleDateString('pt-BR') + ' às ' + new Date(BK.at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) + '.' : 'Nenhum backup feito neste aparelho ainda.';
  $('bkBtn').textContent = BK.blob ? 'Salvar ' + BK.name : 'Fazer backup agora';
  $('bkHomeLabel').textContent = BK.blob ? 'Salvar ' + BK.name : 'Fazer backup agora';
  $('bkHomeSub').textContent = BK.blob ? 'Arquivo pronto. Toque de novo para salvar.' : BK.at ? 'Último: ' + new Date(BK.at).toLocaleDateString('pt-BR') + (Date.now() - BK.at >= BK_DAYS * DAY ? ' · há ' + Math.floor((Date.now() - BK.at) / DAY) + ' dias, vale fazer outro' : '') : 'Nenhum backup feito ainda';
  $('bkNote').textContent = BK.blob ? 'Arquivo pronto. Toque de novo para salvar; no iPhone, escolha “Salvar em Arquivos” e uma pasta do iCloud Drive.' : '';
}
function drawBkBanner(){
  const el = $('bkBanner'); if (!el) return;
  const days = BK.at ? Math.floor((Date.now() - BK.at) / DAY) : -1;
  const show = A.pkgs.size > 0 && A.cards.size > 0 && (days < 0 ? (A.game && A.game.xp > 0) : days >= BK_DAYS);
  el.hidden = true; return;   // o aviso do topo foi desligado a pedido; o lembrete fica na linha 'Fazer backup agora'
  if (show) el.querySelector('span').textContent = days < 0 ? 'Seus cards só existem neste aparelho. Faça o primeiro backup.' : 'Último backup há ' + days + ' dias. Vale fazer outro.';
}
// O backup é um .apkg de verdade: abre no Anki com todos os decks e o progresso, e leva junto, na
// pasta fichario/, tudo o que só o Fichário usa (XP, tarefas, caderno de erros, ajustes), para a
// restauração devolver o aparelho exatamente como estava.
async function makeBackup(){
  if (BK.blob) {
    try {
      await saveFile(BK.name, BK.blob, 'application/octet-stream');
      BK.at = Date.now(); BK.blob = null; await Store.kvSet('backup', { at: BK.at });
      bkStatus(); drawBkBanner(); toast('Backup salvo. Guarde o arquivo fora do aparelho (iCloud Drive, por exemplo).');
    } catch(e) { if (!(e && e.code === 'declined')) toast('Não consegui salvar o arquivo.'); }
    return;
  }
  try {
    progress('Reunindo seus dados', 'Backup');
    await Promise.all([loadScript(CDN.jszip), loadScript(CDN.sql)]);
    if (!sqlPromise) sqlPromise = window.initSqlJs();
    const SQL = await sqlPromise;
    clearTimeout(gameTimer); await Store.kvSet('game', A.game); await Store.kvSet('focus', F);
    const [pkgs, notes, cards, media, states, kv, revlog, errors] = await Promise.all([Store.getAll('pkgs'), Store.getAll('notes'), Store.getAll('cards'), Store.getAll('media'), Store.allStates(), Store.allKv(), Store.getAll('revlog'), Store.getAll('errors')]);
    if (!cards.length) throw new Error('Ainda não há cards para guardar.');
    // parte do Anki: todos os decks num pacote só
    const notetypes = {}, decks = {};
    for (const p of pkgs) Object.assign(notetypes, p.notetypes);
    for (const c of cards) if (!decks[c.did]) { const path = deckPathStr(c.pkg, c.did), p = A.pkgs.get(c.pkg); decks[c.did] = path ? path.split('::') : [p ? p.name : 'Fichário']; }
    const ankiMedia = [], firstOf = new Map(), mfile = [];
    media.forEach((m, i) => {
      if (!m.blob) return;
      const name = m.key.slice(m.pkg.length + 1);
      if (!firstOf.has(name)) { firstOf.set(name, ankiMedia.length); mfile[i] = String(ankiMedia.length); ankiMedia.push({ name, blob: m.blob }); }
      else mfile[i] = 'fichario/m/' + i;   // mesmo nome em outro deck: vai à parte, para não sobrescrever no Anki
    });
    progress('Lendo imagens e áudios', 'Backup');
    const mediaBytes = [];
    for (const x of ankiMedia) mediaBytes.push({ name: x.name, bytes: new Uint8Array(await x.blob.arrayBuffer()) });
    const extra = async zip => {
      const files = [], pre = 'fichario/';
      const put = (name, v) => zip.file(pre + 'data/' + name + '.json', JSON.stringify(v));
      put('pkgs', bkEncode(pkgs, files, pre)); put('notes', notes.map(n => { const o = Object.assign({}, n); delete o._norm; return o; })); put('cards', cards);
      put('states', [...states.entries()]); put('kv', bkEncode(kv, files, pre)); put('revlog', revlog); put('errors', bkEncode(errors, files, pre));
      const mlist = [];
      media.forEach((m, i) => { if (!m.blob) return; mlist.push({ key: m.key, pkg: m.pkg, local: !!m.local, type: m.blob.type, file: mfile[i] }); if (mfile[i].startsWith(pre)) zip.file(mfile[i], m.blob, { compression: 'STORE' }); });
      put('media', mlist);
      for (const [f, b] of files) zip.file(f, b, { compression: 'STORE' });
      const info = gameInfo();
      zip.file(pre + 'manifest.json', JSON.stringify({ app: 'fichario', v: 2, at: Date.now(), decks: pkgs.map(p => p.name), cards: cards.length, notes: notes.length, media: mlist.length, level: info.level, xp: info.xp }));
    };
    const out = await C.buildApkg({ name: 'Fichário', notetypes, decks, notes, cards, states, revlog, media: mediaBytes, withProgress: true, extra },
      { JSZip: window.JSZip, SQL }, msg => progress(msg, 'Backup'));
    BK.blob = new Blob([out.bytes], { type: 'application/octet-stream' });
    const d = new Date();
    BK.name = 'Fichario-backup-' + d.getFullYear() + String(d.getMonth()+1).padStart(2,'0') + String(d.getDate()).padStart(2,'0') + '.apkg';
    progressHide(); bkStatus();
  } catch(e) { progressError('Não consegui montar o backup. ' + ((e && e.message) || '')); }
}
async function readBackup(file){
  try {
    progress('Lendo o backup', 'Restaurar');
    await loadScript(CDN.jszip);
    const zip = await window.JSZip.loadAsync(await file.arrayBuffer());
    // backup novo (.apkg, dados em fichario/) ou antigo (.zip, dados na raiz)
    const pre = zip.file('fichario/manifest.json') ? 'fichario/' : '';
    const mf = zip.file(pre + 'manifest.json');
    const man = mf ? JSON.parse(await mf.async('string')) : null;
    if (!man || man.app !== 'fichario') throw new Error('Este arquivo não é um backup do Fichário. Para trazer um deck do Anki, use Importar deck.');
    BK.pending = { zip, man, pre };
    progressHide();
    if (A.view !== 'settings') go('settings');
    $('bkRestoreBox').hidden = false;
    $('bkRestoreText').textContent = 'Backup de ' + new Date(man.at).toLocaleDateString('pt-BR') + ': ' + man.cards.toLocaleString('pt-BR') + ' cards em ' + man.decks.length + (man.decks.length === 1 ? ' deck' : ' decks') + (man.decks.length ? ' (' + man.decks.slice(0, 4).join(', ') + ')' : '') + ', nível ' + man.level + '. Restaurar apaga tudo o que está neste aparelho agora (' + A.cards.size.toLocaleString('pt-BR') + ' cards) e coloca o backup no lugar.';
    $('bkRestoreBox').scrollIntoView({ block: 'center' });
  } catch(e) { progressError((e && e.message) || 'Não consegui ler este arquivo.'); }
}
async function applyBackup(){
  const b = BK.pending; if (!b) return;
  try {
    progress('Restaurando', 'Restaurar');
    const zip = b.zip, get = async n => { const f = zip.file((b.pre || '') + 'data/' + n + '.json'); return f ? JSON.parse(await f.async('string')) : []; };
    // read everything first, so a damaged file fails before anything is erased
    const pkgs = await bkDecode(await get('pkgs'), zip), notes = await get('notes'), cards = await get('cards'), states = await get('states');
    const kv = await bkDecode(await get('kv'), zip), revlog = await get('revlog'), errors = await bkDecode(await get('errors'), zip);
    const media = [];
    for (const m of await get('media')) { const f = zip.file(m.file); if (!f) continue; const rec = { key: m.key, pkg: m.pkg, blob: new Blob([await f.async('uint8array')], { type: m.type || '' }) }; if (m.local) rec.local = true; media.push(rec); }
    if (!Array.isArray(pkgs) || !Array.isArray(cards)) throw new Error('O backup está incompleto.');
    clearTimeout(gameTimer);
    await Store.clearAll();
    await Store.putMany('pkgs', pkgs); await Store.putMany('notes', notes); await Store.putMany('cards', cards);
    await Store.putMany('media', media); await Store.putStates(states); await Store.putMany('revlog', revlog); await Store.putMany('errors', errors);
    for (const k in kv) await Store.kvSet(k, kv[k]);
    location.reload();
  } catch(e) { progressError('Não consegui restaurar. Nada foi apagado se o erro apareceu antes de “Restaurando”. ' + ((e && e.message) || '')); }
}
$('bkBtn').addEventListener('click', makeBackup);
$('bkFile').addEventListener('change', () => { const f = $('bkFile').files[0]; if (f) readBackup(f); });
$('bkRestoreGo').addEventListener('click', applyBackup);
$('bkRestoreCancel').addEventListener('click', () => { BK.pending = null; $('bkRestoreBox').hidden = true; });
$('bkBtnHome').addEventListener('click', makeBackup);


// ---------- cronograma (MEDCURSO / MEDPlanner) ----------
// Cada tema tem: aula, apostila, questões pré e pós, e 5 revisões (1 semana, 1 mês, 2, 4 e 6 meses),
// cada uma com um número de questões que vai diminuindo. As semanas contam a partir da data de início.
// Tudo fica guardado neste aparelho (e vai junto no backup).
const CR_OFF = [7, 30, 60, 120, 180];
const CR_REV = ['1 semana', '1 mês', '2 meses', '4 meses', '6 meses'];
const CR_STEPS = [['aula', 'Aula'], ['apost', 'Apostila'], ['pre', 'Questões pré-aula'], ['pos', 'Dever de questões']];
const CR_AREAS = { 'CLÍNICA': '#FF9500', 'CIRURGIA': '#34C759', 'GO': '#007AFF', 'PEDIATRIA': '#FF2D92', 'PREVENTIVA': '#AF52DE' };
const CR_DEFQ = [15, 10, 10, 5, 5];
const CR_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7a2 2 0 0 1 2 -2h12a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2v-12"/> <path d="M16 3v4"/> <path d="M8 3v4"/> <path d="M4 11h16"/> <path d="M7 14h.013"/> <path d="M10.01 14h.005"/> <path d="M13.01 14h.005"/> <path d="M16.015 14h.005"/> <path d="M13.015 17h.005"/> <path d="M7.01 17h.005"/> <path d="M10.01 17h.005"/></svg>';
let CR = null;
const CRV = { tab: 'hoje', open: new Set() };
const saveCrono = () => Store.kvSet('crono', CR).catch(() => {});
const crDay = iso => { const [y, m, d] = iso.split('-').map(Number); return Date.UTC(y, m - 1, d); };
const crIso = t => new Date(t).toISOString().slice(0, 10);
const crAdd = (iso, n) => crIso(crDay(iso) + n * DAY);
const crToday = () => { const d = new Date(Date.now() - ROLLOVER_H * 3600e3); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const crFmt = (iso, opt) => new Date(crDay(iso) + 12 * 3600e3).toLocaleDateString('pt-BR', Object.assign({ day: 'numeric', month: 'numeric', timeZone: 'UTC' }, opt || {}));
function crMonday(iso){ const t = crDay(iso), wd = (new Date(t).getUTCDay() + 6) % 7; return crIso(t - wd * DAY); }
const crWeekStart = wk => crAdd(CR.start, (wk - 1) * 7);
const crWeekNow = () => Math.floor((crDay(crToday()) - crDay(CR.start)) / (7 * DAY)) + 1;
const crArea = t => (t.area || '').split(',')[0].trim().toUpperCase();
const crColor = t => CR_AREAS[crArea(t)] || '#8E8E93';
const crPct = r => r && r.n ? r.ok / r.n : null;
const crBucket = p => p == null ? '' : p >= 0.8 ? 'ok' : p > 0.6 ? 'mid' : 'bad';
const crBucketTxt = p => p == null ? '' : Math.round(p * 100) + '%';
// data em que o tema "fechou": questões pós, ou a aula se não houver questões pós
const crBase = t => t.steps.pos || t.steps.aula || null;
function crRevDue(t, i){
  const base = crBase(t); if (!base) return null;
  let due = crAdd(base, CR_OFF[i]);
  // revisão feita atrasada empurra as seguintes: a distância entre elas é mantida
  if (i > 0) { const prev = t.rev[i - 1]; if (!prev) return null; const gap = crAdd(prev.d, CR_OFF[i] - CR_OFF[i - 1]); if (gap > due) due = gap; }
  return due;
}
const crNextRev = t => { for (let i = 0; i < 5; i++) if (!t.rev[i]) return i; return -1; };
const crLast = t => { let r = null; for (const x of [t.steps.posR].concat(t.rev)) if (x && x.n) r = x; return r; };
function crStatus(t){
  if (!t.steps.aula) { const wkNow = crWeekNow(); return t.wk < wkNow ? 'late' : t.wk === wkNow ? 'week' : 'future'; }
  if (!t.steps.pos) return 'dever';
  const i = crNextRev(t); if (i < 0) return 'done';
  const due = crRevDue(t, i); return due && due <= crToday() ? 'rev' : 'wait';
}
// revisões que vencem até hoje, as de pior desempenho primeiro
function crDueList(){
  const out = [], today = crToday();
  for (const t of CR.temas) { const i = crNextRev(t); if (!t.steps.aula || !t.steps.pos || i < 0) continue; const due = crRevDue(t, i); if (due && due <= today) out.push({ t, i, due, p: crPct(crLast(t)) }); }
  return out.sort((a, b) => (a.p == null ? 0.7 : a.p) - (b.p == null ? 0.7 : b.p) || (a.due < b.due ? -1 : 1));
}
const crQ = (t, i) => (t.q && t.q[i]) || CR_DEFQ[i];
// dever: as questões do tema, feitas no dia seguinte à aula (cada tema tem a sua quantidade)
const crDever = t => t.dever || CR.deverDef || 30;
// tema já estudado antes: só nele a regra dos 80% pula a revisão de 1 semana.
// Padrão: todo tema começa como novo (questões do zero); o desempenho de 2026 só conta se você ligar nos ajustes.
const crSeen = t => t.seen != null ? !!t.seen : (CR.use2026 ? !!t.prev : false);
const crDeverDue = t => t.steps.aula && !t.steps.pos ? crAdd(t.steps.aula, 1) : null;
function crTodayPlan(){
  const wk = crWeekNow(), aulas = CR.temas.filter(t => !t.steps.aula && t.wk <= wk).sort((a, b) => a.wk - b.wk);
  const due = crDueList(), cap = CR.maxRev || 4, revs = due.slice(0, cap);
  const today = crToday(), deveres = CR.temas.filter(t => { const d = crDeverDue(t); return d && d <= today; }).sort((a, b) => a.steps.aula < b.steps.aula ? -1 : 1);
  const nq = revs.reduce((s, x) => s + crQ(x.t, x.i), 0) + deveres.reduce((s, t) => s + crDever(t), 0);
  const thisWeek = aulas.filter(t => t.wk === wk), late = aulas.filter(t => t.wk < wk);
  // aulas da semana divididas pelos dias que faltam nela (a semana começa no dia escolhido, ex.: sábado da aula)
  const dIn = wk >= 1 ? Math.round((crDay(crToday()) - crDay(crWeekStart(wk))) / DAY) : 0, daysLeft = Math.max(1, 7 - dIn);
  const aulaToday = Math.min(thisWeek.length + late.length, Math.ceil((thisWeek.length + late.length) / daysLeft));
  const mins = aulaToday * (CR.aulaMin || 90) + nq * (CR.qMin || 2);
  return { wk, thisWeek, late, aulaToday, deveres, revs, rest: due.length - revs.length, nq, mins };
}
// ---------- importar CSV (exportado do Notion, ou o arquivo que o Claude gerou) ----------
function parseCsv(text){
  const rows = []; let row = [], cell = '', q = false;
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim()));
}
function crParseDate(s){
  s = (s || '').trim(); if (!s) return null;
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s); if (m) return m[1] + '-' + m[2] + '-' + m[3];
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s); if (m) return m[3] + '-' + m[2].padStart(2, '0') + '-' + m[1].padStart(2, '0');
  const t = Date.parse(s.replace(/\s+\d{1,2}:\d{2}.*$/, '')); return isFinite(t) ? crIso(t - new Date(t).getTimezoneOffset() * 60000) : null;
}
function crFromCsv(text){
  const rows = parseCsv(text); if (rows.length < 2) throw new Error('O arquivo está vazio.');
  const H = rows[0].map(h => norm(h).replace(/[^a-z0-9 ]/g, '').trim());
  const col = (...names) => { for (const n of names) { const i = H.findIndex(h => h === n || h.startsWith(n)); if (i >= 0) return i; } return -1; };
  const cW = col('semana'), cT = col('aula principal', 'tema', 'aula'), cA = col('area'), cB = col('aulas bonus', 'bonus'), cQ = col('n de questoes', 'no de questoes', 'questoes'), cP = col('desempenho'), cDv = col('dever', 'questoes do dever');
  const cD = col('data'), cAu = H.findIndex(h => h === 'aula'), cAp = col('apostilas', 'apostila'), cPre = col('qts pre'), cPos = col('qts pos');
  const cR = ['1 semana', '1 mes', '2 meses', '4 meses', '6 meses'].map(n => H.indexOf(n));
  if (cW < 0 || cT < 0) throw new Error('Não achei as colunas SEMANA e AULA PRINCIPAL. Exporte a tabela do MEDPlanner em CSV.');
  const yes = v => /^(yes|sim|true|__yes__|x|1)$/i.test((v || '').trim());
  const temas = []; let progress = 0;
  for (const r of rows.slice(1)) {
    const wk = parseInt(((r[cW] || '').match(/\d+/) || [])[0], 10), title = (r[cT] || '').replace(/\s+/g, ' ').trim();
    if (!wk || !title) continue;
    const bonus = cB < 0 ? [] : (r[cB] || '').split(/\s*\|\s*|\n+/).map(x => x.replace(/🌟/g, '').trim()).filter(x => x && x !== '-');
    const qs = cQ < 0 ? null : ((r[cQ] || '').match(/\d+/g) || []).map(Number);
    const t = { id: 't' + hashStr(wk + '|' + title).toString(36), wk, area: cA < 0 ? '' : (r[cA] || '').trim(), title, bonus, q: qs && qs.length >= 5 ? qs.slice(0, 5) : null, prev: cP < 0 ? '' : (r[cP] || '').replace(/Não classificada/i, '').trim(), steps: {}, rev: [] };
    if (cDv >= 0) { const v = parseInt((r[cDv] || '').match(/\d+/), 10); if (v >= 0) t.dever = v; }
    const d = cD < 0 ? null : crParseDate(r[cD]);
    if (d && cAu >= 0 && yes(r[cAu])) {
      t.steps.aula = d; progress++;
      if (cAp >= 0 && yes(r[cAp])) t.steps.apost = d;
      if (cPre >= 0 && yes(r[cPre])) t.steps.pre = d;
      if (cPos >= 0 && yes(r[cPos])) t.steps.pos = d;
      for (let i = 0; i < 5; i++) { if (cR[i] < 0 || !yes(r[cR[i]])) break; t.rev[i] = { d: crRevDue(t, i) || d }; }
    }
    temas.push(t);
  }
  if (!temas.length) throw new Error('Nenhum tema encontrado no arquivo.');
  temas.sort((a, b) => a.wk - b.wk || crArea(a).localeCompare(crArea(b)) || a.title.localeCompare(b.title, 'pt-BR'));
  return { temas, progress };
}
async function importCrono(file){
  let res;
  try { res = crFromCsv(await file.text()); } catch(e) { toast(e.message || 'Não consegui ler o arquivo.'); return; }
  if (CR && CR.temas.length) {
    const done = CR.temas.filter(t => t.steps.aula).length;
    const ok = await confirmDelete({ title: 'Trocar o cronograma?', message: 'O cronograma atual tem ' + plural(CR.temas.length, 'tema', 'temas') + (done ? ', ' + plural(done, 'já estudado', 'já estudados') : '') + '. Ele será trocado pelos ' + res.temas.length + ' temas deste arquivo, e as marcações atuais se perdem.', confirm: 'Trocar', backupTip: !!done });
    if (!ok) return;
  }
  const start = CR && CR.start ? CR.start : crMonday(crToday());
  CR = Object.assign({ start, maxRev: 4, aulaMin: 90, qMin: 2, deverDef: 30 }, CR && { maxRev: CR.maxRev, aulaMin: CR.aulaMin, qMin: CR.qMin, deverDef: CR.deverDef }, { temas: res.temas, importedAt: Date.now(), source: file.name });
  await saveCrono();
  toast(plural(res.temas.length, 'tema importado', 'temas importados') + (res.progress ? ', com ' + plural(res.progress, 'já estudado', 'já estudados') : '') + '.');
  CRV.tab = res.progress ? 'hoje' : 'semanas';
  if (A.view === 'crono') RENDER.crono({}); else go('crono');
}
// ---------- telas ----------
function crChip(t){ return '<span class="crchip" style="--c:' + crColor(t) + '">' + esc(crArea(t) || 'TEMA') + '</span>'; }
function crRow(t, extra){
  const st = crStatus(t), last = crLast(t), p = crPct(last);
  const right = st === 'dever' && !extra ? '<span class="crtag prev">dever</span>' : st === 'done' ? '<span class="crtag ok">ciclo completo</span>' : p != null ? '<span class="crtag ' + crBucket(p) + '">' + crBucketTxt(p) + '</span>' : t.prev ? '<span class="crtag prev">2026: ' + esc(t.prev.replace(/\s/g, '')) + '</span>' : '';
  return '<li><button class="crrow" data-cr="' + t.id + '"><span class="crmain">' + crChip(t) + '<b>' + esc(t.title) + '</b>' + (extra ? '<small>' + extra + '</small>' : '') + '</span>' + right + '</button></li>';
}
function crEmpty(){
  return '<div class="paper" style="margin-top:14px"><div class="head"><span>Cronograma</span></div><div class="body">' +
    '<p style="margin:0 0 10px">Coloque aqui os temas do MEDCURSO (ou de qualquer cronograma) e o app organiza as aulas da semana e as revisões de 1 semana, 1 mês, 2, 4 e 6 meses, com quantas questões fazer em cada uma.</p>' +
    '<p class="note" style="margin:0 0 14px">Use o arquivo .csv que o Claude preparou, ou exporte do Notion: na tabela do MEDPlanner, ⋯ › Exportar › Markdown e CSV.</p>' +
    '<button class="primary" id="crImport">Importar cronograma (.csv)</button></div></div>';
}
function crHoje(){
  const P = crTodayPlan(), wkMax = Math.max(...CR.temas.map(t => t.wk));
  let h = '';
  if (P.wk < 1) h += '<p class="note" style="margin-top:14px">O cronograma começa em ' + crFmt(CR.start, { weekday: 'long', day: 'numeric', month: 'long' }) + '. Dá para mudar a data em Semanas › Ajustes.</p>';
  const label = P.wk >= 1 && P.wk <= wkMax ? 'Semana ' + P.wk + ' de ' + wkMax : P.wk > wkMax ? 'Cronograma terminado' : 'Antes do início';
  h += '<div class="todaybox" style="margin-top:14px"><div class="tbtop"><span class="tblbl">Hoje</span><b>' + label + '</b></div>' +
    '<div class="tbparts">' + [P.aulaToday ? '<i class="r">' + plural(P.aulaToday, 'aula', 'aulas') + '</i>' : '', P.deveres.length ? '<i class="n">' + plural(P.deveres.length, 'dever', 'deveres') + '</i>' : '', P.revs.length ? '<i class="l">' + plural(P.revs.length, 'revisão', 'revisões') + '</i>' : '', P.nq ? '<i style="color:var(--ink)">' + P.nq + ' questões</i>' : ''].filter(Boolean).join('<span>·</span>') + (P.mins ? '<span>·</span><i style="color:var(--ink)">uns ' + (P.mins >= 90 ? (Math.round(P.mins / 6) / 10).toFixed(1).replace('.', ',').replace(',0', '') + ' h' : P.mins + ' min') + '</i>' : '') + '</div>' +
    (!P.aulaToday && !P.revs.length && !P.deveres.length ? '<p class="note" style="margin:0">Nada do cronograma para hoje. ✓</p>' : '') + '</div>';
  if (P.late.length) h += '<p class="sectionlabel">Aulas atrasadas</p><ul class="crlist">' + P.late.map(t => crRow(t, 'Semana ' + t.wk)).join('') + '</ul>' +
    (P.late.length >= 3 ? '<p class="note">Atrasou bastante? Em Semanas › Ajustes, "Recomeçar desta semana" empurra o cronograma para a frente sem perder o que você já fez.</p>' : '');
  if (P.thisWeek.length) h += '<p class="sectionlabel">Aulas desta semana' + (P.wk >= 1 ? ' (' + crFmt(crWeekStart(P.wk)) + ' a ' + crFmt(crAdd(crWeekStart(P.wk), 6)) + ')' : '') + '</p><ul class="crlist">' + P.thisWeek.map(t => crRow(t, t.bonus.length ? plural(t.bonus.length, 'aula bônus', 'aulas bônus') : '')).join('') + '</ul>';
  if (P.deveres.length) h += '<p class="sectionlabel">Dever de questões</p><ul class="crlist">' + P.deveres.map(t => crRow(t, crDever(t) + ' questões · aula em ' + crFmt(t.steps.aula))).join('') + '</ul>';
  if (P.revs.length) h += '<p class="sectionlabel">Revisões de hoje</p><ul class="crlist">' + P.revs.map(x => crRow(x.t, 'Revisão de ' + CR_REV[x.i] + ' · ' + crQ(x.t, x.i) + ' questões' + (x.due < crToday() ? ' · desde ' + crFmt(x.due) : ''))).join('') + '</ul>' +
    (P.rest ? '<p class="note">Mais ' + plural(P.rest, 'revisão espera', 'revisões esperam') + ' na fila. O app mostra até ' + (CR.maxRev || 4) + ' por dia, as de pior desempenho primeiro, para não acumular tudo num dia só.</p>' : '');
  const soon = []; const today = crToday(), lim = crAdd(today, 7);
  for (const t of CR.temas) { const dv = crDeverDue(t); if (dv && dv > today) soon.push({ t, i: -1, due: dv }); const i = crNextRev(t); if (!t.steps.aula || !t.steps.pos || i < 0) continue; const due = crRevDue(t, i); if (due > today && due <= lim) soon.push({ t, i, due }); }
  soon.sort((a, b) => a.due < b.due ? -1 : 1);
  if (soon.length) h += '<p class="sectionlabel">Próximos 7 dias</p><ul class="crlist">' + soon.slice(0, 8).map(x => crRow(x.t, (x.i < 0 ? 'Dever (' + crDever(x.t) + ' questões)' : 'Revisão de ' + CR_REV[x.i]) + ' em ' + crFmt(x.due, { weekday: 'short', day: 'numeric', month: 'numeric' }).replace('.', ''))).join('') + '</ul>';
  return h;
}
function crSemanas(){
  const wkNow = crWeekNow(), weeks = new Map();
  for (const t of CR.temas) { if (!weeks.has(t.wk)) weeks.set(t.wk, []); weeks.get(t.wk).push(t); }
  let h = '';
  for (const [wk, ts] of [...weeks.entries()].sort((a, b) => a[0] - b[0])) {
    const done = ts.filter(t => t.steps.aula).length, cur = wk === wkNow, open = CRV.open.has(wk) || cur;
    h += '<div class="crweek' + (cur ? ' cur' : '') + '"><button class="crwhead" data-wk="' + wk + '" aria-expanded="' + open + '"><b>Semana ' + wk + '</b><span>' + crFmt(crWeekStart(wk)) + ' a ' + crFmt(crAdd(crWeekStart(wk), 6)) + '</span><span class="crwcount' + (done === ts.length ? ' ok' : '') + '">' + done + '/' + ts.length + '</span></button>' +
      (open ? '<ul class="crlist">' + ts.map(t => crRow(t, '')).join('') + '</ul>' : '') + '</div>';
  }
  h += '<div class="paper" style="margin-top:20px"><div class="head"><span>Ajustes do cronograma</span></div><div class="body pl2">' +
    '<label>Semana 1 começa em<input class="inp" id="crStart" type="date" value="' + CR.start + '"></label>' +
    '<p class="note" style="margin:-4px 0 6px">Use o dia da aula da semana 1 (ex.: o sábado). Cada semana vai até a véspera do mesmo dia da semana seguinte.</p>' +
    '<label>Revisões por dia, no máximo<select class="inp" id="crMax">' + [2, 3, 4, 5, 6, 8, 99].map(n => '<option value="' + n + '"' + ((CR.maxRev || 4) === n ? ' selected' : '') + '>' + (n === 99 ? 'Sem limite' : n) + '</option>').join('') + '</select></label>' +
    '<label>Questões do dever, padrão por tema<input class="inp" id="crDevDef" type="number" min="0" max="500" step="5" value="' + (CR.deverDef || 30) + '"></label>' +
    '<label>Tempo de uma aula (min)<input class="inp" id="crAula" type="number" min="10" max="600" step="5" value="' + (CR.aulaMin || 90) + '"></label>' +
    '<label>Tempo por questão (min)<input class="inp" id="crQmin" type="number" min="0.5" max="10" step="0.5" value="' + (CR.qMin || 2) + '"></label>' +
    '<label class="chk" style="margin:4px 0 0"><input type="checkbox" id="crUse2026"' + (CR.use2026 ? ' checked' : '') + '><span>Usar o desempenho de 2026<small class="note" style="display:block">Desligado: todo tema conta como novo e sempre tem a revisão de 1 semana. Você ainda pode marcar um tema como "já estudado" na ficha dele.</small></span></label>' +
    '<button class="secondary" id="crRestart">Recomeçar desta semana</button>' +
    '<p class="note" style="margin:-4px 0 6px">Empurra as aulas que faltam para começarem nesta semana. O que você já fez e as revisões continuam iguais.</p>' +
    '<button class="secondary" id="crImport">Importar outro cronograma (.csv)</button>' +
    '<button class="textbtn" id="crDelete" style="justify-self:center;color:var(--again)">Apagar cronograma</button>' +
    '</div></div>';
  return h;
}
function crDesemp(){
  const by = new Map();
  for (const t of CR.temas) { const a = crArea(t) || 'OUTROS'; const g = by.get(a) || { n: 0, done: 0, ok: 0, q: 0, revs: 0, revDue: 0 }; g.n++; if (t.steps.aula) g.done++;
    for (const r of [t.steps.posR].concat(t.rev)) if (r && r.n) { g.ok += r.ok; g.q += r.n; }
    g.revs += t.rev.filter(r => r && !r.skip).length; by.set(a, g); }
  let h = '<div class="paper" style="margin-top:14px"><div class="head"><span>Por grande área</span></div><div class="body"><table class="perf"><thead><tr><th>Área</th><th>Temas</th><th>Acerto</th><th>Revisões</th></tr></thead><tbody>' +
    [...by.entries()].sort((a, b) => b[1].n - a[1].n).map(([a, g]) => '<tr><td><span class="crdot" style="background:' + (CR_AREAS[a] || '#8E8E93') + '"></span>' + esc(a) + '</td><td>' + g.done + '/' + g.n + '</td><td>' + (g.q ? '<span class="crtag ' + crBucket(g.ok / g.q) + '">' + Math.round(g.ok / g.q * 100) + '%</span>' : '–') + '</td><td>' + g.revs + '</td></tr>').join('') +
    '</tbody></table><p class="note" style="margin:8px 0 0">Acerto soma as questões pós e as revisões em que você anotou quantas acertou.</p></div></div>';
  const weak = CR.temas.filter(t => { const p = crPct(crLast(t)); return p != null && p <= 0.6; });
  const prevWeak = CR.temas.filter(t => crPct(crLast(t)) == null && /≤|<=/.test(t.prev || ''));
  if (weak.length) h += '<p class="sectionlabel">Preciso rever (≤ 60%)</p><ul class="crlist">' + weak.map(t => crRow(t, '')).join('') + '</ul>';
  if (prevWeak.length) h += '<p class="sectionlabel">Foram fracos em 2026</p><ul class="crlist">' + prevWeak.map(t => crRow(t, 'Semana ' + t.wk)).join('') + '</ul>';
  if (!weak.length && !prevWeak.length) h += '<p class="note" style="margin-top:14px">Quando você anotar quantas questões acertou, os temas com 60% ou menos aparecem aqui.</p>';
  return h;
}
RENDER.crono = function(){
  show('crono', 'Cronograma', true);
  for (const i of document.querySelectorAll('input[name=crTab]')) i.checked = i.value === CRV.tab;
  $('crTabs').hidden = !CR || !CR.temas.length;
  const b = $('crBody');
  b.innerHTML = !CR || !CR.temas.length ? crEmpty() : CRV.tab === 'semanas' ? crSemanas() : CRV.tab === 'desemp' ? crDesemp() : crHoje();
  const imp = $('crImport'); if (imp) overlayPicker(imp, '.csv,text/csv', 'Importar cronograma (.csv)', importCrono);
};
for (const i of document.querySelectorAll('input[name=crTab]')) i.addEventListener('change', () => { CRV.tab = i.value; RENDER.crono({}); });
$('crBody').addEventListener('click', async e => {
  const r = e.target.closest('[data-cr]'); if (r) { openTema(r.dataset.cr); return; }
  const w = e.target.closest('[data-wk]'); if (w) { const k = Number(w.dataset.wk); CRV.open.has(k) ? CRV.open.delete(k) : CRV.open.add(k); RENDER.crono({}); return; }
  if (e.target.closest('#crRestart')) {
    const first = CR.temas.filter(t => !t.steps.aula).reduce((m, t) => Math.min(m, t.wk), Infinity);
    if (!isFinite(first)) { toast('Todas as aulas já estão feitas.'); return; }
    const newStart = crAdd(crAdd(CR.start, (crWeekNow() - 1) * 7), -(first - 1) * 7);
    if (newStart === CR.start) { toast('O cronograma já está alinhado com esta semana.'); return; }
    // quem já fez a aula mantém as datas reais; só as semanas mudam de lugar
    CR.start = newStart; await saveCrono(); toast('A semana ' + first + ' agora é esta semana.'); RENDER.crono({}); return;
  }
  if (e.target.closest('#crDelete')) {
    const ok = await confirmDelete({ title: 'Apagar o cronograma?', message: 'Some a lista de temas e tudo o que você marcou nela. Seus cards não mudam.', backupTip: true });
    if (!ok) return; CR = null; await Store.kvSet('crono', null); RENDER.crono({});
  }
});
$('crBody').addEventListener('change', async e => {
  const id = e.target.id;
  if (id === 'crStart' && e.target.value) CR.start = e.target.value;
  else if (id === 'crMax') CR.maxRev = Number(e.target.value);
  else if (id === 'crUse2026') CR.use2026 = e.target.checked;
  else if (id === 'crDevDef') { CR.deverDef = Math.max(0, parseInt(e.target.value, 10) || 30); }
  else if (id === 'crAula') CR.aulaMin = Math.max(10, Number(e.target.value) || 90);
  else if (id === 'crQmin') CR.qMin = Math.max(0.5, Number(e.target.value) || 2);
  else return;
  await saveCrono(); if (id === 'crStart') { RENDER.crono({}); toast('Semana 1 começa em ' + crFmt(CR.start, { weekday: 'long', day: 'numeric', month: 'numeric' }) + '. Cada semana vai até a ' + crFmt(crAdd(CR.start, 6), { weekday: 'long' }) + '.'); }
});
// ---------- um tema ----------
function openTema(id){
  const t = CR.temas.find(x => x.id === id); if (!t) return;
  const today = crToday();
  const stepHtml = CR_STEPS.map(([k, lb]) => {
    const d = t.steps[k], res = k === 'pos' && t.steps.posR && t.steps.posR.n ? ' · ' + t.steps.posR.ok + '/' + t.steps.posR.n + ' (' + Math.round(t.steps.posR.ok / t.steps.posR.n * 100) + '%)' : '';
    const sub = d ? crFmt(d) + res : k === 'pos' ? crDever(t) + ' questões · ' + (t.steps.aula ? 'no dia seguinte à aula (' + crFmt(crAdd(t.steps.aula, 1)) + ')' : 'no dia seguinte à aula') : '';
    return '<li><button class="crstep' + (d ? ' on' : '') + '" data-step="' + k + '" aria-pressed="' + !!d + '"><span class="crbox" aria-hidden="true">' + (d ? '✓' : '') + '</span><b>' + lb + '</b><small>' + sub + '</small></button></li>';
  }).join('');
  const nxt = crNextRev(t);
  const revHtml = CR_REV.map((lb, i) => {
    const r = t.rev[i], due = r ? null : crRevDue(t, i), late = due && due < today;
    const sub = r && r.skip ? 'Dispensada: dever com 80% ou mais' : r ? 'Feita em ' + crFmt(r.d) + (r.n ? ' · ' + r.ok + '/' + r.n + ' (' + Math.round(r.ok / r.n * 100) + '%)' : '') : !t.steps.pos ? 'Depois do dever' : i > nxt ? 'Depois da anterior' : (late ? 'Venceu em ' : due === today ? 'Vence hoje, ' : 'Vence em ') + crFmt(due);
    return '<li><button class="crstep' + (r ? ' on' : '') + (late ? ' late' : '') + '" data-rev="' + i + '"' + (!r && (i !== nxt || !t.steps.pos) ? ' disabled' : '') + '><span class="crbox" aria-hidden="true">' + (r ? (r.skip ? '–' : '✓') : '') + '</span><b>Revisão ' + lb + '</b><small>' + (r && r.skip ? '' : crQ(t, i) + ' questões · ') + sub + '</small></button></li>';
  }).join('');
  const keep = $('fsBody').dataset.cr === id && !$('fsheet').hidden ? $('fsBody').scrollTop : 0;
  $('fsHead').textContent = 'Semana ' + t.wk + ' · ' + (crArea(t) || 'Tema');
  $('fsBody').innerHTML = '<p class="crtitle">' + esc(t.title) + '</p>' +
    (t.bonus.length ? '<details class="crbonus"><summary>' + plural(t.bonus.length, 'aula bônus', 'aulas bônus') + '</summary><ul>' + t.bonus.map(b => '<li>' + esc(b) + '</li>').join('') + '</ul></details>' : '') +
    (t.prev ? '<p class="note" style="margin:6px 0 0">Desempenho em 2026: ' + esc(t.prev) + '</p>' : '') +
    '<label class="chk" style="margin:10px 0 0"><input type="checkbox" id="crSeen"' + (crSeen(t) ? ' checked' : '') + '><span>Já estudei este tema antes<small class="note" style="display:block">Com 80% ou mais no dever, pula a revisão de 1 semana. Em tema novo ela continua, para confirmar.</small></span></label>' +
    '<p class="sectionlabel">Estudo</p><ul class="crsteps">' + stepHtml + '</ul>' +
    '<label class="crdv">Questões do dever deste tema<input class="inp" id="crDv" type="number" min="0" max="500" step="5" inputmode="numeric" value="' + crDever(t) + '"></label>' +
    '<p class="sectionlabel">Revisões</p><ul class="crsteps">' + revHtml + '</ul>' +
    '<div id="crAsk" hidden></div>' +
    '<div class="stack" style="margin-top:14px"><button class="secondary" id="crCards">Buscar cards deste tema</button><button class="textbtn" id="crClose" style="justify-self:center">Fechar</button></div>';
  $('fsheet').hidden = false; $('fsBody').dataset.cr = id; $('fsBody').scrollTop = keep;
  const redraw = () => { openTema(id); if (A.view === 'crono') RENDER.crono({}); };
  $('crClose').addEventListener('click', closeFolderSheet);
  $('crSeen').addEventListener('change', async () => { t.seen = $('crSeen').checked; await saveCrono(); });
  $('crDv').addEventListener('change', async () => { const v = parseInt($('crDv').value, 10); if (v >= 0) { t.dever = v; await saveCrono(); if (A.view === 'crono') RENDER.crono({}); } });
  $('crCards').addEventListener('click', () => {
    const q = t.title.split(/[;:(,/+–-]/)[0].replace(/\b(I|II|III|IV|Parte)\b/g, '').trim();
    closeFolderSheet(); go('browse', { pkg: '', all: true, fresh: true, q });
  });
  // pergunta "quantas acertou?" (opcional) antes de marcar questões pós ou uma revisão
  const ask = (total, done) => {
    const box = $('crAsk'); box.hidden = false;
    box.innerHTML = '<div class="crask"><p style="margin:0 0 8px"><b>Quantas você acertou?</b> <span class="note">(opcional)</span></p><div class="crnums"><input class="inp" id="crOk" type="number" min="0" inputmode="numeric" placeholder="acertos"><span>de</span><input class="inp" id="crN" type="number" min="1" inputmode="numeric" value="' + total + '"></div>' +
      '<div class="crbtns"><button class="primary" id="crSave">Salvar</button><button class="secondary" id="crSkip">Só marcar como feita</button></div></div>';
    box.scrollIntoView({ block: 'nearest' }); $('crOk').focus();
    $('crSave').addEventListener('click', () => { const ok = parseInt($('crOk').value, 10), n = parseInt($('crN').value, 10); if (!(n > 0) || !(ok >= 0) || ok > n) { toast('Confira os números.'); return; } done({ ok, n }); });
    $('crSkip').addEventListener('click', () => done(null));
  };
  $('fsBody').querySelectorAll('[data-step]').forEach(b => b.addEventListener('click', async () => {
    const k = b.dataset.step;
    if (t.steps[k]) {
      if (k === 'aula' && t.rev.some(Boolean)) { toast('Desmarque as revisões antes de desmarcar a aula.'); return; }
      if (k === 'pos' && t.rev[0] && t.rev[0].skip && !t.rev[1]) t.rev.length = 0;
      if (k === 'pos' && t.rev.some(Boolean)) { toast('Desmarque as revisões antes de desmarcar o dever.'); return; }
      delete t.steps[k]; if (k === 'pos') delete t.steps.posR; await saveCrono(); redraw(); return;
    }
    const fin = async res => {
      t.steps[k] = today; if (k !== 'aula' && !t.steps.aula) t.steps.aula = today;
      const hi = k === 'pos' && res && res.ok / res.n >= 0.8, skip = hi && crSeen(t) && !t.rev[0];
      if (k === 'pos' && res) t.steps.posR = res;
      if (skip) t.rev[0] = { d: today, skip: true };
      await saveCrono(); redraw();
      if (k === 'aula' && !t.steps.pos) toast('Dever de ' + crDever(t) + ' questões amanhã (' + crFmt(crAdd(today, 1)) + ').');
      else if (skip) toast('80% ou mais: revisão de 1 semana dispensada. A de 1 mês vence em ' + crFmt(crRevDue(t, 1)) + '.');
      else if (hi) toast('Tema novo: a revisão de 1 semana continua (' + crFmt(crAdd(crBase(t), 7)) + '), para confirmar.');
      else if (k === 'pos') toast('A revisão de 1 semana vence em ' + crFmt(crAdd(crBase(t), 7)) + '.'); };
    if (k === 'pos') ask(crDever(t), fin); else fin(null);
  }));
  $('fsBody').querySelectorAll('[data-rev]').forEach(b => b.addEventListener('click', async () => {
    const i = Number(b.dataset.rev);
    if (t.rev[i]) { if (t.rev[i + 1]) { toast('Desmarque primeiro a revisão seguinte.'); return; } t.rev.length = i; await saveCrono(); redraw(); return; }
    ask(crQ(t, i), async res => { t.rev[i] = Object.assign({ d: today }, res || {}); await saveCrono(); redraw(); const nx = crNextRev(t); toast(nx < 0 ? 'Ciclo de revisões completo. 🎉' : 'Próxima revisão (' + CR_REV[nx] + ') em ' + crFmt(crRevDue(t, nx)) + '.'); });
  }));
}
$('cronoBtnHome').addEventListener('click', () => go('crono'));

// linha do cronograma no quadro Hoje da tela inicial
function cronoHomeHtml(){
  if (!CR || !CR.temas || !CR.temas.length) return '';
  const P = crTodayPlan(), parts = [];
  if (P.aulaToday) parts.push(plural(P.aulaToday, 'aula', 'aulas'));
  if (P.deveres.length) parts.push(plural(P.deveres.length, 'dever', 'deveres'));
  if (P.revs.length) parts.push(plural(P.revs.length, 'revisão', 'revisões'));
  const sub = parts.length ? parts.join(' · ') + (P.nq ? ' · ' + P.nq + ' questões' : '') : 'Nada do cronograma para hoje ✓';
  return '<ul class="decks acts" style="margin-top:10px"><li><button class="deckrow act" id="cronoToday"><span class="ic" style="background:#5856D6">' + CR_ICON + '</span><span class="nm"><b>Cronograma' + (P.wk >= 1 ? ' · semana ' + P.wk : '') + '</b><span>' + sub + '</span></span><span class="chev" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6l-6 6"/></svg></span></button></li></ul>';
}
$('homeList').addEventListener('click', e => { if (e.target.closest('#cronoToday')) { e.stopPropagation(); CRV.tab = 'hoje'; go('crono'); } }, true);

// ---------- plano de estudo: carga de revisões e novos por dia ----------
const PLAN = { exam: '', minutes: 30, maxRev: 0 };
const savePlan = () => Store.kvSet('plan', PLAN).catch(()=>{});
const revDone = pkg => { const d = (A.stats[pkg] || {})[dayKey()]; return d ? (d[1] || 0) : 0; };
const todayTotals = () => { const k = dayKey(), t = [0,0,0,0,0]; for (const p in A.stats) { const a = A.stats[p][k]; if (a) for (let i = 0; i < 5; i++) t[i] += a[i] || 0; } return t; };
// respostas que um card novo pede até a prova, acertando sempre, mais uma folga para os esquecimentos
function reviewsPerCard(days){
  const L = window.FSRS; if (!L) return null;
  // sem a variação aleatória dos intervalos, para a conta dar sempre o mesmo resultado
  const sim = L.fsrs(L.generatorParameters({ request_retention: A.prefs.retention, maximum_interval: 36500, enable_fuzz: false, enable_short_term: true, learning_steps: ['1m','10m'], relearning_steps: ['10m'] }));
  const now = new Date(), end = +now + Math.max(1, days) * DAY;
  let c = L.createEmptyCard(now), n = 0, t = now;
  while (+c.due <= end && n < 400) { t = new Date(Math.max(+c.due, +t)); c = sim.next(c, t, L.Rating.Good).card; n++; }
  return n * (1 + (1 - A.prefs.retention) * 3);
}
function forecast(days){
  const start = dayStart(), out = new Array(days).fill(0);
  for (const [id, st] of A.states) {
    if (!st || st.st === 0) continue; const c = A.cards.get(id); if (!c || c.susp) continue;
    const i = Math.max(0, Math.floor((st.d - start) / DAY)); if (i < days) out[i]++;
  }
  return out;
}
async function drawPlan(){
  if (A.view !== 'plan') return;
  if (!A.fsrs) { try { await loadScript(CDN.fsrs); makeFsrs(); } catch(e) {} }
  $('plExam').value = PLAN.exam || ''; if (document.activeElement !== $('plMin')) $('plMin').value = PLAN.minutes;
  $('plRet').value = String(Math.round(A.prefs.retention * 100)); $('plMaxRev').value = String(PLAN.maxRev || 0);
  const log = (await Store.getAll('revlog')).filter(r => r.id > Date.now() - 30 * DAY && r.time > 0);
  const measured = log.length >= 30;
  const secPer = measured ? Math.min(60, Math.max(4, log.reduce((s, r) => s + r.time, 0) / log.length / 1000)) : 15;
  const cap = Math.max(1, Math.round(PLAN.minutes * 60 / secPer));
  const fc = forecast(30), base = Math.round(fc.slice(1).reduce((s, x) => s + x, 0) / 29);
  const daysLeft = PLAN.exam ? Math.max(1, Math.round((new Date(PLAN.exam + 'T12:00:00') - Date.now()) / DAY)) : 365;
  const rpc = reviewsPerCard(daysLeft);
  let html = '<div class="statgrid"><div class="stat"><b>' + cap + '</b><span>respostas por dia cabem em ' + PLAN.minutes + ' min</span></div><div class="stat"><b>' + Math.round(secPer) + ' s</b><span>por card (' + (measured ? 'medido aqui' : 'estimativa') + ')</span></div><div class="stat"><b>' + (PLAN.exam ? daysLeft : '–') + '</b><span>' + (PLAN.exam ? 'dias até a prova' : 'sem data de prova') + '</span></div></div>';
  if (rpc) {
    const free = Math.max(0, cap - base), sug = Math.floor(free / rpc), cur = A.prefs.newPerDay, peak = Math.round(base + cur * rpc);
    html += '<div class="paper" style="margin-top:14px"><div class="head"><span>Cards novos por dia</span></div><div class="body">' +
      '<p style="margin:0 0 10px">Cada card novo pede cerca de <b>' + rpc.toFixed(1).replace('.', ',') + ' respostas</b> ' + (PLAN.exam ? 'até a prova' : 'em um ano') + '. Os cards que você já tem pedem cerca de ' + base + ' por dia.</p>' +
      '<p style="margin:0 0 10px">Para caber no seu tempo: <b class="plbig">' + sug + '</b> ' + (sug === 1 ? 'novo' : 'novos') + ' por dia, o que dá cerca de <b>' + (sug * daysLeft).toLocaleString('pt-BR') + '</b> cards novos ' + (PLAN.exam ? 'até a prova' : 'em um ano') + '.</p>' +
      '<p class="note" style="margin:0 0 12px">Hoje está em ' + cur + ' por dia: a carga chegaria a cerca de ' + peak + ' respostas por dia' + (peak > cap ? ', acima das ' + cap + ' que cabem.' : ', dentro do que cabe.') + ' É uma estimativa com os parâmetros padrão do FSRS e ' + Math.round(A.prefs.retention * 100) + '% de retenção.</p>' +
      (sug !== cur ? '<button class="primary" id="plApply" data-n="' + sug + '">Usar ' + sug + ' por dia</button>' : '<p class="note" style="margin:0">Já está no valor sugerido.</p>') + '</div></div>';
  }
  html += '<div class="paper" style="margin-top:14px"><div class="head"><span>Revisões já agendadas, próximos 30 dias</span><span>hoje ' + fc[0] + '</span></div><div class="body">' + barSvg(fc, 'Revisões agendadas por dia nos próximos 30 dias', 'var(--accent)') +
    '<p class="note" style="margin:8px 0 0">Só os cards que você já estudou. Cada card novo que entrar soma a isso.</p></div></div>';
  $('plOut').innerHTML = '<div id="plLoad"></div>' + html;
  drawLoad(cap, secPer);
}
RENDER.plan = function(){ show('plan', 'Plano de estudo', true); drawPlan(); };
$('plExam').addEventListener('change', e => { PLAN.exam = e.target.value || ''; savePlan(); drawPlan(); });
$('plMin').addEventListener('change', e => { PLAN.minutes = Math.min(600, Math.max(5, Math.round(Number(e.target.value)) || 30)); e.target.value = PLAN.minutes; savePlan(); drawPlan(); });
$('plRet').addEventListener('change', e => { A.prefs.retention = Number(e.target.value) / 100; savePrefs(); drawPlan(); });
$('plMaxRev').addEventListener('change', e => { PLAN.maxRev = Number(e.target.value) || 0; savePlan(); drawPlan(); });
$('plOut').addEventListener('click', e => { const b = e.target.closest('#plApply'); if (!b) return; A.prefs.newPerDay = Number(b.dataset.n); savePrefs(); toast('Cards novos por dia: ' + A.prefs.newPerDay + '.'); drawPlan(); });
$('planBtnHome').addEventListener('click', () => go('plan'));

// ---------- controle de carga: simula as respostas por dia nas próximas semanas ----------
// Para cada card já estudado, usa o estado real dele (FSRS) e sorteia se você lembra pela chance de lembrar
// naquele dia; os novos entram no ritmo escolhido. É uma conta, não muda nenhum card.
function rng32(seed){ return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
async function simulateLoad(newPerDay, days){
  const L = window.FSRS; if (!L) return null;
  const sim = L.fsrs(L.generatorParameters({ request_retention: A.prefs.retention, maximum_interval: 36500, enable_fuzz: false, enable_short_term: true, learning_steps: ['1m','10m'], relearning_steps: ['10m'] }));
  const start = dayStart(), out = new Array(days).fill(0), news = new Array(days).fill(0), buckets = Array.from({ length: days }, () => []);
  const rnd = rng32(20261210), pools = new Map();
  for (const c of A.cards.values()) {
    if (c.susp || !A.pkgs.has(c.pkg)) continue;
    const st = A.states.get(c.id);
    if (!st || st.st === 0) { pools.set(c.pkg, (pools.get(c.pkg) || 0) + 1); continue; }
    const i = Math.max(0, Math.floor((st.d - start) / DAY)); if (i < days) buckets[i].push(C.toFsrs(st));
  }
  const place = (card, i) => { const j = Math.max(i + 1, Math.floor((+card.due - start) / DAY)); if (j < days) buckets[j].push(card); };
  for (let i = 0; i < days; i++) {
    const t = new Date(start + i * DAY + 14 * 3600e3);
    for (const card of buckets[i]) {
      out[i]++;
      let R = A.prefs.retention; try { const r = Number(sim.get_retrievability(card, t, false)); if (isFinite(r) && r > 0) R = r; } catch(e) {}
      let c2;
      if (card.state === 1 || card.state === 3 || rnd() < R) c2 = sim.next(card, t, L.Rating.Good).card;
      else { out[i]++; c2 = sim.next(card, t, L.Rating.Again).card; c2 = sim.next(c2, new Date(Math.max(+c2.due, +t)), L.Rating.Good).card; }
      place(c2, i);
    }
    // novos do dia: cada deck abre até o limite (hoje, desconta os que você já abriu)
    for (const [pkg, left] of pools) {
      const k = Math.min(left, Math.max(0, newPerDay - (i === 0 ? newDone(pkg) : 0))); if (!k) continue;
      pools.set(pkg, left - k); news[i] += k;
      for (let j = 0; j < k; j++) {
        let c3 = L.createEmptyCard(t); out[i] += 2;
        if (rnd() < 0.25) { c3 = sim.next(c3, t, L.Rating.Again).card; out[i]++; }
        c3 = sim.next(c3, t, L.Rating.Good).card; c3 = sim.next(c3, new Date(Math.max(+c3.due, +t)), L.Rating.Good).card;
        place(c3, i);
      }
    }
    if (i % 5 === 4) await new Promise(r => setTimeout(r));
  }
  let left = 0; for (const v of pools.values()) left += v;
  return { out, news, left, total: news.reduce((x, y) => x + y, 0) + left };
}
const LOADV = { sel: null, cache: new Map(), key: '' };
function loadSvg(values, cap){
  // a escala ignora hoje (que pode ter centenas de atrasados) para os outros dias não sumirem; hoje fica cortado no topo
  const W = 330, H = 130, n = values.length, max = Math.max(1, cap || 0, ...values.slice(1)) * 1.12, gap = 2, bw = (W - gap * (n - 1)) / n, top = 14, ch = H - top - 16;
  let g = '';
  values.forEach((v, i) => {
    const h = v ? Math.max(2, Math.min(ch + top - 2, Math.round(v / max * ch))) : 1, over = cap && v > cap;
    if (v > max) g += '<text x="' + (i * (bw + gap) + bw + 3).toFixed(1) + '" y="10" font-size="10" fill="var(--hard)">' + (i ? '' : 'hoje: ') + v + '</text>';
    g += '<rect x="' + (i * (bw + gap)).toFixed(1) + '" y="' + (top + ch - h) + '" width="' + bw.toFixed(1) + '" height="' + h + '" rx="1.5" style="fill:' + (over ? 'var(--hard)' : 'var(--accent)') + '"><title>' + (i ? 'Daqui a ' + i + (i === 1 ? ' dia' : ' dias') : 'Hoje') + ': ' + v + ' respostas</title></rect>';
  });
  if (cap) { const y = (top + ch - cap / max * ch).toFixed(1); g += '<line x1="0" x2="' + W + '" y1="' + y + '" y2="' + y + '" stroke="var(--ink)" stroke-width="1" stroke-dasharray="4 3" opacity=".55"/>'; }
  for (const i of [0, 7, 14, 21, 28]) if (i < n) g += '<text x="' + (i ? (i * (bw + gap) + bw / 2).toFixed(1) : 0) + '" y="' + (H - 3) + '" text-anchor="' + (i ? 'middle' : 'start') + '" font-size="10" fill="var(--muted)">' + (i ? '+' + i + 'd' : 'hoje') + '</text>';
  return '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Respostas previstas por dia nos próximos ' + n + ' dias">' + g + '</svg>';
}
async function drawLoad(cap, secPer){
  const box = $('plLoad'); if (!box) return;
  const cur = A.prefs.newPerDay, opts = [...new Set([0, 10, 20, 30, 40, cur])].sort((x, y) => x - y);
  if (LOADV.sel == null || !opts.includes(LOADV.sel)) LOADV.sel = cur;
  // os cálculos ficam guardados enquanto nada muda (cards, progresso, retenção)
  const key = A.states.size + '|' + A.cards.size + '|' + A.prefs.retention + '|' + dayKey() + '|' + [...A.pkgs.keys()].map(newDone).join(',');
  if (key !== LOADV.key) { LOADV.cache.clear(); LOADV.key = key; }
  if (!LOADV.cache.has(LOADV.sel)) { box.innerHTML = '<div class="paper" style="margin-top:14px"><div class="head"><span>Carga das próximas semanas</span></div><div class="body"><p class="note" style="margin:0">Calculando…</p></div></div>'; }
  for (const n of [LOADV.sel].concat(opts)) if (!LOADV.cache.has(n)) LOADV.cache.set(n, await simulateLoad(n, 30));
  const r = LOADV.cache.get(LOADV.sel); if (!r) { box.innerHTML = ''; return; }
  const mins = v => Math.round(v * secPer / 60), avg = v => Math.round(v.slice(1).reduce((s, x) => s + x, 0) / (v.length - 1));
  const peakI = r.out.slice(1).reduce((bi, v, i, arr) => v > arr[bi] ? i : bi, 0) + 1, peak = r.out[peakI];
  const over = r.out.slice(1).filter(v => v > cap).length;
  const date = i => new Date(dayStart() + i * DAY + 12 * 3600e3).toLocaleDateString('pt-BR', { weekday: 'short', day: 'numeric', month: 'numeric' }).replace('.', '');
  const lastNew = r.news.reduce((li, v, i) => v ? i : li, -1);
  const rows = opts.map(n => { const x = LOADV.cache.get(n); const av = avg(x.out), pk = Math.max(...x.out.slice(1)); return '<tr' + (n === LOADV.sel ? ' class="on"' : '') + '><td>' + n + (n === cur ? ' <small>atual</small>' : '') + '</td><td>' + av + '</td><td>' + pk + '</td><td>' + mins(av) + ' min</td></tr>'; }).join('');
  box.innerHTML = '<div class="paper" style="margin-top:14px"><div class="head"><span>Carga das próximas semanas</span><span>simulação</span></div><div class="body">' +
    '<p style="margin:0 0 8px">Com quantos novos por dia?</p><div class="loadseg" role="radiogroup" aria-label="Novos por dia">' + opts.map(n => '<button role="radio" aria-checked="' + (n === LOADV.sel) + '" data-ld="' + n + '">' + n + (n === cur ? '<small>atual</small>' : '') + '</button>').join('') + '</div>' +
    '<div class="statgrid"><div class="stat"><b>' + avg(r.out) + '</b><span>respostas por dia, em média</span></div><div class="stat"><b>' + peak + '</b><span>no dia mais pesado (' + date(peakI) + ')</span></div><div class="stat"><b>' + mins(avg(r.out)) + ' min</b><span>por dia, no seu ritmo</span></div></div>' +
    loadSvg(r.out, cap) +
    '<p class="note" style="margin:6px 0 0">Barras laranja passam dos ' + PLAN.minutes + ' min que você reservou (linha tracejada, cerca de ' + cap + ' respostas).' + (over ? ' São ' + over + (over === 1 ? ' dia assim' : ' dias assim') + ' no próximo mês.' : ' Nenhum dia passa disso.') + (r.left === 0 && LOADV.sel && lastNew >= 0 && lastNew < 29 ? (lastNew === 0 ? ' Os novos acabam hoje.' : ' Os novos acabam em ' + lastNew + (lastNew === 1 ? ' dia' : ' dias') + ', e a carga cai depois.') : '') + '</p>' +
    (r.total < 150 ? '<p class="note" style="margin:6px 0 0">Você tem só ' + plural(r.total, 'card novo', 'cards novos') + ' para abrir, então as opções quase não mudam a carga. A diferença aparece quando você importar mais.</p>' : '') +
    '<table class="perf loadtab"><thead><tr><th>Novos/dia</th><th>Média</th><th>Pico</th><th>Tempo</th></tr></thead><tbody>' + rows + '</tbody></table>' +
    (LOADV.sel !== cur ? '<button class="primary" id="ldApply" style="margin-top:12px">Usar ' + LOADV.sel + ' novos por dia</button>' : '') +
    '<p class="note" style="margin:10px 0 0">Conta com o seu progresso real e com a retenção de ' + Math.round(A.prefs.retention * 100) + '%. "Respostas" inclui as repetições do mesmo dia quando você erra ou aprende um novo. É uma estimativa: não muda nenhum card.</p></div></div>';
}
$('plOut').addEventListener('click', e => {
  const b = e.target.closest('[data-ld]'); if (b) { LOADV.sel = Number(b.dataset.ld); drawPlan(); return; }
  if (e.target.closest('#ldApply')) { A.prefs.newPerDay = LOADV.sel; savePrefs(); toast('Cards novos por dia: ' + A.prefs.newPerDay + '.'); drawPlan(); }
});

// ---------- desempenho (estatísticas avançadas) ----------
async function drawPerf(ids){
  const body = $('statsBody');
  const all = (await Store.getAll('revlog')).filter(r => ids.includes(r.pkg));
  if (ST.tab !== 'desempenho') return;
  const since = Date.now() - 30 * DAY, log = all.filter(r => r.id > since), prevLog = all.filter(r => r.id <= since && r.id > since - 30 * DAY);
  const hist = histFor(ids), today = dayStart();
  const weeks = []; for (let w = 11; w >= 0; w--) { let s = 0; for (let d = 0; d < 7; d++) s += (hist[dayKey(today - (w * 7 + d) * DAY + 6 * 3600e3)] || [0])[0] || 0; weeks.push(s); }
  let d30 = 0, d90 = 0; for (let i = 0; i < 90; i++) if ((hist[dayKey(today - i * DAY + 6 * 3600e3)] || [0])[0]) { d90++; if (i < 30) d30++; }
  let html = '';
  if (log.length < 10) html += '<p class="note" style="margin-top:14px">Precisão, tempo e desempenho por área aparecem depois de umas 10 respostas dadas aqui no app. O histórico que veio do Anki entra só na contagem por dia e por semana.</p>';
  else {
    const n = log.length, wrong = log.filter(r => r.ease === 1).length, rev = log.filter(r => r.type === 1), revOk = rev.filter(r => r.ease > 1).length;
    const ms = log.reduce((s, r) => s + (r.time || 0), 0), pct = (x, y) => y ? Math.round(x / y * 100) + '%' : '–';
    const mins = ms / 60000;
    html += '<div class="statgrid"><div class="stat"><b>' + pct(n - wrong, n) + '</b><span>precisão em 30 dias</span></div><div class="stat"><b>' + pct(revOk, rev.length) + '</b><span>retenção nas revisões (alvo ' + Math.round(A.prefs.retention * 100) + '%)</span></div><div class="stat"><b>' + (ms / n / 1000).toFixed(1).replace('.', ',') + ' s</b><span>por card</span></div>' +
      '<div class="stat"><b>' + (mins >= 90 ? (mins / 60).toFixed(1).replace('.', ',') + ' h' : Math.round(mins) + ' min') + '</b><span>estudando em 30 dias</span></div><div class="stat"><b>' + (mins ? (n / mins).toFixed(1).replace('.', ',') : '–') + '</b><span>cards por minuto</span></div><div class="stat"><b>' + d30 + ' / 30</b><span>dias estudados</span></div></div>';
    const names = ['Errei', 'Difícil', 'Bom', 'Fácil'], cols = ['var(--again)', 'var(--hard)', 'var(--good)', 'var(--easy)'], cnt = [1,2,3,4].map(g => log.filter(r => r.ease === g).length);
    html += '<div class="paper" style="margin-top:14px"><div class="head"><span>Como você respondeu</span><span>' + n + ' respostas</span></div><div class="body"><div class="stackbar" role="img" aria-label="' + names.map((nm, i) => nm + ' ' + pct(cnt[i], n)).join(', ') + '">' + cnt.map((c, i) => c ? '<i style="flex:' + c + ';background:' + cols[i] + '"></i>' : '').join('') + '</div><div class="stackleg">' + names.map((nm, i) => '<span><i style="background:' + cols[i] + '"></i>' + nm + ' ' + pct(cnt[i], n) + '</span>').join('') + '</div></div></div>';
    const young = rev.filter(r => (r.lastIvl || 0) < 21), mature = rev.filter(r => (r.lastIvl || 0) >= 21), ok = l => l.filter(r => r.ease > 1).length;
    if (rev.length >= 10) html += '<div class="paper" style="margin-top:14px"><div class="head"><span>Retenção por idade do card</span></div><div class="body"><div class="rows2"><span>Recentes (intervalo menor que 21 dias)</span><b>' + pct(ok(young), young.length) + '<small> de ' + young.length + '</small></b><span>Maduros (21 dias ou mais)</span><b>' + pct(ok(mature), mature.length) + '<small> de ' + mature.length + '</small></b></div></div></div>';
    const byArea = new Map();
    for (const r of log) {
      const c = A.cards.get(r.cid), p = c && A.pkgs.get(c.pkg); if (!p) continue;
      const path = p.decks[c.did] || [p.name], ar = areaOfPath(path);
      const name = ar.key ? AREAS.find(x => x[0] === ar.key)[1] : (path[1] || path[0]);
      const g = byArea.get(name) || { n: 0, w: 0, ms: 0 }; g.n++; if (r.ease === 1) g.w++; g.ms += r.time || 0; byArea.set(name, g);
    }
    const before = new Map();
    for (const r of prevLog) {
      const c = A.cards.get(r.cid), p = c && A.pkgs.get(c.pkg); if (!p) continue;
      const path = p.decks[c.did] || [p.name], ar = areaOfPath(path);
      const name = ar.key ? AREAS.find(x => x[0] === ar.key)[1] : (path[1] || path[0]);
      const g = before.get(name) || { n: 0, w: 0 }; g.n++; if (r.ease === 1) g.w++; before.set(name, g);
    }
    for (const [nm, g] of byArea) { const b = before.get(nm); g.prev = b && b.n >= 5 ? (b.n - b.w) / b.n : null; }
    const rowsA = [...byArea.entries()].filter(([, g]) => g.n >= 5).sort((x, y) => (x[1].n - x[1].w) / x[1].n - (y[1].n - y[1].w) / y[1].n);
    if (rowsA.length) html += '<div class="paper" style="margin-top:14px"><div class="head"><span>Por área, da que você mais erra para a que mais acerta</span></div><div class="body"><table class="perf"><thead><tr><th scope="col">Área</th><th scope="col">Acerto</th><th scope="col">Respostas</th><th scope="col">Tempo</th></tr></thead><tbody>' +
      rowsA.map(([nm, g]) => { const acc = (g.n - g.w) / g.n; return '<tr><th scope="row">' + esc(nm) + '</th><td class="' + (acc < 0.8 ? 'bad' : acc < 0.9 ? 'warn' : 'ok') + '">' + Math.round(acc * 100) + '%' + (g.prev == null ? '' : trendHtml(acc, g.prev, 'pct').replace('class="tr', 'class="tr blk')) + '</td><td>' + g.n + '</td><td>' + Math.round(g.ms / g.n / 1000) + ' s</td></tr>'; }).join('') + '</tbody></table><p class="note" style="margin:8px 0 0">Só áreas com 5 respostas ou mais nos últimos 30 dias. A seta compara o acerto com os 30 dias anteriores.</p></div></div>';
    const per = [['Madrugada', 0, 5], ['Manhã', 5, 12], ['Tarde', 12, 18], ['Noite', 18, 24]].map(([nm, a, b]) => { const l = log.filter(r => { const h = new Date(r.id).getHours(); return h >= a && h < b; }); return [nm, l.length, l.length ? ok(l) / l.length : 0]; }).filter(x => x[1] >= 20);
    if (per.length >= 2) html += '<div class="paper" style="margin-top:14px"><div class="head"><span>Acerto por horário</span></div><div class="body"><div class="rows2">' + per.map(x => '<span>' + x[0] + '</span><b>' + Math.round(x[2] * 100) + '%<small> de ' + x[1] + '</small></b>').join('') + '</div></div></div>';
  }
  html += '<div class="paper" style="margin-top:14px"><div class="head"><span>Respostas por semana, últimas 12</span><span>' + d90 + ' dias estudados em 90</span></div><div class="body">' + barSvg(weeks, 'Respostas por semana nas últimas 12 semanas', 'var(--accent)') + '</div></div>';
  body.innerHTML = html;
}

// ---------- desafios do dia ----------
const CH_XP = 30;
// O que dá para fazer hoje: o que já foi respondido mais o que ainda está na fila dos decks.
function todayAvail(){
  let left = 0, newLeft = 0;
  for (const p of A.pkgs.values()) { const k = countsFor(pkgCards(p.id), p.id); left += k.n + k.l + k.r; newLeft += k.n; }
  const t = todayTotals();
  return { answers: t[0] + left, news: t[3] + newLeft };
}
const round5 = n => n >= 20 ? Math.round(n / 5) * 5 : Math.round(n);
// Cada desafio diz se cabe no dia (goal devolve 0 quando não cabe) e mede o próprio progresso.
const CH_POOL = [
  { id: 'ans', goal: (a, r) => a.answers >= 5 ? Math.max(5, round5(a.answers * [0.5, 0.75, 1][r % 3])) : 0, text: n => 'Responda ' + n + ' cards', val: () => todayTotals()[0] },
  { id: 'new', goal: (a, r) => a.news >= 3 ? Math.max(3, Math.min(a.news, [5, 10][r % 2])) : 0, text: n => 'Estude ' + n + ' cards novos', val: () => todayTotals()[3] },
  { id: 'combo', goal: (a, r) => a.answers >= 8 ? Math.max(5, Math.min([10, 20, 30][r % 3], Math.floor(a.answers * 0.6))) : 0, text: n => 'Acerte ' + n + ' seguidas', val: () => (A.game.ch && A.game.ch.best) || 0 },
  { id: 'goal', goal: a => a.answers * 11 >= dailyGoal() ? 1 : 0, text: () => 'Bata a meta de XP do dia', val: () => (A.game.days[dayKey()] || 0) >= dailyGoal() ? 1 : 0 },
  { id: 'focus', goal: (a, r) => [1, 2][r % 2], text: n => 'Conclua ' + n + (n === 1 ? ' ciclo de foco' : ' ciclos de foco'), val: () => F.day === dayKey() ? F.doneToday : 0 },
  { id: 'make', goal: (a, r) => A.pkgs.size ? [1, 3][r % 2] : 0, text: n => 'Crie ' + n + (n === 1 ? ' card' : ' cards'), val: () => (A.game.ch && A.game.ch.made) || 0 },
  { id: 'task', goal: () => 1, text: () => 'Conclua 1 tarefa da sua lista', val: () => (A.game.ch && A.game.ch.tasks) || 0 }
];
function chState(){
  const k = dayKey(), g = A.game;
  if (!g.ch || g.ch.day !== k) g.ch = { day: k, done: [], combo: 0, best: 0, made: 0, tasks: 0, picks: null, basis: -1 };
  return g.ch;
}
// Sorteia três desafios que cabem no dia e guarda as metas, para não mudarem enquanto você estuda.
// Se a quantidade de cards mudar (importou ou apagou um deck), sorteia de novo o que ainda não foi concluído.
function todaysChallenges(){
  const s = chState();
  if (!s.picks || s.basis !== A.cards.size) {
    const a = todayAvail(), h = hashStr('ch' + s.day), kept = (s.picks || []).filter(p => s.done.includes(p.id));
    const pool = CH_POOL.map((c, i) => ({ id: c.id, goal: c.goal(a, (h >>> (i * 3)) & 7) })).filter(p => p.goal > 0 && !kept.some(k => k.id === p.id));
    const picks = kept.slice();
    // havendo cards na fila, pelo menos um desafio é de estudo
    const study = pool.filter(p => ['ans', 'new', 'combo', 'goal'].includes(p.id));
    if (study.length && !picks.some(p => ['ans', 'new', 'combo', 'goal'].includes(p.id))) { const first = study[h % study.length]; picks.push(first); pool.splice(pool.indexOf(first), 1); }
    for (let i = 0; picks.length < 3 && pool.length; i++) picks.push(pool.splice((h >>> (i * 5 + 3)) % pool.length, 1)[0]);
    s.picks = picks; s.basis = A.cards.size;
    clearTimeout(gameTimer); gameTimer = setTimeout(() => Store.kvSet('game', A.game).catch(()=>{}), 250);
  }
  return s.picks.map(p => ({ c: CH_POOL.find(c => c.id === p.id), goal: p.goal })).filter(x => x.c);
}
function checkChallenges(){
  if (!A.game) return;
  const s = chState();
  for (const { c, goal } of todaysChallenges()) {
    if (s.done.includes(c.id) || c.val() < goal) continue;
    s.done.push(c.id);
    toast('Desafio concluído: ' + c.text(goal) + '. +' + CH_XP + ' XP.');
    addXp(CH_XP);
  }
}
function chAnswer(g){ const s = chState(); if (g > 1) { s.combo++; s.best = Math.max(s.best, s.combo); } else s.combo = 0; }
function drawChallenges(){
  const el = $('chBox'); if (!el || !A.game) return;
  const s = chState();
  el.innerHTML = '<div class="paper ch"><div class="head"><span>Desafios de hoje</span><span>+' + CH_XP + ' XP cada</span></div><ul>' + todaysChallenges().map(({ c, goal }) => {
    const done = s.done.includes(c.id), v = Math.min(goal, c.val());
    return '<li class="' + (done ? 'done' : '') + '"><span class="chk2" aria-hidden="true">' + (done ? '✓' : '') + '</span><span class="cht">' + esc(c.text(goal)) + '</span><span class="chv">' + (done ? 'feito' : v + ' / ' + goal) + '</span><span class="chbar"><i style="width:' + Math.round((done ? 1 : v / goal) * 100) + '%"></i></span></li>';
  }).join('') + '</ul></div>';
}

// ---------- provas por banca ----------
// Lê as tags banca::SIGLA_ANO (ex.: banca::SES-GO_2025) e agrupa por banca e por edição.
const DEFAULT_PINS = ['SES-GO', 'PSU-GO', 'SES-DF'];
const bancaPins = () => Array.isArray(A.prefs.bancaPins) ? A.prefs.bancaPins : DEFAULT_PINS;
function bancasOf(c){
  const out = [];
  for (const t of tagList(c)) {
    const m = t.match(/^banca::(.+?)(?:_(\d{4}))?$/i); if (!m) continue;
    if (/^sem_banca$/i.test(m[1])) { out.push({ b: '', y: '' }); continue; }
    out.push({ b: m[1].toUpperCase(), y: m[2] || '' });
  }
  return out;
}
// filtro de estudo: { b: 'SES-GO', y: '2025' } (y vazio = todas as edições); b vazio = sem banca
const matchBanca = (c, f) => bancasOf(c).some(x => x.b === f.b && (!f.y || x.y === f.y));
const bancaLabel = f => f.b ? f.b + (f.y ? ' ' + f.y : '') : 'Sem banca';

// ---------- estudo filtrado ----------
function tagsOfDeck(pkg){ const s = new Set(); for (const c of pkgCards(pkg)) if (!c.susp) for (const t of tagList(c)) s.add(t); return [...s].sort((x, y) => x.localeCompare(y, 'pt-BR')); }
function openFilterStudy(pkg){
  const prev = Object.assign({ path: '', kind: 'all', banca: '', tag: '', mode: 'due' }, A.prefs.filt || {});
  if (prev.banca && prev.banca.indexOf('|') < 0) prev.banca = '';
  const folders = allFolderPaths(pkg), tags = tagsOfDeck(pkg);
  const others = tags.filter(t => !/^banca::/i.test(t));
  const bmap = new Map(); for (const c of pkgCards(pkg)) if (!c.susp) for (const x of bancasOf(c)) if (x.b) { const s = bmap.get(x.b) || new Set(); if (x.y) s.add(x.y); bmap.set(x.b, s); }
  const pins = bancaPins(), pi = b => { const i = pins.indexOf(b); return i < 0 ? 999 : i; }, bnames = [...bmap.keys()].sort((x, y) => (pi(x) - pi(y)) || x.localeCompare(y, 'pt-BR'));
  const bancas = bnames;
  const hasErr = tags.some(t => norm(t) === 'caderno_de_erros');
  const opt = (v, txt, cur) => '<option value="' + esc(v) + '"' + (v === cur ? ' selected' : '') + '>' + esc(txt) + '</option>';
  $('fsHead').textContent = 'Estudo filtrado';
  $('fsBody').innerHTML =
    '<label class="lbl" for="ftPath">Pasta</label><select class="inp" id="ftPath">' + opt('', 'Todo o deck', prev.path) +
      folders.filter(f => f.length > 1).map(f => opt(f.join('::'), ' '.repeat(f.length - 2) + f[f.length - 1], prev.path)).join('') + '</select>' +
    '<label class="lbl" for="ftKind" style="margin-top:14px">Quais cards</label><select class="inp" id="ftKind">' +
      opt('all', 'Todos da pasta', prev.kind) + (hasErr ? opt('err', 'Caderno de erros', prev.kind) : '') + (bancas.length ? opt('banca', 'De uma banca', prev.kind) : '') +
      opt('leech', 'Os que mais erro (' + LEECH_MIN + ' erros ou mais)', prev.kind) + (others.length ? opt('tag', 'De uma tag', prev.kind) : '') + '</select>' +
    '<div id="ftBancaBox" hidden><label class="lbl" for="ftBanca" style="margin-top:14px">Banca</label><select class="inp" id="ftBanca">' + bnames.map(b => '<optgroup label="' + esc(b) + (pins.includes(b) ? ' ★' : '') + '">' + opt(b + '|', b + ' · todas as edições', prev.banca) + [...bmap.get(b)].sort().reverse().map(y => opt(b + '|' + y, b + ' ' + y, prev.banca)).join('') + '</optgroup>').join('') + '</select></div>' +
    '<div id="ftTagBox" hidden><label class="lbl" for="ftTag" style="margin-top:14px">Tag</label><select class="inp" id="ftTag">' + others.map(t => opt(t, t.replace(/_/g, ' '), prev.tag)).join('') + '</select></div>' +
    '<div class="lbl" style="margin-top:14px">Como estudar</div><div class="ftmode">' +
      '<label><input type="radio" name="ftMode" value="due"' + (prev.mode !== 'cram' ? ' checked' : '') + '><span><b>Só o que vence hoje</b><small>Conta no agendamento, como o estudo normal</small></span></label>' +
      '<label><input type="radio" name="ftMode" value="cram"' + (prev.mode === 'cram' ? ' checked' : '') + '><span><b>Treinar todos</b><small>Passa por todos do filtro, sem mudar as datas de revisão</small></span></label></div>' +
    '<p class="note" id="ftCount" aria-live="polite" style="margin-top:12px"></p>' +
    '<div class="stack"><button class="primary" id="ftGo">Começar</button><button class="textbtn" id="ftCancel" style="justify-self:center">Cancelar</button></div>';
  $('fsheet').hidden = false;
  const p = A.pkgs.get(pkg);
  const read = () => {
    const kind = $('ftKind').value, path = $('ftPath').value;
    const tag = kind === 'err' ? 'caderno_de_erros' : kind === 'tag' ? $('ftTag').value : null;
    const bv = kind === 'banca' ? ($('ftBanca').value || '|').split('|') : null;
    return { path, kind, tag, banca: bv ? { b: bv[0], y: bv[1] || '' } : null, leech: kind === 'leech', mode: document.querySelector('input[name=ftMode]:checked').value, bancaSel: $('ftBanca').value, tagSel: $('ftTag').value };
  };
  const upd = () => {
    const f = read();
    $('ftBancaBox').hidden = f.kind !== 'banca'; $('ftTagBox').hidden = f.kind !== 'tag';
    const pathArr = f.path ? f.path.split('::') : null;
    const list = pkgCards(pkg).filter(c => !c.susp && inPath(c, p, pathArr) && (!f.tag || hasTag(c, f.tag)) && (!f.banca || matchBanca(c, f.banca)) && (!f.leech || isLeech(c)));
    const k = countsFor(list, pkg), due = k.n + k.l + k.r;
    $('ftCount').textContent = list.length ? list.length + (list.length === 1 ? ' card nesse filtro' : ' cards nesse filtro') + ' · ' + (due ? due + ' para hoje' : 'nenhum vence hoje') + '.' : 'Nenhum card nesse filtro.';
    $('ftGo').disabled = !list.length || (f.mode === 'due' && !due);
    $('ftGo').textContent = !list.length ? 'Nada nesse filtro' : f.mode === 'due' && !due ? 'Nada vence hoje · escolha Treinar todos' : f.mode === 'cram' ? 'Treinar ' + list.length + (list.length === 1 ? ' card' : ' cards') : 'Estudar ' + due + (due === 1 ? ' card' : ' cards');
  };
  for (const el of $('fsBody').querySelectorAll('select, input')) el.addEventListener('change', upd);
  upd();
  $('ftCancel').addEventListener('click', closeFolderSheet);
  $('ftGo').addEventListener('click', () => {
    const f = read();
    A.prefs.filt = { path: f.path, kind: f.kind, banca: f.bancaSel, tag: f.tagSel, mode: f.mode }; savePrefs();
    closeFolderSheet();
    startStudy({ pkg, path: f.path ? f.path.split('::') : null, tag: f.tag || null, banca: f.banca || undefined, leech: f.leech || undefined, cram: f.mode === 'cram' || undefined });
  });
}
$('filterBtn').addEventListener('click', () => openFilterStudy(curDeck()));

// ---------- tela: provas por banca ----------
function bancaTree(pkg){
  const now = Date.now(), cutoff = nextCutoff(now), map = new Map();
  const add = (b, y, c, t) => {
    const e = map.get(b) || { b, total: 0, due: 0, ids: [], years: new Map() };
    e.total++; if (t === 'l' || t === 'r') e.due++; e.ids.push(c.id);
    if (y) { const ye = e.years.get(y) || { y, total: 0, due: 0, ids: [] }; ye.total++; if (t === 'l' || t === 'r') ye.due++; ye.ids.push(c.id); e.years.set(y, ye); }
    map.set(b, e);
  };
  for (const c of pkgCards(pkg)) {
    if (c.susp) continue;
    const bs = bancasOf(c); if (!bs.length) continue;
    const t = classify(c, now, cutoff), seen = new Set();
    for (const x of bs) { const k = x.b + '|' + x.y; if (seen.has(k)) continue; seen.add(k); add(x.b, x.y, c, t); }
  }
  return map;
}
async function bancaAccuracy(pkg){
  const since = Date.now() - 180 * DAY, byCard = new Map();
  for (const r of await Store.getByIndex('revlog', pkg)) { if (r.id < since) continue; const e = byCard.get(r.cid) || [0, 0]; e[0]++; if (r.ease > 1) e[1]++; byCard.set(r.cid, e); }
  return ids => { let n = 0, ok = 0; for (const id of ids) { const e = byCard.get(id); if (e) { n += e[0]; ok += e[1]; } } return { n, ok }; };
}
let BV = { pkg: null };
RENDER.bancas = async function(params){
  const p = A.pkgs.get(params.pkg);
  if (!p) { go('home', {}, { reset:true }); return; }
  show('bancas', 'Provas por banca', true);
  BV.pkg = p.id;
  const map = bancaTree(p.id), acc = await bancaAccuracy(p.id), pins = bancaPins();
  const star = (b, on) => '<button class="bstar" data-pin="' + esc(b) + '" aria-pressed="' + on + '" aria-label="' + (on ? 'Tirar ' : 'Fixar ') + esc(b) + (on ? ' das prioritárias' : ' nas prioritárias') + '"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9L12 16.9l-5.2 2.8 1-5.9-4.3-4.1 5.9-.8z"/></svg></button>';
  const accTxt = ids => { const r = acc(ids); return r.n >= 10 ? Math.round(r.ok / r.n * 100) + '% de acerto' : r.n ? 'poucas respostas' : 'sem respostas ainda'; };
  const accCls = ids => { const r = acc(ids); if (r.n < 10) return ''; const v = r.ok / r.n; return v < 0.8 ? ' bad' : v < 0.9 ? ' warn' : ' ok'; };
  const card = e => {
    const on = pins.includes(e.b), ys = [...e.years.values()].sort((x, y) => y.y.localeCompare(x.y));
    return '<li class="bcard"><div class="bhead"><button class="bmain" data-b="' + esc(e.b) + '" data-y=""><b>' + esc(e.b) + '</b><span>' + e.total + (e.total === 1 ? ' card' : ' cards') + (e.due ? ' · <i class="l">' + e.due + ' para hoje</i>' : '') + ' · <i class="acc' + accCls(e.ids) + '">' + accTxt(e.ids) + '</i></span></button>' + star(e.b, on) + '</div>' +
      (ys.length ? '<div class="byears">' + ys.map(y => '<button class="ychip' + (y.due ? ' due' : '') + '" data-b="' + esc(e.b) + '" data-y="' + y.y + '" aria-label="' + esc(e.b + ' ' + y.y + ': ' + y.total + ' cards' + (y.due ? ', ' + y.due + ' para hoje' : '')) + '">' + y.y + ' <small>' + y.total + '</small></button>').join('') + '</div>' : '') + '</li>';
  };
  const all = [...map.values()].filter(e => e.b), mine = all.filter(e => pins.includes(e.b)).sort((x, y) => pins.indexOf(x.b) - pins.indexOf(y.b)), rest = all.filter(e => !pins.includes(e.b)).sort((x, y) => y.total - x.total || x.b.localeCompare(y.b, 'pt-BR'));
  const none = map.get('');
  let html = '';
  if (!all.length) html = '<p class="note" style="margin-top:18px">Nenhum card deste deck tem tag de banca ainda. Os cards de questão usam o formato <b>banca::SIGLA_ANO</b> (ex.: banca::SES-GO_2025).</p>';
  else {
    html += '<p class="sectionlabel">Prioritárias</p>' + (mine.length ? '<ul class="blist">' + mine.map(card).join('') + '</ul>' : '<p class="note">Nenhuma ainda. Toque na estrela de uma banca para fixar aqui.</p>');
    const pinnedNoCards = pins.filter(b => !map.has(b));
    if (pinnedNoCards.length) html += '<p class="note">' + esc(pinnedNoCards.join(', ')) + (pinnedNoCards.length === 1 ? ' ainda não tem' : ' ainda não têm') + ' cards neste deck.</p>';
    if (rest.length) html += '<details class="bmore"' + (mine.length ? '' : ' open') + '><summary>Outras bancas (' + rest.length + ')</summary><ul class="blist">' + rest.map(card).join('') + '</ul></details>';
    if (none) html += '<ul class="blist" style="margin-top:14px"><li class="bcard"><div class="bhead"><button class="bmain" data-b="" data-y=""><b>Sem banca</b><span>' + none.total + (none.total === 1 ? ' card' : ' cards') + (none.due ? ' · <i class="l">' + none.due + ' para hoje</i>' : '') + '</span></button></div></li></ul>';
    html += '<p class="note" style="margin-top:14px">Toque numa banca para estudar todas as edições, ou num ano para estudar só aquela prova. O ponto vermelho marca o ano que tem card para hoje. Acerto = suas respostas nos cards dessa banca nos últimos 6 meses.</p>';
  }
  $('bancaBody').innerHTML = html;
};
function openBancaStudy(pkg, f){
  const p = A.pkgs.get(pkg), list = pkgCards(pkg).filter(c => !c.susp && matchBanca(c, f));
  const k = countsFor(list, pkg), due = k.n + k.l + k.r;
  $('fsHead').textContent = bancaLabel(f) + (f.b && !f.y ? ' · todas as edições' : '');
  $('fsBody').innerHTML = '<p class="note" style="margin:0 0 14px">' + list.length + (list.length === 1 ? ' card' : ' cards') + ' · ' + (due ? due + ' para hoje' : 'nenhum vence hoje') + '.</p><div class="stack" style="margin-top:0">' +
    '<button class="primary" data-bs="due"' + (due ? '' : ' disabled') + '>' + (due ? 'Estudar ' + due + ' para hoje' : 'Nada vence hoje') + '</button>' +
    '<button class="secondary" data-bs="cram"' + (list.length ? '' : ' disabled') + '>Treinar todos (' + list.length + '), sem mudar as revisões</button>' +
    '<button class="textbtn" data-bs="close" style="justify-self:center">Cancelar</button></div>';
  $('fsheet').hidden = false;
  $('fsBody').querySelectorAll('[data-bs]').forEach(b => b.addEventListener('click', () => {
    const m = b.dataset.bs; closeFolderSheet(); if (m === 'close') return;
    startStudy({ pkg, banca: f, cram: m === 'cram' || undefined });
  }));
}
$('bancaBody').addEventListener('click', e => {
  const s = e.target.closest('[data-pin]');
  if (s) {
    const b = s.dataset.pin, pins = bancaPins().slice(), i = pins.indexOf(b);
    if (i >= 0) pins.splice(i, 1); else pins.push(b);
    A.prefs.bancaPins = pins; savePrefs();
    toast(i >= 0 ? b + ' saiu das prioritárias.' : b + ' agora é prioritária.');
    RENDER.bancas({ pkg: BV.pkg, back: true }); return;
  }
  const t = e.target.closest('[data-b]'); if (!t) return;
  openBancaStudy(BV.pkg, { b: t.dataset.b, y: t.dataset.y || '' });
});
$('bancasBtn').addEventListener('click', () => go('bancas', { pkg: curDeck() }));

// ---------- mover entre decks ----------
// Leva uma pasta (ou o deck inteiro) para dentro de outro deck, ou para um deck novo.
// Cards, notas, imagens, progresso e histórico vão junto. Quando é o deck inteiro, fica
// guardado um apelido: um .apkg importado depois com o nome antigo cai no lugar novo.
//   sp/srcPath: de onde sai (srcPath = [nome do deck] para o deck inteiro)
//   dp/dstPath: deck e pasta de destino; dp = null cria um deck novo chamado newName
//   rootName: nome que a pasta levada passa a ter (padrão: o mesmo)
async function moveSubtree(sp, srcPath, dp, dstPath, newName, rootName){
  const S = A.pkgs.get(sp), whole = srcPath.length === 1, now = Date.now();
  const sk = srcPath.join('::'), under = ps => ps === sk || ps.startsWith(sk + '::');
  let D;
  if (dp) D = A.pkgs.get(dp);
  else {
    const id = 'p' + hashStr(newName).toString(36);
    if (A.pkgs.has(id) && id !== sp) throw new Error('Já existe um deck chamado ' + newName + '.');
    D = { id: id === sp ? 'p' + hashStr(newName + '\x1f' + now).toString(36) : id, name: newName, notetypes: {}, decks: {}, customDecks: {}, ankiPaths: {}, importedAt: now, count: 0, hist: {}, ntUse: {} };
  }
  ensureAnkiPaths(S); ensureAnkiPaths(D);
  D.customDecks = D.customDecks || {}; S.customDecks = S.customDecks || {};
  const allS = pkgCards(sp), moving = allS.filter(c => under(deckPathStr(sp, c.did)));
  const mvIds = new Set(moving.map(c => c.id));
  // uma nota só vai se todos os cards dela vão (cards irmãos ficam juntos)
  const stay = new Set(allS.filter(c => !mvIds.has(c.id)).map(c => c.nid));
  const cardsGo = moving.filter(c => !stay.has(c.nid)), goIds = new Set(cardsGo.map(c => c.id)), nidsGo = new Set(cardsGo.map(c => c.nid));
  const notesS = await Store.getByIndex('notes', sp), notesGo = notesS.filter(n => nidsGo.has(n.id));
  // pastas
  const fix = path => { const rest = path.slice(srcPath.length - 1); if (rootName) rest[0] = rootName; return dstPath.concat(rest); };
  const byPath = new Map(Object.entries(D.decks).map(([d, p]) => [p.join('::'), d]));
  const didMap = {};
  for (const did of Object.keys(S.decks)) {
    const path = S.decks[did]; if (!under(path.join('::'))) continue;
    const np = fix(path), twin = byPath.get(np.join('::'));
    let nd = twin;
    if (!nd) { nd = D.decks[did] ? 'm' + did : did; D.decks[nd] = np; byPath.set(np.join('::'), nd); D.ankiPaths[nd] = (S.ankiPaths && S.ankiPaths[did]) || path.slice(); D.customDecks[nd] = { path: np, u: now, anki: !(S.customDecks[did] && !S.customDecks[did].anki) }; }
    didMap[did] = nd;
    delete S.decks[did];
    if (!whole) S.customDecks[did] = { path, u: now, del: true, anki: !(S.customDecks[did] && !S.customDecks[did].anki) };
  }
  // tipos de nota (se já existir um diferente com o mesmo id, ganha um id novo)
  const midMap = {};
  for (const n of notesGo) {
    if (n.mid in midMap) continue;
    const nt = S.notetypes[n.mid]; if (!nt) { midMap[n.mid] = n.mid; continue; }
    if (!D.notetypes[n.mid] || JSON.stringify(D.notetypes[n.mid]) === JSON.stringify(nt)) { D.notetypes[n.mid] = nt; midMap[n.mid] = n.mid; }
    else { const nm = n.mid + 'x' + hashStr(sp).toString(36); D.notetypes[nm] = nt; midMap[n.mid] = nm; }
  }
  // imagens e áudios usados pelas notas que vão (nome repetido com conteúdo diferente ganha prefixo)
  const mediaS = await Store.getByIndex('media', sp), mediaD = dp ? await Store.getByIndex('media', D.id) : [];
  const haveD = new Map(mediaD.map(m => [m.key.slice(D.id.length + 1), m]));
  const text = notesGo.map(n => n.flds.join('\x1f')).join('\x1e');
  const rename = {}, mediaOut = [];
  for (const m of mediaS) {
    const name = m.key.slice(sp.length + 1); if (!whole && !text.includes(name)) continue;
    const ex = haveD.get(name);
    if (ex && ex.blob && m.blob && ex.blob.size === m.blob.size) continue;
    const nn = ex ? hashStr(sp).toString(36) + '_' + name : name;
    if (ex) rename[name] = nn;
    mediaOut.push({ key: D.id + '/' + nn, pkg: D.id, blob: m.blob, local: m.local });
  }
  const esc_ = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const n of notesGo) {
    n.pkg = D.id; n.mid = midMap[n.mid] || n.mid;
    for (const [o, nn] of Object.entries(rename)) n.flds = n.flds.map(f => f.replace(new RegExp('(src=["\']?|\\[sound:)' + esc_(o), 'g'), '$1' + nn));
  }
  for (const c of cardsGo) { c.pkg = D.id; c.did = didMap[c.did] || c.did; }
  const revGo = (await Store.getByIndex('revlog', sp)).filter(r => goIds.has(r.cid)); for (const r of revGo) r.pkg = D.id;
  // regras de pasta e apelidos para importações futuras
  if (whole) {
    const pre = dstPath.join('::');
    const pfx = s => pre ? pre + '::' + s : s;
    D.renames = (D.renames || []).concat((S.renames || []).map(r => ({ from: pfx(r.from), to: pfx(r.to) })));
    if (rootName && rootName !== S.name) D.renames.push({ from: pfx(S.name), to: pfx(rootName) });
    const al = Object.assign({}, A.aliases);
    for (const k in al) if (al[k].pkg === sp) al[k] = { pkg: D.id, prefix: dstPath.concat(al[k].prefix) };
    al[S.name] = { pkg: D.id, prefix: dstPath.slice() };
    if (rootName && rootName !== S.name) al[S.name].rename = rootName;
    A.aliases = al; await Store.kvSet('aliases', al);
    // estatísticas e caderno de erros passam para o destino
    const st = A.stats[sp] || {}, dt = A.stats[D.id] || (A.stats[D.id] = {});
    for (const d in st) { const x = dt[d] || [0,0,0,0,0]; dt[d] = x.map((v, i) => v + (st[d][i] || 0)); }
    delete A.stats[sp]; await Store.kvSet('stats', A.stats);
    if (A.daily.n && A.daily.n[sp]) { A.daily.n[D.id] = (A.daily.n[D.id] || 0) + A.daily.n[sp]; delete A.daily.n[sp]; await Store.kvSet('daily', A.daily); }
    const errs = (await Store.getAll('errors')).filter(e => e.pkg === sp); for (const e of errs) e.pkg = D.id; await Store.putMany('errors', errs);
  }
  D.count = (dp ? pkgCards(D.id).length : 0) + cardsGo.length;
  await Store.putMany('pkgs', [D]);
  await Store.putMany('notes', notesGo); await Store.putMany('cards', cardsGo); await Store.putMany('media', mediaOut); await Store.putMany('revlog', revGo);
  A.pkgs.set(D.id, D); A.noteCache.delete(D.id); A.noteCache.delete(sp);
  if (whole && cardsGo.length === allS.length) { await Store.removePkg(sp); A.pkgs.delete(sp); }
  else { S.count = pkgCards(sp).length; await Store.putMany('pkgs', [S]); }
  R.decksDirty = true; scheduleSync();
  return { moved: cardsGo.length, left: moving.length - cardsGo.length, pkg: D.id };
}
function movePreview(sp, srcPath, dstPath, rootName){
  const p = A.pkgs.get(sp); const sub = allFolderPaths(sp).filter(f => f.join('::').startsWith(srcPath.join('::') + '::') && f.length === srcPath.length + 1)[0];
  const head = dstPath.concat([rootName || srcPath[srcPath.length - 1]]);
  return head.join(' › ') + (sub ? ' › ' + sub[sub.length - 1] : '');
}
function openDeckMove(pkg){
  const p = A.pkgs.get(pkg), others = [...A.pkgs.values()].filter(x => x.id !== pkg);
  const dests = []; for (const o of others) for (const f of allFolderPaths(o.id)) dests.push({ pkg: o.id, path: f });
  $('fsHead').textContent = 'Mover o deck ' + p.name;
  $('fsBody').innerHTML =
    '<div class="ftmode">' +
      '<label><input type="radio" name="mdKind" value="into"' + (dests.length ? ' checked' : ' disabled') + '><span><b>Para dentro de outro deck</b><small>' + (dests.length ? 'O ' + esc(p.name) + ' vira uma pasta dele' : 'Você ainda não tem outro deck') + '</small></span></label>' +
      '<label><input type="radio" name="mdKind" value="wrap"' + (dests.length ? '' : ' checked') + '><span><b>Para dentro de uma pasta nova</b><small>Cria a pasta e coloca o ' + esc(p.name) + ' dentro dela</small></span></label></div>' +
    '<div id="mdIntoBox"><label class="lbl" for="mdDest" style="margin-top:14px">Dentro de</label><select class="inp" id="mdDest">' +
      others.map(o => '<optgroup label="' + esc(o.name) + '">' + dests.filter(d => d.pkg === o.id).map(d => '<option value="' + dests.indexOf(d) + '">' + esc(' '.repeat(d.path.length - 1) + d.path[d.path.length - 1]) + '</option>').join('') + '</optgroup>').join('') + '</select></div>' +
    '<div id="mdWrapBox" hidden><label class="lbl" for="mdWrap" style="margin-top:14px">Nome da pasta nova</label><input class="inp" id="mdWrap" placeholder="Ex.: Residência" autocomplete="off"></div>' +
    '<p class="note" id="mdPrev" style="margin-top:12px"></p>' +
    '<p class="note">Cards, imagens, progresso e histórico vão junto. Se você importar depois um .apkg do ' + esc(p.name) + ', os cards caem no lugar novo.</p>' +
    '<div class="stack"><button class="primary" id="mdGo">Mover deck</button><button class="textbtn" id="mdCancel" style="justify-self:center">Cancelar</button></div>';
  $('fsheet').hidden = false;
  const kind = () => document.querySelector('input[name=mdKind]:checked').value;
  const upd = () => {
    const k = kind(); $('mdIntoBox').hidden = k !== 'into'; $('mdWrapBox').hidden = k !== 'wrap';
    const name = $('mdWrap').value.trim();
    const dst = k === 'into' ? dests[Number($('mdDest').value)].path : name ? [name] : null;
    $('mdPrev').textContent = dst ? 'Fica assim: ' + movePreview(pkg, [p.name], dst) : 'Escreva o nome da pasta nova.';
    $('mdGo').disabled = !dst;
  };
  for (const el of $('fsBody').querySelectorAll('input, select')) el.addEventListener(el.tagName === 'INPUT' && el.type === 'text' || el.id === 'mdWrap' ? 'input' : 'change', upd);
  upd();
  $('mdCancel').addEventListener('click', closeFolderSheet);
  $('mdGo').addEventListener('click', async () => {
    try {
      let r;
      if (kind() === 'into') { const d = dests[Number($('mdDest').value)]; r = await moveSubtree(pkg, [p.name], d.pkg, d.path.slice()); }
      else { const name = $('mdWrap').value.trim().replace(/\s*(::|\/)\s*/g, ' '); r = await moveSubtree(pkg, [p.name], null, [name], name); }
      closeFolderSheet(); toast(p.name + ' agora está em ' + A.pkgs.get(r.pkg).name + ' (' + plural(r.moved, 'card', 'cards') + ').');
      go('deck', { pkg: r.pkg }, { reset: true });
    } catch(e) { toast((e && e.message) || 'Não consegui mover.'); }
  });
}
$('moveDeckBtn').addEventListener('click', () => openDeckMove(curDeck()));

// ---------- juntar pastas ----------
// Leva os cards de uma pasta (e das subpastas) para outra que já existe. Fica guardada uma regra,
// para que um .apkg importado depois, com o nome antigo, caia direto na pasta nova.
async function mergeFolder(pkg, oldPath, newPath){
  const p = A.pkgs.get(pkg), ok = oldPath.join('::'), nk = newPath.join('::');
  if (ok === nk || nk.startsWith(ok + '::')) return 0;
  const inOld = c => { const ps = deckPathStr(pkg, c.did); return ps === ok || ps.startsWith(ok + '::'); };
  const total = pkgCards(pkg).filter(inOld).length;
  ensureAnkiPaths(p);
  p.customDecks = p.customDecks || {};
  const now = Date.now(), byPath = new Map();
  for (const did in p.decks) { const ps = p.decks[did].join('::'); if (ps !== ok && !ps.startsWith(ok + '::')) byPath.set(ps, did); }
  const remap = {};
  for (const did of Object.keys(p.decks)) {
    const path = p.decks[did], ps = path.join('::');
    if (ps !== ok && !ps.startsWith(ok + '::')) continue;
    const np = newPath.concat(path.slice(oldPath.length)), target = byPath.get(np.join('::'));
    const cd = p.customDecks[did];
    if (target) {
      remap[did] = target; delete p.decks[did];
      p.customDecks[did] = Object.assign({}, cd, { path: np, u: now, anki: !cd || !!cd.anki, del: true, mergedInto: target });
    } else {
      p.decks[did] = np; byPath.set(np.join('::'), did);
      p.customDecks[did] = cd && !cd.anki ? { path: np, u: now } : { path: np, u: now, anki: true };
    }
  }
  p.renames = (p.renames || []).filter(r => r.from !== ok).concat([{ from: ok, to: nk }]);
  const moved = [];
  for (const c of pkgCards(pkg)) if (remap[c.did]) { c.did = remap[c.did]; moved.push(c); }
  await Store.putMany('cards', moved);
  await Store.putMany('pkgs', [p]);
  R.decksDirty = true; scheduleSync();
  return total;
}
// Aplicada na importação: cards que chegam numa pasta já juntada ou renomeada vão para o lugar novo.
function applyFolderRules(pkg, lists, old){
  const remap = {};
  for (const did in pkg.customDecks || {}) { const cd = pkg.customDecks[did]; if (cd.mergedInto && pkg.decks[cd.mergedInto]) { remap[did] = cd.mergedInto; delete pkg.decks[did]; } }
  const rules = pkg.renames || [];
  if (rules.length) for (const did of Object.keys(pkg.decks)) {
    if (pkg.customDecks && pkg.customDecks[did]) continue;
    let ps = pkg.decks[did].join('::'), changed = false;
    for (const r of rules) if (ps === r.from || ps.startsWith(r.from + '::')) { ps = r.to + ps.slice(r.from.length); changed = true; }
    if (!changed) continue;
    const twin = Object.keys(pkg.decks).find(d => d !== did && pkg.decks[d].join('::') === ps);
    if (twin) { remap[did] = twin; delete pkg.decks[did]; } else pkg.decks[did] = ps.split('::');
  }
  // pasta que chegou com id novo mas com o mesmo caminho de uma que já existe: vira uma só
  const keep = new Map();
  for (const did of Object.keys(pkg.decks)) {
    const ps = pkg.decks[did].join('::'), k = keep.get(ps);
    if (!k) { keep.set(ps, did); continue; }
    const winner = old && old.decks[k] ? k : old && old.decks[did] ? did : k, loser = winner === k ? did : k;
    remap[loser] = winner; delete pkg.decks[loser]; keep.set(ps, winner);
  }
  for (const d in remap) { let t = remap[d]; while (remap[t]) t = remap[t]; remap[d] = t; }
  for (const list of lists) for (const c of list) if (remap[c.did]) c.did = remap[c.did];
}
// Pastas irmãs que parecem a mesma grande área (ex.: Clinica e Clinica Medica).
function similarFolders(pkg){
  const groups = new Map(), counts = new Map();
  for (const c of pkgCards(pkg)) { const ps = deckPathStr(pkg, c.did).split('::'); if (ps.length < 2) continue; const k = ps.slice(0, 2).join('::'); counts.set(k, (counts.get(k) || 0) + 1); }
  for (const f of allFolderPaths(pkg)) {
    if (f.length !== 2) continue;
    const key = areaOfPath([f[1]]).key; if (!key) continue;
    const g = groups.get(key) || []; g.push({ path: f, n: counts.get(f.join('::')) || 0 }); groups.set(key, g);
  }
  const dismissed = (A.prefs.simDismiss || {})[pkg] || [];
  return [...groups.values()].filter(g => g.length > 1).map(g => {
    const score = x => g.filter(y => y !== x && norm(x.path[1]).includes(norm(y.path[1]))).length;
    const target = g.slice().sort((x, y) => score(y) - score(x) || y.n - x.n)[0];
    return { target, others: g.filter(x => x !== target) };
  }).filter(s => !dismissed.includes(s.target.path.join('::') + '|' + s.others.map(o => o.path.join('::')).sort().join('|')));
}
function drawSimilar(pkg){
  const box = $('simBox'); const list = similarFolders(pkg);
  box.hidden = !list.length; if (!list.length) { box.innerHTML = ''; return; }
  box.innerHTML = '<div class="head"><span>Pastas parecidas</span></div><div class="body">' + list.map((s, i) =>
    '<div class="simrow"><p>' + s.others.map(o => '<b>' + esc(o.path[1]) + '</b> (' + o.n + ')').join(' e ') + ' parece' + (s.others.length > 1 ? 'm' : '') + ' a mesma área que <b>' + esc(s.target.path[1]) + '</b> (' + s.target.n + ').</p>' +
    '<div class="row2"><button class="secondary" data-sdis="' + i + '">Deixar assim</button><button class="primary" data-smerge="' + i + '">Juntar em ' + esc(s.target.path[1]) + '</button></div></div>').join('') +
    '<p class="note" style="margin:10px 0 0">Subpastas com o mesmo nome viram uma só. O progresso dos cards não muda.</p></div>';
  box._list = list;
}
$('simBox').addEventListener('click', async e => {
  const pkg = curDeck(), list = $('simBox')._list || [];
  const d = e.target.closest('[data-sdis]');
  if (d) { const s = list[Number(d.dataset.sdis)]; A.prefs.simDismiss = A.prefs.simDismiss || {}; (A.prefs.simDismiss[pkg] = A.prefs.simDismiss[pkg] || []).push(s.target.path.join('::') + '|' + s.others.map(o => o.path.join('::')).sort().join('|')); savePrefs(); drawSimilar(pkg); return; }
  const m = e.target.closest('[data-smerge]'); if (!m) return;
  const s = list[Number(m.dataset.smerge)];
  if (m.dataset.armed !== '1') { m.dataset.armed = '1'; m.textContent = 'Toque de novo para juntar'; return; }
  let n = 0; for (const o of s.others) n += await mergeFolder(pkg, o.path, s.target.path);
  toast(n + (n === 1 ? ' card foi' : ' cards foram') + ' para ' + s.target.path[1] + '.');
  RENDER.deck({ pkg, back: true });
});

// ---------- deck ----------
function deckTree(pkg){
  const p = A.pkgs.get(pkg), cards = pkgCards(pkg);
  const now = Date.now(), cutoff = nextCutoff(now);
  const nodes = new Map(); const keyOf = path => path.join('\x1f');
  for (const did in p.decks) { const path = p.decks[did]; for (let i = 1; i <= path.length; i++) { const k = keyOf(path.slice(0, i)); if (!nodes.has(k)) nodes.set(k, { path: path.slice(0, i), n:0, l:0, r:0, total:0 }); } }
  for (const c of cards) {
    const path = p.decks[c.did] || ['Sem nome']; const t = classify(c, now, cutoff);
    for (let i = 1; i <= path.length; i++) { const node = nodes.get(keyOf(path.slice(0, i))); if (!node) continue; node.total++; if (t) node[t]++; }
  }
  const left = Math.max(0, A.prefs.newPerDay - newDone(pkg));
  const customKeys = new Set(Object.entries(p.customDecks || {}).filter(([, d]) => !d.del).map(([, d]) => keyOf(d.path)));
  const keep = n => n.total > 0 || [...customKeys].some(k => k === keyOf(n.path) || k.startsWith(keyOf(n.path) + '\x1f'));
  const list = [...nodes.values()].filter(keep).sort((a,b) => cmpPath(a.path, b.path));
  for (const n of list) n.n = Math.min(n.n, left);
  return list;
}
RENDER.deck = function(params){
  { const top = NAV[NAV.length - 1]; if (top && top.name === 'manage') return RENDER.manage(Object.assign({}, top.params, params)); }
  const p = A.pkgs.get(params.pkg);
  if (!p) { go('home', {}, { reset:true }); return; }
  show('deck', p.name, true);
  const tree = deckTree(p.id);
  const k = countsFor(pkgCards(p.id), p.id);
  const has = k.n + k.l + k.r;
  $('studyAllBtn').disabled = !has; $('studyAllBtn').textContent = has ? 'Estudar' : 'Nada para hoje';
  $('orderBox').hidden = !has; if (has) drawOrder(k);
  drawTree(p.id, tree);
  { const bt = bancaTree(p.id), nb = [...bt.keys()].filter(Boolean).length, due = [...bt.values()].filter(e => e.b).reduce((s, e) => s + e.due, 0);
    $('bancasRow').hidden = !nb; $('bancasSub').textContent = nb + (nb === 1 ? ' banca' : ' bancas') + (due ? ' · ' + due + ' para hoje' : ''); }
  // avisos que moram em Gerenciar deck aparecem no subtítulo do botão
  const notes = [], sim = similarFolders(p.id).length;
  if (p.pending) notes.push(plural(p.pending, 'card para levar ao Anki', 'cards para levar ao Anki'));
  if (sim) notes.push(plural(sim, 'par de pastas parecidas', 'pares de pastas parecidas'));
  $('manageSub').textContent = notes.length ? notes.join(' · ') : 'Exportar, atualizar, mover, pastas, apagar';
  $('manageSub').classList.toggle('warnsub', !!notes.length);
};
RENDER.manage = function(params){
  const p = A.pkgs.get(params.pkg);
  if (!p) { go('home', {}, { reset:true }); return; }
  show('manage', 'Gerenciar ' + p.name, true);
  drawSimilar(p.id);
  const reviewed = phoneReviewed(p).length, nMoves = pendingMoves(p).length;
  $('progressBox').hidden = !reviewed && !nMoves;
  $('progressText').textContent = [reviewed ? (reviewed === 1 ? '1 card revisado aqui.' : reviewed + ' cards revisados aqui.') : '', nMoves ? (nMoves === 1 ? '1 pasta do Anki foi movida ou renomeada aqui.' : nMoves + ' pastas do Anki foram movidas ou renomeadas aqui.') : ''].filter(Boolean).join(' ') + ' O arquivo leva isso para o Anki do computador.' +
    (p.progressExportedAt ? ' Última exportação em ' + new Date(p.progressExportedAt).toLocaleDateString('pt-BR') + '.' : '') +
    (p.pending ? ' Antes, exporte os cards novos acima e importe no Anki: o progresso deles só entra depois que eles existirem lá.' : '');
  $('exportBox').hidden = !p.pending;
  $('exportText').textContent = p.pending === 1 ? '1 card criado ou editado aqui ainda não está no Anki do computador.' : p.pending + ' cards criados ou editados aqui ainda não estão no Anki do computador.';
  $('deckMeta').textContent = p.count + (p.count === 1 ? ' card. ' : ' cards. ') + (p.scratch ? 'Criado aqui em ' : 'Importado em ') + new Date(p.importedAt).toLocaleDateString('pt-BR') + '.';
  if (APKG.pkg !== p.id) resetApkg();
  resetDelete();
};
$('subtree').addEventListener('click', e => {
  const tree = $('subtree')._tree; if (!tree) return;
  const t = e.target.closest('[data-tog]');
  if (t) { const k = tree[Number(t.dataset.tog)].path.join('\x1f'); const ex = expandedSet(curDeck(), tree); if (ex.has(k)) ex.delete(k); else ex.add(k); saveExpanded(curDeck(), ex); drawTree(curDeck(), tree); return; }
  const m = e.target.closest('[data-more]');
  if (m) { openFolderActions(curDeck(), tree[Number(m.dataset.more)]); return; }
  const b = e.target.closest('[data-i]'); if (!b) return;
  const node = tree[Number(b.dataset.i)];
  if (!node.total) { openFolderActions(curDeck(), node); return; }
  startStudy({ pkg: curDeck(), path: node.path });
});
$('newFolderBtn').addEventListener('click', () => { const pkg = curDeck(); const roots = deckTree(pkg).filter(n => n.path.length === 1); openFolderCreate(pkg, roots.length === 1 ? roots[0].path : [], did => { revealDeck(pkg, did); RENDER.deck({ pkg, back:true }); }); });
$('studyAllBtn').addEventListener('click', () => startStudy({ pkg: curDeck() }));
$('manageBtn').addEventListener('click', () => go('manage', { pkg: curDeck() }));

$('browseBtn').addEventListener('click', () => go('browse', { pkg: curDeck(), fresh:true }));
$('wrongBtnDeck').addEventListener('click', () => go('wrong', { pkg: curDeck(), fresh:true }));
$('exportBtn').addEventListener('click', () => exportPending(curDeck()));
$('progressBtn').addEventListener('click', () => exportProgress(curDeck()));
function resetDelete(){}
$('deleteBtn').addEventListener('click', async () => {
  const pkg = curDeck(), p = A.pkgs.get(pkg); if (!p) return;
  const n = pkgCards(pkg).length;
  const ok = await confirmDelete({
    title: 'Apagar o deck “' + p.name + '”?',
    message: 'Saem deste aparelho ' + plural(n, 'card', 'cards') + ', as pastas e as imagens deste deck. Não dá para desfazer aqui; o progresso fica guardado e volta se você importar o deck de novo.',
    confirm: 'Apagar deck', backupTip: true
  });
  if (!ok) return;
  await Store.removePkg(pkg);
  for (const [id, c] of A.cards) if (c.pkg === pkg) A.cards.delete(id);
  A.pkgs.delete(pkg); A.noteCache.delete(pkg);
  toast('Deck apagado. O progresso continua guardado caso você importe de novo.');
  go('home', {}, { reset:true });
});

// ---------- tags ----------
RENDER.tags = function(params){
  const p = A.pkgs.get(params.pkg);
  show('tags', 'Tags de ' + p.name, true);
  const now = Date.now(), cutoff = nextCutoff(now);
  const map = new Map();
  for (const c of pkgCards(p.id)) {
    if (c.susp) continue;
    const t = classify(c, now, cutoff);
    const seen = new Set();
    for (const tag of tagList(c)) {
      const parts = tag.split('::');
      for (let i = 1; i <= parts.length; i++) {
        const k = parts.slice(0, i).join('::'); if (seen.has(k)) continue; seen.add(k);
        const e = map.get(k) || { tag: k, depth: i - 1, total: 0, due: 0 };
        e.total++; if (t === 'l' || t === 'r') e.due++;
        map.set(k, e);
      }
    }
  }
  $('tagList')._all = [...map.values()].sort((a,b) => a.tag.localeCompare(b.tag, 'pt-BR'));
  if (!params.back) $('tagSearch').value = '';
  drawTags();
};
function drawTags(){
  const q = norm($('tagSearch').value.trim());
  const all = $('tagList')._all || [];
  const list = q ? all.filter(e => norm(e.tag).includes(q)) : all;
  if (!all.length) { $('tagList').innerHTML = '<li><div class="deckrow" style="cursor:default"><span class="nm"><b>Nenhum card deste deck tem tag.</b><span>As tags vêm do Anki ou dos cards que você cria aqui.</span></span></div></li>'; return; }
  $('tagList').innerHTML = list.slice(0, 400).map((e, i) =>
    '<li><button class="deckrow" data-tag="' + esc(e.tag) + '" style="padding-left:' + (16 + (q ? 0 : e.depth * 18)) + 'px"><span class="nm"><b style="font-size:16px;font-weight:' + (e.depth && !q ? 400 : 700) + '">' + esc(q ? e.tag : e.tag.split('::').pop()) + '</b></span><span class="counts"><span class="' + (e.due ? 'l' : 'z') + '">' + e.due + '</span><span style="color:var(--muted)">' + e.total + '</span></span></button></li>').join('') ||
    '<li><div class="deckrow" style="cursor:default"><span class="nm"><b>Nenhuma tag com esse nome.</b></span></div></li>';
}
$('tagSearch').addEventListener('input', drawTags);
$('tagList').addEventListener('click', e => { const b = e.target.closest('[data-tag]'); if (b) openTagSheet(curDeck(), b.dataset.tag); });
function openTagSheet(pkg, tag){
  const cards = pkgCards(pkg).filter(c => !c.susp && hasTag(c, tag));
  const k = countsFor(cards, pkg);
  const due = k.n + k.l + k.r;
  $('sheetTitle').textContent = tag;
  $('sheetNote').textContent = cards.length + (cards.length === 1 ? ' card com esta tag.' : ' cards com esta tag.') + ' A revisão extra não mexe na agenda: serve para repassar o tema antes de um simulado.';
  $('sheetDue').textContent = due ? 'Estudar o que vence hoje (' + due + ')' : 'Nada vence hoje nesta tag';
  $('sheetDue').disabled = !due;
  $('sheetCram').textContent = 'Revisão extra de todos (' + cards.length + ')';
  $('sheetCram').disabled = !cards.length;
  $('sheet').hidden = false;
  $('sheet')._ctx = { pkg, tag };
  (due ? $('sheetDue') : $('sheetCram')).focus();
}
$('sheetClose').addEventListener('click', () => { $('sheet').hidden = true; });
$('sheet').addEventListener('click', e => { if (e.target === $('sheet')) $('sheet').hidden = true; });
$('sheetDue').addEventListener('click', () => { const c = $('sheet')._ctx; $('sheet').hidden = true; startStudy({ pkg: c.pkg, tag: c.tag }); });
$('sheetCram').addEventListener('click', () => { const c = $('sheet')._ctx; $('sheet').hidden = true; startStudy({ pkg: c.pkg, tag: c.tag, cram: true }); });

// ---------- browse ----------
async function notesOf(pkg){
  if (A.noteCache.has(pkg)) return A.noteCache.get(pkg);
  const list = await Store.getByIndex('notes', pkg);
  for (const n of list) n._norm = norm(plainText(n.flds.join(' ')) + ' ' + n.tags);
  A.noteCache.set(pkg, list);
  return list;
}
function cardsByNote(pkg){ const m = new Map(); for (const c of pkgCards(pkg)) { const a = m.get(c.nid); if (a) a.push(c); else m.set(c.nid, [c]); } return m; }
const BR = { ids: [] };
RENDER.browse = async function(params){
  const p = A.pkgs.get(params.pkg);
  if (!params.all && !p) { go('home', {}, { reset:true }); return; }
  BR.ids = params.all ? homeOrder().map(x => x.id) : [p.id];
  show('browse', params.all ? 'Buscar em todos os decks' : 'Cards de ' + p.name, true);
  if (params.fresh && !params.back) { $('q').value = ''; for (const id of ['chipPending','chipMine','chipLeech']) $(id).setAttribute('aria-pressed', String(id === 'chipLeech' && !!params.leech)); }
  if (params.q && params.fresh && !params.back) $('q').value = params.q;
  $('browseMeta').textContent = 'Carregando…'; $('results').innerHTML = '';
  for (const id of BR.ids) await notesOf(id);
  drawResults();
};
let qTimer = null;
$('q').addEventListener('input', () => { clearTimeout(qTimer); qTimer = setTimeout(drawResults, 160); });
for (const id of ['chipPending','chipMine','chipLeech']) $(id).addEventListener('click', () => { const b = $(id); b.setAttribute('aria-pressed', b.getAttribute('aria-pressed') === 'true' ? 'false' : 'true'); drawResults(); });
function drawResults(){
  const ids = BR.ids, many = ids.length > 1;
  const terms = norm($('q').value.trim()).split(/\s+/).filter(Boolean);
  const onlyPend = $('chipPending').getAttribute('aria-pressed') === 'true';
  const onlyMine = $('chipMine').getAttribute('aria-pressed') === 'true';
  const onlyLeech = $('chipLeech').getAttribute('aria-pressed') === 'true';
  let list = [], nNotes = 0; const byNoteOf = new Map();
  for (const pkg of ids) {
    const notes = A.noteCache.get(pkg) || []; nNotes += notes.length;
    const byNote = cardsByNote(pkg); byNoteOf.set(pkg, byNote);
    for (const n of notes) if ((!onlyPend || n.dirty) && (!onlyMine || n.local) && (!onlyLeech || (byNote.get(n.id) || []).some(isLeech)) && terms.every(t => n._norm.includes(t))) list.push({ n, pkg });
  }
  const lapsesN = x => Math.max(0, ...(byNoteOf.get(x.pkg).get(x.n.id) || []).map(lapsesOf));
  if (onlyLeech) list.sort((a,b) => lapsesN(b) - lapsesN(a));
  else if (onlyPend || onlyMine) list.sort((a,b) => (b.n.mt || 0) - (a.n.mt || 0));
  const total = list.length; list = list.slice(0, 150);
  // estudar "mais errados" é por deck: no modo todos os decks a barra fica escondida
  $('leechBar').hidden = !onlyLeech || !total || many;
  $('browseMeta').textContent = onlyLeech && !total ? 'Nenhum card errado ' + LEECH_MIN + ' vezes ou mais. Bom sinal.' :
    onlyLeech && !terms.length ? total + (total === 1 ? ' card' : ' cards') + ' que você já errou ' + LEECH_MIN + ' vezes ou mais. Vale reescrever ou dividir em dois.' + (many ? ' Para estudar só eles, abra o deck e use Buscar.' : '') :
    !terms.length && !onlyPend && !onlyMine ? 'Digite para buscar entre ' + nNotes + ' notas' + (many ? ' de ' + ids.length + ' decks.' : '.') :
    total ? (total > 150 ? 'Mostrando 150 de ' + total + ' resultados.' : total + (total === 1 ? ' resultado.' : ' resultados.')) : 'Nada encontrado.';
  if (!terms.length && !onlyPend && !onlyMine && !onlyLeech) { $('results').innerHTML = ''; $('results').hidden = true; return; }
  $('results').hidden = !list.length;
  $('results').innerHTML = list.map(x => {
    const n = x.n, pkg = x.pkg, cs = byNoteOf.get(pkg).get(n.id) || [];
    const first = n.flds.map(plainText).find(Boolean) || '(vazio)';
    const where = cs.length ? (many ? deckPathStr(pkg, cs[0].did).split('::').join(' › ') : (deckPathStr(pkg, cs[0].did).split('::').slice(1).join(' › ') || deckPathStr(pkg, cs[0].did))) : (many ? A.pkgs.get(pkg).name : '');
    const sub = where + (cs.length ? ', ' + stateLabel(cs[0]) : '');
    const lp = lapsesN(x);
    const flags = (lp >= LEECH_MIN ? '<span class="flag bad">errou ' + lp + '×</span>' : '') + (n.local ? '<span class="flag">criado aqui</span>' : '') + (n.dirty ? '<span class="flag">pendente</span>' : '');
    return '<li class="result"><button class="deckrow" data-pkg="' + esc(pkg) + '" data-nid="' + esc(n.id) + '"><span class="nm"><b>' + esc(first.slice(0, 220)) + '</b><span>' + esc(sub) + flags + '</span></span></button></li>';
  }).join('');
}
$('leechTrain').addEventListener('click', () => startStudy({ pkg: curDeck(), leech: true, cram: true }));
$('leechDue').addEventListener('click', () => startStudy({ pkg: curDeck(), leech: true }));
$('results').addEventListener('click', e => { const b = e.target.closest('[data-nid]'); if (b) go('edit', { pkg: b.dataset.pkg || curDeck(), nid: b.dataset.nid }); });

// ---------- media helpers ----------
const mediaCache = new Map();
async function mediaUrl(pkg, name){
  const key = pkg + '/' + name;
  if (mediaCache.has(key)) return mediaCache.get(key);
  const rec = await Store.get('media', key);
  const url = rec ? URL.createObjectURL(rec.blob) : null;
  mediaCache.set(key, url);
  return url;
}
async function shrinkImage(file){
  const url = URL.createObjectURL(file);
  try {
    const img = new Image(); img.src = url; await img.decode();
    const max = 1280, w = img.naturalWidth, h = img.naturalHeight, k = Math.min(1, max / Math.max(w, h));
    const cv = document.createElement('canvas'); cv.width = Math.round(w * k); cv.height = Math.round(h * k);
    cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
    return await new Promise(r => cv.toBlob(r, 'image/jpeg', 0.85));
  } finally { URL.revokeObjectURL(url); }
}
const blobToDataUrl = b => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(b); });

// ---------- card rendering ----------
function isDark(){
  const t = document.documentElement.getAttribute('data-theme');
  if (t === 'dark') return true; if (t === 'light') return false;
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
}
const BASE_CSS = ':host{display:block}' +
  '.card{font-family:Arial,Helvetica,sans-serif;font-size:20px;line-height:1.5;text-align:center;color:#17202B;padding:22px 18px 30px;overflow-wrap:anywhere;-webkit-text-size-adjust:100%}' +
  'img{max-width:100%;height:auto;cursor:zoom-in}table{max-width:100%;border-collapse:collapse}' +
  '.cloze{font-weight:bold;color:#1F5FBF}.nightMode .cloze{color:#8EC1FF}' +
  'hr#answer{border:0;border-top:1px dashed #C7D0DB;margin:20px 0}.nightMode hr#answer{border-top-color:#3A4656}' +
  'details.hint summary{cursor:pointer;color:#1F5FBF;text-decoration:underline}' +
  '.typed-answer{font-family:ui-monospace,Menlo,monospace;background:rgba(31,95,191,.1);padding:6px 10px;border-radius:4px;display:inline-block}' +
  '.snd{font:inherit;font-size:15px;border:1.5px solid currentColor;background:transparent;color:inherit;border-radius:999px;padding:4px 12px;margin:2px;cursor:pointer;opacity:.8}';
const OVERRIDE_CSS = '.card{background:transparent!important;background-color:transparent!important}.card.nightMode{color:#E3E8EF}';
const deferImgs = html => String(html).replace(/(<img\b[^>]*?\s)src=(["'])(?!https?:|data:|blob:)([^"']*)\2/gi, '$1data-fsrc=$2$3$2');
async function paintInto(root, html, pkg, css){
  const body = deferImgs(html).replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/\[sound:([^\]]+)\]/g, (m, f) => '<button class="snd" data-snd="' + esc(f) + '">▶ ouvir</button>');
  root.innerHTML = '<style>' + BASE_CSS + (css || '') + OVERRIDE_CSS + '</style><div class="card' + (isDark() ? ' nightMode night_mode' : '') + '"><div id="qa">' + body + '</div></div>';
  await Promise.all([...root.querySelectorAll('img[data-fsrc]')].map(async img => {
    const raw = img.getAttribute('data-fsrc');
    let name = raw; try { name = decodeURIComponent(raw); } catch(e){}
    const url = await mediaUrl(pkg, name);
    if (url) img.src = url; else img.alt = name;
  }));
  if (isDark()) darkAdapt(root);
}
// Modo escuro: fundos claros que vêm do deck (caixa bege, marca-texto) ficam escuros mantendo a cor,
// e textos escuros ficam claros. Só mexe no que destoaria; o que o deck já fez para o escuro fica como está.
function parseRgb(s){ const m = /rgba?\(([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)(?:[,/ ]+([\d.]+))?/.exec(s || ''); return m ? [+m[1], +m[2], +m[3], m[4] == null ? 1 : +m[4]] : null; }
function rgbToHsl(r, g, b){ r /= 255; g /= 255; b /= 255; const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2; let h = 0, s = 0;
  if (mx !== mn) { const d = mx - mn; s = l > .5 ? d / (2 - mx - mn) : d / (mx + mn); h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; h *= 60; }
  return [h, s, l]; }
const lum = (r, g, b) => { const f = v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }; return .2126 * f(r) + .7152 * f(g) + .0722 * f(b); };
function darkAdapt(root){
  const card = root.querySelector('.card'); if (!card) return;
  for (const el of card.querySelectorAll('*')) {
    if (el.tagName === 'IMG' || el.tagName === 'svg' || el.closest('svg')) continue;
    const cs = getComputedStyle(el);
    const bg = parseRgb(cs.backgroundColor);
    let darkBg = false;
    if (bg && bg[3] > 0.25 && lum(bg[0], bg[1], bg[2]) > 0.4) {
      const [h, s] = rgbToHsl(bg[0], bg[1], bg[2]);
      // marca-texto (cor viva) fica um tom escuro da mesma cor; caixas quase neutras viram cinza-escuro
      el.style.setProperty('background-color', s > 0.35 ? 'hsl(' + Math.round(h) + ' ' + Math.round(Math.min(s, .7) * 100) + '% 26%)' : 'hsl(' + Math.round(h) + ' ' + Math.round(Math.min(s, .12) * 100) + '% 16%)', 'important');
      darkBg = true;
    }
    const fg = parseRgb(cs.color);
    if (fg && lum(fg[0], fg[1], fg[2]) < 0.18) {
      const [h, s] = rgbToHsl(fg[0], fg[1], fg[2]);
      el.style.setProperty('color', s > 0.3 ? 'hsl(' + Math.round(h) + ' ' + Math.round(Math.min(s, .85) * 100) + '% 72%)' : '#E3E8EF', 'important');
    } else if (darkBg && fg && lum(fg[0], fg[1], fg[2]) < 0.3) el.style.setProperty('color', '#F2F4F7', 'important');
  }
}
function soundClicks(root, pkgFn){
  root.addEventListener('click', async e => {
    const b = e.target.closest && e.target.closest('[data-snd]'); if (!b) return;
    e.stopPropagation();
    const url = await mediaUrl(pkgFn(), b.dataset.snd);
    if (url) { try { await new Audio(url).play(); } catch(err){ toast('Não consegui tocar este áudio.'); } }
  });
}
const host = $('cardhost');
const shadow = host.attachShadow({ mode: 'open' });
soundClicks(shadow, () => S.card && S.card.pkg);

// ---------- study (normal + cram) ----------
const S = { mode:'normal', pkg:null, path:null, tag:null, cards:[], card:null, html:null, side:'q', undo:[], revSinceNew:0, lastId:null, reviewed:0, waitTimer:null, queue:[], misses:{}, cramOk:0, cramSeen:0, doneShown:false };
function inPath(c, p, path){
  if (!path) return true;
  const dp = p.decks[c.did] || [];
  if (dp.length < path.length) return false;
  for (let i = 0; i < path.length; i++) if (dp[i] !== path[i]) return false;
  return true;
}
async function startStudy(opts){
  try { await loadScript(CDN.fsrs); } catch(e) { toast(e.message); return; }
  if (!A.fsrs) makeFsrs();
  go('study', opts);
}
RENDER.study = function(params){
  const p = A.pkgs.get(params.pkg);
  if (!p) { go('home', {}, { reset:true }); return; }
  const title = params.banca ? bancaLabel(params.banca) : params.leech ? 'Mais errados' : params.tag ? params.tag.split('::').pop().replace(/_/g, ' ') : params.path ? params.path[params.path.length - 1] : p.name;
  if (params.resume && (S.card || S.doneShown)) {
    show('study', S.all && A.pkgs.get(S.pkg) ? A.pkgs.get(S.pkg).name : title, true);
    if (S.card) showSpecific(S.card, true); else nextCard();
    return;
  }
  S.all = params.all ? homeOrder().map(x => x.id) : null;
  Object.assign(S, { mode: params.cram ? 'cram' : 'normal', pkg: p.id, path: params.path || null, tag: params.tag || null, undo: [], revSinceNew: 0, lastId: null, reviewed: 0, seen: new Set(), xpGain: 0, misses: {}, cramOk: 0, cramSeen: 0, doneShown: false, card: null });
  S.cards = pkgCards(p.id).filter(c => !c.susp && inPath(c, p, S.path) && (!S.tag || hasTag(c, S.tag)) && (!params.leech || isLeech(c)) && (!params.banca || matchBanca(c, params.banca)));
  if (S.mode === 'cram' && !S.cards.length) { toast('Nenhum card nesse filtro.'); }
  if (S.mode === 'cram') { S.queue = S.cards.slice(); for (let i = S.queue.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [S.queue[i], S.queue[j]] = [S.queue[j], S.queue[i]]; } }
  show('study', title, true);
  $('undoBtn').disabled = true;
  nextCard();
};
function endStudy(){ if (S.reviewed) loadPace(); clearTimeout(S.waitTimer); renderBar(null); S.card = null; S.doneShown = false; }
function pick(){
  const now = Date.now(), cutoff = nextCutoff(now);
  const lrnNow = [], lrnSoon = [], rev = [], lrnAhead = []; let nw = []; let lrnLater = Infinity, lrnToday = 0;
  for (const c of S.cards) {
    const st = A.states.get(c.id);
    if (!st || st.st === 0) { nw.push(c); continue; }
    if (st.st === 2) { if (st.d < cutoff) rev.push(c); continue; }
    if (st.d <= now) lrnNow.push(c);
    else if (st.d <= now + LEARN_AHEAD) lrnSoon.push(c);
    else if (st.d < cutoff) { lrnLater = Math.min(lrnLater, st.d); lrnToday++; if (!S.seen || !S.seen.has(c.id)) lrnAhead.push(c); }
  }
  const left = Math.max(0, A.prefs.newPerDay - newDone(S.pkg));
  nw.sort((a, b) => a.pos - b.pos); nw = nw.slice(0, left);
  const byDue = (a, b) => A.states.get(a.id).d - A.states.get(b.id).d;
  lrnNow.sort(byDue); rev.sort(byDue); lrnSoon.sort(byDue);
  if (PLAN.maxRev) rev.length = Math.min(rev.length, Math.max(0, PLAN.maxRev - revDone(S.pkg)));
  const counts = { n: nw.length, l: lrnNow.length + lrnSoon.length + lrnToday, r: rev.length };
  const notLast = arr => (arr.length > 1 && arr[0].id === S.lastId) ? arr[1] : arr[0];
  let card = null, kind = null;
  const ord = studyOrder();
  lrnAhead.sort(byDue);
  // Novos primeiro:     novos → vermelhos → verdes
  // Vermelhos primeiro: vermelhos → novos → verdes (os vermelhos de hoje que ainda não apareceram nesta sessão vêm já)
  // Misturado:          sorteia o tipo a cada card
  // um vermelho que você acabou de responder nesta sessão só volta quando der a hora dele (não repete na sequência)
  const fresh = c => !S.seen || !S.seen.has(c.id);
  const redsNear = lrnNow.concat(lrnSoon.filter(fresh)), redsAll = redsNear.concat(lrnAhead);
  if (ord === 'new') {
    if (nw.length) { card = nw[0]; kind = 'n'; }
    else if (redsNear.length) { card = notLast(redsNear); kind = 'l'; }
    else if (rev.length) { card = notLast(rev); kind = 'r'; }
  } else if (ord === 'red') {
    if (redsAll.length) { card = notLast(redsAll); kind = 'l'; }
    else if (nw.length) { card = nw[0]; kind = 'n'; }
    else if (rev.length) { card = notLast(rev); kind = 'r'; }
  } else if (ord === 'mix' && (lrnNow.length || lrnAhead.length || rev.length || nw.length)) {
    const groups = [[lrnNow.concat(lrnAhead), 'l'], [rev, 'r'], [nw, 'n']].map(([arr, k]) => [arr.length > 1 ? arr.filter(x => x.id !== S.lastId) : arr, k]).filter(([arr]) => arr.length);
    const [arr, k] = groups[Math.floor(Math.random() * groups.length)];
    card = arr[Math.floor(Math.random() * arr.length)]; kind = k;
  }
  if (!card) {   // padrão do Anki (e o que sobrar dos outros modos)
    if (lrnNow.length) { card = notLast(lrnNow); kind = 'l'; }
    else if (rev.length || nw.length) {
      const every = nw.length ? Math.max(1, Math.floor(rev.length / nw.length)) : Infinity;
      if (!rev.length || (nw.length && S.revSinceNew >= every)) { card = nw[0]; kind = 'n'; }
      else { card = notLast(rev); kind = 'r'; }
    }
    else if (lrnSoon.length) { card = lrnSoon[0]; kind = 'l'; }
  }
  return { card, kind, counts, waitUntil: lrnLater < Infinity ? lrnLater : null };
}
const ORDERS = { std: 'Padrão', new: 'Novos primeiro', red: 'Vermelhos primeiro', mix: 'Tudo misturado' };
function studyOrder(){ const o = A.prefs && A.prefs.studyOrder; return ORDERS[o] ? o : 'std'; }
function drawOrder(k){
  const o = studyOrder();
  for (const i of document.querySelectorAll('input[name=ord]')) i.checked = i.value === o;
  $('ordN').textContent = k.n ? k.n + (k.n === 1 ? ' hoje' : ' hoje') : 'nenhum';
  $('ordL').textContent = k.l ? k.l + ' hoje' : 'nenhum';
  const parts = [];
  if (k.n) parts.push('<b class="cn">' + plural(k.n, 'novo', 'novos') + '</b>');
  if (k.l) parts.push('<b class="cl">' + plural(k.l, 'vermelho', 'vermelhos') + '</b>');
  if (k.r) parts.push('<b class="cr">' + plural(k.r, 'verde', 'verdes') + '</b>');
  const all = parts.join(', ').replace(/, ([^,]*)$/, ' e $1');
  $('ordHint').innerHTML = !parts.length ? '' :
    o === 'new' ? (k.n ? 'Primeiro todos os novos, depois os vermelhos e por último os verdes.' : 'Hoje não tem novos: vermelhos e depois verdes.') :
    o === 'red' ? (k.l ? 'Primeiro os vermelhos, depois os novos e por último os verdes.' : 'Hoje não tem vermelhos: novos e depois verdes.') :
    o === 'mix' ? 'Sorteia a cada card entre novos, vermelhos e verdes, então os tipos se alternam.' :
    'Como no Anki: vermelhos quando chegam na hora, e os novos espalhados entre os verdes.';
  $('ordSum').innerHTML = all ? 'Hoje: ' + all : '';
}
for (const i of document.querySelectorAll('input[name=ord]')) i.addEventListener('change', () => {
  A.prefs.studyOrder = i.value; savePrefs();
  const p = A.pkgs.get(curDeck()); if (p) drawOrder(countsFor(pkgCards(p.id), p.id));
});
function headHtml(counts, kind){
  if (S.mode === 'cram') return '<span class="cramleft">Revisão extra, ' + S.queue.length + (S.queue.length === 1 ? ' card restante' : ' cards restantes') + '</span>';
  const sub = [];
  if (studyOrder() !== 'std') sub.push('<span class="ordtag">' + ORDERS[studyOrder()] + '</span>');
  return '<div class="counts">' + countsHtml(counts, kind) + '</div>' + (sub.length ? '<div class="headsub">' + sub.join('') + '</div>' : '');
}
async function nextCard(){
  clearTimeout(S.waitTimer);
  if (S.mode === 'cram') {
    $('studyHead').innerHTML = headHtml();
    if (!S.queue.length) { S.card = null; showDone(null); return; }
    return showSpecific(S.queue[0]);
  }
  let r = pick();
  if (!r.card && S.all) {
    // Estudar tudo: acabou este deck, passa para o próximo que tem card agora
    const from = S.all.indexOf(S.pkg), keep = { pkg: S.pkg, cards: S.cards };
    let wait = r.waitUntil, found = null;
    for (let i = 1; i < S.all.length && !found; i++) {
      const pid = S.all[(from + i) % S.all.length], p = A.pkgs.get(pid); if (!p) continue;
      S.pkg = pid; S.cards = pkgCards(pid).filter(c => !c.susp);
      const r2 = pick();
      if (r2.card) found = r2; else if (r2.waitUntil && (!wait || r2.waitUntil < wait)) wait = r2.waitUntil;
    }
    if (found) {
      r = found; S.undo = []; $('undoBtn').disabled = true; S.revSinceNew = 0;
      $('title').textContent = A.pkgs.get(S.pkg).name; toast('Agora: ' + A.pkgs.get(S.pkg).name);
    } else { S.pkg = keep.pkg; S.cards = keep.cards; r.waitUntil = wait; }
  }
  $('studyHead').innerHTML = headHtml(r.counts, r.kind);
  if (!r.card) { S.card = null; showDone(r.waitUntil); return; }
  return showSpecific(r.card, false, r.kind);
}
async function showSpecific(c, keepSide, kind){
  clearTimeout(S.waitTimer);
  S.doneShown = false;
  $('doneBox').hidden = true; $('fcard').hidden = false; $('editBtn').hidden = false;
  const p = A.pkgs.get(c.pkg);
  const note = await Store.get('notes', c.nid);
  if (!note) { S.cards = S.cards.filter(x => x.id !== c.id); S.queue = S.queue.filter(x => x.id !== c.id); return nextCard(); }
  const nt = p.notetypes[note.mid] || { flds:[], tmpls:[], kind:0, css:'' };
  const st = A.states.get(c.id);
  S.card = c; S.note = note; S.nt = nt;
  S.kind = kind || (!st || st.st === 0 ? 'n' : st.st === 2 ? 'r' : 'l');
  S.html = C.renderCard(note, nt, c, p.decks[c.did]);
  const side = keepSide && S.side === 'a' ? 'a' : 'q';
  S.side = side;
  const dp = p.decks[c.did] || [];
  $('cardDeck').textContent = dp.slice(1).join(' › ') || dp[0] || '';
  { const bs = bancasOf(c).filter(x => x.b); $('cardBanca').hidden = !bs.length; $('cardBanca').textContent = bs.map(bancaLabel).join(' · '); }
  $('cardState').textContent = S.mode === 'cram' ? 'Extra' : S.kind === 'n' ? 'Novo' : S.kind === 'l' ? 'Aprendendo' : 'Revisão';
  host.classList.toggle('revealed', side === 'a'); host.classList.remove('flip');
  host.removeAttribute('aria-label'); $('cardHint').textContent = side === 'q' ? 'Pergunta. Toque no cartão para ver a resposta.' : 'Resposta.';
  if (side === 'q') S.mcqPick = null;
  await paintInto(shadow, side === 'q' ? S.html.q : S.html.a, c.pkg, nt.css);
  if (side === 'a') mcqMark();
  if (side === 'q') S.shownAt = Date.now();
  renderBar(side);
}
function reveal(){
  if (!S.card || S.side !== 'q') return;
  S.side = 'a';
  host.classList.add('revealed'); void host.offsetWidth; host.classList.add('flip');
  host.removeAttribute('aria-label'); $('cardHint').textContent = 'Resposta.';
  paintInto(shadow, S.html.a, S.card.pkg, S.nt.css).then(() => {
    mcqMark();
    const ans = shadow.getElementById('answer');
    if (ans) { const top = ans.getBoundingClientRect().top; if (top > window.innerHeight * 0.55) window.scrollBy({ top: top - window.innerHeight * 0.3, behavior: 'smooth' }); }
  });
  renderBar('a');
}
function fmtIvl(ms){
  const m = ms / 60000;
  if (m < 60) return Math.max(1, Math.round(m)) + ' min';
  const h = m / 60; if (h < 24) return Math.round(h) + ' h';
  const d = h / 24; if (d < 30) return Math.round(d) + ' d';
  const mo = d / 30.44;
  if (mo < 12) { const v = mo < 10 ? Math.round(mo * 10) / 10 : Math.round(mo); return String(v).replace('.', ',') + (v < 2 ? ' mês' : ' meses'); }
  const y = Math.round(d / 365 * 10) / 10; return String(y).replace('.', ',') + (y < 2 ? ' ano' : ' anos');
}
function currentFsrsCard(now){ const st = A.states.get(S.card.id); return st && st.st !== 0 ? C.toFsrs(st) : window.FSRS.createEmptyCard(new Date(now)); }
function renderBar(side){
  let bar = document.querySelector('.bar');
  if (!side) { if (bar) bar.remove(); return; }
  if (!bar) { bar = document.createElement('div'); bar.className = 'bar'; bar.innerHTML = '<div class="wrap"></div>'; document.body.appendChild(bar); }
  const w = bar.firstChild;
  if (side === 'q') { const desk = window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches; w.innerHTML = '<button class="primary" id="showBtn">Mostrar resposta' + (desk ? ' <span style="font-weight:400;opacity:.75">(espaço)</span>' : '') + '</button>'; $('showBtn').addEventListener('click', reveal); return; }
  let btns;
  if (S.mode === 'cram') {
    btns = '<div class="grades two"><button class="grade g1" data-g="1">Errei</button><button class="grade g3" data-g="3">Acertei</button></div>';
  } else {
    const now = Date.now();
    const rec = A.fsrs.repeat(currentFsrsCard(now), new Date(now));
    const labels = ['Errei', 'Difícil', 'Bom', 'Fácil'];
    btns = '<div class="grades">' + [1,2,3,4].map(g => '<button class="grade g' + g + '" data-g="' + g + '">' + labels[g-1] + '<small>' + fmtIvl(+rec[g].card.due - now) + '</small></button>').join('') + '</div>';
  }
  const desk = window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
  w.innerHTML = btns + '<p class="swipehint">' + (desk ? 'Atalhos: espaço para ' + (S.mode === 'cram' ? 'acertei' : 'bom') + ', ' + (S.mode === 'cram' ? '1 errei, 3 acertei' : '1 a 4 para os botões') + ', Z desfaz.' : 'Ou deslize o card: esquerda para errei, direita para ' + (S.mode === 'cram' ? 'acertei' : 'bom') + '.') + '</p>';
  w.querySelectorAll('[data-g]').forEach(b => b.addEventListener('click', () => answer(Number(b.dataset.g))));
}
function answer(g){
  if (!S.card || S.side !== 'a') return;
  if (S.mode === 'cram') {
    S.undo.push({ queue: S.queue.slice(), misses: Object.assign({}, S.misses), ok: S.cramOk, seen: S.cramSeen });
    const c = S.queue.shift(); S.cramSeen++;
    const cx = g > 1 ? XP_CRAM : 0; S.undo[S.undo.length - 1].xp = cx; addXp(cx);
    if (g > 1) S.cramOk++;
    else if ((S.misses[c.id] || 0) < 2) { S.misses[c.id] = (S.misses[c.id] || 0) + 1; S.queue.splice(Math.min(S.queue.length, 4), 0, c); }
    $('undoBtn').disabled = false;
    nextCard(); return;
  }
  const now = Date.now();
  const prev = A.states.get(S.card.id) || null;
  const res = A.fsrs.next(currentFsrsCard(now), new Date(now), g);
  const st = C.fromFsrs(res.card, now); st.p = 1;
  const wasNew = !prev || prev.st === 0;
  if (wasNew) { bumpNew(S.pkg, 1); S.revSinceNew = 0; } else if (S.kind === 'r') S.revSinceNew++;
  statAdd(S.pkg, prev, g, wasNew, 1);
  const revId = Math.max(now, (A.lastRevId || 0) + 1); A.lastRevId = revId;
  Store.putMany('revlog', [{ id: revId, cid: S.card.id, pkg: S.pkg, ease: g,
    ivl: st.st === 2 ? Math.max(1, st.sd || 1) : -Math.max(60, Math.round((st.d - now) / 1000)),
    lastIvl: !prev || prev.st === 0 ? 0 : prev.st === 2 ? Math.max(1, prev.sd || 1) : -600,
    factor: Math.round(st.f * 100), time: Math.min(60000, Math.max(0, now - (S.shownAt || now))),
    type: !prev || prev.st === 0 || prev.st === 1 ? 0 : prev.st === 2 ? 1 : 2 }]).catch(()=>{});
  chAnswer(g);
  { const now = A.states.get(S.card.id); if (g === 1 && now && now.l === LEECH_MIN && (!prev || (prev.l || 0) < LEECH_MIN)) setTimeout(() => toast('Você já errou este card ' + LEECH_MIN + ' vezes. Ele foi para Buscar › Mais errados: vale reescrever.'), 400); }
  const gx = XP_GRADE[g] + (wasNew ? XP_NEW : 0);
  S.undo.push({ id: S.card.id, prev, wasNew, g, revId, xp: gx });
  addXp(gx);
  if (S.undo.length > 30) S.undo.shift();
  $('undoBtn').disabled = false;
  setState(S.card.id, st);
  S.lastId = S.card.id; S.reviewed++; (S.seen || (S.seen = new Set())).add(S.card.id);
  nextCard();
}
function undo(){
  const u = S.undo.pop(); if (!u) return;
  if (u.xp) addXp(-u.xp);
  $('undoBtn').disabled = !S.undo.length;
  if (S.mode === 'cram') { S.queue = u.queue; S.misses = u.misses; S.cramOk = u.ok; S.cramSeen = u.seen; S.side = 'q'; nextCard(); toast('Resposta desfeita.'); return; }
  if (u.prev) setState(u.id, u.prev); else clearState(u.id);
  if (u.revId) Store.deleteMany('revlog', [u.revId]).catch(()=>{});
  if (u.wasNew) bumpNew(S.pkg, -1);
  statAdd(S.pkg, u.prev, u.g, u.wasNew, -1);
  S.reviewed = Math.max(0, S.reviewed - 1);
  const c = A.cards.get(u.id);
  if (!c) return nextCard();
  S.lastId = null; S.side = 'q';
  const r = pick();
  $('studyHead').innerHTML = headHtml(r.counts, null);
  showSpecific(c);
  toast('Resposta desfeita.');
}
$('undoBtn').addEventListener('click', undo);
$('editBtn').addEventListener('click', () => {
  if (!S.card) return;
  const top = NAV[NAV.length - 1]; if (top && top.name === 'study') top.params = Object.assign({}, top.params, { resume: true });
  go('edit', { pkg: S.card.pkg, nid: S.card.nid });
});
function showDone(waitUntil){
  renderBar(null);
  S.doneShown = true;
  $('editBtn').hidden = true;
  $('fcard').hidden = true;
  const box = $('doneBox'); box.hidden = false;
  let html;
  if (S.mode === 'cram') {
    html = '<h2>Revisão extra concluída</h2>';
    if (S.cramSeen) html += '<p>Você acertou ' + S.cramOk + ' de ' + S.cramSeen + ' respostas. A agenda dos cards não mudou.</p>';
  } else {
    html = '<h2>' + (waitUntil ? 'Pausa curta' : 'Por hoje é só') + '</h2>';
    if (S.reviewed) html += '<p>Você respondeu ' + S.reviewed + (S.reviewed === 1 ? ' card' : ' cards') + ' nesta sessão' + (S.xpGain ? ' e ganhou <b class="xpgain">+' + S.xpGain + ' XP</b>' : '') + '.</p>';
    if (waitUntil) {
      const t = new Date(waitUntil).toLocaleTimeString('pt-BR', { hour:'2-digit', minute:'2-digit' });
      html += '<p>Ainda há cards em aprendizagem. O próximo volta às ' + t + '. Pode deixar esta tela aberta.</p>';
      S.waitTimer = setTimeout(nextCard, Math.max(15000, Math.min(waitUntil - LEARN_AHEAD - Date.now() + 1000, 60000)));
    } else html += '<p>Nada mais vence até amanhã ' + (S.all ? 'em nenhum deck.' : S.tag ? 'nesta tag.' : 'neste deck.') + '</p>';
  }
  box.innerHTML = html + '<div class="stack"><button class="secondary" id="doneBack">Voltar</button></div>';
  $('doneBack').addEventListener('click', back);
}
shadow.addEventListener('click', e => { const o = e.target.closest && e.target.closest('.mcq .opt'); if (o && S.side === 'q') S.mcqPick = o.dataset.k; });
host.addEventListener('click', () => { if (S.side === 'q' && !swipe.moved) reveal(); });
function mcqMark(){ if (!S.mcqPick) return; const o = shadow.querySelector('.mcq-back .opt[data-k="' + S.mcqPick + '"]'); if (o) o.classList.add('picked'); }
host.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && S.side === 'q') { e.preventDefault(); reveal(); } });
document.addEventListener('keydown', e => {
  if (A.view !== 'study' || !S.card) return;
  if (e.target && (/input|textarea|select/i.test(e.target.tagName) || e.target.isContentEditable)) return;
  if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); if (S.side === 'q') reveal(); else answer(3); }
  else if (S.side === 'a' && S.mode !== 'cram' && /^[1-4]$/.test(e.key)) answer(Number(e.key));
  else if (S.side === 'a' && S.mode === 'cram' && (e.key === '1' || e.key === '2')) answer(e.key === '1' ? 1 : 3);
  else if (e.key === 'z' && S.undo.length) undo();
});

// ---------- imagem ampliada ----------
// Tocar numa imagem do card abre ela em tela cheia: pinça ou dois toques para dar zoom, arrastar para
// mover, arrastar para baixo (sem zoom), tocar fora ou Esc para fechar. Com várias imagens, setas trocam.
const LB = { open:false, list:[], i:0, s:1, x:0, y:0, ptrs:new Map(), pinch:null, pan:null, lastTap:0, moved:false };
function lbApply(anim){
  const img = $('lbImg');
  img.style.transition = anim ? 'transform .2s ease-out' : 'none';
  img.style.transform = 'translate(' + LB.x + 'px,' + LB.y + 'px) scale(' + LB.s + ')';
  $('lbView').classList.toggle('zoomed', LB.s > 1.01);
}
function lbClamp(){
  if (LB.s <= 1.01) { LB.s = 1; LB.x = 0; LB.y = 0; return; }
  const img = $('lbImg'), w = img.offsetWidth * LB.s, h = img.offsetHeight * LB.s, W = innerWidth, H = innerHeight;
  const mx = Math.max(0, (w - W) / 2 + 40), my = Math.max(0, (h - H) / 2 + 40);
  LB.x = Math.max(-mx, Math.min(mx, LB.x)); LB.y = Math.max(-my, Math.min(my, LB.y));
}
// zoom mantendo parado o ponto (cx, cy) da tela
function lbZoomAt(ns, cx, cy, anim){
  ns = Math.max(1, Math.min(6, ns));
  const ox = cx - innerWidth / 2, oy = cy - innerHeight / 2, k = ns / LB.s;
  LB.x = ox - (ox - LB.x) * k; LB.y = oy - (oy - LB.y) * k; LB.s = ns;
  lbClamp(); lbApply(anim);
}
function lbShow(i){
  LB.i = (i + LB.list.length) % LB.list.length;
  const src = LB.list[LB.i];
  const img = $('lbImg'); img.src = src.src; img.alt = src.alt || 'Imagem do card';
  LB.s = 1; LB.x = 0; LB.y = 0; lbApply(false);
  const many = LB.list.length > 1;
  $('lbPrev').hidden = $('lbNext').hidden = !many;
  $('lbCount').hidden = !many; $('lbCount').textContent = (LB.i + 1) + ' / ' + LB.list.length;
}
function lbOpen(imgs, start){
  LB.list = imgs.map(im => ({ src: im.currentSrc || im.src, alt: im.alt })); if (!LB.list.length) return;
  LB.open = true; LB.back = document.activeElement;
  $('lbView').hidden = false; document.documentElement.classList.add('lbopen');
  lbShow(start); $('lbClose').focus({ preventScroll: true });
}
function lbClose(){
  if (!LB.open) return;
  LB.open = false; LB.ptrs.clear(); LB.pinch = LB.pan = null;
  $('lbView').hidden = true; $('lbImg').removeAttribute('src'); document.documentElement.classList.remove('lbopen');
  try { (LB.back && LB.back.focus) ? LB.back.focus({ preventScroll: true }) : host.focus({ preventScroll: true }); } catch(e) {}
}
// abre a imagem tocada sem virar o card
shadow.addEventListener('click', e => {
  const img = e.target && e.target.closest && e.target.closest('img');
  if (!img || swipe.moved) return;
  e.stopPropagation(); e.preventDefault();
  const all = [...shadow.querySelectorAll('img')].filter(x => x.offsetWidth > 0);
  lbOpen(all.length ? all : [img], Math.max(0, all.indexOf(img)));
}, true);
const lbStage = $('lbStage');
lbStage.addEventListener('pointerdown', e => {
  if (e.target.closest('button')) return;
  lbStage.setPointerCapture(e.pointerId);
  LB.ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
  LB.moved = false;
  if (LB.ptrs.size === 2) {
    const [a1, b1] = [...LB.ptrs.values()];
    LB.pinch = { d: Math.hypot(a1.x - b1.x, a1.y - b1.y) || 1, s: LB.s, mx: (a1.x + b1.x) / 2, my: (a1.y + b1.y) / 2, x: LB.x, y: LB.y }; LB.pan = null;
  } else if (LB.ptrs.size === 1) LB.pan = { sx: e.clientX, sy: e.clientY, x: LB.x, y: LB.y };
});
lbStage.addEventListener('pointermove', e => {
  if (!LB.ptrs.has(e.pointerId)) return;
  LB.ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (LB.pinch && LB.ptrs.size >= 2) {
    const [a1, b1] = [...LB.ptrs.values()], P = LB.pinch;
    const ns = Math.max(1, Math.min(6, P.s * Math.hypot(a1.x - b1.x, a1.y - b1.y) / P.d));
    const mx = (a1.x + b1.x) / 2, my = (a1.y + b1.y) / 2, ox = P.mx - innerWidth / 2, oy = P.my - innerHeight / 2, k = ns / P.s;
    LB.s = ns; LB.x = ox - (ox - P.x) * k + (mx - P.mx); LB.y = oy - (oy - P.y) * k + (my - P.my);
    LB.moved = true; lbApply(false); return;
  }
  if (LB.pan) {
    const dx = e.clientX - LB.pan.sx, dy = e.clientY - LB.pan.sy;
    if (Math.abs(dx) + Math.abs(dy) > 6) LB.moved = true;
    if (LB.s > 1.01) { LB.x = LB.pan.x + dx; LB.y = LB.pan.y + dy; lbApply(false); }
    else if (LB.moved) { LB.x = 0; LB.y = Math.max(0, dy); lbApply(false); $('lbView').style.background = 'rgba(0,0,0,' + (1 - Math.min(0.55, LB.y / 500)) + ')'; }
  }
});
function lbUp(e){
  if (!LB.ptrs.has(e.pointerId)) return;
  LB.ptrs.delete(e.pointerId);
  if (LB.ptrs.size >= 1) { const p = [...LB.ptrs.values()][0]; LB.pinch = null; LB.pan = { sx: p.x, sy: p.y, x: LB.x, y: LB.y }; return; }
  const wasPan = LB.pan; LB.pinch = LB.pan = null; $('lbView').style.background = '';
  if (LB.s <= 1.01 && LB.y > 110) { lbClose(); return; }
  if (!LB.moved && e.type === 'pointerup') {
    const now = Date.now();
    if (now - LB.lastTap < 300) { LB.lastTap = 0; lbZoomAt(LB.s > 1.01 ? 1 : 2.5, e.clientX, e.clientY, true); return; }
    LB.lastTap = now;
    // um toque fora da imagem, sem zoom, fecha
    if (e.target !== $('lbImg') && LB.s <= 1.01) setTimeout(() => { if (LB.lastTap === now) lbClose(); }, 300);
    return;
  }
  lbClamp(); lbApply(true);
}
lbStage.addEventListener('pointerup', lbUp); lbStage.addEventListener('pointercancel', lbUp);
lbStage.addEventListener('wheel', e => {
  e.preventDefault();
  if (e.ctrlKey) lbZoomAt(LB.s * Math.exp(-e.deltaY * 0.012), e.clientX, e.clientY, false);   // pinça no trackpad do Mac
  else if (LB.s > 1.01) { LB.x -= e.deltaX; LB.y -= e.deltaY; lbClamp(); lbApply(false); }
}, { passive: false });
for (const t of ['gesturestart','gesturechange']) lbStage.addEventListener(t, e => e.preventDefault());
$('lbClose').addEventListener('click', lbClose);
$('lbPrev').addEventListener('click', () => lbShow(LB.i - 1));
$('lbNext').addEventListener('click', () => lbShow(LB.i + 1));
$('lbZoom').addEventListener('click', () => lbZoomAt(LB.s > 1.01 ? 1 : 2.5, innerWidth / 2, innerHeight / 2, true));
// com a imagem aberta, o teclado só mexe nela (não responde o card por engano)
window.addEventListener('keydown', e => {
  if (!LB.open) return;
  e.stopImmediatePropagation();
  if (e.key === 'Escape' || e.key === ' ' || e.key === 'Enter') { e.preventDefault(); lbClose(); }
  else if (e.key === 'ArrowLeft' && LB.list.length > 1) lbShow(LB.i - 1);
  else if (e.key === 'ArrowRight' && LB.list.length > 1) lbShow(LB.i + 1);
  else if (e.key === '+' || e.key === '=') lbZoomAt(LB.s * 1.5, innerWidth / 2, innerHeight / 2, true);
  else if (e.key === '-') lbZoomAt(LB.s / 1.5, innerWidth / 2, innerHeight / 2, true);
  else if (e.key === 'Tab') { e.preventDefault(); const f = [...$('lbView').querySelectorAll('button:not([hidden])')]; const i = f.indexOf(document.activeElement); f[(i + (e.shiftKey ? -1 : 1) + f.length) % f.length].focus(); }
}, true);

// ---------- swipe ----------
const fcard = $('fcard');
const swipe = { on:false, moved:false };
fcard.addEventListener('pointerdown', e => {
  swipe.moved = false;
  if (A.view !== 'study' || !S.card || S.side !== 'a') return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  Object.assign(swipe, { on:true, active:false, x:e.clientX, y:e.clientY, id:e.pointerId, dx:0 });
});
fcard.addEventListener('pointermove', e => {
  if (!swipe.on || e.pointerId !== swipe.id) return;
  const dx = e.clientX - swipe.x, dy = e.clientY - swipe.y;
  if (!swipe.active) {
    if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.3) { swipe.active = true; swipe.moved = true; fcard.classList.remove('settle'); try { fcard.setPointerCapture(e.pointerId); } catch(err){} }
    else if (Math.abs(dy) > 12) { swipe.on = false; return; }
    else return;
  }
  swipe.dx = dx;
  fcard.style.transform = 'translateX(' + dx + 'px) rotate(' + (dx / 45) + 'deg)';
  const dir = dx < -80 ? 'left' : dx > 80 ? 'right' : '';
  fcard.dataset.swipe = dir;
  fcard.dataset.hint = dir === 'left' ? 'Errei' : dir === 'right' ? (S.mode === 'cram' ? 'Acertei' : 'Bom') : '';
});
function endSwipe(){
  if (!swipe.on) return;
  const wasActive = swipe.active, dx = swipe.dx;
  swipe.on = false; swipe.active = false;
  fcard.classList.add('settle'); fcard.style.transform = ''; fcard.dataset.swipe = '';
  if (!wasActive) return;
  if (dx < -80) answer(1); else if (dx > 80) answer(3);
}
fcard.addEventListener('pointerup', endSwipe);
fcard.addEventListener('pointercancel', endSwipe);

// ---------- editor ----------
const COLORS = [['#D0312D','vermelho'],['#1F5FBF','azul'],['#23843F','verde'],['#D9730D','laranja'],['#7B3FB6','roxo']];
// Paletas extras: tons escolhidos para ter o mesmo contraste (cerca de 4:1) no card claro e no escuro.
const PALETTES = [
  ['Significados', null],
  ['Vibrante', [['#EE3030','vermelho'],['#D25705','laranja'],['#9E7700','dourado'],['#15903E','verde'],['#088A96','turquesa'],['#2279F3','azul'],['#985CED','roxo'],['#E72596','pink']]],
  ['Oceano', [['#198D70','verde-água'],['#0F8B8B','turquesa'],['#0E87AF','azul-petróleo'],['#1D82CA','azul'],['#4B7AD9','azul-royal'],['#6A73DA','índigo']]],
  ['Pôr do sol', [['#E93553','framboesa'],['#EB3713','vermelho'],['#C5610A','laranja'],['#A57404','âmbar'],['#D146A2','magenta'],['#B456C7','orquídea']]],
  ['Terra', [['#B56A45','terracota'],['#A47430','caramelo'],['#768432','oliva'],['#5A8942','musgo'],['#4A896A','sálvia'],['#7D7D7D','cinza']]]
];
const paletteColors = i => PALETTES[i] && PALETTES[i][1] ? PALETTES[i][1] : COLORS;
// Marca-texto: cores translúcidas, para o texto continuar legível no modo claro e no escuro.
const HILITES = [['rgba(255, 212, 59, 0.45)','amarelo'],['rgba(105, 219, 124, 0.4)','verde'],['rgba(116, 192, 252, 0.42)','azul'],['rgba(250, 162, 193, 0.45)','rosa'],['rgba(255, 169, 77, 0.45)','laranja'],['rgba(177, 151, 252, 0.42)','lilás']];
const ICO = {
  hi: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 19h4l10.5 -10.5a2.828 2.828 0 1 0 -4 -4l-10.5 10.5v4"/> <path d="M12.5 5.5l4 4"/> <path d="M4.5 13.5l4 4"/> <path d="M21 15v4h-8l4 -4l4 0"/></svg>',
  more: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0"/> <path d="M11 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0"/> <path d="M18 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0"/></svg>',
  none: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.042 16.045a9 9 0 0 0 -12.087 -12.087m-2.318 1.677a9 9 0 1 0 12.725 12.73"/> <path d="M3 3l18 18"/></svg>'
};
let edSeq = 0;
function ntOptions(pkg, kindPref){
  const p = A.pkgs.get(pkg);
  const use = p.ntUse || {};
  return Object.entries(p.notetypes).map(([id, nt]) => ({ id, nt, use: use[id] || 0 }))
    .sort((a, b) => (kindPref != null ? (b.nt.kind === kindPref) - (a.nt.kind === kindPref) : 0) || b.use - a.use || a.nt.name.localeCompare(b.nt.name));
}
// draft: {mid, flds[], tags, did, image?:{name, blob}, angle?} ; existing: {note}
function mountEditor(container, opts){
  const id = 'ed' + (++edSeq);
  const pkg = opts.pkg; const p = A.pkgs.get(pkg);
  const isNew = !opts.note;
  const d = isNew ? opts.draft : { mid: opts.note.mid, flds: opts.note.flds.slice(), tags: opts.note.tags };
  const box = document.createElement('div');
  box.className = 'paper editor'; box.id = id;
  let head = '<div class="head"><span>' + esc(opts.title || (isNew ? 'Card novo' : 'Editar card')) + '</span><span>' + esc(isNew ? '' : (p.notetypes[d.mid] || {}).name || '') + '</span></div>';
  if (opts.angle) head += '<div style="padding:12px 16px 0"><p class="angle">' + esc(opts.angle) + '</p></div>';
  box.innerHTML = head +
    '<div class="tools" role="toolbar" aria-label="Formatação">' +
      '<div class="trow">' +
        '<button data-cmd="bold" aria-label="Negrito" aria-pressed="false" title="Negrito (⌘B)"><b>B</b></button>' +
        '<button data-cmd="italic" aria-label="Itálico" aria-pressed="false" title="Itálico (⌘I)"><i class="ti">I</i></button>' +
        '<button data-cmd="underline" aria-label="Sublinhado" aria-pressed="false" title="Sublinhado (⌘U)"><u>U</u></button>' +
        '<span class="tsep" aria-hidden="true"></span>' +
        '<button data-panel="hi" aria-label="Grifar" aria-expanded="false" title="Grifar (⌘⇧H)" class="tbig">' + ICO.hi + '<span class="cbar" data-role="hibar"></span></button>' +
        '<button data-panel="color" aria-label="Cor do texto" aria-expanded="false" title="Cor do texto" class="tbig"><span class="ta">A</span><span class="cbar" data-role="colbar"></span></button>' +
        '<button data-cmd="cloze" aria-label="Transformar seleção em lacuna" title="Lacuna" data-role="clozebtn">[…]</button>' +
        '<span class="tgrow" aria-hidden="true"></span>' +
        '<button data-panel="more" aria-label="Mais formatação" aria-expanded="false" title="Mais">' + ICO.more + '</button>' +
      '</div>' +
      '<div class="tpanel" data-role="tpanel" hidden></div>' +
    '</div>' +
    (isNew ? '<div class="fld"><div class="lbl">Tipo de nota</div><select class="inp" data-role="nt" aria-label="Tipo de nota" style="margin-top:0">' +
      ntOptions(pkg).map(o => '<option value="' + esc(o.id) + '"' + (o.id === d.mid ? ' selected' : '') + '>' + esc(o.nt.name) + (o.nt.kind === 1 ? ' (lacunas)' : '') + '</option>').join('') + '</select></div>' +
      '<div class="fld"><div class="lbl">Baralho</div><select class="inp" data-role="deck" aria-label="Baralho" style="margin-top:0">' +
      deckOptions(pkg).map(o => '<option value="' + esc(o.id) + '"' + (o.id === d.did ? ' selected' : '') + '>' + esc(o.path) + '</option>').join('') + '</select></div>' : '') +
    '<div data-role="fields"></div>' +
    '<div class="fld"><div class="lbl">Tags</div><input class="inp" data-role="tags" aria-label="Tags" style="margin-top:0" autocapitalize="off" autocorrect="off" spellcheck="false"></div>' +
    '<div class="edfoot">' +
      '<button class="secondary" data-role="pv">Ver prévia</button>' +
      '<div class="preview" data-role="pvbox" hidden></div>' +
      '<button class="primary" data-role="save">' + (isNew ? 'Salvar card' : 'Salvar alterações') + '</button>' +
      '<button class="danger" data-role="cancel">' + (isNew ? 'Descartar' : 'Cancelar') + '</button>' +
    '</div>';
  container.appendChild(box);
  const q = sel => box.querySelector(sel);
  if (isNew) wireDeckSelect(box.querySelector('[data-role=deck]'), pkg);
  q('[data-role=tags]').value = d.tags || '';
  const objUrls = [];
  async function drawFields(){
    const nt = p.notetypes[d.mid] || { flds: ['Frente', 'Verso'] };
    const wrap = q('[data-role=fields]');
    wrap.innerHTML = nt.flds.map((name, i) => '<div class="fld"><div class="lbl" id="' + id + 'l' + i + '">' + esc(name) + '</div><div contenteditable="true" role="textbox" aria-multiline="true" aria-labelledby="' + id + 'l' + i + '" data-i="' + i + '"></div></div>').join('');
    wrap.querySelectorAll('[contenteditable]').forEach(el => { el.innerHTML = deferImgs(d.flds[Number(el.dataset.i)] || ''); });
    for (const img of wrap.querySelectorAll('img[data-fsrc]')) {
      const raw = img.getAttribute('data-fsrc');
      img.removeAttribute('data-fsrc');
      let name = raw; try { name = decodeURIComponent(raw); } catch(e){}
      img.dataset.src = raw;
      let url = null;
      if (d.image && d.image.name === name) { url = URL.createObjectURL(d.image.blob); objUrls.push(url); }
      else url = await mediaUrl(pkg, name);
      if (url) img.src = url;
    }
  }
  function readFields(){
    const out = [];
    q('[data-role=fields]').querySelectorAll('[contenteditable]').forEach(el => {
      const t = document.createElement('template'); t.innerHTML = el.innerHTML;
      t.content.querySelectorAll('img[data-src]').forEach(img => { img.setAttribute('src', img.dataset.src); img.removeAttribute('data-src'); });
      out[Number(el.dataset.i)] = t.innerHTML.replace(/(<br\s*\/?>\s*)+$/i, '').replace(/^\s+|\s+$/g, '');
    });
    return out;
  }
  drawFields();
  if (isNew) {
    q('[data-role=nt]').addEventListener('change', e => { const cur = readFields(); d.mid = e.target.value; d.flds = cur; drawFields(); syncCloze(); });
  }
  let lastEditable = null;
  box.addEventListener('focusin', e => { if (e.target.isContentEditable) lastEditable = e.target.closest('[contenteditable]'); });
  const tools = q('.tools'), panel = q('[data-role=tpanel]');
  let openPanel = null;
  const lastColor = () => (A.prefs.fmt && A.prefs.fmt.color) || COLORS[1][0];
  const lastHi = () => (A.prefs.fmt && A.prefs.fmt.hi) || HILITES[0][0];
  const palIdx = () => Math.min(PALETTES.length - 1, Math.max(0, (A.prefs.fmt && A.prefs.fmt.pal) || 0));
  const setFmt = (k, v) => { A.prefs.fmt = Object.assign({}, A.prefs.fmt, { [k]: v }); savePrefs(); };
  function paintBars(){ q('[data-role=colbar]').style.background = lastColor(); q('[data-role=hibar]').style.background = lastHi(); }
  function syncCloze(){ const nt = p.notetypes[d.mid]; q('[data-role=clozebtn]').hidden = !(nt && nt.kind === 1); }
  paintBars(); syncCloze();
  function drawPanel(kind){
    openPanel = kind;
    for (const b of tools.querySelectorAll('[data-panel]')) b.setAttribute('aria-expanded', String(b.dataset.panel === kind));
    if (!kind) { panel.hidden = true; panel.innerHTML = ''; return; }
    const sw = (val, name, attr, meaning, cur) => '<button class="sw2' + (val === cur ? ' on' : '') + '" ' + attr + '="' + val + '" aria-label="' + esc(name + (meaning ? ': ' + meaning : '')) + '" title="' + esc(meaning || name) + '"><i style="background:' + val + '"></i></button>';
    let h = '';
    if (kind === 'color') {
      const pi = palIdx(), cols = paletteColors(pi);
      h = '<div class="ptabs" role="group" aria-label="Paleta">' + PALETTES.map(([n], i) => '<button class="ptab' + (i === pi ? ' on' : '') + '" data-pal="' + i + '" aria-pressed="' + (i === pi) + '">' + esc(n) + '</button>').join('') + '</div>' +
        '<div class="sws">' + cols.map(([c, n]) => sw(c, n, 'data-color', pi === 0 ? colorMeaning(c) : '', lastColor())).join('') +
        '<button class="sw2 none" data-color="none" aria-label="Tirar a cor" title="Tirar a cor">' + ICO.none + '</button></div>' +
        (pi === 0 ? '<div class="pleg">' + COLORS.map(([c]) => '<span><i style="background:' + c + '"></i>' + esc(colorMeaning(c)) + '</span>').join('') + '</div>' : '');
    } else if (kind === 'hi') {
      h = '<div class="sws">' + HILITES.map(([c, n]) => sw(c, n, 'data-hi', '', lastHi())).join('') +
        '<button class="sw2 none" data-hi="none" aria-label="Tirar o grifo" title="Tirar o grifo">' + ICO.none + '</button></div>';
    } else {
      h = '<div class="mgrid">' +
        '<button data-cmd="strikeThrough"><s>Tachado</s></button>' +
        '<button data-cmd="superscript">x<sup>2</sup> Sobrescrito</button>' +
        '<button data-cmd="subscript">x<sub>2</sub> Subscrito</button>' +
        '<button data-cmd="insertUnorderedList">• Lista</button>' +
        '<button data-cmd="insertOrderedList">1. Lista numerada</button>' +
        '<button data-cmd="big">Texto maior</button>' +
        '<button data-cmd="clear">Limpar formatação</button>' +
      '</div>';
    }
    panel.innerHTML = h; panel.hidden = false;
  }
  // tira uma propriedade de estilo (cor, grifo) dos trechos selecionados
  function stripStyle(ed, prop){
    const s = window.getSelection(); if (!s.rangeCount) return;
    const r = s.getRangeAt(0); if (!ed.contains(r.commonAncestorContainer)) return;
    const els = [...ed.querySelectorAll('[style], font[color]')].filter(el => r.intersectsNode(el));
    let up = r.commonAncestorContainer.nodeType === 1 ? r.commonAncestorContainer : r.commonAncestorContainer.parentElement;
    while (up && up !== ed) { if (up.style || up.tagName === 'FONT') els.push(up); up = up.parentElement; }
    for (const el of els) {
      if (prop === 'color' && el.tagName === 'FONT') el.removeAttribute('color');
      el.style.removeProperty(prop); if (prop === 'background-color') el.style.removeProperty('background');
      if (!el.getAttribute('style')) el.removeAttribute('style');
      if ((el.tagName === 'SPAN' || el.tagName === 'FONT') && !el.attributes.length) { while (el.firstChild) el.parentNode.insertBefore(el.firstChild, el); el.remove(); }
    }
  }
  function applyHi(ed, val){
    if (val === 'none') { stripStyle(ed, 'background-color'); return; }
    if (!document.execCommand('hiliteColor', false, val)) document.execCommand('backColor', false, val);
  }
  function refreshState(){
    for (const b of tools.querySelectorAll('.trow [data-cmd]')) {
      if (!['bold','italic','underline'].includes(b.dataset.cmd)) continue;
      let on = false; try { on = document.queryCommandState(b.dataset.cmd); } catch(e){}
      b.setAttribute('aria-pressed', String(!!on)); b.classList.toggle('on', !!on);
    }
  }
  document.addEventListener('selectionchange', () => { if (lastEditable && document.activeElement === lastEditable && document.body.contains(box)) refreshState(); });
  box.addEventListener('keydown', e => {
    if (!e.target.isContentEditable || !(e.metaKey || e.ctrlKey) || !e.shiftKey || e.key.toLowerCase() !== 'h') return;
    e.preventDefault(); try { document.execCommand('styleWithCSS', false, true); } catch(err){} applyHi(e.target, lastHi());
  });
  tools.addEventListener('pointerdown', e => { if (e.target.closest('button')) e.preventDefault(); });
  tools.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.panel) { drawPanel(openPanel === b.dataset.panel ? null : b.dataset.panel); return; }
    if (b.dataset.pal != null) { setFmt('pal', Number(b.dataset.pal)); drawPanel('color'); return; }
    const ed = lastEditable;
    if (!ed) { toast('Toque primeiro no texto que quer formatar.'); return; }
    ed.focus();
    try { document.execCommand('styleWithCSS', false, true); } catch(err){}
    if (b.dataset.color) {
      if (b.dataset.color === 'none') stripStyle(ed, 'color');
      else { document.execCommand('foreColor', false, b.dataset.color); setFmt('color', b.dataset.color); paintBars(); }
      drawPanel(null);
    }
    else if (b.dataset.hi) { applyHi(ed, b.dataset.hi); if (b.dataset.hi !== 'none') { setFmt('hi', b.dataset.hi); paintBars(); } drawPanel(null); }
    else if (['bold','italic','underline','strikeThrough','superscript','subscript','insertUnorderedList','insertOrderedList'].includes(b.dataset.cmd)) {
      document.execCommand(b.dataset.cmd); refreshState(); if (openPanel === 'more') drawPanel(null);
    }
    else if (b.dataset.cmd === 'big') {
      const s = window.getSelection();
      if (!s.rangeCount || s.isCollapsed) { toast('Selecione o trecho que vai ficar maior.'); return; }
      const tmp = document.createElement('div'); tmp.appendChild(s.getRangeAt(0).cloneContents());
      document.execCommand('insertHTML', false, '<span style="font-size: 1.25em;">' + tmp.innerHTML + '</span>'); drawPanel(null);
    }
    else if (b.dataset.cmd === 'clear') { document.execCommand('removeFormat'); stripStyle(ed, 'background-color'); refreshState(); drawPanel(null); }
    else if (b.dataset.cmd === 'cloze') {
      const s = window.getSelection();
      if (!s.rangeCount || s.isCollapsed) { toast('Selecione a palavra que vai virar lacuna.'); return; }
      const r = s.getRangeAt(0);
      if (!ed.contains(r.commonAncestorContainer)) return;
      const tmp = document.createElement('div'); tmp.appendChild(r.cloneContents());
      let n = 0; for (const f of readFields()) for (const x of C.clozeNumbers(f)) n = Math.max(n, x);
      document.execCommand('insertHTML', false, '{{c' + (n + 1) + '::' + tmp.innerHTML + '}}');
    }
  });
  function collect(){
    const tags = q('[data-role=tags]').value.trim().split(/\s+/).filter(Boolean).join(' ');
    const did = isNew ? q('[data-role=deck]').value : null;
    return { mid: d.mid, flds: readFields(), tags, did };
  }
  q('[data-role=pv]').addEventListener('click', async () => {
    const box2 = q('[data-role=pvbox]');
    if (!box2.hidden) { box2.hidden = true; q('[data-role=pv]').textContent = 'Ver prévia'; return; }
    const v = collect(); const nt = p.notetypes[v.mid];
    const nums = nt.kind === 1 ? [...new Set(v.flds.flatMap(f => [...C.clozeNumbers(f)]))].sort((a,b) => a - b) : [1];
    const ord = nt.kind === 1 ? (nums[0] || 1) - 1 : 0;
    const out = C.renderCard({ flds: v.flds, tags: v.tags }, nt, { ord }, p.decks[v.did || (opts.note && opts.cardDid)] || []);
    box2.innerHTML = '<div class="lbl" style="padding:12px 16px 0;font-size:13px;color:var(--muted);font-weight:700">Frente</div><div class="pv" data-pv="q"></div><div class="lbl" style="padding:0 16px;font-size:13px;color:var(--muted);font-weight:700">Verso</div><div class="pv" data-pv="a"></div>';
    for (const side of ['q','a']) {
      const h = box2.querySelector('[data-pv=' + side + ']'); const root = h.attachShadow({ mode: 'open' });
      let html = out[side];
      if (d.image) html = html.split(d.image.name).join(objUrls[0] || d.image.name);
      await paintInto(root, html, pkg, nt.css);
    }
    box2.hidden = false; q('[data-role=pv]').textContent = 'Esconder prévia';
  });
  q('[data-role=save]').addEventListener('click', async () => {
    const v = collect();
    if (!v.flds.some(f => plainText(f) || /<img/i.test(f))) { toast('O card está vazio.'); return; }
    const btn = q('[data-role=save]'); btn.disabled = true;
    try {
      let res = null;
      if (isNew) res = await saveNewNote(pkg, v, d.image);
      else await saveEdit(pkg, opts.note, v);
      objUrls.forEach(u => URL.revokeObjectURL(u));
      opts.onSaved && opts.onSaved(box, res);
    } catch(e) { toast(e.message || 'Não consegui salvar.'); btn.disabled = false; }
  });
  q('[data-role=cancel]').addEventListener('click', () => { objUrls.forEach(u => URL.revokeObjectURL(u)); opts.onCancel && opts.onCancel(box); });
  return box;
}
function renderOrds(pkg, nt, flds, tags){
  if (nt.kind === 1) {
    const s = new Set(); for (const f of flds) for (const n of C.clozeNumbers(f)) s.add(n);
    return [...s].sort((a, b) => a - b).map(n => n - 1);
  }
  const ords = [];
  nt.tmpls.forEach((t, i) => { const r = C.renderCard({ flds, tags }, nt, { ord: i }, []); if (plainText(r.q) || /<img/i.test(r.q)) ords.push(i); });
  return ords;
}
function uniqueId(base, taken){ let x = base; while (taken(String(x))) x++; return x; }
async function saveNewNote(pkg, v, image){
  const p = A.pkgs.get(pkg); const nt = p.notetypes[v.mid];
  const ords = renderOrds(pkg, nt, v.flds, v.tags);
  if (!ords.length) throw new Error(nt.kind === 1 ? 'Marque pelo menos uma lacuna: selecione a palavra e toque em […].' : 'A frente do card ficou vazia.');
  const now = Date.now();
  const nidNum = uniqueId(now, x => A.cards.has(x));
  const note = { id: String(nidNum), guid: randGuid(), mid: v.mid, flds: nt.flds.map((_, i) => v.flds[i] || ''), tags: v.tags, pkg, local: true, dirty: true, mt: now };
  let next = nidNum + 1;
  const cards = ords.map(ord => { const cid = uniqueId(next, x => A.cards.has(x) || x === note.id); next = cid + 1; return { id: String(cid), nid: note.id, did: v.did, ord, pos: now - 1e14, susp: false, pkg, tags: v.tags, local: true }; });
  const media = [];
  if (image && note.flds.some(f => f.includes(image.name))) media.push({ key: pkg + '/' + image.name, pkg, blob: image.blob, local: true });
  await Store.putMany('notes', [note]); await Store.putMany('cards', cards); await Store.putMany('media', media);
  for (const c of cards) A.cards.set(c.id, c);
  p.count += cards.length; p.pending = (p.pending || 0) + 1;
  await Store.putMany('pkgs', [p]);
  A.noteCache.delete(pkg); mediaCache.delete(pkg + '/' + (image && image.name));
  markNote(note);
  chState().made++;
  addXp(XP_CREATE);
  return { cards: cards.map(c => c.id), did: v.did, mid: v.mid, tags: v.tags };
}
async function saveEdit(pkg, note, v){
  const p = A.pkgs.get(pkg); const nt = p.notetypes[note.mid];
  const wasDirty = !!note.dirty;
  const n = Object.assign({}, note, { flds: nt.flds.map((_, i) => v.flds[i] || ''), tags: v.tags, dirty: true, mt: Date.now() });
  delete n._norm;
  const mine = pkgCards(pkg).filter(c => c.nid === note.id);
  const ords = renderOrds(pkg, nt, n.flds, n.tags);
  const changed = [];
  for (const c of mine) { const susp = !ords.includes(c.ord); if (c.tags !== n.tags || c.susp !== susp) { c.tags = n.tags; c.susp = susp; changed.push(c); } }
  let next = Date.now();
  for (const ord of ords) if (!mine.some(c => c.ord === ord)) {
    const cid = uniqueId(next, x => A.cards.has(x)); next = cid + 1;
    const c = { id: String(cid), nid: n.id, did: mine[0] ? mine[0].did : mostUsedDeck(pkg), ord, pos: Date.now() - 1e14, susp: false, pkg, tags: n.tags, local: true };
    A.cards.set(c.id, c); changed.push(c); p.count++;
  }
  await Store.putMany('notes', [n]); await Store.putMany('cards', changed);
  if (!wasDirty) p.pending = (p.pending || 0) + 1;
  await Store.putMany('pkgs', [p]);
  A.noteCache.delete(pkg);
  markNote(n);
}
RENDER.edit = async function(params){
  const p = A.pkgs.get(params.pkg);
  show('edit', 'Editar card', true);
  const mount = $('editMount'); mount.innerHTML = '';
  const note = await Store.get('notes', params.nid);
  if (!note) { mount.innerHTML = '<p class="note">Este card não existe mais.</p>'; return; }
  const c0 = pkgCards(p.id).find(c => c.nid === note.id);
  mountEditor(mount, { pkg: p.id, note, cardDid: c0 && c0.did,
    onSaved: () => { toast('Alterações salvas.'); back(); },
    onCancel: () => back() });
};

// ---------- wrong question → card ----------
let wImage = null, wAbort = null;
const W = { ctx:null, recId:null, area:'', pat:'' };
const wType = () => document.querySelector('input[name=wType]:checked').value;
function drawWChips(){
  $('wArea').innerHTML = AREAS.map(a => '<button class="chip" data-area="' + a[0] + '" aria-pressed="' + (W.area === a[0]) + '">' + esc(a[2]) + '</button>').join('');
  $('wPat').innerHTML = PADROES.map(p => '<button class="chip" data-pat="' + p[0] + '" aria-pressed="' + (W.pat === p[0]) + '">' + esc(p[1]) + '</button>').join('');
}
$('wArea').addEventListener('click', e => { const b = e.target.closest('[data-area]'); if (!b) return; W.area = W.area === b.dataset.area ? '' : b.dataset.area; drawWChips(); });
$('wPat').addEventListener('click', e => { const b = e.target.closest('[data-pat]'); if (!b) return; W.pat = W.pat === b.dataset.pat ? '' : b.dataset.pat; drawWChips(); });
function updateWrongMode(){
  const leit = wType() === 'leitura';
  $('wMethod').hidden = !leit;
  $('wImgInCard').closest('label').hidden = leit;
  $('wManual').hidden = leit;
  $('wForce').hidden = !leit || !sampleFn;
  $('wGo').textContent = leit ? 'Registrar no catálogo' : 'Gerar card';
  $('wGo').hidden = leit ? false : !sampleFn;
}
document.querySelectorAll('input[name=wType]').forEach(r => r.addEventListener('change', () => { $('wOut').innerHTML = ''; updateWrongMode(); }));
function captureCtx(){
  W.ctx = { pkg: $('wPkg').value, q: $('wQ').value.trim(), a: $('wA').value.trim(), why: $('wWhy').value.trim(), fonte: $('wSrc').value.trim(),
    area: W.area, tema: '', motivo: wType(), padrao: W.pat, nota: $('wLesson').value.trim(), photo: wImage ? wImage.blob : null };
  W.recId = null;
  return W.ctx;
}
function errFromCtx(ctx, cards){
  return { id: newErrId(), t: Date.now(), pkg: ctx.pkg, q: ctx.q, a: ctx.a, why: ctx.why, fonte: ctx.fonte, area: ctx.area, tema: ctx.tema,
    motivo: ctx.motivo, padrao: ctx.motivo === 'leitura' ? ctx.padrao : '', nota: ctx.nota, photo: ctx.photo || null, cards: cards || [] };
}
function linkCards(res){
  if (!W.ctx || !res) return;
  if (!W.ctx.tema) { const dk = deckOptions(W.ctx.pkg).find(o => o.id === res.did); if (dk) W.ctx.tema = dk.path.split('::').pop(); }
  if (W.recId && A.errors.has(W.recId)) { const r = A.errors.get(W.recId); r.cards = (r.cards || []).concat(res.cards); saveError(r); }
  else { const r = saveError(errFromCtx(W.ctx, res.cards)); W.recId = r.id; }
}
function registerReading(){
  if (!W.pat) { toast('Escolha o tipo de erro de leitura.'); return; }
  const ctx = captureCtx();
  if (!ctx.q && !ctx.photo && !ctx.nota) { toast('Cole a questão ou escreva a lição.'); $('wQ').focus(); return; }
  const r = saveError(errFromCtx(ctx, []));
  W.recId = r.id;
  $('wOut').innerHTML = '<div class="paper" style="margin-top:16px"><div class="head"><span>Catálogo de método</span><span>' + esc(padraoName(r.padrao)) + '</span></div><div class="body"><p style="margin:0">Registrado. Ele aparece no Caderno de erros, na aba Catálogo de método.</p></div></div>';
  afterDraft();
}
RENDER.wrong = function(params){
  show('wrong', 'Questão errada', true);
  const sel = $('wPkg');
  sel.innerHTML = [...A.pkgs.values()].map(p => '<option value="' + esc(p.id) + '">' + esc(p.name) + '</option>').join('');
  if (params.pkg && A.pkgs.has(params.pkg)) sel.value = params.pkg;
  $('wrongPkgField').hidden = A.pkgs.size < 2;
  if (params.fresh && !params.back) resetWrong();
  drawWChips();
  checkSample().then(updateWrongMode);
};
function resetWrong(){
  $('wQ').value = ''; $('wA').value = ''; $('wWhy').value = ''; $('wSrc').value = ''; $('wLesson').value = '';
  document.querySelector('input[name=wType][value=conteudo]').checked = true;
  W.pat = ''; W.ctx = null; W.recId = null; drawWChips();
  setWImage(null); $('wOut').innerHTML = ''; $('wGo').disabled = false; updateWrongMode();
}
function setWImage(img){
  if (wImage && wImage.url) URL.revokeObjectURL(wImage.url);
  wImage = img;
  $('wThumb').hidden = !img; $('wImgPickWrap').hidden = !!img;
  if (img) $('wThumbImg').src = img.url;
}
$('wImgPick').addEventListener('click', () => { $('imgFile').value = ''; $('imgFile').click(); });
$('wImgClear').addEventListener('click', () => setWImage(null));
$('imgFile').addEventListener('change', async () => {
  const f = $('imgFile').files[0]; if (!f) return;
  try { const blob = await shrinkImage(f); setWImage({ blob, url: URL.createObjectURL(blob) }); }
  catch(e) { toast('Não consegui abrir esta imagem. Tente uma foto em JPG ou PNG.'); }
});
let sampleFn = null, sampleImages = false;
async function checkSample(){
  if (sampleFn !== null) return sampleFn;
  try {
    sampleFn = (window.claude && window.claude.use) ? await window.claude.use('sample') : false;
    if (sampleFn) { const lim = await sampleFn.limits().catch(() => null); sampleImages = !!(lim && lim.images); }
  } catch(e) { sampleFn = false; }
  if (!sampleFn) { if (wType() !== 'leitura') { $('wGo').hidden = true; if (!$('wOut').innerHTML) $('wOut').innerHTML = '<p class="note">Gerar com o Claude não está disponível aqui. Escreva o card você mesmo; ele segue as mesmas regras de tipo de nota e baralho.</p>'; } }
  return sampleFn;
}
function buildPrompt(pkg, info){
  const p = A.pkgs.get(pkg);
  const nts = ntOptions(pkg).slice(0, 8).map(o => ({
    nome: o.nt.name, tipo: o.nt.kind === 1 ? 'lacunas (cloze)' : 'frente/verso',
    campos: o.nt.flds, frente_template: (o.nt.tmpls[0] || {}).q ? o.nt.tmpls[0].q.slice(0, 260) : ''
  }));
  const decks = deckOptions(pkg).map(o => o.path).slice(0, 200);
  const sit = { conteudo: 'Errou por falta de conteúdo.', raciocinio: 'Sabia o conteúdo, mas errou o raciocínio: o card deve cobrar o passo de decisão que falhou.', acertei: 'Acertou com dúvida e quer fixar o ponto.', leitura: 'Errou por leitura, mas pediu o card mesmo assim.' }[info.type];
  const legend = COLORS.map(([c, n]) => c + ' (' + n + ') = ' + colorMeaning(c)).join('; ');
  return [
    'Transforme esta questão de prova de residência médica em flashcard para o caderno de erros do estudante no Anki.',
    '',
    'Regras do molde dele (siga à risca):',
    '- 1 card por questão. Só faça 2 se houver um segundo ângulo realmente cobrável e diferente. Nunca mais de 2.',
    '- Atomicidade: cada card cobra um único fato ou decisão.',
    '- Regra dos 15 segundos: a resposta precisa sair em até 15 segundos. Card curto, nada denso.',
    '- A frente é uma cena clínica curta ou uma pergunta de decisão (ex.: "Gestante de 28 semanas com … → conduta?").',
    '- Em lacunas, use o formato (Assunto) + Comando + omissão: comece com o tema entre parênteses, depois o comando, e omita só a palavra decisiva com {{c1::resposta}} (dica opcional: {{c1::resposta::dica}}).',
    '- Pode usar frente/verso em vez de lacunas quando isso fixar melhor.',
    '- Mire no conceito que causou o erro, não em detalhes laterais da questão.',
    '- Destaque a palavra-chave com <b>…</b>. Use só HTML simples (<b>, <i>, <br>, <span style="color:#HEX">).',
    '- Cores com significado fixo: pinte de 1 a 3 palavras-chave por card com <span style="color:#HEX">…</span>, só quando o significado se aplicar: ' + legend + '. Nunca pinte dentro da lacuna {{c1::…}}. Se nenhuma cor se aplicar, não pinte.',
    '- Tags: 3 a 5, sem espaços (use _). Inclua a fonte se aparecer (ex.: USP_2024_Q61), o tema e caderno_de_erros.',
    '- Português do Brasil, linguagem de prova.',
    '',
    'Tipos de nota disponíveis (use o nome exato e preencha os campos pelo nome exato; campos que não fizerem sentido ficam vazios):',
    JSON.stringify(nts),
    '',
    'Baralhos disponíveis (escolha o caminho exato do tema mais adequado):',
    JSON.stringify(decks),
    '',
    'Questão:', info.q.slice(0, 6000),
    '',
    'Gabarito e comentário:', (info.a || '(não informado)').slice(0, 6000),
    '',
    'O que o estudante marcou e por quê:', (info.why || '(não informado)').slice(0, 2000),
    '',
    'Situação: ' + sit,
    'Fonte informada pelo estudante: ' + (info.fonte || '(não informada)'),
    'Grande área informada pelo estudante: ' + (info.area ? areaName(info.area) : '(não informada, classifique)'),
    info.hasImage ? ('A imagem anexada faz parte da questão.' + (info.imgInCard ? ' Coloque o marcador [[IMAGEM]] no campo onde a imagem deve aparecer no card (normalmente na frente).' : ' Não coloque a imagem no card.')) : '',
    '',
    'Responda só com JSON neste formato:',
    '{"registro":{"area":"uma de: ' + AREAS.map(a => a[1]).join(', ') + '","tema":"tema curto da questão, ex.: Vulvovaginites","fonte":"banca ano e número da questão, se aparecerem; senão vazio"},"cards":[{"notetype":"nome exato","deck":"caminho exato","fields":{"Campo":"html"},"tags":["tag1","tag2"],"angulo":"o que este card cobra, em uma frase"}]}'
  ].join('\n');
}
function sampleErrorText(code){
  return ({
    not_granted: 'Você não permitiu o uso do Claude nesta página. Dá para escrever o card você mesmo.',
    rate_limited: 'Muitos pedidos seguidos. Espere um minuto e tente de novo.',
    invalid_json: 'A resposta veio fora do formato. Toque em gerar de novo.',
    refused: 'O Claude não quis gerar este card. Tente reformular ou escreva você mesmo.',
    image_rejected: 'A imagem não foi aceita. Tente outra foto ou gere sem imagem.',
    images_unavailable: 'Enviar imagens não está disponível aqui. Tire a foto e gere de novo.',
    prompt_too_large: 'A questão ficou longa demais. Corte o comentário e tente de novo.',
    session_expired: 'Sua sessão expirou. Recarregue a página.',
    sampling_disabled: 'O uso do Claude está desligado nesta conta. Escreva o card você mesmo.'
  })[code] || 'Não consegui gerar o card agora. Tente de novo.';
}
$('wGo').addEventListener('click', () => generateCards(false));
$('wForce').addEventListener('click', () => generateCards(true));
$('wManual').addEventListener('click', () => {
  const pkg = $('wPkg').value; const ntOpt = ntOptions(pkg, 1)[0];
  captureCtx();
  $('wOut').innerHTML = '';
  const img = wImage && $('wImgInCard').checked ? { name: 'fichario-' + Date.now() + '.jpg', blob: wImage.blob } : null;
  const flds = ntOpt.nt.flds.map(() => '');
  if (img) flds[0] = '<img src="' + img.name + '">';
  addDraftEditor(pkg, { mid: ntOpt.id, flds, tags: 'caderno_de_erros', did: mostUsedDeck(pkg), image: img }, null, 1, 1);
});
async function generateCards(force){
  const pkg = $('wPkg').value;
  const type = wType();
  if (type === 'leitura' && !force) { registerReading(); return; }
  const info = { q: $('wQ').value.trim(), a: $('wA').value.trim(), why: $('wWhy').value.trim(), type, hasImage: !!wImage && sampleImages, imgInCard: $('wImgInCard').checked, fonte: $('wSrc').value.trim(), area: W.area };
  if (!info.q && !wImage) { toast('Cole o enunciado ou escolha a foto da questão.'); $('wQ').focus(); return; }
  captureCtx();
  if (!info.q) info.q = '(enunciado na imagem anexada)';
  const out = $('wOut');
  const sample = await checkSample();
  if (!sample) return;
  if (wAbort) wAbort.abort();
  wAbort = new AbortController();
  out.innerHTML = '<div class="thinking"><span class="spinner" aria-hidden="true"></span><span>Montando o card no seu molde…</span><button class="textbtn" id="wStop">Parar</button></div>';
  $('wStop').addEventListener('click', () => wAbort && wAbort.abort());
  $('wGo').disabled = true;
  const imgName = 'fichario-' + Date.now() + '.jpg';
  try {
    const opts = { signal: wAbort.signal, modelTier: 'default' };
    if (info.hasImage) opts.images = [wImage.blob];
    const res = await sample.json(buildPrompt(pkg, info), opts);
    const cards = (res && Array.isArray(res.cards) ? res.cards : []).slice(0, 2);
    const reg = res && res.registro && typeof res.registro === 'object' ? res.registro : {};
    if (W.ctx) {
      if (!W.ctx.area) W.ctx.area = areaFromText(reg.area);
      if (!W.ctx.fonte && reg.fonte) W.ctx.fonte = String(reg.fonte).trim();
      if (reg.tema) W.ctx.tema = String(reg.tema).trim();
    }
    out.innerHTML = '';
    if (!cards.length) { out.innerHTML = '<p class="note">Nenhum card veio na resposta. Tente de novo ou escreva você mesmo.</p>'; return; }
    const p = A.pkgs.get(pkg);
    const decks = deckOptions(pkg);
    cards.forEach((c, i) => {
      const opt = ntOptions(pkg).find(o => o.nt.name === c.notetype) || ntOptions(pkg).find(o => norm(o.nt.name) === norm(c.notetype)) || ntOptions(pkg, 1)[0];
      const nt = opt.nt;
      const fields = c.fields && typeof c.fields === 'object' ? c.fields : {};
      let flds = nt.flds.map(name => { const k = Object.keys(fields).find(x => x === name) || Object.keys(fields).find(x => norm(x) === norm(name)); return k ? String(fields[k] || '') : ''; });
      if (!flds.some(Boolean)) { const vals = Object.values(fields).map(String); flds = nt.flds.map((_, j) => vals[j] || ''); }
      let image = null;
      if (wImage && info.imgInCard) {
        image = { name: imgName, blob: wImage.blob };
        const tag = '<img src="' + imgName + '">';
        if (flds.some(f => f.includes('[[IMAGEM]]'))) flds = flds.map(f => f.split('[[IMAGEM]]').join(tag));
        else if (i === 0) flds[0] = (flds[0] ? flds[0] + '<br>' : '') + tag;
      } else flds = flds.map(f => f.split('[[IMAGEM]]').join(''));
      const deck = decks.find(o => o.path === c.deck) || decks.find(o => norm(o.path) === norm(c.deck)) || decks.find(o => o.id === mostUsedDeck(pkg));
      const tags = (Array.isArray(c.tags) ? c.tags : String(c.tags || '').split(/\s+/)).map(t => String(t).trim().replace(/\s+/g, '_')).filter(Boolean).join(' ');
      addDraftEditor(pkg, { mid: opt.id, flds, tags, did: deck.id, image }, c.angulo || c.angle, i + 1, cards.length);
    });
  } catch(e) {
    if (e && e.code === 'cancelled') { out.innerHTML = ''; return; }
    out.innerHTML = '<p class="note" style="color:var(--again)">' + esc(sampleErrorText(e && e.code)) + '</p>';
    if (e && e.code === 'not_granted') { sampleFn = false; $('wGo').hidden = true; }
  } finally { $('wGo').disabled = false; wAbort = null; }
}
function addDraftEditor(pkg, draft, angle, i, total){
  const out = $('wOut');
  mountEditor(out, { pkg, draft, angle, title: total > 1 ? 'Card ' + i + ' de ' + total : 'Card proposto',
    onSaved: (box, res) => { box.remove(); linkCards(res); toast('Card salvo e ligado ao erro. Ele entra primeiro na fila de novos.'); afterDraft(); },
    onCancel: box => { box.remove(); afterDraft(); } });
}
function afterDraft(){
  if ($('wOut').querySelector('.editor')) return;
  const keep = $('wOut').querySelector('.paper');
  const offer = W.ctx && !W.recId;
  $('wOut').innerHTML = (keep ? keep.outerHTML : '') + '<div class="stack">' + (offer ? '<button class="secondary" id="wRegOnly">Registrar o erro sem card</button>' : '') + '<button class="primary" id="wAgain">Outra questão</button><button class="secondary" id="wBack">Voltar</button></div>';
  if (offer) $('wRegOnly').addEventListener('click', () => { const r = saveError(errFromCtx(W.ctx, [])); W.recId = r.id; toast('Erro registrado no caderno.'); afterDraft(); });
  $('wAgain').addEventListener('click', () => { resetWrong(); window.scrollTo(0, 0); $('wQ').focus(); });
  $('wBack').addEventListener('click', () => { resetWrong(); back(); });
}

// ---------- export to Anki (text file) ----------
async function exportPending(pkg){
  const p = A.pkgs.get(pkg);
  const notes = (await Store.getByIndex('notes', pkg)).filter(n => n.dirty);
  if (!notes.length) { p.pending = 0; await Store.putMany('pkgs', [p]); RENDER.deck({ pkg }); return; }
  if (notes.some(n => !n.guid)) { toast('Importe o .apkg deste deck de novo uma vez para liberar a exportação.'); return; }
  progress('Preparando o arquivo', 'Exportando');
  try {
    const byNote = cardsByNote(pkg);
    const qv = s => '"' + String(s).replace(/"/g, '""') + '"';
    const lines = ['#separator:tab', '#html:true', '#guid column:1', '#notetype column:2', '#deck column:3', '#tags column:4'];
    let imgs = 0;
    for (const n of notes) {
      const nt = p.notetypes[n.mid]; if (!nt) continue;
      const cs = byNote.get(n.id) || [];
      const deck = cs.length ? deckPathStr(pkg, cs[0].did) : '';
      const flds = [];
      for (const f of n.flds) {
        let out = f;
        const names = [...f.matchAll(/<img[^>]+src="([^"]+)"/gi)].map(m => m[1]);
        for (const name of names) {
          if (/^(https?:|data:)/i.test(name)) continue;
          const rec = await Store.get('media', pkg + '/' + name);
          if (rec && rec.local) { out = out.split('src="' + name + '"').join('src="' + await blobToDataUrl(rec.blob) + '"'); imgs++; }
        }
        flds.push(out);
      }
      lines.push([n.guid, nt.name, deck, n.tags].concat(flds).map(qv).join('\t'));
    }
    const d = new Date();
    const fname = 'fichario-' + norm(p.name).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-' + d.getFullYear() + String(d.getMonth()+1).padStart(2,'0') + String(d.getDate()).padStart(2,'0') + '.txt';
    progressHide();
    await saveFile(fname, lines.join('\n') + '\n', 'text/plain');
    const now = Date.now();
    for (const n of notes) { n.dirty = false; n.exportedAt = now; delete n._norm; }
    await Store.putMany('notes', notes);
    for (const n of notes) markNote(n);
    p.pending = 0; await Store.putMany('pkgs', [p]);
    A.noteCache.delete(pkg);
    RENDER.deck({ pkg });
    toast('Arquivo salvo. No Anki do computador: Arquivo › Importar e escolha o arquivo.' + (imgs ? ' As imagens vão dentro do arquivo.' : ''));
  } catch(e) {
    progressHide();
    if (e && e.code === 'declined') return;
    toast(e && e.code === 'rate_limited' ? 'Já há um arquivo esperando sua confirmação.' : 'Não consegui salvar o arquivo.');
  }
}


// ---------- progress back to Anki (debug-console script) ----------
function phoneReviewed(p){
  const out = [];
  for (const c of pkgCards(p.id)) { const st = A.states.get(c.id); if (st && st.st > 0 && (st.p || (st.u || 0) > (p.importedAt || 0))) out.push([c, st]); }
  return out;
}
const PY = [
'# Fichário → Anki: progresso das revisões e pastas reorganizadas no celular',
'# Como usar no Anki do computador:',
'#   1. Faça um backup: Arquivo › Criar backup.',
'#   2. Abra o Console de Depuração: Ctrl+Shift+; (Windows e Linux) ou Cmd+Shift+; (Mac).',
'#   3. Cole TODO este texto na caixa de cima e aperte Ctrl+Enter (Cmd+Enter no Mac).',
'# Se você também exportou cards novos (.txt), importe esse arquivo no Anki antes de rodar este.',
'# Cards revisados depois no computador são pulados. Rodar duas vezes não duplica nada.',
'import json',
"DATA = json.loads(r'" + "''__DATA__''" + "')",
'col = mw.col',
'try:',
'    from anki.cards import FSRSMemoryState',
'except Exception:',
'    FSRSMemoryState = None',
'cutoff = col.sched.day_cutoff',
'today = col.sched.today',
'def day_of(ts):',
'    if ts < cutoff:',
'        return today - int((cutoff - ts - 1) // 86400)',
'    return today + 1 + int((ts - cutoff) // 86400)',
'def find(e):',
"    row = col.db.first('select c.id from cards c join notes n on n.id = c.nid where c.id = ? and n.guid = ?', int(e['c']), e['g'])",
'    if row:',
'        return row[0]',
"    row = col.db.first('select c.id from cards c join notes n on n.id = c.nid where n.guid = ? and c.ord = ?', e['g'], e['o'])",
'    return row[0] if row else None',
'moved = 0',
'move_err = []',
"for m in sorted(DATA.get('moves', []), key=lambda m: m['to'].count('::')):",
'    try:',
'        d = None',
"        if str(m['did']).isdigit():",
"            d = col.decks.get(int(m['did']), default=False)",
'        if not d:',
"            d = col.decks.by_name(m['from'])",
"        if not d or d['name'] == m['to']:",
'            continue',
"        target = col.decks.by_name(m['to'])",
"        if target and target['id'] != d['id']:",
"            cids = col.decks.cids(d['id'], children=False)",
'            if cids:',
"                col.set_deck(cids, target['id'])",
"            if not col.decks.children(d['id']) and not col.decks.cids(d['id'], children=True):",
"                col.decks.remove([d['id']])",
'        else:',
"            col.decks.rename(d, m['to'])",
'        moved += 1',
'    except Exception as ex:',
"        move_err.append(m['to'] + ': ' + str(ex))",
'applied = skipped = missing = added = 0',
'idmap = {}',
'changed = []',
"for e in DATA['cards']:",
'    cid = find(e)',
'    if not cid:',
'        missing += 1',
'        continue',
"    idmap[str(e['c'])] = cid",
"    last = col.db.scalar('select max(id) from revlog where cid = ? and type < 4', cid) or 0",
'    card = col.get_card(cid)',
"    last = max(last, (getattr(card, 'last_review_time', 0) or 0) * 1000)",
"    if last >= e['lr'] - 1000:",
'        skipped += 1',
'        continue',
'    susp = card.queue == -1',
'    if card.odid:',
'        card.did = card.odid',
'        card.odid = 0',
'        card.odue = 0',
"    if e['st'] == 2:",
'        card.type = 2',
'        card.queue = 2',
"        card.ivl = max(1, int(e['sd']))",
"        card.due = day_of(e['lr'] / 1000) + card.ivl",
'        card.left = 0',
'        if not card.factor:',
'            card.factor = 2500',
'    else:',
"        card.type = 1 if e['st'] == 1 else 3",
'        card.queue = 1',
"        card.due = int(e['d'] / 1000)",
'        card.left = 1',
"        if e['st'] == 1:",
'            card.ivl = 0',
'    if susp:',
'        card.queue = -1',
"    card.reps = max(card.reps, int(e['r']))",
"    card.lapses = max(card.lapses, int(e['l']))",
"    if FSRSMemoryState and e.get('s'):",
"        card.memory_state = FSRSMemoryState(stability=float(e['s']), difficulty=float(e['f']))",
"    if hasattr(card, 'last_review_time'):",
"        card.last_review_time = int(e['lr'] / 1000)",
'    changed.append(card)',
'    applied += 1',
"for r in DATA['revlog']:",
'    cid = idmap.get(str(r[1]))',
'    if not cid:',
'        continue',
"    if col.db.scalar('select count() from revlog where id = ?', r[0]):",
'        continue',
"    col.db.execute('insert into revlog (id, cid, usn, ease, ivl, lastIvl, factor, time, type) values (?, ?, -1, ?, ?, ?, ?, ?, ?)', r[0], cid, r[2], r[3], r[4], r[5], r[6], r[7])",
'    added += 1',
'if changed:',
'    col.update_cards(changed)',
'try:',
'    mw.reset()',
'except Exception:',
'    pass',
"print('Fichário: %d pastas reorganizadas, %d cards atualizados, %d já estavam mais novos no computador, %d não encontrados, %d revisões adicionadas ao histórico.' % (moved, applied, skipped, missing, added))",
'for e in move_err:',
"    print('Pasta não movida: ' + e)",
''].join('\n');
async function exportProgress(pkg){
  const p = A.pkgs.get(pkg);
  const list = phoneReviewed(p);
  const moves = pendingMoves(p);
  if (!list.length && !moves.length) { toast('Nenhum card revisado nem pasta reorganizada aqui ainda.'); return; }
  const notes = await Store.getByIndex('notes', pkg); const byId = new Map(notes.map(n => [n.id, n]));
  if (list.some(([c]) => { const n = byId.get(c.nid); return n && !n.guid; })) { toast('Importe o .apkg deste deck de novo uma vez para liberar a exportação.'); return; }
  const cards = [];
  for (const [c, st] of list) {
    const n = byId.get(c.nid); if (!n) continue;
    cards.push({ c: c.id, g: n.guid, o: c.ord, st: st.st, d: st.d, s: +(+st.s).toFixed(4), f: +(+st.f).toFixed(4), sd: st.sd || 0, r: st.r || 0, l: st.l || 0, lr: st.lr || st.u });
  }
  const revlog = (await Store.getByIndex('revlog', pkg)).sort((a, b) => a.id - b.id).map(r => [r.id, r.cid, r.ease, r.ivl, r.lastIvl, r.factor, r.time, r.type]);
  const script = PY.replace('__DATA__', JSON.stringify({ cards, revlog, moves }));
  const d = new Date();
  const fname = 'fichario-progresso-' + norm(p.name).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-' + d.getFullYear() + String(d.getMonth()+1).padStart(2,'0') + String(d.getDate()).padStart(2,'0') + '.txt';
  try {
    await saveFile(fname, script, 'text/plain');
    p.progressExportedAt = Date.now(); await Store.putMany('pkgs', [p]);
    RENDER.deck({ pkg });
    toast('Arquivo salvo. No computador, siga os 3 passos escritos no topo do arquivo.');
  } catch(e) {
    if (e && e.code === 'declined') return;
    toast(e && e.code === 'rate_limited' ? 'Já há um arquivo esperando sua confirmação.' : 'Não consegui salvar o arquivo.');
  }
}

// ---------- import ----------
const MIME = { png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', gif:'image/gif', webp:'image/webp', svg:'image/svg+xml', avif:'image/avif', bmp:'image/bmp',
  mp3:'audio/mpeg', m4a:'audio/mp4', ogg:'audio/ogg', oga:'audio/ogg', wav:'audio/wav', opus:'audio/ogg', aac:'audio/aac', mp4:'video/mp4', webm:'video/webm' };
const mimeOf = n => MIME[(String(n).split('.').pop() || '').toLowerCase()] || 'application/octet-stream';
let sqlPromise = null;
// Abrir a janela de escolha de arquivo sem depender de um clique feito por código: alguns
// navegadores (o app instalado pelo Safari no Mac, por exemplo) ignoram esse clique. Um campo de
// arquivo de verdade, transparente, fica por cima do botão; quem recebe o clique é ele.
function overlayPicker(btn, accept, label, onFile){
  const wrap = document.createElement('span'); wrap.className = 'pickwrap';
  btn.parentNode.insertBefore(wrap, btn); wrap.appendChild(btn);
  const inp = document.createElement('input'); inp.type = 'file'; inp.className = 'pickover'; if (accept) inp.accept = accept;
  inp.setAttribute('aria-label', label); inp.title = '';
  btn.tabIndex = -1; btn.setAttribute('aria-hidden', 'true');
  inp.addEventListener('change', () => { const f = inp.files[0]; inp.value = ''; if (f) onFile(f); });
  wrap.appendChild(inp);
}
const pickDeckOrBackup = f => /^fichario-backup/i.test(f.name) ? readBackup(f) : /\.csv$/i.test(f.name) ? importCrono(f) : importFile(f);
overlayPicker($('importBtn'), '', 'Importar deck (.apkg ou .zip)', pickDeckOrBackup);
overlayPicker($('importBtn2'), '', 'Importar deck (.apkg ou .zip)', pickDeckOrBackup);
overlayPicker($('reimportBtn'), '', 'Importar de novo', f => importFile(f));
overlayPicker($('bkRestoreHome'), '', 'Restaurar de um backup', f => readBackup(f));
overlayPicker($('bkRestoreBtn'), '', 'Restaurar de um backup', f => readBackup(f));
$('file').addEventListener('change', () => { const f = $('file').files[0]; if (f) pickDeckOrBackup(f); });
// No computador: arrastar o arquivo para a janela também importa (deck .apkg/.zip ou backup do Fichário).
let dragDepth = 0;
const hasFiles = e => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
window.addEventListener('dragenter', e => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; $('dropHint').hidden = false; });
window.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('dragleave', e => { if (!hasFiles(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('dropHint').hidden = true; });
window.addEventListener('drop', e => {
  if (!hasFiles(e)) return;
  e.preventDefault(); dragDepth = 0; $('dropHint').hidden = true;
  const f = e.dataTransfer.files[0]; if (!f) return;
  pickDeckOrBackup(f);
});
async function importFile(file){
  try {
    progress('Preparando o leitor de decks');
    await Promise.all([loadScript(CDN.jszip), loadScript(CDN.fzstd), loadScript(CDN.sql)]);
    if (!sqlPromise) sqlPromise = window.initSqlJs();
    const SQL = await sqlPromise;
    progress('Abrindo ' + file.name);
    const buf = await file.arrayBuffer();
    let r;
    try { r = await C.parseApkg(buf, { JSZip: window.JSZip, fzstd: window.fzstd, SQL }, m => progress(m)); }
    catch(e) { throw new Error(/Anki/.test(e && e.message || '') ? e.message : 'Não consegui ler este arquivo. No Anki do computador, exporte de novo como Pacote de baralho do Anki (.apkg).'); }
    if (!r.cards.length) throw new Error('O arquivo não tem nenhum card.');
    progress('Guardando ' + r.cards.length + ' cards');
    let pkgId = 'p' + hashStr(r.name).toString(36);
    const al = (A.aliases || {})[r.name];
    if (!A.pkgs.has(pkgId) && al && A.pkgs.has(al.pkg)) {
      // deck que foi movido para dentro de outro: os cards vão para o lugar novo
      pkgId = al.pkg;
      for (const d in r.decks) { const path = r.decks[d].slice(); if (al.rename && path[0] === r.name) path[0] = al.rename; r.decks[d] = al.prefix.concat(path); }
      r.name = A.pkgs.get(pkgId).name;
    }
    const old = A.pkgs.get(pkgId);
    const notes = r.notes.map(n => ({ id: n.id, guid: n.guid, mid: n.mid, flds: n.flds, tags: n.tags, pkg: pkgId }));
    const noteById = new Map(notes.map(n => [n.id, n])), noteByGuid = new Map(notes.map(n => [n.guid, n]));
    const cards = r.cards.map(c => ({ id: c.id, nid: c.nid, did: c.did, ord: c.ord, pos: c.pos, susp: c.susp, pkg: pkgId, tags: (noteById.get(c.nid) || {}).tags || '' }));
    { // cards que você levou para outro deck continuam lá (o progresso vale onde estiverem)
      const away = new Set(); for (const c of cards) { const ex = A.cards.get(c.id); if (ex && ex.pkg !== pkgId) away.add(c.nid); }
      if (away.size) {
        for (let i = cards.length - 1; i >= 0; i--) if (away.has(cards[i].nid)) cards.splice(i, 1);
        for (let i = notes.length - 1; i >= 0; i--) if (away.has(notes[i].id)) { noteById.delete(notes[i].id); if (noteByGuid.get(notes[i].guid) === notes[i]) noteByGuid.delete(notes[i].guid); notes.splice(i, 1); }
        if (!cards.length) throw new Error('Todos os cards deste arquivo já estão em outro deck, para onde você os moveu.');
      }
    }
    const media = r.media.map(m => ({ key: pkgId + '/' + m.name, pkg: pkgId, blob: new Blob([m.bytes], { type: mimeOf(m.name) }) }));
    const ntUse = {}; for (const n of notes) ntUse[n.mid] = (ntUse[n.mid] || 0) + 1;
    const pkg = { id: pkgId, name: r.name, notetypes: r.notetypes, decks: r.decks, renames: old && old.renames ? old.renames : undefined, ankiPaths: JSON.parse(JSON.stringify(r.decks)), importedAt: Date.now(), count: cards.length, hist: r.hist || {}, ntUse, pending: 0 };
    const remapped = [];
    const states = []; let brought = 0;
    for (const c of r.cards) {
      if (!c.sched) continue;
      const s = Object.assign({}, c.sched, { u: c.sched.lr || 1 });
      const ex = A.states.get(c.id);
      if (!ex || (ex.u || 0) < s.u) { states.push([c.id, s]); brought++; }
    }
    // keep what was created or edited on the phone
    const dropNotes = [], dropCards = [], keptCards = [];
    let pending = 0, preserved = [];
    if (old) {
      // Same deck name: add to what is already here instead of replacing it. A file from one
      // study session only carries that session's cards, so everything else must stay.
      pkg.notetypes = Object.assign({}, old.notetypes, r.notetypes);
      pkg.decks = Object.assign({}, old.decks, r.decks);
      pkg.ankiPaths = Object.assign({}, old.ankiPaths || {}, JSON.parse(JSON.stringify(r.decks)));
      pkg.hist = Object.assign({}, old.hist || {});
      for (const d in (r.hist || {})) { const o = pkg.hist[d] || [0,0,0,0,0], n = r.hist[d]; pkg.hist[d] = o.map((v, i) => Math.max(v || 0, n[i] || 0)); }
      const oldNotes = await Store.getByIndex('notes', pkgId);
      const newCardIds = new Set(cards.map(c => c.id));
      const goneNotes = new Set();
      for (const on of oldNotes) {
        if (on.local || noteById.has(on.id)) continue;
        const twin = on.guid && noteByGuid.get(on.guid);
        if (twin) {            // the same card came again under a new id: keep one copy and its progress
          goneNotes.add(on.id); dropNotes.push(on.id);
          for (const oc of pkgCards(pkgId)) if (oc.nid === on.id) {
            dropCards.push(oc.id);
            const nc = cards.find(c => c.nid === twin.id && c.ord === oc.ord), st = A.states.get(oc.id);
            if (nc && st) { const ex = states.find(x => x[0] === nc.id); const cur = ex ? ex[1] : A.states.get(nc.id); if (!cur || (cur.u || 0) < (st.u || 0)) states.push([nc.id, st]); }
          }
        } else { ntUse[on.mid] = (ntUse[on.mid] || 0) + 1; if (on.dirty) pending++; }
      }
      preserved = pkgCards(pkgId).filter(c => !c.local && !newCardIds.has(c.id) && !goneNotes.has(c.nid));
      const target = new Map();
      for (const on of oldNotes) {
        if (on.local) {
          const match = on.guid && noteByGuid.get(on.guid);
          if (match) { target.set(on.id, match.id); dropNotes.push(on.id); if (on.dirty && (on.mt || 0) > (on.exportedAt || 0)) { match.flds = on.flds; match.tags = on.tags; match.dirty = true; match.mt = on.mt; pending++; } }
          else {
            target.set(on.id, on.id); if (on.dirty) pending++;
            const ont = old.notetypes[on.mid];
            if (!pkg.notetypes[on.mid] && ont && ont.scratch) {
              const tgt = Object.entries(pkg.notetypes).filter(([, nt]) => nt.kind === ont.kind && !nt.scratch).sort((a, b) => (ntUse[b[0]] || 0) - (ntUse[a[0]] || 0))[0];
              if (tgt) {
                const nf = tgt[1].flds.map((_, i) => on.flds[i] || '');
                if (on.flds.length > nf.length && nf.length) nf[nf.length - 1] = [nf[nf.length - 1]].concat(on.flds.slice(nf.length)).filter(Boolean).join('<br>');
                on.flds = nf; on.mid = tgt[0]; on.mt = Date.now(); on.dirty = true; delete on._norm; remapped.push(on);
              } else pkg.notetypes[on.mid] = ont;
            } else if (!pkg.notetypes[on.mid] && ont) pkg.notetypes[on.mid] = ont;
          }
        } else if (on.dirty) {
          const m = noteById.get(on.id);
          if (m) { m.flds = on.flds; m.tags = on.tags; m.dirty = true; m.mt = on.mt; pending++; }
        }
      }
      for (const oc of pkgCards(pkgId).filter(c => c.local)) {
        const tn = target.has(oc.nid) ? target.get(oc.nid) : oc.nid;
        const nc = cards.find(c => c.nid === tn && c.ord === oc.ord);
        if (nc) {
          const st = A.states.get(oc.id);
          const ex = states.find(x => x[0] === nc.id); const cur = ex ? ex[1] : A.states.get(nc.id);
          if (st && (!cur || (cur.u || 0) < (st.u || 0))) { states.push([nc.id, st]); }
          dropCards.push(oc.id);
        } else {
          keptCards.push(oc);
          if (!pkg.decks[oc.did] && old.decks[oc.did]) pkg.decks[oc.did] = old.decks[oc.did];
        }
      }
      for (const n of notes) if (n.dirty) for (const c of cards) if (c.nid === n.id) c.tags = n.tags;
    }
    pkg.pending = pending;
    pkg.count = cards.length + keptCards.length + preserved.length;
    if (old && old.customDecks) {
      pkg.customDecks = {};
      for (const did in old.customDecks) {
        const cd = old.customDecks[did];
        if (cd.anki) { if (pkg.decks[did]) { pkg.customDecks[did] = cd; if (!cd.del) pkg.decks[did] = cd.path.slice(); } continue; }
        pkg.customDecks[did] = cd;
        if (cd.del) continue;
        const ps = cd.path.join('::');
        const ankiDid = Object.keys(pkg.decks).find(d => !(old.customDecks[d] && !old.customDecks[d].anki) && pkg.ankiPaths[d] && pkg.ankiPaths[d].join('::') === ps);
        if (ankiDid) { for (const c of keptCards) if (c.did === did) c.did = ankiDid; }
        else pkg.decks[did] = cd.path.slice();
      }
    }
    if (old) applyFolderRules(pkg, [cards, keptCards, preserved], old);
    await Store.importPkg(pkg, notes, cards, media, !!old);
    if (keptCards.length) await Store.putMany('cards', keptCards);
    if (remapped.length) { await Store.putMany('notes', remapped); for (const n of remapped) markNote(n); }
    await Store.deleteMany('notes', dropNotes); await Store.deleteMany('cards', dropCards);
    await Store.putStates(states);
    for (const [id, c] of A.cards) if (c.pkg === pkgId) A.cards.delete(id);
    for (const c of cards.concat(keptCards, preserved)) A.cards.set(c.id, c);
    for (const [cid, s] of states) { A.states.set(cid, s); R.dirty.add(bucketOf(cid)); }
    A.pkgs.set(pkgId, pkg);
    A.noteCache.delete(pkgId); mediaCache.clear();
    scheduleSync(1500);
    progressHide();
    toast(old ? cards.length + (cards.length === 1 ? ' card entrou' : ' cards entraram') + ' em ' + pkg.name + '. O deck agora tem ' + pkg.count + '.' : cards.length + ' cards importados' + (brought ? ', com o progresso que já vinha do Anki.' : '.'));
    go('deck', { pkg: pkgId }, { reset:true });
    NAV.unshift({ name: 'home', params: {} });
    if (R.db) { R.decksDirty = true; scheduleSync(); }
    if (R.db) pullDecks().then(d => pullNotes().then(n => { if (n) toast(n === 1 ? '1 card dos seus outros aparelhos entrou neste deck.' : n + ' cards dos seus outros aparelhos entraram neste deck.'); if (n || d) refresh(); })).catch(()=>{});
  } catch(e) { progressError((e && e.message) || 'Algo deu errado na importação.'); }
}

// ---------- export as .apkg ----------
// Two taps on purpose: building the file takes a moment, and the phone only opens the
// share sheet right after a tap. First tap builds, second tap saves.
const APKG = { pkg: null, blob: null, name: '' };
function resetApkg(){ APKG.pkg = null; APKG.blob = null; APKG.name = ''; $('apkgBtn').textContent = 'Preparar arquivo .apkg'; $('apkgNote').textContent = ''; }
async function exportApkg(pkg){
  if (APKG.blob && APKG.pkg === pkg) {
    try { await saveFile(APKG.name, APKG.blob, 'application/octet-stream'); toast('Pronto. Abra o arquivo no Anki, ou importe aqui no Fichário de outro aparelho.'); }
    catch(e) { if (!(e && e.code === 'declined')) toast('Não consegui salvar o arquivo.'); }
    return;
  }
  const p = A.pkgs.get(pkg); if (!p) return;
  try {
    progress('Preparando o gerador de decks', 'Exportando');
    await Promise.all([loadScript(CDN.jszip), loadScript(CDN.sql)]);
    if (!sqlPromise) sqlPromise = window.initSqlJs();
    const SQL = await sqlPromise;
    const withProgress = $('apkgProgress').checked;
    const notes = await Store.getByIndex('notes', pkg);
    const cards = pkgCards(pkg);
    if (!cards.length) throw new Error('Este deck ainda não tem cards para exportar.');
    const decks = {};
    for (const c of cards) if (!decks[c.did]) { const path = deckPathStr(pkg, c.did); decks[c.did] = path ? path.split('::') : [p.name]; }
    const revlog = withProgress ? await Store.getByIndex('revlog', pkg) : [];
    progress('Lendo imagens e áudios', 'Exportando');
    const media = [];
    for (const m of await Store.getByIndex('media', pkg)) {
      if (!m.blob) continue;
      media.push({ name: m.key.slice(pkg.length + 1), bytes: new Uint8Array(await m.blob.arrayBuffer()) });
    }
    const out = await C.buildApkg({ name: p.name, notetypes: p.notetypes, decks, notes, cards, states: A.states, revlog, media, withProgress },
      { JSZip: window.JSZip, SQL }, m => progress(m, 'Exportando'));
    const d = new Date();
    APKG.pkg = pkg;
    APKG.blob = new Blob([out.bytes], { type: 'application/octet-stream' });
    APKG.name = (norm(p.name).replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'fichario').toUpperCase() + '_' + d.getFullYear() + String(d.getMonth()+1).padStart(2,'0') + String(d.getDate()).padStart(2,'0') + '.apkg';
    progressHide();
    $('apkgBtn').textContent = 'Salvar ' + APKG.name;
    $('apkgNote').textContent = out.cards + (out.cards === 1 ? ' card' : ' cards') + ' em ' + out.notes + (out.notes === 1 ? ' nota' : ' notas') +
      (out.media ? ', ' + out.media + (out.media === 1 ? ' imagem ou áudio' : ' imagens e áudios') : '') +
      (withProgress ? ', ' + out.withState + ' com progresso' : ', sem progresso') + '. Toque de novo para salvar.';
  } catch(e) { progressError((e && e.message) || 'Não consegui montar o arquivo.'); }
}
$('apkgBtn').addEventListener('click', () => exportApkg(curDeck()));
$('apkgProgress').addEventListener('change', resetApkg);

// ---------- stats ----------
function histFor(pkgIds){
  const out = {};
  const add = (h) => { for (const d in h) { const a = out[d] || (out[d] = [0,0,0,0,0]); for (let i = 0; i < 5; i++) a[i] += h[d][i] || 0; } };
  for (const id of pkgIds) { const p = A.pkgs.get(id); if (p && p.hist) add(p.hist); if (A.stats[id]) add(A.stats[id]); }
  return out;
}
function barSvg(values, label, color){
  const W = 330, H = 110, n = values.length, max = Math.max(1, ...values), gap = 2, bw = (W - gap * (n - 1)) / n;
  let bars = '';
  values.forEach((v, i) => {
    const h = v ? Math.max(2, Math.round((v / max) * (H - 4))) : 1;
    bars += '<rect x="' + (i * (bw + gap)).toFixed(1) + '" y="' + (H - h) + '" width="' + bw.toFixed(1) + '" height="' + h + '" rx="1.5" style="fill:' + (v ? color : 'var(--line)') + '"><title>' + v + '</title></rect>';
  });
  return '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(label) + '">' + bars + '</svg>';
}
RENDER.stats = function(params){
  show('stats', 'Estatísticas', true);
  const sel = $('statsScope');
  const pk = [...A.pkgs.values()].sort((a,b) => a.name.localeCompare(b.name, 'pt-BR'));
  sel.innerHTML = '<option value="">Todos os decks</option>' + pk.map(p => '<option value="' + esc(p.id) + '">' + esc(p.name) + '</option>').join('');
  sel.value = params.pkg && A.pkgs.has(params.pkg) ? params.pkg : '';
  $('statsScopeField').hidden = pk.length < 2;
  if (params.tab) ST.tab = params.tab; else if (!params.back) { ST.tab = 'geral'; ST.trail = []; }
  if (params.trail) ST.trail = params.trail.slice();
  document.querySelector('input[name=statTab][value=' + ST.tab + ']').checked = true;
  drawStats();
};
$('statsScope').addEventListener('change', () => { const top = NAV[NAV.length - 1]; if (top) top.params.pkg = $('statsScope').value; ST.trail = []; drawStats(); });
// ---------- estatísticas por área e erros ----------
const ST = { tab:'geral', trail:[] };
document.querySelectorAll('input[name=statTab]').forEach(r => r.addEventListener('change', () => { ST.tab = r.value; ST.trail = []; const top = NAV[NAV.length - 1]; if (top) { top.params.tab = ST.tab; top.params.trail = []; } drawStats(); window.scrollTo(0, 0); }));
const AREA_ALIASES = { 'ginecologia': 'GO', 'obstetricia': 'GO', 'gineco': 'GO', 'gineco e obstetricia': 'GO', 'ginecologia obstetricia': 'GO', 'clinica': 'CM', 'preventiva': 'PREV', 'saude coletiva': 'PREV', 'medicina social': 'PREV', 'pediatria e neonatologia': 'PED' };
function areaOfPath(path){
  for (let i = 0; i < path.length; i++) {
    const n = norm(path[i]);
    const a = AREAS.find(x => norm(x[1]) === n || norm(x[2]) === n || norm(x[0]) === n);
    if (a) return { key: a[0], i };
    if (AREA_ALIASES[n]) return { key: AREA_ALIASES[n], i };
  }
  return { key: '', i: 0 };
}
const pctClass = (r, target) => r == null ? 'na' : r >= target ? 'ok' : r >= target - 0.05 ? 'warn' : 'bad';
const fmtPct = r => r == null ? '–' : Math.round(r * 100) + '%';
function cardInfos(ids){
  const now = Date.now(), cutoff = nextCutoff(now), F = A.fsrs, out = [];
  for (const pid of ids) {
    const p = A.pkgs.get(pid); if (!p) continue;
    for (const c of pkgCards(pid)) {
      if (c.susp) continue;
      const path = p.decks[c.did] || [p.name];
      const ar = areaOfPath(path);
      const rest = ar.key ? path.slice(ar.i + 1) : path.slice(1);
      const st = A.states.get(c.id);
      let R = null;
      if (st && st.st !== 0 && F) { try { R = Number(F.get_retrievability(C.toFsrs(st, now), new Date(now), false)); if (!isFinite(R)) R = null; } catch(e) { R = null; } }
      const t = classify(c, now, cutoff);
      out.push({ c, pid, area: ar.key, rest, prefix: path.slice(0, ar.key ? ar.i + 1 : 1), R, due: t === 'r' || t === 'l', hard: !!(st && (st.l || 0) >= 4), studied: !!(st && st.st !== 0) });
    }
  }
  return out;
}
function aggregate(list){
  const st = list.filter(x => x.R != null);
  return { total: list.length, studied: list.filter(x => x.studied).length, due: list.filter(x => x.due).length, hard: list.filter(x => x.hard).length, R: st.length ? st.reduce((a, x) => a + x.R, 0) / st.length : null, nR: st.length };
}
function nodeRow(name, g, attrs, target){
  const sub = [g.studied + ' de ' + g.total + ' estudados', g.due ? g.due + ' para hoje' : '', g.hard ? g.hard + (g.hard === 1 ? ' difícil' : ' difíceis') : ''].filter(Boolean).join(' · ');
  return '<li><button class="deckrow" ' + attrs + '><span class="nm"><b>' + esc(name) + '</b><span>' + esc(sub) + '</span></span><span class="pct ' + pctClass(g.nR >= 5 ? g.R : null, target) + '">' + (g.nR >= 5 ? fmtPct(g.R) : '–') + '<small>' + (g.nR >= 5 ? 'lembrança' : 'poucos dados') + '</small></span></button></li>';
}
function realPaths(list){ const m = new Map(); for (const x of list) { const k = x.pid + '\x1f' + x.prefixKey; if (!m.has(k)) m.set(k, { pid: x.pid, path: x.fullPrefix }); } return [...m.values()]; }
function openTopicSheet(name, list){
  const paths = realPaths(list);
  const g = aggregate(list);
  $('fsHead').textContent = 'Tema';
  const one = paths.length === 1 ? paths[0] : null;
  $('fsBody').innerHTML = '<h3 style="margin:0 0 4px">' + esc(name) + '</h3><p class="note" style="margin:0 0 14px">' + esc(one ? one.path.join(' › ') : paths.length + ' pastas com este nome') + '</p>' +
    '<p style="margin:0 0 14px">Lembrança estimada de ' + fmtPct(g.R) + ' em ' + g.nR + ' cards estudados' + (g.hard ? ', ' + g.hard + (g.hard === 1 ? ' card difícil' : ' cards difíceis') + ' (esquecidos 4 vezes ou mais)' : '') + '.</p>' +
    '<div class="stack" style="margin-top:0">' +
      (one ? '<button class="primary" data-ta="study"' + (g.due ? '' : ' disabled') + '>' + (g.due ? 'Estudar (' + g.due + ' para hoje)' : 'Nada para hoje neste tema') + '</button>' +
             '<button class="secondary" data-ta="cram">Revisão extra deste tema</button><p class="note" style="margin:-4px 2px 0">A revisão extra passa por todos os cards sem mexer na agenda. Boa para a véspera de um simulado.</p>' : '<p class="note" style="margin:0">Esse tema existe em mais de um lugar. Abra a pasta pelo deck para estudar.</p>') +
      '<button class="textbtn" data-ta="close" style="justify-self:center">Fechar</button></div>';
  $('fsheet').hidden = false;
  $('fsBody').querySelectorAll('[data-ta]').forEach(b => b.addEventListener('click', () => {
    const a = b.dataset.ta; closeFolderSheet();
    if (a === 'study') startStudy({ pkg: one.pid, path: one.path });
    if (a === 'cram') startStudy({ pkg: one.pid, path: one.path, cram: true });
  }));
}
async function drawAreaStats(ids){
  const body = $('statsBody');
  if (!A.fsrs) { body.innerHTML = '<p class="note">Carregando…</p>'; try { await loadScript(CDN.fsrs); makeFsrs(); } catch(e) { body.innerHTML = '<p class="note">' + esc(e.message) + '</p>'; return; } }
  const target = A.prefs.retention;
  const all = cardInfos(ids);
  if (!all.length) { body.innerHTML = '<p class="note">Ainda não há cards para medir.</p>'; return; }
  const trail = ST.trail;
  // cards under the current trail: trail[0] = area key ('' = sem área), trail[1..] = folders below the area
  const inTrail = all.filter(x => x.area === (trail.length ? trail[0] : x.area) && trail.slice(1).every((t, i) => x.rest[i] === t));
  let html = '';
  if (trail.length) {
    html += '<div class="crumbs" style="margin-top:12px"><button class="chip" data-tr="0">Áreas</button>' + trail.map((t, i) => '<span>›</span><button class="chip" data-tr="' + (i + 1) + '" aria-pressed="' + (i === trail.length - 1) + '">' + esc(i === 0 ? (t ? areaShort(t) : 'Sem área') : t) + '</button>').join('') + '</div>';
  } else {
    const weak = new Map();
    for (const x of all) { if (!x.rest.length) continue; const k = x.pid + '\x1f' + x.prefix.concat(x.rest).join('::'); if (!weak.has(k)) weak.set(k, { name: x.rest[x.rest.length - 1], list: [] }); weak.get(k).list.push(x); }
    const ranked = [...weak.values()].map(w => Object.assign(w, { g: aggregate(w.list) })).filter(w => w.g.nR >= 8 && w.g.R < target).sort((a, b) => a.g.R - b.g.R).slice(0, 5);
    const g0 = aggregate(all);
    html += '<div class="statgrid"><div class="stat"><b class="' + pctClass(g0.R, target) + '">' + fmtPct(g0.R) + '</b><span>lembrança média</span></div><div class="stat"><b>' + g0.due + '</b><span>para revisar hoje</span></div><div class="stat"><b>' + g0.hard + '</b><span>cards difíceis</span></div></div>' +
      '<p class="note">Lembrança é a chance de você acertar hoje cada card já estudado, calculada pelo FSRS. Fica perto do alvo de ' + Math.round(target * 100) + '% com as revisões em dia e cai quando elas atrasam.</p>';
    if (ranked.length) {
      html += '<p class="sectionlabel">Temas mais fracos</p><ul class="decks" id="weakList">' + ranked.map((w, i) => nodeRow(w.name, w.g, 'data-weak="' + i + '"', target)).join('') + '</ul>';
      ST._weak = ranked;
    } else ST._weak = [];
    html += '<p class="sectionlabel">Grandes áreas</p>';
  }
  // children of current level
  const kids = new Map();
  for (const x of inTrail) {
    let key, name;
    if (!trail.length) { key = x.area; name = x.area ? areaName(x.area) : 'Sem área'; }
    else { const nm = x.rest[trail.length - 1]; if (nm === undefined) { key = '\x00'; name = 'Nesta pasta'; } else { key = nm; name = nm; } }
    if (!kids.has(key)) kids.set(key, { key, name, list: [] });
    kids.get(key).list.push(x);
  }
  const order = !trail.length ? AREAS.map(a => a[0]).concat(['']) : null;
  const rows = [...kids.values()].map(k => Object.assign(k, { g: aggregate(k.list) }))
    .sort((a, b) => order ? order.indexOf(a.key) - order.indexOf(b.key) : ((a.g.nR >= 5 ? a.g.R : 2) - (b.g.nR >= 5 ? b.g.R : 2)) || a.name.localeCompare(b.name, 'pt-BR'));
  ST._rows = rows;
  html += '<ul class="decks">' + rows.map((r, i) => nodeRow(r.name, r.g, 'data-node="' + i + '"', target)).join('') + '</ul>';
  if (!trail.length && kids.has('')) html += '<p class="note">"Sem área" reúne os cards em pastas fora das cinco grandes áreas. Organize as pastas por área (⋯ › Mover ou renomear, na tela do deck) para elas entrarem no lugar certo.</p>';
  if (trail.length) html += '<p class="note">Os temas mais fracos aparecem primeiro. Toque num tema para descer um nível ou para estudar.</p>';
  body.innerHTML = html;
}
function errStatsHtml(ids){
  const errs = liveErrors().filter(e => !e.pkg || ids.includes(e.pkg) || !A.pkgs.has(e.pkg));
  if (!errs.length) return '<p class="note">Nenhuma questão registrada no caderno de erros ainda. Quando você registrar questões em "Card de questão errada", esta aba mostra onde e por que você erra.</p>';
  const now = Date.now(), d30 = now - 30 * DAY;
  const recent = errs.filter(e => e.t >= d30).length;
  const MC = { conteudo: 'var(--again)', raciocinio: 'var(--hard)', leitura: 'var(--new)', acertei: 'var(--muted)' };
  const leg = Object.keys(MOTIVOS).map(k => '<span><em style="background:' + MC[k] + '"></em>' + esc(MOTIVOS[k]) + '</span>').join('');
  let html = '<div class="statgrid"><div class="stat"><b>' + errs.length + '</b><span>questões registradas</span></div><div class="stat"><b>' + recent + '</b><span>nos últimos 30 dias</span></div><div class="stat"><b>' + Math.round(errs.filter(e => e.motivo === 'leitura').length / errs.length * 100) + '%</b><span>de leitura</span></div></div>';
  html += '<p class="sectionlabel">Por grande área</p><div class="paper" style="margin-top:8px"><div class="body" style="padding-top:6px;padding-bottom:12px">';
  const keys = AREAS.map(a => a[0]).concat(['']);
  for (const k of keys) {
    const l = errs.filter(e => (e.area || '') === k); if (!l.length) continue;
    const by = m => l.filter(e => e.motivo === m).length;
    const lei = by('leitura') / l.length;
    let tip = '';
    if (l.length >= 5 && lei >= 0.3) tip = Math.round(lei * 100) + '% dos erros aqui foram de leitura: o ganho nesta área é de método, mais do que de conteúdo.';
    else if (l.length >= 5 && by('raciocinio') / l.length >= 0.3) tip = 'Muitos erros de raciocínio: você sabe o conteúdo, mas tropeça na decisão. Vale treinar mais questões do que reler teoria.';
    html += '<div class="erow"><div class="top">' + esc(k ? areaName(k) : 'Sem área') + '<span>' + l.length + (l.length === 1 ? ' questão' : ' questões') + '</span></div>' +
      '<div class="stack3">' + Object.keys(MOTIVOS).map(m => by(m) ? '<i style="width:' + (by(m) / l.length * 100).toFixed(1) + '%;background:' + MC[m] + '" title="' + esc(MOTIVOS[m]) + ' ' + by(m) + '"></i>' : '').join('') + '</div>' +
      '<p>' + Object.keys(MOTIVOS).filter(m => by(m)).map(m => esc(MOTIVOS[m]) + ' ' + by(m)).join(' · ') + '</p>' + (tip ? '<p style="color:var(--ink)">' + esc(tip) + '</p>' : '') + '</div>';
  }
  html += '<div class="mixlegend" style="margin-top:4px">' + leg + '</div></div></div>';
  const temas = new Map();
  for (const e of errs) { if (e.motivo === 'acertei') continue; const t = (e.tema || '').trim(); if (!t) continue; const k = norm(t); if (!temas.has(k)) temas.set(k, { t, n: 0, area: e.area }); temas.get(k).n++; }
  const top = [...temas.values()].sort((a, b) => b.n - a.n).slice(0, 8);
  if (top.length) html += '<p class="sectionlabel">Temas em que você mais erra</p><ul class="decks">' + top.map(x => '<li><div class="deckrow" style="cursor:default"><span class="nm"><b>' + esc(x.t) + '</b><span>' + esc(x.area ? areaShort(x.area) : 'Sem área') + '</span></span><span class="pct">' + x.n + '<small>' + (x.n === 1 ? 'erro' : 'erros') + '</small></span></div></li>').join('') + '</ul>';
  // do error cards stick?
  const ecIds = new Set(errs.flatMap(e => e.cards || []));
  if (ecIds.size && A.fsrs) {
    const infos = cardInfos(ids);
    const ec = aggregate(infos.filter(x => ecIds.has(x.c.id))), rest = aggregate(infos.filter(x => !ecIds.has(x.c.id)));
    if (ec.nR >= 5) {
      const diff = rest.nR >= 5 ? ec.R - rest.R : null;
      html += '<p class="sectionlabel">Os cards do caderno de erros estão fixando?</p><div class="field" style="margin-top:8px"><div class="retline"><span class="big" style="color:' + ({ ok:'var(--rev)', warn:'var(--hard)', bad:'var(--again)', na:'var(--muted)' })[pctClass(ec.R, A.prefs.retention)] + '">' + fmtPct(ec.R) + '</span><span>lembrança dos ' + ec.nR + ' cards que vieram de erros' + (diff != null ? ', contra ' + fmtPct(rest.R) + ' no resto' : '') + '</span></div>' +
        '<p>' + (diff == null ? 'Ainda há poucos cards de outras origens para comparar.' : diff < -0.05 ? 'Os cards de erros estão segurando menos que o resto. Vale olhar se estão densos ou se cobram o ponto certo do erro.' : 'Os cards de erros estão segurando tão bem quanto o resto: o caderno está cumprindo o papel.') + '</p></div>';
    }
  }
  return html;
}
function drawStats(){
  const scope = $('statsScope').value;
  const ids = scope ? [scope] : [...A.pkgs.keys()];
  if (ST.tab === 'desempenho') { $('statsBody').innerHTML = '<p class="note" style="margin-top:14px">Calculando…</p>'; drawPerf(ids); return; }
  if (ST.tab === 'areas') { if (!ids.length) { $('statsBody').innerHTML = '<p class="note">Importe ou crie um deck para ver as estatísticas.</p>'; return; } drawAreaStats(ids); return; }
  if (ST.tab === 'erros') { $('statsBody').innerHTML = errStatsHtml(ids); if (!A.fsrs) loadScript(CDN.fsrs).then(() => { makeFsrs(); if (ST.tab === 'erros') $('statsBody').innerHTML = errStatsHtml(ids); }).catch(()=>{}); return; }
  drawGeneralStats();
}
$('statsBody').addEventListener('click', e => {
  const ev = e.target.closest('[data-evo]');
  if (ev) { EVO.span = Number(ev.dataset.evo); drawStats(); return; }
  const tr = e.target.closest('[data-tr]');
  if (tr) { ST.trail = ST.trail.slice(0, Number(tr.dataset.tr)); const top = NAV[NAV.length - 1]; if (top) top.params.trail = ST.trail.slice(); drawStats(); return; }
  const w = e.target.closest('[data-weak]');
  if (w) { const x = ST._weak[Number(w.dataset.weak)]; for (const i of x.list) { i.fullPrefix = i.prefix.concat(i.rest); i.prefixKey = i.fullPrefix.join('::'); } openTopicSheet(x.name, x.list); return; }
  const n = e.target.closest('[data-node]');
  if (n) {
    const r = ST._rows[Number(n.dataset.node)];
    const deeper = r.key !== '\x00' && r.list.some(x => x.rest.length > ST.trail.length);
    if (!ST.trail.length || deeper) { ST.trail = ST.trail.concat([r.key]); const top = NAV[NAV.length - 1]; if (top) top.params.trail = ST.trail.slice(); drawStats(); window.scrollTo(0, 0); return; }
    for (const x of r.list) { x.fullPrefix = x.prefix.concat(x.rest.slice(0, r.key === '\x00' ? ST.trail.length - 1 : ST.trail.length)); x.prefixKey = x.fullPrefix.join('::'); }
    openTopicSheet(r.key === '\x00' ? ST.trail[ST.trail.length - 1] : r.name, r.list);
  }
});
// ---------- evolução: compara um período com o anterior ----------
function sumHist(hist, fromDay, n){   // fromDay = 0 é hoje; soma n dias para trás a partir dele
  const today = dayStart(), s = [0,0,0,0,0]; let days = 0;
  for (let i = fromDay; i < fromDay + n; i++) { const a = hist[dayKey(today - i * DAY + 6 * 3600e3)]; if (!a) continue; for (let j = 0; j < 5; j++) s[j] += a[j] || 0; if (a[0]) days++; }
  return { ans: s[0], revN: s[1], revOk: s[2], news: s[3], wrong: s[4], days };
}
function streakInfo(hist){
  const keys = Object.keys(hist).filter(k => hist[k] && hist[k][0] > 0).sort();
  if (!keys.length) return { cur: 0, best: 0 };
  const today = dayStart(), has = new Set(keys);
  let cur = 0; for (let i = has.has(dayKey()) ? 0 : 1; has.has(dayKey(today - i * DAY + 6 * 3600e3)); i++) cur++;
  let best = 0, run = 0, prev = null;
  for (const k of keys) { const t = Date.parse(k + 'T12:00:00'); run = prev != null && Math.round((t - prev) / DAY) === 1 ? run + 1 : 1; best = Math.max(best, run); prev = t; }
  return { cur, best: Math.max(best, cur) };
}
// seta de tendência: up = bom quando sobe; pts = diferença em pontos percentuais
function trendHtml(now, before, kind){
  if (now == null || before == null) return '<small class="tr na">sem comparação</small>';
  let d, txt;
  if (kind === 'pct') { d = Math.round((now - before) * 100); txt = (d > 0 ? '+' : '') + d + ' pts'; }
  else if (kind === 'days') { d = now - before; txt = (d > 0 ? '+' : '') + d + (Math.abs(d) === 1 ? ' dia' : ' dias'); }
  else { if (!before) return now ? '<small class="tr up">antes 0</small>' : '<small class="tr eq">= igual</small>'; d = Math.round((now - before) / before * 100); txt = (d > 0 ? '+' : '') + d + '%'; }
  const cls = kind === 'days' ? (d === 0 ? 'eq' : d > 0 ? 'up' : 'down') : Math.abs(d) < (kind === 'pct' ? 2 : 5) ? 'eq' : d > 0 ? 'up' : 'down';
  if (cls === 'eq' && kind !== 'pct') txt = 'igual';
  return '<small class="tr ' + cls + '">' + (cls === 'eq' ? '= ' : cls === 'up' ? '▲ ' : '▼ ') + txt + '</small>';
}
const EVO = { span: 7 };
function evoHtml(hist){
  const n = EVO.span, A1 = sumHist(hist, 0, n), B1 = sumHist(hist, n, n);
  const rate = (x, y) => y >= 5 ? x / y : null;
  const accA = rate(A1.ans - A1.wrong, A1.ans), accB = rate(B1.ans - B1.wrong, B1.ans);
  const retA = rate(A1.revOk, A1.revN), retB = rate(B1.revOk, B1.revN);
  const row = (label, val, tr) => '<span>' + label + '</span><b>' + val + ' ' + tr + '</b>';
  return '<div class="paper" style="margin-top:14px"><div class="head"><span>Sua evolução</span>' +
      '<span class="evotabs" role="radiogroup" aria-label="Período"><button data-evo="7"' + (n === 7 ? ' aria-checked="true"' : ' aria-checked="false"') + ' role="radio">7 dias</button><button data-evo="30"' + (n === 30 ? ' aria-checked="true"' : ' aria-checked="false"') + ' role="radio">30 dias</button></span></div>' +
    '<div class="body"><p class="note" style="margin:0 0 10px">Últimos ' + n + ' dias comparados com os ' + n + ' dias antes deles.</p><div class="rows2 evo">' +
      row('Respostas', A1.ans, trendHtml(A1.ans, B1.ans, 'n')) +
      row('Acerto geral', fmtPct(accA), trendHtml(accA, accB, 'pct')) +
      row('Retenção nas revisões', fmtPct(retA), trendHtml(retA, retB, 'pct')) +
      row('Dias estudados', A1.days + ' de ' + n, trendHtml(A1.days, B1.days, 'days')) +
      row('Cards novos', A1.news, trendHtml(A1.news, B1.news, 'n')) +
      '<span>Tempo estudando</span><b id="evoTime">…</b>' +
      '<span>Tempo por card</span><b id="evoPace">…</b>' +
    '</div></div></div>';
}
async function fillEvoTime(ids){
  const n = EVO.span, now = Date.now(), all = (await Store.getAll('revlog')).filter(r => ids.includes(r.pkg) && r.id > now - 2 * n * DAY);
  if (!$('evoTime')) return;
  const cur = all.filter(r => r.id > now - n * DAY), old = all.filter(r => r.id <= now - n * DAY);
  const ms = l => l.reduce((s, r) => s + (r.time || 0), 0), fmtM = m => m >= 90 ? (m / 60).toFixed(1).replace('.', ',') + ' h' : Math.round(m) + ' min';
  const pace = l => l.length >= 5 ? ms(l) / l.length / 1000 : null;
  const pA = pace(cur), pB = pace(old);
  $('evoTime').innerHTML = cur.length ? fmtM(ms(cur) / 60000) + ' ' + trendHtml(ms(cur), old.length ? ms(old) : null, 'n') : '<small class="tr na">só conta o que foi feito aqui no app</small>';
  // tempo por card: menos é mais rápido (seta neutra, não é bom nem ruim por si só)
  $('evoPace').innerHTML = pA == null ? '–' : Math.round(pA) + ' s' + (pB == null ? ' <small class="tr na">sem comparação</small>' : ' <small class="tr eq">antes ' + Math.round(pB) + ' s</small>');
}
function constancyHtml(hist){
  const s = streakInfo(hist), w4 = sumHist(hist, 0, 28).days, perWeek = (w4 / 4).toFixed(1).replace('.', ',').replace(',0', '');
  const today = dayStart(); let dots = '';
  for (let i = 27; i >= 0; i--) { const a = hist[dayKey(today - i * DAY + 6 * 3600e3)]; const v = a ? a[0] : 0; dots += '<i class="' + (v >= 50 ? 'd3' : v >= 20 ? 'd2' : v ? 'd1' : '') + (i === 0 ? ' today' : '') + '"></i>'; }
  return '<div class="paper" style="margin-top:14px"><div class="head"><span>Constância</span><span>últimas 4 semanas</span></div><div class="body">' +
    '<div class="statgrid" style="margin-top:0"><div class="stat"><b>' + s.cur + '</b><span>' + (s.cur === 1 ? 'dia seguido' : 'dias seguidos') + '</span></div><div class="stat"><b>' + s.best + '</b><span>seu recorde</span></div><div class="stat"><b>' + perWeek + '</b><span>dias por semana</span></div></div>' +
    '<div class="dots" role="img" aria-label="Estudou em ' + w4 + ' dos últimos 28 dias">' + dots + '</div>' +
    '<p class="note" style="margin:8px 0 0">Cada quadrado é um dia (o último é hoje). Cor mais forte é mais cards.</p></div></div>';
}
function drawGeneralStats(){
  const scope = $('statsScope').value;
  const ids = scope ? [scope] : [...A.pkgs.keys()];
  if (!ids.length) { $('statsBody').innerHTML = '<p class="note">Importe um deck para ver as estatísticas.</p>'; return; }
  const hist = histFor(ids);
  const today = dayStart();
  const days = [];
  for (let i = 29; i >= 0; i--) { const t = today - i * DAY + 3600e3 * 6; days.push(dayKey(t)); }
  const last30 = days.map(d => hist[d] || [0,0,0,0,0]);
  const t = last30[29];
  const answers = last30.map(a => a[0]);
  const studied = answers.filter(Boolean).length;
  const avgRaw = answers.reduce((s, x) => s + x, 0) / 30; const avg = avgRaw >= 10 || avgRaw === 0 ? String(Math.round(avgRaw)) : String(Math.round(avgRaw * 10) / 10).replace('.', ',');
  let streak = 0; for (let i = 29; i >= 0; i--) { if (answers[i]) streak++; else if (i === 29) continue; else break; }
  const revN = last30.reduce((s, a) => s + a[1], 0), revOk = last30.reduce((s, a) => s + a[2], 0);
  const real = revN ? revOk / revN : null;
  const target = A.prefs.retention;
  let verdict;
  if (!revN || revN < 30) verdict = 'Ainda há poucas revisões nos últimos 30 dias para medir com segurança.';
  else if (real < target - 0.03) verdict = 'Abaixo do alvo. Vale olhar se os cards que você mais erra estão densos demais.';
  else if (real > target + 0.03) verdict = 'Acima do alvo. Dá para baixar a retenção desejada e revisar menos.';
  else verdict = 'Dentro do esperado para o alvo que você escolheu.';
  // forecast
  const cards = [].concat(...ids.map(pkgCards));
  const fc = new Array(30).fill(0);
  let nNew = 0, nLrn = 0, nYoung = 0, nMature = 0, nSusp = 0;
  for (const c of cards) {
    if (c.susp) { nSusp++; continue; }
    const st = A.states.get(c.id);
    if (!st || st.st === 0) { nNew++; continue; }
    if (st.st === 2) { if ((st.sd || 0) >= 21) nMature++; else nYoung++; } else nLrn++;
    const idx = Math.max(0, Math.floor((dayStart(st.d) - today) / DAY));
    if (idx < 30) fc[idx]++;
  }
  const total = Math.max(1, nNew + nLrn + nYoung + nMature + nSusp);
  const fcTotal = fc.reduce((s, x) => s + x, 0);
  const fmtD = d => { const [, m, dd] = d.split('-'); return dd + '/' + m; };
  const seg = (v, c) => v ? '<i style="width:' + (v / total * 100).toFixed(2) + '%;background:' + c + '"></i>' : '';
  const li = (c, l, v) => '<span><em style="background:' + c + '"></em>' + l + '<b>' + v + '</b></span>';
  $('statsBody').innerHTML =
    '<p class="sectionlabel">Hoje</p>' +
    '<div class="statgrid">' +
      '<div class="stat"><b>' + t[0] + '</b><span>respostas</span></div>' +
      '<div class="stat"><b>' + (t[1] ? Math.round(t[2] / t[1] * 100) + '%' : '–') + '</b><span>acerto em revisões</span></div>' +
      '<div class="stat"><b>' + t[3] + '</b><span>novos vistos</span></div>' +
    '</div>' + evoHtml(hist) + constancyHtml(hist) +
    '<div class="chart"><div class="paper"><div class="head"><span>Últimos 30 dias</span><span>média de ' + avg + ' por dia</span></div><div class="body">' +
      barSvg(answers, 'Respostas por dia nos últimos 30 dias', 'var(--accent)') +
      '<div class="axis"><span>' + fmtD(days[0]) + '</span><span>hoje</span></div>' +
      '<p class="note" style="margin-top:8px">Estudou em ' + studied + ' de 30 dias' + (streak ? ', sequência atual de ' + streak + (streak === 1 ? ' dia.' : ' dias.') : '.') + '</p>' +
    '</div></div></div>' +
    '<div class="field"><div class="lbl">Retenção real em revisões, 30 dias</div>' +
      '<div class="retline" style="margin-top:8px"><span class="big" style="color:var(--ink)">' + (real == null ? '–' : Math.round(real * 100) + '%') + '</span><span>alvo de ' + Math.round(target * 100) + '%' + (revN ? ', em ' + revN + ' revisões' : '') + '</span></div>' +
      '<p>' + verdict + '</p></div>' +
    '<div class="chart"><div class="paper"><div class="head"><span>Próximos 30 dias</span><span>' + fcTotal + ' revisões</span></div><div class="body">' +
      barSvg(fc, 'Revisões previstas para os próximos 30 dias', 'var(--rev)') +
      '<div class="axis"><span>hoje</span><span>' + fmtD(dayKey(today + 29 * DAY + 3600e3 * 6)) + '</span></div>' +
      '<p class="note" style="margin-top:8px">Hoje inclui o que está atrasado. Se a barra de daqui a uma semana estiver alta, segure os novos por dia.</p>' +
    '</div></div></div>' +
    '<div class="field"><div class="lbl">Seus cards</div>' +
      '<div class="mix">' + seg(nNew, 'var(--new)') + seg(nLrn, 'var(--lrn)') + seg(nYoung, 'var(--hard)') + seg(nMature, 'var(--rev)') + seg(nSusp, 'var(--muted)') + '</div>' +
      '<div class="mixlegend">' + li('var(--new)', 'Novos', nNew) + li('var(--lrn)', 'Aprendendo', nLrn) + li('var(--hard)', 'Jovens', nYoung) + li('var(--rev)', 'Maduros', nMature) + (nSusp ? li('var(--muted)', 'Suspensos', nSusp) : '') + '</div>' +
      '<p>Maduro é o card com intervalo de 21 dias ou mais.</p></div>';
  fillEvoTime(ids);
}

// ---------- novo card ----------
const NC = {};
RENDER.newcard = function(params){
  const p = A.pkgs.get(params.pkg); if (!p) { go('home', {}, { reset:true }); return; }
  show('newcard', 'Novo card', true);
  mountNewEditor(p.id);
};
function mountNewEditor(pkg){
  const mount = $('newMount'); mount.innerHTML = '';
  const last = NC[pkg] || {};
  const p = A.pkgs.get(pkg);
  const mid = last.mid && p.notetypes[last.mid] ? last.mid : ntOptions(pkg, 1)[0].id;
  const did = last.did && p.decks[last.did] ? last.did : mostUsedDeck(pkg);
  mountEditor(mount, { pkg, draft: { mid, flds: p.notetypes[mid].flds.map(() => ''), tags: last.tags || '', did }, title: 'Card novo',
    onSaved: (box, res) => { if (res) NC[pkg] = { mid: res.mid, did: res.did, tags: res.tags }; toast('Card salvo. Pode escrever o próximo.'); mountNewEditor(pkg); window.scrollTo(0, 0); },
    onCancel: () => back() });
}
$('newCardBtn').addEventListener('click', () => go('newcard', { pkg: curDeck() }));

// ---------- cards de uma aula ----------
const LS = { abort:null };
RENDER.lesson = function(params){
  const p = A.pkgs.get(params.pkg); if (!p) { go('home', {}, { reset:true }); return; }
  show('lesson', 'Cards de uma aula', true);
  const sel = $('lDeck');
  const want = LS[p.id] && p.decks[LS[p.id]] ? LS[p.id] : mostUsedDeck(p.id);
  sel.innerHTML = deckSelectHtml(p.id, want); sel.value = want; sel._prev = want;
  wireDeckSelect(sel, p.id);
  lessonCount();
  checkSample().then(fn => { $('lGo').disabled = !fn; if (!fn && !$('lOut').innerHTML) $('lOut').innerHTML = '<p class="note">Gerar com o Claude não está disponível aqui. Use "Novo card" para escrever à mão.</p>'; });
};
const LESSON_MAX = 60000;
function lessonCount(){ const n = $('lText').value.length; $('lCount').textContent = n ? n.toLocaleString('pt-BR') + ' caracteres' + (n > LESSON_MAX ? '. Passa do limite: só os primeiros ' + LESSON_MAX.toLocaleString('pt-BR') + ' serão usados. Divida a aula em partes.' : '.') : ''; }
$('lText').addEventListener('input', lessonCount);
$('lDeck').addEventListener('change', () => { if ($('lDeck').value !== '__new') LS[curDeck()] = $('lDeck').value; });
async function buildLessonPrompt(pkg, did, text, focus, max){
  const p = A.pkgs.get(pkg);
  const path = deckPathStr(pkg, did);
  const nts = ntOptions(pkg).slice(0, 8).map(o => ({ nome: o.nt.name, tipo: o.nt.kind === 1 ? 'lacunas (cloze)' : 'frente/verso', campos: o.nt.flds }));
  const notes = await notesOf(pkg); const byId = new Map(notes.map(n => [n.id, n]));
  const seen = new Set(); const existing = [];
  for (const c of pkgCards(pkg)) { if (c.did !== did || seen.has(c.nid)) continue; seen.add(c.nid); const n = byId.get(c.nid); if (n) existing.push(plainText(n.flds[0] || '').slice(0, 110)); if (existing.length >= 120) break; }
  const legend = COLORS.map(([c, n]) => c + ' (' + n + ') = ' + colorMeaning(c)).join('; ');
  return [
    'Transforme esta aula em flashcards para um estudante que se prepara para prova de residência médica. Os cards vão para o baralho "' + path + '".',
    '',
    'Regras do molde dele (siga à risca):',
    '- Faça no máximo ' + max + ' cards. Menos é melhor se a aula tiver poucos pontos cobráveis.',
    '- Escolha o que cai em prova: condutas, critérios diagnósticos, exames de escolha, contraindicações, números e diferenciais clássicos. Ignore história, curiosidades e o que é óbvio.',
    '- Atomicidade: cada card cobra um único fato ou decisão. Nada de listas longas.',
    '- Regra dos 15 segundos: a resposta precisa sair em até 15 segundos. Card curto.',
    '- A frente é uma cena clínica curta ou uma pergunta de decisão (ex.: "Gestante de 28 semanas com … → conduta?").',
    '- Em lacunas, use o formato (Assunto) + Comando + omissão: tema entre parênteses, depois o comando, e omita só a palavra decisiva com {{c1::resposta}}. Um card de lacuna usa só c1.',
    '- Misture lacunas e frente/verso conforme o que fixar melhor.',
    '- Destaque a palavra-chave com <b>…</b>. Use só HTML simples (<b>, <i>, <br>, <span style="color:#HEX">).',
    '- Cores com significado fixo: pinte de 1 a 3 palavras-chave por card com <span style="color:#HEX">…</span>, só quando o significado se aplicar: ' + legend + '. Nunca pinte dentro da lacuna.',
    '- Tags: 2 a 4, sem espaços (use _), com o tema e aula.',
    '- Não repita o que já existe neste baralho (lista abaixo).',
    '- Português do Brasil, linguagem de prova.',
    focus ? '- Foco pedido pelo estudante: ' + focus.slice(0, 300) : '',
    '',
    'Tipos de nota disponíveis (use o nome exato e preencha os campos pelo nome exato):',
    JSON.stringify(nts),
    '',
    'Cards que já existem neste baralho (início da frente):',
    existing.length ? JSON.stringify(existing) : '(nenhum)',
    '',
    'Aula:', text.slice(0, LESSON_MAX),
    '',
    'Responda só com JSON neste formato:',
    '{"cards":[{"notetype":"nome exato","fields":{"Campo":"html"},"tags":["tag1","tag2"],"angulo":"o que este card cobra, em uma frase"}]}'
  ].join('\n');
}
function lessonDraftsLeft(){ return $('lOut').querySelectorAll('.editor').length; }
function lessonHeader(total){
  const left = lessonDraftsLeft();
  const h = $('lOut').querySelector('[data-role=lhead]');
  if (!h) return;
  if (!left) { h.innerHTML = '<p class="note" style="margin:0 0 4px">Pronto. Os cards salvos entram primeiro na fila de novos.</p><div class="stack" style="margin-top:8px"><button class="secondary" data-role="lnew">Outra aula</button></div>'; h.querySelector('[data-role=lnew]').addEventListener('click', () => { $('lText').value = ''; $('lFocus').value = ''; lessonCount(); $('lOut').innerHTML = ''; window.scrollTo(0, 0); }); return; }
  h.querySelector('[data-role=lleft]').textContent = left + (left === 1 ? ' card proposto' : ' cards propostos') + '. Revise, edite ou descarte cada um.';
  h.querySelector('[data-role=lall]').textContent = 'Salvar ' + (left === 1 ? 'o card' : 'todos os ' + left);
}
$('lGo').addEventListener('click', async () => {
  const pkg = curDeck(); const did = $('lDeck').value;
  const text = $('lText').value.trim(), focus = $('lFocus').value.trim();
  const max = Number(document.querySelector('input[name=lSize]:checked').value);
  if (text.length < 200) { toast('Cole a aula ou um resumo com pelo menos alguns parágrafos.'); $('lText').focus(); return; }
  const sample = await checkSample(); if (!sample) return;
  if (LS.abort) LS.abort.abort();
  LS.abort = new AbortController();
  const out = $('lOut');
  out.innerHTML = '<div class="thinking"><span class="spinner" aria-hidden="true"></span><span>Lendo a aula e montando os cards…</span><button class="textbtn" id="lStop">Parar</button></div>';
  $('lStop').addEventListener('click', () => LS.abort && LS.abort.abort());
  $('lGo').disabled = true;
  try {
    const res = await sample.json(await buildLessonPrompt(pkg, did, text, focus, max), { signal: LS.abort.signal, modelTier: 'default' });
    const cards = (res && Array.isArray(res.cards) ? res.cards : []).slice(0, max);
    if (!cards.length) { out.innerHTML = '<p class="note">Nenhum card veio na resposta. Tente de novo.</p>'; return; }
    out.innerHTML = '<div class="paper" data-role="lhead" style="margin-top:16px"><div class="body"><p class="note" data-role="lleft" style="margin:0"></p><div class="stack" style="margin-top:12px"><button class="primary" data-role="lall"></button></div></div></div>';
    out.querySelector('[data-role=lall]').addEventListener('click', saveAllLesson);
    cards.forEach((c, i) => {
      const opt = ntOptions(pkg).find(o => o.nt.name === c.notetype) || ntOptions(pkg).find(o => norm(o.nt.name) === norm(c.notetype)) || ntOptions(pkg, 1)[0];
      const fields = c.fields && typeof c.fields === 'object' ? c.fields : {};
      let flds = opt.nt.flds.map(name => { const k = Object.keys(fields).find(x => x === name) || Object.keys(fields).find(x => norm(x) === norm(name)); return k ? String(fields[k] || '') : ''; });
      if (!flds.some(Boolean)) { const vals = Object.values(fields).map(String); flds = opt.nt.flds.map((_, j) => vals[j] || ''); }
      const tags = (Array.isArray(c.tags) ? c.tags : String(c.tags || '').split(/\s+/)).map(t => String(t).trim().replace(/\s+/g, '_')).filter(Boolean).join(' ');
      mountEditor(out, { pkg, draft: { mid: opt.id, flds, tags, did }, angle: c.angulo || c.angle, title: 'Card ' + (i + 1) + ' de ' + cards.length,
        onSaved: box => { box.remove(); lessonHeader(); },
        onCancel: box => { box.remove(); lessonHeader(); } });
    });
    lessonHeader();
  } catch(e) {
    if (e && e.code === 'cancelled') { out.innerHTML = ''; return; }
    const msg = e && e.code === 'prompt_too_large' ? 'A aula ficou longa demais. Cole o resumo em vez da transcrição, ou divida em partes.' : sampleErrorText(e && e.code);
    out.innerHTML = '<p class="note" style="color:var(--again)">' + esc(msg) + '</p>';
  } finally { $('lGo').disabled = false; LS.abort = null; }
});
async function saveAllLesson(){
  const btn = $('lOut').querySelector('[data-role=lall]'); if (btn) btn.disabled = true;
  let saved = 0;
  for (const box of [...$('lOut').querySelectorAll('.editor')]) {
    box.querySelector('[data-role=save]').click();
    for (let t = 0; t < 60 && box.isConnected && box.querySelector('[data-role=save]').disabled; t++) await new Promise(r => setTimeout(r, 50));
    if (box.isConnected) { box.scrollIntoView({ block: 'center' }); break; }
    saved++;
  }
  if (saved) toast(saved === 1 ? '1 card salvo.' : saved + ' cards salvos.');
  const b2 = $('lOut').querySelector('[data-role=lall]'); if (b2) b2.disabled = false;
}
$('lessonBtn').addEventListener('click', () => go('lesson', { pkg: curDeck() }));

// ---------- teclado (Mac) ----------
document.addEventListener('keydown', e => {
  if (e.defaultPrevented || A.view !== 'study' || !S.card || e.metaKey || e.ctrlKey || e.altKey) return;
  const t = e.target; if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
  if (S.side === 'q') { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); reveal(); } return; }
  if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); answer(3); return; }
  if (/^[1-4]$/.test(e.key)) { e.preventDefault(); const g = Number(e.key); answer(S.mode === 'cram' ? (g === 1 ? 1 : 3) : g); return; }
  if (e.key === 'z' || e.key === 'u') { e.preventDefault(); undo(); }
});

// ---------- caderno de erros: screens ----------
const E = { tab:'lista', area:'' };
RENDER.errors = function(params){
  show('errors', 'Caderno de erros', true);
  if (params.tab) E.tab = params.tab;
  document.querySelector('input[name=errTab][value=' + E.tab + ']').checked = true;
  drawErrors();
};
document.querySelectorAll('input[name=errTab]').forEach(r => r.addEventListener('change', () => { E.tab = r.value; const top = NAV[NAV.length - 1]; if (top) top.params.tab = E.tab; drawErrors(); }));
function errTitle(e){ return e.fonte || e.tema || (plainText(e.q || '').slice(0, 70) || 'Questão sem texto'); }
function drawErrors(){
  const all = liveErrors();
  const body = $('errBody');
  if (!all.length) {
    body.innerHTML = '<div class="paper" style="margin-top:16px"><div class="head"><span>Nada registrado ainda</span></div><div class="body"><p style="margin:0 0 12px">Cada questão que você registrar em "Card de questão errada" aparece aqui, com área, motivo e os cards que gerou. Erros de leitura vão para o catálogo de método.</p><button class="primary" id="errNew">Registrar uma questão</button></div></div>';
    $('errNew').addEventListener('click', () => go('wrong', { pkg: [...A.pkgs.keys()][0], fresh:true }));
    return;
  }
  if (E.tab === 'metodo') { drawMethod(all.filter(e => e.motivo === 'leitura')); return; }
  const cnt = k => all.filter(e => (e.area || '') === k).length;
  const list = !E.area ? all : E.area === '-' ? all.filter(e => !e.area) : all.filter(e => e.area === E.area);
  const byMot = k => list.filter(e => e.motivo === k).length;
  let html = '<div class="statgrid">' +
    '<div class="stat"><b>' + list.length + '</b><span>registrados</span></div>' +
    '<div class="stat"><b>' + list.filter(e => (e.cards || []).length).length + '</b><span>viraram card</span></div>' +
    '<div class="stat"><b>' + byMot('leitura') + '</b><span>de leitura</span></div></div>';
  html += '<div class="chips"><button class="chip" data-farea="" aria-pressed="' + (!E.area) + '">Todas</button>' +
    AREAS.filter(a => cnt(a[0])).map(a => '<button class="chip" data-farea="' + a[0] + '" aria-pressed="' + (E.area === a[0]) + '">' + esc(a[2]) + ' ' + cnt(a[0]) + '</button>').join('') +
    (cnt('') ? '<button class="chip" data-farea="-" aria-pressed="' + (E.area === '-') + '">Sem área ' + cnt('') + '</button>' : '') + '</div>';
  html += '<p class="note">' + Object.keys(MOTIVOS).map(k => MOTIVOS[k] + ' ' + byMot(k)).join(' · ') + '</p>';
  html += '<ul class="decks">' + list.slice(0, 300).map(e =>
    '<li><button class="deckrow" data-err="' + esc(e.id) + '"><span class="nm"><b>' + esc(errTitle(e)) + '</b><span>' +
    esc([areaShort(e.area), e.tema, MOTIVOS[e.motivo] || '', fmtDate(e.t)].filter(Boolean).join(' · ')) +
    ((e.cards || []).length ? ' · ' + e.cards.length + (e.cards.length === 1 ? ' card' : ' cards') : '') + '</span></span></button></li>').join('') + '</ul>';
  if (list.length > 300) html += '<p class="note">Mostrando os 300 mais recentes.</p>';
  body.innerHTML = html;
}
function drawMethod(items){
  const body = $('errBody');
  if (!items.length) { body.innerHTML = '<p class="note" style="margin-top:16px">Nenhum erro de leitura registrado. Quando marcar "Errei por leitura" numa questão, ele entra aqui agrupado pelo tipo de erro.</p>'; return; }
  const groups = new Map();
  for (const e of items) { const k = e.padrao || 'outro'; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(e); }
  const sorted = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
  const max = sorted[0][1].length;
  let html = '<p class="note">' + items.length + (items.length === 1 ? ' erro de leitura' : ' erros de leitura') + '. O tipo que mais se repete está no topo: é ele que vale atacar primeiro.</p>';
  for (const [k, list] of sorted) {
    html += '<div class="paper" style="margin-top:14px"><div class="head"><span>' + esc(padraoName(k)) + '</span><span>' + list.length + '</span></div><div class="body" style="padding-top:8px">' +
      '<div class="hbar"><i style="width:' + Math.round(list.length / max * 100) + '%"></i></div><ul class="lessons" style="margin-top:6px">' +
      list.map(e => '<li><button data-err="' + esc(e.id) + '">' + esc(e.nota || plainText(e.q || '').slice(0, 90) || 'Sem lição escrita') +
        '<small>' + esc([e.fonte, areaShort(e.area) === 'Sem área' ? '' : areaShort(e.area), fmtDate(e.t)].filter(Boolean).join(' · ')) + '</small></button></li>').join('') +
      '</ul></div></div>';
  }
  body.innerHTML = html;
}
$('errBody').addEventListener('click', e => {
  const f = e.target.closest('[data-farea]');
  if (f) { E.area = f.dataset.farea; drawErrors(); return; }
  const b = e.target.closest('[data-err]'); if (b) go('errdetail', { id: b.dataset.err });
});
let errDelTimer = null, errPhotoUrl = null;
RENDER.errdetail = function(params){
  show('errdetail', 'Erro registrado', true);
  const e = A.errors.get(params.id);
  const box = $('errDetailBody');
  if (errPhotoUrl) { URL.revokeObjectURL(errPhotoUrl); errPhotoUrl = null; }
  if (!e || e.del) { box.innerHTML = '<p class="note">Este registro não existe mais.</p>'; return; }
  const opt = (pairs, cur) => pairs.map(([k, n]) => '<option value="' + esc(k) + '"' + (k === cur ? ' selected' : '') + '>' + esc(n) + '</option>').join('');
  const cards = (e.cards || []).map(id => A.cards.get(id)).filter(Boolean);
  const gone = (e.cards || []).length - cards.length;
  if (e.photo instanceof Blob) errPhotoUrl = URL.createObjectURL(e.photo);
  box.innerHTML =
    '<div class="field"><label for="edArea">Grande área</label><select class="inp" id="edArea"><option value="">Sem área</option>' + opt(AREAS.map(a => [a[0], a[1]]), e.area) + '</select></div>' +
    '<div class="field"><label for="edMot">Motivo</label><select class="inp" id="edMot">' + opt(Object.entries(MOTIVOS), e.motivo) + '</select>' +
      '<div id="edPatWrap"' + (e.motivo === 'leitura' ? '' : ' hidden') + '><label for="edPat" style="display:block;font-weight:700;margin-top:14px">Tipo de erro de leitura</label><select class="inp" id="edPat"><option value="">Sem tipo</option>' + opt(PADROES, e.padrao) + '</select></div></div>' +
    '<div class="field"><label for="edTema">Tema</label><input class="inp" id="edTema" value="' + esc(e.tema || '') + '" autocomplete="off">' +
      '<label for="edFonte" style="display:block;font-weight:700;margin-top:14px">Fonte</label><input class="inp" id="edFonte" value="' + esc(e.fonte || '') + '" autocomplete="off">' +
      '<label for="edNota" style="display:block;font-weight:700;margin-top:14px">Lição em uma frase</label><input class="inp" id="edNota" value="' + esc(e.nota || '') + '" autocomplete="off"></div>' +
    '<div class="stack"><button class="primary" id="edSave">Salvar alterações</button></div>' +
    '<p class="sectionlabel">A questão</p>' +
    '<div class="paper" style="margin-top:8px"><div class="head"><span>' + esc(e.fonte || 'Sem fonte') + '</span><span>' + fmtDate(e.t) + '</span></div><div class="body">' +
      (e.q ? '<div class="lbl" style="font-weight:700">Enunciado</div><p class="errq">' + esc(e.q) + '</p>' : '') +
      (e.a ? '<div class="lbl" style="font-weight:700;margin-top:14px">Gabarito e comentário</div><p class="errq">' + esc(e.a) + '</p>' : '') +
      (e.why ? '<div class="lbl" style="font-weight:700;margin-top:14px">O que você marcou</div><p class="errq">' + esc(e.why) + '</p>' : '') +
      (errPhotoUrl ? '<div class="errphoto"><img src="' + errPhotoUrl + '" alt="Foto da questão"></div>' : '') +
      (e.trim ? '<p class="note">Este registro veio de outro aparelho: o texto aparece resumido e a foto fica só no aparelho onde foi tirada.</p>' : '') +
      (!e.q && !e.a && !e.why && !errPhotoUrl ? '<p class="note" style="margin:0">Sem texto da questão.</p>' : '') +
    '</div></div>' +
    '<p class="sectionlabel">Cards deste erro</p>' +
    (cards.length ? '<ul class="decks">' + cards.map(c => '<li><button class="deckrow" data-ecard="' + esc(c.id) + '"><span class="nm"><b>' + esc(deckPathStr(c.pkg, c.did).split('::').pop() || 'Card') + '</b><span>' + esc(stateLabel(c)) + ' · toque para abrir</span></span></button></li>').join('') + '</ul>'
      : '<p class="note">' + (e.motivo === 'leitura' ? 'Erro de leitura: pela sua regra, sem card.' : 'Nenhum card ligado a este erro.') + '</p>') +
    (gone ? '<p class="note">' + gone + (gone === 1 ? ' card foi removido' : ' cards foram removidos') + ' do aparelho.</p>' : '') +
    '<div class="stack"><button class="danger" id="edDel">Apagar este registro</button></div>' +
    '<p class="note">Apagar o registro não apaga os cards.</p>';
  $('edMot').addEventListener('change', () => { $('edPatWrap').hidden = $('edMot').value !== 'leitura'; });
  $('edSave').addEventListener('click', () => {
    Object.assign(e, { area: $('edArea').value, motivo: $('edMot').value, padrao: $('edMot').value === 'leitura' ? $('edPat').value : '', tema: $('edTema').value.trim(), fonte: $('edFonte').value.trim(), nota: $('edNota').value.trim() });
    saveError(e); toast('Registro atualizado.'); back();
  });
  box.querySelectorAll('[data-ecard]').forEach(b => b.addEventListener('click', () => { const c = A.cards.get(b.dataset.ecard); if (c) go('edit', { pkg: c.pkg, nid: c.nid }); }));
  $('edDel').addEventListener('click', async () => {
    const ok = await confirmDelete({ title: 'Apagar este registro?', message: 'Ele sai do caderno de erros' + (e.photo ? ', com a foto da questão' : '') + '. Os cards ligados a ele continuam no deck.', confirm: 'Apagar registro' });
    if (!ok) return;
    e.del = true; delete e.photo; saveError(e); toast('Registro apagado.'); back();
  });
};
$('errorsBtnHome').addEventListener('click', () => go('errors', { tab:'lista' }));

// ---------- settings ----------
RENDER.settings = function(){
  show('settings', 'Ajustes', true);
  $('verNum').textContent = 'Versão ' + APP_VERSION;
  $('verList').innerHTML = CHANGES.map(([v, d, t]) => '<li><b>' + v + '</b> <span>' + d + '</span><br>' + esc(t) + '</li>').join('');
  $('ret').value = Math.round(A.prefs.retention * 100);
  $('retOut').textContent = Math.round(A.prefs.retention * 100) + '%';
  $('newPer').value = A.prefs.newPerDay;
  bkStatus(); $('bkRestoreBox').hidden = !BK.pending;
  $('goalSel').innerHTML = GOALS.map(n => '<option value="' + n + '"' + (n === dailyGoal() ? ' selected' : '') + '>' + n.toLocaleString('pt-BR') + ' XP</option>').join('');
  $('colorMeanings').innerHTML = COLORS.map(([c, n]) => '<div class="cmrow"><i style="background:' + c + '"></i><input class="inp" data-cm="' + c + '" value="' + esc(colorMeaning(c)) + '" aria-label="Significado da cor ' + n + '" autocomplete="off"></div>').join('');
  setStatus(R.status);
};
$('colorMeanings').addEventListener('input', e => {
  const i = e.target.closest('[data-cm]'); if (!i) return;
  A.prefs.colors = Object.assign({}, A.prefs.colors || {}, { [i.dataset.cm]: i.value.slice(0, 60) });
  savePrefs();
});
let prefTimer = null;
function savePrefs(){
  A.prefs.u = Date.now(); makeFsrs();
  clearTimeout(prefTimer);
  prefTimer = setTimeout(() => { Store.kvSet('prefs', A.prefs).catch(()=>{}); R.prefsDirty = true; scheduleSync(1500); }, 400);
}
$('ret').addEventListener('input', () => { A.prefs.retention = Number($('ret').value) / 100; $('retOut').textContent = $('ret').value + '%'; savePrefs(); });
function setNewPer(v){ v = Math.max(0, Math.min(500, Math.round(Number(v) || 0))); A.prefs.newPerDay = v; $('newPer').value = v; savePrefs(); }
$('newPer').addEventListener('change', () => setNewPer($('newPer').value));
$('newMinus').addEventListener('click', () => setNewPer(A.prefs.newPerDay - 5));
$('newPlus').addEventListener('click', () => setNewPer(A.prefs.newPerDay + 5));

window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').addEventListener && window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if (A.view === 'study' && S.card) paintInto(shadow, S.side === 'q' ? S.html.q : S.html.a, S.card.pkg, S.nt.css);
});

// ---------- boot ----------
(async function boot(){
  await Store.open();
  try {
    const [pk, cards, states, prefs, daily, stats, errs] = await Promise.all([Store.getAll('pkgs'), Store.getAll('cards'), Store.allStates(), Store.kvGet('prefs'), Store.kvGet('daily'), Store.kvGet('stats'), Store.getAll('errors').catch(() => [])]);
    for (const p of pk) A.pkgs.set(p.id, p);
    for (const c of cards) A.cards.set(c.id, c);
    A.states = states;
    if (prefs) A.prefs = Object.assign(A.prefs, prefs);
    if (daily) A.daily = daily;
    if (stats) A.stats = stats;
    for (const e of errs || []) A.errors.set(e.id, e);
    try { A.aliases = (await Store.kvGet('aliases')) || {}; } catch(e) { A.aliases = {}; }
    const exp = await Store.kvGet('expanded'); if (exp) for (const k in exp) A.expanded[k] = new Set(exp[k]);
    const su = await Store.kvGet('syncU');
    if (Array.isArray(su)) A.syncU = new Map(su);
    else { for (const n of await Store.getAll('notes')) if (syncable(n)) A.syncU.set(n.id, { u: noteU(n), pkg: n.pkg }); await Store.kvSet('syncU', [...A.syncU.entries()]); }
    // one-time: copy note tags onto cards saved by the first version
    const missing = cards.filter(c => c.tags === undefined);
    if (missing.length) {
      const pkgsToFix = new Set(missing.map(c => c.pkg));
      for (const pid of pkgsToFix) {
        const ns = await Store.getByIndex('notes', pid); const byId = new Map(ns.map(n => [n.id, n]));
        const fix = []; for (const c of missing) if (c.pkg === pid) { c.tags = (byId.get(c.nid) || {}).tags || ''; fix.push(c); }
        await Store.putMany('cards', fix);
        const p = A.pkgs.get(pid);
        if (p && !p.ntUse) { p.ntUse = {}; for (const n of ns) p.ntUse[n.mid] = (p.ntUse[n.mid] || 0) + 1; await Store.putMany('pkgs', [p]); }
      }
    }
  } catch(e) {}
  try { const g = await Store.kvGet('game'); A.game = g && typeof g.xp === 'number' ? { xp: g.xp, days: g.days || {}, goal: g.goal || 0, ch: g.ch || null } : { xp: 0, days: {} }; } catch(e) { A.game = { xp: 0, days: {} }; }
  try { const pl = await Store.kvGet('plan'); if (pl && typeof pl === 'object') Object.assign(PLAN, pl); } catch(e) {}
  try { const cr = await Store.kvGet('crono'); if (cr && Array.isArray(cr.temas)) CR = cr; } catch(e) {}
  try { const b = await Store.kvGet('backup'); if (b && b.at) BK.at = b.at; } catch(e) {}
  try { const f = await Store.kvGet('focus'); if (f && typeof f === 'object') Object.assign(F, f, { tasks: Array.isArray(f.tasks) ? f.tasks : [] }); } catch(e) {}
  go('home', {}, { reset:true });
  loadScript(CDN.fsrs).then(makeFsrs).catch(()=>{});
  initRemote();
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) navigator.serviceWorker.register('sw.js').catch(()=>{});
})();
})();

