# AudioFlix

Aplicativo web de música que reúne reprodução, playlists, downloads e descoberta de faixas em uma única interface, sem precisar alternar entre vários serviços e ferramentas.

## Problema

Ouvir, organizar e baixar músicas costuma exigir várias ferramentas separadas: um player, um gerenciador de playlists, um downloader e alguma forma de acompanhar o que já foi baixado. O AudioFlix centraliza esse fluxo em um só app, inclusive no celular, como PWA instalável.

## Funcionalidades

- Player de áudio com fila de reprodução (inclusive drawer de fila no mobile)
- Playlists: criar, gerenciar e adicionar faixas
- Downloads de faixas com fila, histórico de downloads e indicador flutuante de progresso
- Busca e download a partir do YouTube (`YouTubeMusicDownloader`, com `youtubei.js` e `yt-search` no servidor)
- Músicas do Google Drive (`GoogleDriveMusicView`)
- Rankings de faixas mais tocadas (`TopChartsView` e `SpotifyTopChartsView`)
- Letras em modo karaokê (`KaraokeLyricsModal`)
- Busca e comandos por voz (`VoiceSearchButton` e `VoiceCommandModal`)
- PWA instalável, com botão de instalação e aviso de modo offline
- Login e termos de uso (`TermsAndLoginModal`), com Firebase/Firestore no projeto

## Stack

- **Front-end:** React 19, TypeScript, Vite, Tailwind CSS 4, Motion e Lucide React
- **Back-end:** Node.js com Express (`server.ts`, executado com `tsx` em desenvolvimento)
- **Serviços e bibliotecas:** Firebase, Google GenAI (`@google/genai`), `youtubei.js`, `yt-search`, `lamejs` e `jszip`

## Como rodar

Pré-requisitos: Node.js e npm instalados.

```bash
npm install
cp .env.example .env
```

Preencha o `.env` com as suas chaves (veja `.env.example`): `GEMINI_API_KEY` e, opcionalmente, `APP_URL`. Nunca commite o `.env` nem arquivos de cookies/sessão — eles já estão no `.gitignore`.

```bash
npm run dev
```

O script `dev` sobe o servidor Express (`tsx server.ts`), que serve a aplicação. Para build de produção:

```bash
npm run build
npm start
```

## Estrutura

- `src/components/` — telas e modais (player, playlists, downloads, Drive, rankings, karaokê, voz)
- `src/context/`, `src/services/` e `src/utils/` — estado, integrações e utilidades
- `server.ts` — servidor Express
- `public/` — arquivos estáticos e suporte a PWA
