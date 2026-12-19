#!/usr/bin/env node
// Copies the template into a new folder, fills in name, description and colour,
// and draws the PNG icons. Usage:
//   node novo-app.js <destino> "<Nome>" "<descrição>" "#RRGGBB"
'use strict';
const fs = require('fs');
const path = require('path');

const [dest, nome, descricao, corIn] = process.argv.slice(2);
if (!dest || !nome || !descricao) {
  console.error('Uso: node novo-app.js <destino> "<Nome>" "<descrição>" "#RRGGBB"');
  process.exit(1);
}
const cor = /^#[0-9a-fA-F]{6}$/.test(corIn || '') ? corIn.toUpperCase() : '#4B4BE0';
const destino = path.resolve(dest);
if (fs.existsSync(destino) && fs.readdirSync(destino).filter(f => f !== '.git').length) {
  console.error(`A pasta ${destino} já tem arquivos. Escolha uma pasta vazia.`);
  process.exit(1);
}

// contrast ratio (WCAG) of a colour against white and black: pick the readable ink
const lum = hex => {
  const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const contraste = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
const tinta = contraste(cor, '#FFFFFF') >= 4.5 ? '#FFFFFF' : '#000000';
if (contraste(cor, tinta) < 4.5) console.warn(`Aviso: a cor ${cor} não dá contraste 4,5:1 com texto branco nem preto. Escolha uma mais escura ou mais clara.`);

const slug = nome.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'app';
const d = new Date();
const pad = n => String(n).padStart(2, '0');
const troca = {
  __NOME__: nome, __DESCRICAO__: descricao, __COR__: cor, __TINTA__: tinta, __SLUG__: slug,
  __DATA__: `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`,
  __VDATA__: `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
};
const escHtml = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const escJs = s => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

const modelo = path.join(__dirname, '..', 'modelo');
function copiar(de, para) {
  fs.mkdirSync(para, { recursive: true });
  for (const ent of fs.readdirSync(de, { withFileTypes: true })) {
    const a = path.join(de, ent.name), b = path.join(para, ent.name);
    if (ent.isDirectory()) { copiar(a, b); continue; }
    if (/\.(html|css|js|json|webmanifest|md)$/.test(ent.name) || ent.name === '.gitignore') {
      let txt = fs.readFileSync(a, 'utf8');
      const ext = path.extname(ent.name);
      for (const [k, v] of Object.entries(troca)) {
        const val = ext === '.html' ? escHtml(v) : ext === '.js' ? escJs(v) : ext === '.webmanifest' ? JSON.stringify(v).slice(1, -1) : v;
        txt = txt.split(k).join(val);
      }
      fs.writeFileSync(b, txt);
    } else fs.copyFileSync(a, b);
  }
}
copiar(modelo, destino);

(async () => {
  const { gerarIcones } = require('./gerar-icones.js');
  await gerarIcones(path.join(destino, 'icons'), nome, cor, tinta);
  console.log(`Pronto: ${destino}`);
  console.log(`Nome: ${nome} · pasta de dados: ${slug} · cor: ${cor} (texto ${tinta})`);
})().catch(e => { console.error('Os arquivos foram copiados, mas os ícones falharam:', e.message); process.exit(1); });
