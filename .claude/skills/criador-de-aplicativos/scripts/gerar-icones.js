#!/usr/bin/env node
// Draws the app icons (180, 192, 512 and a 512 maskable) with the first letter of the name.
// Usage: node gerar-icones.js <pasta-icons> "<Nome>" "#RRGGBB" ["#FFFFFF"]
'use strict';
const path = require('path');

async function gerarIcones(pasta, nome, cor, tinta = '#FFFFFF') {
  const { chromium } = require('playwright');
  const letra = (nome.trim()[0] || 'A').toUpperCase().replace(/[&<>"]/g, '');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const tamanhos = [['icon-180.png', 180, 0.56], ['icon-192.png', 192, 0.56], ['icon-512.png', 512, 0.56], ['icon-maskable-512.png', 512, 0.42]];
    for (const [arquivo, px, escala] of tamanhos) {
      await page.setViewportSize({ width: px, height: px });
      await page.setContent(`<html><body style="margin:0"><div style="width:${px}px;height:${px}px;display:grid;place-items:center;
        background:linear-gradient(160deg, ${cor}, color-mix(in srgb, ${cor} 70%, #000));color:${tinta};
        font:700 ${Math.round(px * escala)}px/1 -apple-system, 'SF Pro Rounded', 'Helvetica Neue', Arial, sans-serif">${letra}</div></body></html>`);
      await page.screenshot({ path: path.join(pasta, arquivo), clip: { x: 0, y: 0, width: px, height: px } });
    }
  } finally {
    await browser.close();
  }
}
module.exports = { gerarIcones };

if (require.main === module) {
  const [pasta, nome, cor, tinta] = process.argv.slice(2);
  if (!pasta || !nome || !cor) { console.error('Uso: node gerar-icones.js <pasta-icons> "<Nome>" "#RRGGBB" ["#FFFFFF"]'); process.exit(1); }
  gerarIcones(path.resolve(pasta), nome, cor, tinta).then(() => console.log('Ícones prontos')).catch(e => { console.error(e.message); process.exit(1); });
}
