---
name: criador-de-aplicativos
description: Cria um aplicativo web novo (PWA que instala no iPhone e no Mac, funciona sem internet e guarda os dados no próprio aparelho) no mesmo padrão do Fichário, ou acrescenta uma função a um app desse tipo que já existe. Use quando pedirem "cria um app", "faz um aplicativo para…", "quero um app no celular que…", "app para controlar/organizar/registrar…", ou uma tela, função ou ajuste num app deste repositório. Não use para app nativo da App Store (Swift/Xcode), para site com servidor e login, nem para um widget da tela de início.
---

# Criador de aplicativos

Faz apps do jeito do Fichário: HTML, CSS e JavaScript puros, sem etapa de build, publicados no GitHub Pages e instalados pela tela de início. Os dados ficam no aparelho (IndexedDB), com backup em arquivo.

## 1. Entender o pedido (antes de qualquer código)

Responda para si, a partir do pedido:

- **Para quê**: a tarefa que o app resolve, em uma frase.
- **Telas**: no máximo 3 ou 4 na primeira versão (ex.: lista, detalhe, adicionar, ajustes).
- **O que se guarda**: os registros e seus campos (ex.: gasto = data, valor, categoria, nota).
- **Onde vai morar**: repositório novo (o padrão) ou pasta dentro de um repositório que já existe.

Pergunte só o que não dá para deduzir, numa pergunta curta com opções. Se a pessoa não disser onde, use um **repositório novo**: com `mcp__claude-code-remote__offer_new_repository` (ela cria pelo formulário), depois `add_repo` com acesso `push`. Se ela quiser na mesma pasta do Fichário, use `apps/<slug>/`; o app funciona ali, mas fica no endereço do Fichário.

Para uma função nova num app existente, pule para a seção 4.

## 2. Montar o esqueleto

```bash
node .claude/skills/criador-de-aplicativos/scripts/novo-app.js <pasta-destino> "<Nome>" "<descrição curta>" "#RRGGBB"
```

O script copia `modelo/`, preenche nome, descrição e cor (escolhe texto branco ou preto no botão para dar contraste 4,5:1 e avisa se nenhum dos dois dá), e gera os ícones PNG (180, 192, 512 e 512 maskable) com a inicial do nome. Para trocar só os ícones depois: `scripts/gerar-icones.js`. O resultado já abre e funciona: uma lista de registros com adicionar, editar, apagar, backup e restauração.

## 3. Adaptar ao pedido

Mexa nestes pontos do modelo, nesta ordem:

1. **`js/app.js` › `CAMPOS`**: os campos de um registro. O formulário, a lista e o backup saem daí.
2. **`js/app.js` › `resumo()`**: a linha que cada registro mostra na lista.
3. **Telas extras**: cada tela é uma `<section class="view" id="...">` em `index.html`, aberta por `mostrar('id')`. Copie o padrão das que existem.
4. **Textos**: tudo em português do Brasil, frases curtas, verbo no infinitivo nos botões ("Salvar", "Apagar"), sem jargão técnico na tela.

## 4. Regras que valem sempre

- **Sem CDN e sem build.** Biblioteca de fora vai copiada para `vendor/`, sem alteração, com uma linha em `vendor/README.md` (pacote, versão, licença, para quê). Prefira não usar nenhuma.
- **Dados só no aparelho.** Nada de servidor, analytics ou fonte da web. Toda exclusão pede confirmação. O app avisa na tela inicial quando o último backup tem mais de 7 dias.
- **Visual de iPhone.** Use as variáveis de `:root` do CSS (`--bg`, `--paper`, `--ink`, `--muted`, `--accent`), com modo claro e escuro. Respeite `env(safe-area-inset-*)`. Alvos de toque com pelo menos 44 px. Ícones: Tabler Icons (MIT), SVG embutido, `aria-hidden="true"` quando decorativos.
- **Acessibilidade.** Contraste de texto ≥ 4,5:1 nos dois modos, todo botão só com ícone tem `aria-label`, todo campo tem `<label>`.
- **Toda mudança em `js/` ou `css/`**: troque o `?v=AAAAMMDDx` das linhas de `index.html` que carregam esses arquivos (o mesmo valor em todas).
- **Mudou `vendor/` ou `icons/`**: troque `VERSION` em `sw.js`. Arquivo novo que precisa funcionar sem internet entra em `SHELL`.
- **Versão do app**: `APP_VERSION` em `js/app.js` segue MAIOR.MENOR.CORREÇÃO (MENOR para funções novas, CORREÇÃO para ajustes) e ganha uma linha em `CHANGELOG.md`, com data DD/MM/AAAA.
- **Dados antigos não quebram.** Campo novo tem valor padrão ao ler registros velhos; mudar a estrutura do IndexedDB sobe o número da versão em `indexedDB.open` e trata o `onupgradeneeded` sem apagar o que existe.

## 5. Conferir antes de entregar

```bash
node .claude/skills/criador-de-aplicativos/scripts/verificar.js <pasta-do-app>
```

O script sobe um servidor local, abre o app num iPhone simulado no modo claro e no escuro, adiciona um registro, recarrega para ver se ele continua lá, testa a abertura sem internet e falha se houver erro no console. As capturas ficam em `<pasta-do-app>/.verificacao/` (fora do git). Olhe as capturas: texto cortado, contraste fraco ou botão fora da tela também são defeito.

Não diga que funciona sem ter rodado isso. Se algo falhar, diga o que falhou.

## 6. Entregar

1. Commit no branch de trabalho, mensagem no formato `1.2.0: o que mudou` (como no histórico do Fichário).
2. Push no branch. Não abra pull request sem a pessoa pedir.
3. Na resposta, curto: o que o app faz, como publicar (Settings › Pages › Deploy from a branch › `main` / root) e como instalar (Safari › Compartilhar › Adicionar à Tela de Início). Lembre que, no plano gratuito, o Pages exige repositório público, e que os dados não saem do aparelho.
