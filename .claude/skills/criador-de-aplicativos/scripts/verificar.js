#!/usr/bin/env node
// Checks an app made from the template: opens it on a simulated iPhone in light and dark mode,
// adds a record, reloads to see it kept, opens it with no internet, and fails on any console error.
// Screenshots go to <app>/.verificacao/. Usage: node verificar.js <pasta-do-app>
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');

const pasta = path.resolve(process.argv[2] || '.');
if (!fs.existsSync(path.join(pasta, 'index.html'))) { console.error(`Não achei index.html em ${pasta}`); process.exit(1); }
const saida = path.join(pasta, '.verificacao');
fs.mkdirSync(saida, { recursive: true });

const TIPOS = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.txt': 'text/plain' };
const servidor = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  const arq = path.join(pasta, p);
  if (!arq.startsWith(pasta) || !fs.existsSync(arq) || fs.statSync(arq).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': TIPOS[path.extname(arq)] || 'application/octet-stream' });
  fs.createReadStream(arq).pipe(res);
});

const falhas = [];
const ok = msg => console.log('  ok  ' + msg);
const falha = msg => { falhas.push(msg); console.log('  FALHOU  ' + msg); };

async function preencher(page) {
  for (const el of await page.$$('#formEl [required]')) {
    const tag = await el.evaluate(e => e.tagName.toLowerCase());
    const tipo = await el.getAttribute('type');
    if (tag === 'select') continue;
    if (tipo === 'number') await el.fill('12');
    else if (tipo === 'date') await el.fill('2026-01-15');
    else await el.fill('Teste da verificação');
  }
}

(async () => {
  const { chromium, devices } = require('playwright');
  await new Promise(r => servidor.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${servidor.address().port}/`;
  const browser = await chromium.launch();
  try {
    for (const modo of ['light', 'dark']) {
      console.log(`Modo ${modo === 'light' ? 'claro' : 'escuro'}:`);
      const ctx = await browser.newContext({ ...devices['iPhone 13'], colorScheme: modo });
      const page = await ctx.newPage();
      const erros = [];
      page.on('console', m => { if (m.type() === 'error') erros.push(m.text()); });
      page.on('pageerror', e => erros.push(e.message));

      await page.goto(url, { waitUntil: 'load' });
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(saida, `inicio-${modo}.png`), fullPage: true });
      ok('tela inicial abriu');

      const antes = await page.locator('#lista li').count();
      if (await page.locator('#addBtn').count()) {
        await page.click('#addBtn');
        await page.waitForTimeout(200);
        await page.screenshot({ path: path.join(saida, `formulario-${modo}.png`), fullPage: true });
        await preencher(page);
        await page.click('#saveBtn');
        await page.waitForTimeout(400);
        const depois = await page.locator('#lista li').count();
        depois === antes + 1 ? ok('registro adicionado aparece na lista') : falha(`a lista tinha ${antes} e ficou com ${depois} depois de salvar`);
        await page.reload({ waitUntil: 'load' });
        await page.waitForTimeout(400);
        const recarregado = await page.locator('#lista li').count();
        recarregado === depois ? ok('registro continua lá depois de recarregar') : falha('o registro sumiu ao recarregar (os dados não estão sendo guardados)');
        await page.screenshot({ path: path.join(saida, `lista-${modo}.png`), fullPage: true });
      } else console.log('  --  sem #addBtn: pulei o teste de adicionar');

      if (await page.locator('#settingsBtn').count()) {
        await page.click('#settingsBtn');
        await page.waitForTimeout(200);
        await page.screenshot({ path: path.join(saida, `ajustes-${modo}.png`), fullPage: true });
        await page.goBack();
      }

      // offline: wait for the service worker, then reload with the network off
      const temSw = await page.evaluate(async () => {
        if (!('serviceWorker' in navigator)) return false;
        const reg = await Promise.race([navigator.serviceWorker.ready, new Promise(r => setTimeout(() => r(null), 5000))]);
        return !!(reg && reg.active);
      });
      if (temSw) {
        await page.waitForTimeout(300);
        await ctx.setOffline(true);
        try {
          await page.reload({ waitUntil: 'load' });
          const titulo = await page.locator('#title').count();
          titulo ? ok('abre sem internet') : falha('sem internet a página abre vazia');
        } catch (e) { falha('não abre sem internet: ' + e.message.split('\n')[0]); }
        await ctx.setOffline(false);
      } else falha('o service worker não ficou ativo (o app não vai funcionar sem internet)');

      const reais = erros.filter(t => !/Failed to load resource.*(ERR_INTERNET_DISCONNECTED|net::ERR_FAILED)/.test(t));
      reais.length ? falha('erros no console: ' + reais.join(' | ')) : ok('nenhum erro no console');
      await ctx.close();
    }
  } finally {
    await browser.close();
    servidor.close();
  }
  console.log(`\nCapturas em ${saida}`);
  if (falhas.length) { console.log(`${falhas.length} falha(s).`); process.exit(1); }
  console.log('Tudo certo.');
})().catch(e => { console.error(e); servidor.close(); process.exit(1); });
