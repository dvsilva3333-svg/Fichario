# __NOME__

__DESCRICAO__

## Onde os dados ficam

Tudo fica guardado no próprio aparelho (no navegador). Nada é enviado para o GitHub nem para servidor nenhum.

- iPhone e Mac não se sincronizam sozinhos. Para levar os dados: Ajustes › Fazer backup, e Restaurar no outro aparelho.
- Se o navegador limpar os dados do site, só volta o que estiver num backup. O app avisa quando o último backup tem mais de 7 dias.

## Publicar no GitHub Pages

1. No repositório: **Settings › Pages**.
2. Em **Source**, **Deploy from a branch**; em **Branch**, `main` e a pasta `/ (root)`. Salve.
3. Em um ou dois minutos o endereço aparece no topo da página.

No plano gratuito do GitHub, o Pages exige repositório público.

## Instalar como app

- **iPhone**: abra o endereço no Safari, toque em Compartilhar e em **Adicionar à Tela de Início**.
- **Mac**: no Safari, **Arquivo › Adicionar ao Dock**. No Chrome, o ícone de instalar na barra de endereço.

## Estrutura

```
index.html              telas do app
css/app.css             visual
js/app.js               dados, telas e backup
vendor/                 bibliotecas, copiadas para cá (o app não depende de CDN)
sw.js                   uso sem internet
manifest.webmanifest    instalação como app
icons/                  ícones
```

Não há etapa de build: os arquivos são servidos como estão.

## Ao alterar o app

- Mudou `js/` ou `css/`? Troque o `?v=...` das linhas de `index.html` que carregam `css/app.css` e `js/app.js`.
- Mudou `vendor/` ou `icons/`? Troque o valor de `VERSION` em `sw.js`.

Ícones: [Tabler Icons](https://tabler.io/icons) (licença MIT, ver `icons/TABLER-ICONS-LICENSE.txt`).
