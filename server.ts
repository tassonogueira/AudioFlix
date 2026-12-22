import express from 'express';
import path from 'path';
import fs from 'fs';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { Readable, PassThrough } from 'stream';
import { pipeline } from 'stream/promises';
import { gzipSync } from 'zlib';
import yts from 'yt-search';
import JSZip from 'jszip';
import {
  classifyReleases,
  JORGE_E_MATEUS_CANONICAL,
  ClassifiedAlbum
} from './src/utils/discographyData.ts';

const execFilePromise = promisify(execFile);
const ytDlpPath = path.resolve(process.cwd(), 'bin/yt-dlp');
const bgutilPotPath = path.resolve(process.cwd(), 'bin/bgutil-pot');
const pluginsDir = path.resolve(process.cwd(), 'plugins');

try {
  if (fs.existsSync(ytDlpPath)) {
    fs.chmodSync(ytDlpPath, 0o755);
  }
  if (fs.existsSync(bgutilPotPath)) {
    fs.chmodSync(bgutilPotPath, 0o755);
    try {
      if (!fs.existsSync('/usr/local/bin/bgutil-pot')) {
        fs.symlinkSync(bgutilPotPath, '/usr/local/bin/bgutil-pot');
      }
    } catch {}
  }
} catch {}

// Helper para garantir que o PO Token Provider HTTP está ativo
async function ensurePoTokenProvider(): Promise<void> {
  try {
    const res = await fetch('http://127.0.0.1:4416/ping', { signal: AbortSignal.timeout(1000) });
    if (res.ok) {
      console.log('[POT Provider] Servidor bgutil-pot já ativo na porta 4416');
      return;
    }
  } catch {}

  if (fs.existsSync(bgutilPotPath)) {
    console.log('[POT Provider] Iniciando servidor bgutil-pot na porta 4416...');
    try {
      const child = spawn(bgutilPotPath, ['server', '-p', '4416', '--host', '127.0.0.1'], {
        detached: true,
        stdio: 'ignore'
      });
      child.unref();
      await new Promise(r => setTimeout(r, 1000));
      console.log('[POT Provider] Servidor bgutil-pot iniciado com sucesso na porta 4416');
    } catch (err: any) {
      console.warn('[POT Provider] Aviso ao iniciar daemon bgutil-pot:', err.message);
    }
  }
}

// Helper universal de argumentos yt-dlp (PO Token Provider + JS Runtime + Chunking + Cookies)
function getYtDlpBaseArgs(extraArgs: string[] = []): string[] {
  const args: string[] = [
    '--js-runtimes', `node:${process.execPath}`,
    '-4',
    '--http-chunk-size', '10485760',
    '--buffer-size', '16K'
  ];
  if (fs.existsSync(pluginsDir)) {
    args.push('--plugin-dirs', pluginsDir);
  }
  const cookiesPath = path.resolve(process.cwd(), 'cookies.txt');
  if (fs.existsSync(cookiesPath) && fs.statSync(cookiesPath).size > 50) {
    args.unshift('--cookies', cookiesPath);
  }
  return [...args, ...extraArgs];
}

const app = express();
app.set('trust proxy', 1);
const PORT = Number(process.env.PORT) || 3000;

// Suporte a payloads de grande capacidade (sincronização de playlists e lotes de download)
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ extended: true, limit: '100mb' }));

// Middleware para capturar e responder graciosamente se exceder o limite
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    console.warn('PayloadTooLargeError prevenido com sucesso:', err.message);
    return res.status(413).json({
      error: 'PayloadTooLargeError',
      message: 'O volume de dados da requisição excedeu o limite máximo suportado.'
    });
  }
  next(err);
});

// Helper para extrair Video ID do YouTube a partir de qualquer formato de URL
function extractYouTubeVideoId(input: string): string | null {
  if (!input) return null;
  const trimmed = input.trim();
  
  // Se for apenas o ID (11 caracteres alfanuméricos/hífens)
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) {
    return trimmed;
  }

  // Links do tipo https://youtu.be/ID ou https://youtube.com/watch?v=ID ou shorts
  try {
    const url = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
    if (url.hostname.includes('youtu.be')) {
      const id = url.pathname.slice(1).split('?')[0];
      if (id && id.length === 11) return id;
    }
    if (url.hostname.includes('youtube.com')) {
      const v = url.searchParams.get('v');
      if (v && v.length === 11) return v;
      if (url.pathname.includes('/shorts/')) {
        const id = url.pathname.split('/shorts/')[1]?.split('?')[0];
        if (id && id.length === 11) return id;
      }
    }
  } catch {
    // regex fallback
    const match = trimmed.match(/(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|watch\?v=|watch\?.+&v=|shorts\/))([\w-]{11})/);
    if (match && match[1]) return match[1];
  }
  return null;
}

// 1. Rota de Busca no YouTube (Músicas & Vídeos)
app.get('/api/youtube/search', async (req, res) => {
  try {
    const query = String(req.query.q || '').trim();
    if (!query) {
      return res.status(400).json({ error: 'Parâmetro de busca "q" obrigatório' });
    }

    // Se o usuário colou um link direto do YouTube
    const directVideoId = extractYouTubeVideoId(query);
    if (directVideoId) {
      try {
        const directResult = await yts({ videoId: directVideoId });
        if (directResult) {
          return res.json({
            isDirectLink: true,
            results: [{
              id: directResult.videoId,
              title: directResult.title,
              url: directResult.url,
              duration: directResult.timestamp,
              seconds: directResult.seconds,
              author: directResult.author?.name || 'Canal do YouTube',
              thumbnail: directResult.thumbnail || `https://i.ytimg.com/vi/${directResult.videoId}/hqdefault.jpg`,
              image: directResult.image || `https://i.ytimg.com/vi/${directResult.videoId}/maxresdefault.jpg`,
              views: directResult.views || 0,
              ago: directResult.ago || ''
            }]
          });
        }
      } catch (err) {
        console.warn('Falha ao buscar videoId direto:', err);
      }
    }

    // Busca geral no YouTube com ordenação inteligente priorizando versões oficiais
    const searchResults = await yts(query);
    const videos = (searchResults.videos || []).map(v => ({
      id: v.videoId,
      title: v.title,
      url: v.url,
      duration: v.timestamp,
      seconds: v.seconds,
      author: v.author?.name || 'YouTube',
      thumbnail: v.thumbnail || `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
      image: v.image || `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
      views: v.views || 0,
      ago: v.ago || ''
    })).sort((a, b) => {
      const getScore = (v: any) => {
        let score = 0;
        const t = (v.title || '').toLowerCase();
        const aut = (v.author || '').toLowerCase();
        if (t.includes('oficial') || t.includes('official')) score += 35;
        if (t.includes('áudio oficial') || t.includes('audio oficial') || t.includes('clipe oficial') || t.includes('official video') || t.includes('official audio')) score += 45;
        if (aut.includes('vevo') || aut.includes('topic') || aut.includes('oficial') || aut.includes('official')) score += 30;
        if (t.includes('cover') || t.includes('karaoke') || t.includes('karaokê') || t.includes('reaction') || t.includes('speed up') || t.includes('slowed') || t.includes('nightcore') || t.includes('paródia')) score -= 60;
        return score;
      };
      return getScore(b) - getScore(a);
    }).slice(0, 24);

    res.json({
      isDirectLink: false,
      results: videos
    });
  } catch (error: any) {
    console.error('Erro na rota /api/youtube/search:', error);
    res.status(500).json({ error: 'Falha ao buscar no YouTube', details: error.message });
  }
});

// 2. Rota de Informações de um Vídeo do YouTube
app.get('/api/youtube/info', async (req, res) => {
  try {
    const input = String(req.query.url || req.query.id || '').trim();
    const videoId = extractYouTubeVideoId(input);

    if (!videoId) {
      return res.status(400).json({ error: 'Link ou ID do YouTube inválido' });
    }

    const info = await yts({ videoId });
    if (!info) {
      return res.status(404).json({ error: 'Vídeo não encontrado' });
    }

    res.json({
      id: info.videoId,
      title: info.title,
      url: info.url,
      duration: info.timestamp,
      seconds: info.seconds,
      author: info.author?.name || 'Canal',
      thumbnail: info.thumbnail || `https://i.ytimg.com/vi/${info.videoId}/hqdefault.jpg`,
      image: info.image || `https://i.ytimg.com/vi/${info.videoId}/maxresdefault.jpg`,
      views: info.views || 0,
      description: info.description || ''
    });
  } catch (error: any) {
    console.error('Erro na rota /api/youtube/info:', error);
    res.status(500).json({ error: 'Erro ao buscar informações do vídeo', details: error.message });
  }
});

// Cache directory persistente para áudios completos processados
const CACHE_DIR = path.resolve(process.cwd(), '.cache/audioflix_mp3_cache');
const LEGACY_CACHE_DIR = '/tmp/audioflix_mp3_cache';
if (!fs.existsSync(CACHE_DIR)) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
  } catch {}
}

function getCacheKey(artist?: string, title?: string, videoId?: string): string {
  const raw = `${artist || ''}_${title || ''}_${videoId || ''}`.toLowerCase().replace(/[^a-z0-9]/g, '_');
  return raw.substring(0, 80) || `track_${Date.now()}`;
}

const norm = (s: string) => (s || '').toLowerCase().replace(/&/g, 'e').replace(/[^a-z0-9]/g, '');

// Helper universal de alta fidelidade para baixar áudio 100% completo como MP3
// Waterfall Inteligente: 1) Cache local 2) SoundCloud Resiliente com queries limpas 3) YouTube Direto 4) YouTube Alternativo
function cleanMusicTitle(raw: string): string {
  return (raw || '')
    .replace(/\[(?:Clipe Oficial|Áudio Oficial|Vídeo Oficial|Official Video|Official Audio|DVD Ao Vivo|Ao Vivo|Live|Audio Oficial|Vídeo|Clipe).*?\]/gi, '')
    .replace(/\((?:Clipe Oficial|Áudio Oficial|Vídeo Oficial|Official Video|Official Audio|DVD Ao Vivo|Ao Vivo|Live|Audio Oficial|Vídeo|Clipe).*?\)/gi, '')
    .replace(/\b(?:HD|4K|1080p|720p)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractCleanArtistAndSong(title: string, artist: string): { cleanArtist: string; cleanSong: string; queries: string[] } {
  let cleanArtist = (artist || '').trim()
    .replace(/\s*(?:Oficial|Official|VEVO|- Topic|Topic|Canal)\s*$/i, '')
    .trim();
    
  let cleanTitle = cleanMusicTitle(title || '');
  
  if (cleanTitle.includes(' - ')) {
    const parts = cleanTitle.split(' - ').map(p => p.trim());
    const firstPart = parts[0];
    const rest = parts.slice(1).join(' - ');
    if (!cleanArtist || norm(firstPart) === norm(cleanArtist) || norm(firstPart).includes(norm(cleanArtist)) || norm(cleanArtist).includes(norm(firstPart))) {
      cleanArtist = cleanArtist || firstPart;
      cleanTitle = rest;
    }
  }

  // Remove sufixos de álbum e localizações ao vivo
  cleanTitle = cleanTitle
    .replace(/\s*-\s*(?:Ao Vivo|Terra Sem CEP|Como Sempre Feito Nunca|O Céu Explica Tudo|Aí Já Era|Na Medida Do Impossível|Ao Vivo em.*?|EP.*?|Single.*?)\s*$/i, '')
    .replace(/\[.*?\]/g, '')
    .replace(/\(.*?\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  const cleanSong = cleanTitle || 'Musica';
  const normArtist = cleanArtist.replace(/&/g, 'e').replace(/\s+/g, ' ').trim();
  const altArtist = cleanArtist.replace(/\be\b/gi, '&').replace(/\s+/g, ' ').trim();

  const queries = new Set<string>();
  if (cleanArtist && cleanSong) {
    queries.add(`${normArtist} ${cleanSong}`);
    queries.add(`${cleanArtist} ${cleanSong}`);
    if (altArtist !== cleanArtist) queries.add(`${altArtist} ${cleanSong}`);
    queries.add(`${cleanSong} ${normArtist}`);
  }
  if (cleanSong && cleanSong.length > 3) {
    queries.add(cleanSong);
  }
  const fullTitle = cleanMusicTitle(title || '');
  if (fullTitle && fullTitle !== cleanSong) {
    queries.add(fullTitle);
  }

  return { cleanArtist, cleanSong, queries: Array.from(queries) };
}


// Normalização de loudness (EBU R128): toda faixa baixada sai em -14 LUFS, teto -1.5 dBTP.
// Assim volume 5 no aparelho soa igual de música pra música.
const LOUDNORM_FILTER = 'loudnorm=I=-14:TP=-1.5:LRA=11';
async function normalizeDownloadedFile(filePath: string, isVideo: boolean, quality = '192'): Promise<void> {
  try {
    if (!fs.existsSync(filePath) || fs.statSync(filePath).size < 100000) return;
    const tmp = `${filePath}.loudnorm${isVideo ? '.mp4' : '.mp3'}`;
    const args = isVideo
      ? ['-y','-i',filePath,'-c:v','copy','-af',LOUDNORM_FILTER,'-c:a','aac','-ab',`${quality}k`,'-ar','44100',tmp]
      : ['-y','-i',filePath,'-vn','-af',LOUDNORM_FILTER,'-c:a','libmp3lame','-ab',`${quality}k`,'-ar','44100',tmp];
    await execFilePromise('ffmpeg', args, { timeout: 90000 });
    if (fs.existsSync(tmp) && fs.statSync(tmp).size > 100000) {
      fs.renameSync(tmp, filePath);
      console.log(`[Loudnorm] Faixa nivelada em -14 LUFS: ${path.basename(filePath)}`);
    } else { try{fs.unlinkSync(tmp);}catch{} }
  } catch (err:any) {
    console.warn('[Loudnorm] Falha ao nivelar, mantendo original:', err.message);
  }
}

async function runDownloadAttempt(
  args: string[],
  target: string,
  finalFile: string,
  tempBase: string,
  isVideo = false,
  quality = '192',
  timeoutMs = 45000
): Promise<boolean> {
  try {
    await execFilePromise(ytDlpPath, [...args, target], { timeout: timeoutMs });
  } catch {
    // Código 101 de --max-downloads ou avisos não fatais são tratados verificando os arquivos abaixo
  }

  // 1. Verifica se o arquivo final foi gerado
  if (fs.existsSync(finalFile)) {
    try {
      const stat = fs.statSync(finalFile);
      if (stat.size > (isVideo ? 500000 : 150000)) {
        return true;
      }
    } catch {}
  }

  // 2. Se for áudio, verifica se algum formato bruto (.m4a, .webm, .opus, etc.) foi baixado e converte para MP3
  if (!isVideo) {
    const candidateExts = ['.m4a', '.webm', '.opus', '.aac', '.ogg', '.flac', '.mp4'];
    for (const ext of candidateExts) {
      const candidate = `${tempBase}${ext}`;
      if (fs.existsSync(candidate)) {
        try {
          const stat = fs.statSync(candidate);
          if (stat.size > 150000) {
            await execFilePromise('ffmpeg', ['-y', '-i', candidate, '-vn', '-ab', `${quality}k`, finalFile], { timeout: 25000 });
            if (fs.existsSync(finalFile) && fs.statSync(finalFile).size > 150000) {
              try { fs.unlinkSync(candidate); } catch {}
              return true;
            }
          }
        } catch {}
      }
    }
  } else {
    // Se for vídeo, verifica se baixou .mp4, .webm, .mkv e converte para MP4
    const candidateExts = ['.webm', '.mkv', '.avi', '.mov', '.ts', '.mp4'];
    for (const ext of candidateExts) {
      const candidate = `${tempBase}${ext}`;
      if (fs.existsSync(candidate) && candidate !== finalFile) {
        try {
          const stat = fs.statSync(candidate);
          if (stat.size > 500000) {
            await execFilePromise('ffmpeg', ['-y', '-i', candidate, '-c:v', 'copy', '-c:a', 'aac', finalFile], { timeout: 35000 });
            if (fs.existsSync(finalFile) && fs.statSync(finalFile).size > 500000) {
              try { fs.unlinkSync(candidate); } catch {}
              return true;
            }
          }
        } catch {}
      }
    }
  }

  return false;
}

// Conversão direta de streams do YouTube via API Backend
// O usuário NUNCA sai da aplicação: o servidor recebe a mídia e serve diretamente em MP3/MP4
async function downloadViaExternalConverter(
  videoId: string,
  isVideo: boolean,
  quality: string,
  finalFile: string
): Promise<boolean> {
  try {
    const cleanId = extractYouTubeVideoId(videoId) || videoId;
    if (!cleanId) return false;

    const format = isVideo ? (quality === '1080' ? '1080' : '720') : 'mp3';
    const initUrl = `https://loader.to/ajax/download.php?format=${format}&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + cleanId)}`;

    console.log(`[Converter API] Solicitando conversão direta do YouTube: ${cleanId} (Formato: ${format})`);
    const initRes = await fetch(initUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'application/json'
      },
      signal: AbortSignal.timeout(15000)
    });

    if (!initRes.ok) {
      console.warn(`[Converter API] Resposta inicial HTTP ${initRes.status}`);
      return false;
    }

    const initData: any = await initRes.json();
    if (!initData || !initData.id) {
      console.warn('[Converter API] ID de conversão não retornado:', initData);
      return false;
    }

    const progressUrl = initData.progress_url || `https://loader.to/ajax/progress.php?id=${initData.id}`;
    let downloadUrl: string | null = null;

    // Polling acelerado do progresso da conversão (a cada 400ms para entrega rápida)
    for (let i = 0; i < 35; i++) {
      await new Promise(r => setTimeout(r, 400));
      try {
        const progRes = await fetch(progressUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            'Accept': 'application/json'
          },
          signal: AbortSignal.timeout(10000)
        });
        if (progRes.ok) {
          const progData: any = await progRes.json();
          if (progData.success === 1 && progData.download_url) {
            downloadUrl = progData.download_url;
            console.log(`[Converter API] Conversão concluída com sucesso no ciclo ${i + 1}!`);
            break;
          }
        }
      } catch {
        // Continua polling em caso de flutuação de rede
      }
    }

    if (!downloadUrl) {
      console.warn('[Converter API] Timeout aguardando URL de download da API.');
      return false;
    }

    console.log(`[Converter API] Baixando fluxo de mídia diretamente para o servidor...`);
    const dlRes = await fetch(downloadUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
      },
      signal: AbortSignal.timeout(90000)
    });

    if (!dlRes.ok || !dlRes.body) {
      console.warn(`[Converter API] Erro ao baixar stream: HTTP ${dlRes.status}`);
      return false;
    }

    const tempDownloadPath = `${finalFile}.raw`;
    const fileStream = fs.createWriteStream(tempDownloadPath);
    await pipeline(Readable.fromWeb(dlRes.body as any), fileStream);

    if (fs.existsSync(tempDownloadPath) && fs.statSync(tempDownloadPath).size > 100000) {
      fs.renameSync(tempDownloadPath, finalFile);
      console.log(`[Converter API] Mídia gravada com sucesso: ${finalFile} (${(fs.statSync(finalFile).size / (1024 * 1024)).toFixed(2)} MB)`);
      return true;
    }

    try { if (fs.existsSync(tempDownloadPath)) fs.unlinkSync(tempDownloadPath); } catch {}
    return false;
  } catch (err: any) {
    console.warn('[Converter API] Erro geral na conversão:', err.message);
    return false;
  }
}

class TrackDownloadUnavailableError extends Error {
  statusCode = 422;
  code = 'DOWNLOAD_UNAVAILABLE';
  youtubeId?: string;
  youtubeUrl?: string;

  constructor(message: string, youtubeId?: string) {
    super(message);
    this.name = 'TrackDownloadUnavailableError';
    if (youtubeId) {
      this.youtubeId = youtubeId;
      this.youtubeUrl = `https://www.youtube.com/watch?v=${youtubeId}`;
    }
  }
}

// Extração de áudio completo em MP3 (cache -> YouTube direto -> fallback SoundCloud completo -> API externa)
async function downloadFullTrackAsMp3(
  title: string,
  artist: string,
  videoId?: string,
  options: { quality?: string; isVideo?: boolean } = {}
): Promise<{ filePath: string; safeFilename: string; size: number; isVideo?: boolean }> {
  const quality = options.quality || '192';
  const isVideo = !!options.isVideo;
  const ext = isVideo ? 'mp4' : 'mp3';

  let initialTitle = (title || '').trim();
  let initialArtist = (artist || '').trim();

  // Se o título for genérico ou artista estiver vazio e tivermos o videoId, resolve metadados reais via yt-search
  if (videoId && (!initialArtist || !initialTitle || initialTitle.startsWith('Faixa_') || initialTitle === 'Faixa')) {
    try {
      const info = await yts({ videoId });
      if (info) {
        if (!initialTitle || initialTitle.startsWith('Faixa_') || initialTitle === 'Faixa') {
          initialTitle = info.title || initialTitle;
        }
        if (!initialArtist) {
          initialArtist = info.author?.name || '';
        }
      }
    } catch {}
  }

  const { cleanArtist, cleanSong, queries } = extractCleanArtistAndSong(initialTitle, initialArtist);

  const safeFilename = `${cleanArtist ? `${cleanArtist} - ` : ''}${cleanSong}`
    .replace(/[\/\\?%*:|"<>]/g, '_')
    .replace(/\s+/g, ' ')
    .trim() || `musica_${Date.now()}`;

  const cacheKey = getCacheKey(cleanArtist, cleanSong, `${videoId || ''}_${quality}_${isVideo ? 'vid' : 'aud'}_loud14`);
  const cachedFilePath = path.join(CACHE_DIR, `${cacheKey}.${ext}`);

  // 1. Verifica se já existe em cache local (MP3/MP4 ou converte M4A/WEBM do streaming)
  if (fs.existsSync(cachedFilePath)) {
    try {
      const stat = fs.statSync(cachedFilePath);
      if (stat.size > 200000) {
        return { filePath: cachedFilePath, safeFilename, size: stat.size, isVideo };
      }
    } catch {}
  }

  if (!isVideo) {
    const streamCacheKey = getCacheKey(cleanArtist, cleanSong, `${videoId || ''}_192_aud`);
    const altKeys = [cacheKey, streamCacheKey];
    for (const key of altKeys) {
      for (const srcExt of ['m4a', 'webm', 'ogg']) {
        const srcPath = path.join(CACHE_DIR, `${key}.${srcExt}`);
        if (fs.existsSync(srcPath) && fs.statSync(srcPath).size > 200000) {
          try {
            const tempMp3 = `/tmp/conv_${Date.now()}_${Math.random().toString(36).substring(2, 6)}.mp3`;
            await execFilePromise('ffmpeg', ['-y', '-i', srcPath, '-vn', '-af', LOUDNORM_FILTER, '-ab', `${quality}k`, '-ar', '44100', tempMp3], { timeout: 90000 });
            if (fs.existsSync(tempMp3) && fs.statSync(tempMp3).size > 150000) {
              try { fs.copyFileSync(tempMp3, cachedFilePath); } catch {}
              return { filePath: tempMp3, safeFilename, size: fs.statSync(tempMp3).size, isVideo: false };
            }
          } catch {}
        }
      }
    }
  }

  const tempBase = `/tmp/dl_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const outPattern = `${tempBase}.%(ext)s`;
  const finalFile = `${tempBase}.${ext}`;

  // Configurações do yt-dlp com PO Token Provider, buffer e chunking otimizados
  const ytArgs: string[] = isVideo
    ? getYtDlpBaseArgs([
        '-f', 'bestvideo+bestaudio/best',
        '--recode-video', 'mp4',
        '--no-playlist',
        '--no-warnings',
        '--ignore-errors',
        '-o', outPattern
      ])
    : getYtDlpBaseArgs([
        '-f', 'bestaudio/best',
        '-x',
        '--audio-format', 'mp3',
        '--audio-quality', quality,
        '--no-playlist',
        '--no-warnings',
        '--ignore-errors',
        '-o', outPattern
      ]);

  const cookiesPath = path.resolve(process.cwd(), 'cookies.txt');
  const hasValidCookies = fs.existsSync(cookiesPath) && fs.statSync(cookiesPath).size > 50;
  if (hasValidCookies) {
    console.log('[YouTube Engine] Usando cookies.txt autenticado');
  }

  // ESTRATÉGIA 1 (RÁPIDA): Download direto do YouTube por Video ID via yt-dlp
  if (videoId) {
    console.log(`[YouTube Engine] Tentando extração direta yt-dlp (VideoID: ${videoId})...`);
    const ok = await runDownloadAttempt(
      ytArgs,
      `https://www.youtube.com/watch?v=${videoId}`,
      finalFile,
      tempBase,
      isVideo,
      quality,
      15000
    );

    if (ok && fs.existsSync(finalFile)) {
      const stat = fs.statSync(finalFile);
      console.log(`[YouTube Engine] Sucesso com YouTube Direct yt-dlp! Tamanho: ${(stat.size / (1024 * 1024)).toFixed(2)} MB`);
      await normalizeDownloadedFile(finalFile, isVideo, quality); try { fs.copyFileSync(finalFile, cachedFilePath); } catch {}
      return { filePath: finalFile, safeFilename, size: stat.size, isVideo };
    }
  }

  // ESTRATÉGIA 2 (ÁUDIO RÁPIDO E SEM BLOQUEIO DE IP): SoundCloud MP3 completo quando YouTube bloqueia o IP
  if (!isVideo && queries.length > 0) {
    for (const q of queries.slice(0, 2)) {
      if (!q || q.length < 2) continue;
      console.log(`[Audio Engine] Baixando MP3 completo via fallback rápido SoundCloud: "${q}"`);
      const ok = await runDownloadAttempt(
        [
          '-4',
          '-f', 'bestaudio[format_id!*=preview][url!*=preview]/bestaudio[format_id!*=preview]',
          '--match-filter', 'duration > 75 & !is_live',
          '-x',
          '--audio-format', 'mp3',
          '--audio-quality', quality,
          '--no-playlist',
          '--no-warnings',
          '--ignore-errors',
          '--max-downloads', '1',
          '-o', outPattern
        ],
        `scsearch8:${q}`,
        finalFile,
        tempBase,
        false,
        quality,
        45000
      );

      if (ok && fs.existsSync(finalFile)) {
        const stat = fs.statSync(finalFile);
        console.log(`[Audio Engine] Sucesso no download MP3 via SoundCloud! Tamanho: ${(stat.size / (1024 * 1024)).toFixed(2)} MB`);
        await normalizeDownloadedFile(finalFile, isVideo, quality); try { fs.copyFileSync(finalFile, cachedFilePath); } catch {}
        return { filePath: finalFile, safeFilename, size: stat.size, isVideo: false };
      }
    }
  }

  // ESTRATÉGIA 3: Extração via API Backend (Loader.to / Conversor Externo)
  let resolvedYtId = videoId;
  if (!resolvedYtId && queries.length > 0) {
    try {
      const ytQuery = `${cleanArtist} ${cleanSong}`.trim();
      const searchRes = await yts(ytQuery);
      resolvedYtId = searchRes.videos?.[0]?.videoId;
    } catch {}
  }

  if (resolvedYtId) {
    console.log(`[YouTube Engine] Tentando API de conversão direta para VideoID: ${resolvedYtId}...`);
    const okApi = await downloadViaExternalConverter(resolvedYtId, isVideo, quality, finalFile);
    if (okApi && fs.existsSync(finalFile)) {
      const stat = fs.statSync(finalFile);
      if (stat.size > 100000) {
        console.log(`[YouTube Engine] Sucesso com API Backend (${resolvedYtId})! Tamanho: ${(stat.size / (1024 * 1024)).toFixed(2)} MB`);
        await normalizeDownloadedFile(finalFile, isVideo, quality); try { fs.copyFileSync(finalFile, cachedFilePath); } catch {}
        return { filePath: finalFile, safeFilename, size: stat.size, isVideo };
      }
    }
  }

  // ESTRATÉGIA 4: Último recurso — vídeos alternativos do YouTube (máximo 2 para evitar timeout)
  if (queries.length > 0) {
    try {
      const ytQuery = `${cleanArtist} ${cleanSong}`.trim();
      const searchRes = await yts(ytQuery);
      const candidates = (searchRes.videos || []).slice(0, 3).map(v => v.videoId).filter(id => id && id !== resolvedYtId).slice(0, 2);

      for (const altId of candidates) {
        const ok = await runDownloadAttempt(
          ytArgs,
          `https://www.youtube.com/watch?v=${altId}`,
          finalFile,
          tempBase,
          isVideo,
          quality,
          18000
        );
        if (ok && fs.existsSync(finalFile)) {
          const stat = fs.statSync(finalFile);
          await normalizeDownloadedFile(finalFile, isVideo, quality); try { fs.copyFileSync(finalFile, cachedFilePath); } catch {}
          return { filePath: finalFile, safeFilename, size: stat.size, isVideo };
        }
      }
    } catch (err: any) {
      console.warn('[YouTube Engine] Aviso na busca YouTube:', err.message);
    }
  }

  // Limpa arquivos residuais se tudo falhar
  try {
    if (fs.existsSync(finalFile)) fs.unlinkSync(finalFile);
  } catch {}

  const label = cleanArtist ? `${cleanArtist} - ${cleanSong}` : cleanSong;
  throw new TrackDownloadUnavailableError(
    `Download direto indisponível para "${label}" no servidor. Use o botão "Copiar link do YouTube".`,
    resolvedYtId || undefined
  );
}

// 2.1 Rota de Download Direto de Áudio / MP3 100% Completo (Extraído do YouTube)
app.get('/api/youtube/download', async (req, res) => {
  try {
    const input = String(req.query.url || req.query.id || '').trim();
    const videoId = extractYouTubeVideoId(input);
    const customTitle = String(req.query.title || '').trim();
    const customArtist = String(req.query.artist || '').trim();
    const quality = String(req.query.quality || '192').trim();
    const isVideo = req.query.video === 'true' || req.query.format === 'mp4';

    if (!videoId && !customTitle) {
      return res.status(400).json({ error: 'ID do YouTube ou Título da música obrigatório' });
    }

    const { filePath, safeFilename, size } = await downloadFullTrackAsMp3(
      customTitle || `Faixa_${videoId}`,
      customArtist,
      videoId || undefined,
      { quality, isVideo }
    );

    const ext = isVideo ? 'mp4' : 'mp3';
    const contentType = isVideo ? 'video/mp4' : 'audio/mpeg';

    const inline = req.query.inline === '1';
    res.setHeader(
      'Content-Disposition',
      `${inline ? 'inline' : 'attachment'}; filename="${encodeURIComponent(safeFilename)}.${ext}"; filename*=UTF-8''${encodeURIComponent(safeFilename)}.${ext}`
    );
    res.setHeader('Content-Type', contentType);
    res.setHeader('Accept-Ranges', 'bytes');

    // Range: TV antiga costuma pedir o áudio em pedaços; sem isso ela trava.
    let start = 0;
    let end = size - 1;
    const range = String(req.headers.range || '');
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m && (m[1] || m[2])) {
      if (m[1]) start = parseInt(m[1], 10);
      if (m[2]) end = Math.min(parseInt(m[2], 10), size - 1);
      if (!m[1] && m[2]) { start = Math.max(0, size - parseInt(m[2], 10)); end = size - 1; }
      if (start > end || start >= size) {
        res.setHeader('Content-Range', `bytes */${size}`);
        return res.status(416).end();
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    }
    res.setHeader('Content-Length', end - start + 1);

    const readStream = fs.createReadStream(filePath, { start, end });
    readStream.pipe(res);

    const cleanup = () => {
      // Se não for o arquivo do cache permanente, limpa o temporário
      if (!filePath.startsWith(CACHE_DIR)) {
        fs.unlink(filePath, () => {});
      }
    };
    readStream.on('close', cleanup);
    readStream.on('error', cleanup);
  } catch (error: any) {
    if (error instanceof TrackDownloadUnavailableError) {
      console.warn(`[Download] Indisponível em /api/youtube/download: ${error.message}`);
      return res.status(422).json({
        error: error.message,
        code: error.code,
        youtubeId: error.youtubeId || null,
        youtubeUrl: error.youtubeUrl || null
      });
    }
    console.error('Erro na rota /api/youtube/download:', error);
    res.status(500).json({
      error: 'Falha ao processar download do YouTube',
      details: error.message
    });
  }
});

// 2.2 Rota de Download de Música Completa por Nome/Artista (Extraído do YouTube)
app.get('/api/music/download-full-track', async (req, res) => {
  try {
    const title = String(req.query.title || '').trim();
    const artist = String(req.query.artist || '').trim();
    const videoId = String(req.query.youtubeId || '').trim();
    const quality = String(req.query.quality || '192').trim();
    const isVideo = req.query.video === 'true' || req.query.format === 'mp4';

    if (!title && !videoId) {
      return res.status(400).json({ error: 'Título ou youtubeId são obrigatórios' });
    }

    const { filePath, safeFilename, size } = await downloadFullTrackAsMp3(
      title,
      artist,
      videoId || undefined,
      { quality, isVideo }
    );

    const ext = isVideo ? 'mp4' : 'mp3';
    const contentType = isVideo ? 'video/mp4' : 'audio/mpeg';

    const inline = req.query.inline === '1';
    res.setHeader(
      'Content-Disposition',
      `${inline ? 'inline' : 'attachment'}; filename="${encodeURIComponent(safeFilename)}.${ext}"; filename*=UTF-8''${encodeURIComponent(safeFilename)}.${ext}`
    );
    res.setHeader('Content-Type', contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    let start = 0; let end = size - 1;
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (m && (m[1] || m[2])) {
      if (m[1]) start = parseInt(m[1], 10);
      if (m[2]) end = Math.min(parseInt(m[2], 10), size - 1);
      if (!m[1] && m[2]) { start = Math.max(0, size - parseInt(m[2], 10)); end = size - 1; }
      if (start > end || start >= size) { res.setHeader('Content-Range', `bytes */${size}`); return res.status(416).end(); }
      res.status(206); res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    }
    res.setHeader('Content-Length', end - start + 1);
    const readStream = fs.createReadStream(filePath, { start, end });
    readStream.pipe(res);

    const cleanup = () => {
      if (!filePath.startsWith(CACHE_DIR)) {
        fs.unlink(filePath, () => {});
      }
    };
    readStream.on('close', cleanup);
    readStream.on('error', cleanup);
  } catch (error: any) {
    if (error instanceof TrackDownloadUnavailableError) {
      console.warn(`[Download] Indisponível em /api/music/download-full-track: ${error.message}`);
      return res.status(422).json({
        error: error.message,
        code: error.code,
        youtubeId: error.youtubeId || null,
        youtubeUrl: error.youtubeUrl || null
      });
    }
    console.error('Erro na rota /api/music/download-full-track:', error);
    res.status(500).json({
      error: 'Erro ao gerar MP3 completo do YouTube',
      details: error.message
    });
  }
});

// 2.2.1 Rota de Download de Pacote ZIP de Músicas / Álbuns Completos
app.post('/api/zip/download', async (req, res) => {
  try {
    const { folderName, tracks } = req.body;
    if (!tracks || !Array.isArray(tracks) || tracks.length === 0) {
      return res.status(400).json({ error: 'Nenhuma faixa informada para o ZIP' });
    }

    const safeZipName = (folderName || 'Musicas_AudioFlix')
      .replace(/[\/\\?%*:|"<>]/g, '_')
      .trim();

    const zip = new JSZip();
    const folder = zip.folder(safeZipName) || zip;

    // Processa faixas em lotes paralelos de 6 para acelerar significativamente o download do ZIP
    const BATCH_SIZE = 6;
    for (let i = 0; i < tracks.length; i += BATCH_SIZE) {
      const batch = tracks.slice(i, i + BATCH_SIZE);
      await Promise.all(
        batch.map(async (t: any, idx: number) => {
          const trackNumber = i + idx + 1;
          const trackNumStr = trackNumber < 10 ? `0${trackNumber}` : `${trackNumber}`;
          const safeFilename = `${trackNumStr} - ${t.artist ? `${t.artist} - ` : ''}${t.title || 'Faixa'}.mp3`
            .replace(/[\/\\?%*:|"<>]/g, '_')
            .replace(/\s+/g, ' ');

          try {
            const { filePath } = await downloadFullTrackAsMp3(t.title, t.artist || '', t.youtubeId);
            if (fs.existsSync(filePath)) {
              const fileData = fs.readFileSync(filePath);
              folder.file(safeFilename, fileData);
            }
          } catch (err) {
            console.warn(`[ZIP Engine] Falha ao empacotar ${t.title}:`, err);
          }
        })
      );
    }

    const zipBuffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' });

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${encodeURIComponent(safeZipName)}.zip"; filename*=UTF-8''${encodeURIComponent(safeZipName)}.zip`
    );
    res.setHeader('Content-Length', zipBuffer.length);
    res.end(zipBuffer);
  } catch (error: any) {
    console.error('Erro na rota /api/zip/download:', error);
    res.status(500).json({ error: 'Falha ao processar arquivo ZIP', details: error.message });
  }
});

// 2.3 Cache em Memória de URLs de Stream Direto do YouTube e Rota de Streaming Instantâneo
interface CachedStreamUrl {
  url: string;
  expiresAt: number;
}
const streamUrlCache = new Map<string, CachedStreamUrl>();
const activeBackgroundCaches = new Set<string>();

// Resolve URL direta de áudio via API de conversão de alta velocidade (Resolve bloqueios de datacenter em segundos)
async function getConverterStreamUrl(videoId: string): Promise<string | null> {
  try {
    const cleanId = extractYouTubeVideoId(videoId) || videoId;
    if (!cleanId) return null;
    const initUrl = `https://loader.to/ajax/download.php?format=mp3&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + cleanId)}`;
    const initRes = await fetch(initUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'application/json'
      },
      signal: AbortSignal.timeout(5000)
    });
    if (!initRes.ok) return null;
    const initData: any = await initRes.json();
    if (!initData || !initData.id) return null;

    const progressUrl = initData.progress_url || `https://loader.to/ajax/progress.php?id=${initData.id}`;
    // Polling acelerado a cada 350ms para entrega rápida (máximo 14 tentativas = ~5 segundos)
    for (let i = 0; i < 14; i++) {
      if (i > 0) {
        await new Promise(r => setTimeout(r, 350));
      }
      try {
        const progRes = await fetch(progressUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            'Accept': 'application/json'
          },
          signal: AbortSignal.timeout(2500)
        });
        if (progRes.ok) {
          const progData: any = await progRes.json();
          if (progData.success === 1 && progData.download_url) {
            return progData.download_url;
          }
        }
      } catch {}
    }
  } catch {}
  return null;
}

// Resolve a URL direta do fluxo de áudio do YouTube com suporte a fallback resiliente e execução competitiva paralela
async function resolveDirectAudioStreamUrl(videoId: string, title?: string, artist?: string): Promise<string | null> {
  if (!videoId) return null;
  const cached = streamUrlCache.get(videoId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.url;
  }

  // 1. Resolução ultrarrápida com yt-dlp (com PO Token Provider, cookies e chunking otimizado)
  const ytDlpPromise = (async (): Promise<string | null> => {
    try {
      const args = getYtDlpBaseArgs([
        '-g',
        '-f', 'ba/b/140/251/18',
        '--no-playlist',
        '--no-warnings',
        `https://www.youtube.com/watch?v=${videoId}`
      ]);

      const { stdout } = await execFilePromise(ytDlpPath, args, {
        timeout: 5500,
        env: { ...process.env, PYTHONWARNINGS: 'ignore' }
      });
      const urlMatch = stdout.match(/https:\/\/[^\s"'\n\r]+/);
      const directUrl = urlMatch ? urlMatch[0] : null;
      return directUrl || null;
    } catch {
      return null;
    }
  })();

  const converterPromise = getConverterStreamUrl(videoId);

  const soundCloudPromise = (async (): Promise<string | null> => {
    try {
      const q = `${artist || ''} ${title || ''}`.trim();
      if (!q || q.length < 2) return null;
      const args = [
        '-4',
        '-g',
        '--no-playlist',
        '--no-warnings',
        '--ignore-errors',
        '--max-downloads', '1',
        `scsearch1:${q}`
      ];
      const { stdout } = await execFilePromise(ytDlpPath, args, {
        timeout: 3000,
        env: { ...process.env, PYTHONWARNINGS: 'ignore' }
      });
      const urlMatch = stdout.match(/https:\/\/[^\s"'\n\r]+/);
      const url = urlMatch ? urlMatch[0] : null;
      if (url && (url.includes('.m3u8') || url.includes('/preview/') || url.includes('preview-media') || url.includes('.128.mp3?Policy='))) {
        return null;
      }
      return url;
    } catch {
      return null;
    }
  })();

  // Quem responder primeiro com sucesso entrega a música em menos de 2 a 4 segundos
  const raceResult = await new Promise<string | null>((resolve) => {
    let settledCount = 0;
    let hasResolved = false;
    const cookiesPath = path.resolve(process.cwd(), 'cookies.txt');
    const hasCookies = fs.existsSync(cookiesPath) && fs.statSync(cookiesPath).size > 50;

    // Se temos cookies autenticados, ytDlp é o campeão e resolve em ~1.5s
    const totalCompetitors = hasCookies ? 2 : ((title || artist) ? 3 : 2);

    const check = (url: string | null) => {
      settledCount++;
      if (url && !hasResolved) {
        hasResolved = true;
        resolve(url);
      } else if (settledCount >= totalCompetitors && !hasResolved) {
        resolve(null);
      }
    };

    ytDlpPromise.then(check).catch(() => check(null));
    converterPromise.then(check).catch(() => check(null));
    if (!hasCookies && (title || artist)) {
      soundCloudPromise.then(check).catch(() => check(null));
    }
  });

  if (raceResult) {
    streamUrlCache.set(videoId, {
      url: raceResult,
      expiresAt: Date.now() + 2 * 60 * 60 * 1000 // 2 horas de validade
    });
    return raceResult;
  }

  return null;
}

// Dispara cache assíncrono em segundo plano para que as próximas execuções sejam servidas direto do disco em 0ms
function triggerBackgroundCache(title: string, artist: string, videoId: string, targetPath: string) {
  const taskKey = `${videoId}_${targetPath}`;
  if (activeBackgroundCaches.has(taskKey) || fs.existsSync(targetPath)) return;
  activeBackgroundCaches.add(taskKey);

  setTimeout(async () => {
    try {
      if (!fs.existsSync(targetPath)) {
        console.log(`[Background Cacher] Baixando cópia permanente em disco para cache: "${title}" - ${artist}`);
        await downloadFullTrackAsMp3(title, artist, videoId);
      }
    } catch (err: any) {
      console.warn(`[Background Cacher] Falha ao persistir em cache:`, err.message);
    } finally {
      activeBackgroundCaches.delete(taskKey);
    }
  }, 100);
}

// 2.2.9 Rota de Verificação Ultrarrápida de Cache em Disco (< 5ms)
app.get('/api/music/cached-status', (req, res) => {
  try {
    const title = String(req.query.title || '').trim();
    const artist = String(req.query.artist || '').trim();
    const videoId = String(req.query.youtubeId || req.query.id || '').trim();

    if (!title && !videoId) {
      return res.json({ cached: false });
    }

    const { cleanArtist, cleanSong } = extractCleanArtistAndSong(title, artist);
    const standardKey = getCacheKey(cleanArtist, cleanSong, `${videoId || ''}_192_aud`);
    const checkDirs = [CACHE_DIR, LEGACY_CACHE_DIR].filter(d => fs.existsSync(d));

    for (const dir of checkDirs) {
      for (const ext of ['.webm', '.m4a', '.mp3']) {
        const candidate = path.join(dir, `${standardKey}${ext}`);
        if (fs.existsSync(candidate) && fs.statSync(candidate).size > 150000) {
          return res.json({ cached: true });
        }
      }
      try {
        const files = fs.readdirSync(dir);
        if (videoId) {
          const matchVid = files.find(f => f.includes(videoId.toLowerCase()) && (f.endsWith('.webm') || f.endsWith('.mp3') || f.endsWith('.m4a')));
          if (matchVid) {
            const p = path.join(dir, matchVid);
            if (fs.statSync(p).size > 150000) return res.json({ cached: true });
          }
        }
        if (cleanSong) {
          const sClean = cleanSong.toLowerCase().replace(/[^a-z0-9]/g, '_');
          const aClean = cleanArtist.toLowerCase().replace(/[^a-z0-9]/g, '_');
          const match = files.find(f => {
            const lower = f.toLowerCase();
            return lower.includes(sClean) && (aClean ? lower.includes(aClean) : true) && (lower.endsWith('.webm') || lower.endsWith('.mp3') || lower.endsWith('.m4a'));
          });
          if (match) {
            const p = path.join(dir, match);
            if (fs.statSync(p).size > 150000) return res.json({ cached: true });
          }
        }
      } catch {}
    }

    if (videoId || (cleanArtist && cleanSong)) {
      const defaultCachedPath = path.join(CACHE_DIR, `${standardKey}.webm`);
      triggerBackgroundCache(title, artist, videoId, defaultCachedPath);
    }
    return res.json({ cached: false });
  } catch {
    return res.json({ cached: false });
  }
});

// 2.3 Rota de Streaming Direto de Áudio para o Reprodutor HTML5 (Streaming Progressivo com Pipe Instantâneo)
app.get('/api/music/stream-audio', async (req, res) => {
  const reqStart = Date.now();
  const requestId = Math.random().toString(36).substring(2, 7);
  const clientRange = req.headers.range;
  const userAgent = req.headers['user-agent'] || 'unknown';

  try {
    const title = String(req.query.title || '').trim();
    const artist = String(req.query.artist || '').trim();
    let videoId = String(req.query.youtubeId || req.query.id || req.query.videoId || '').trim();

    console.log(`[PERF BACKEND][${requestId}][+0ms] Chegada de requisição /api/music/stream-audio`);
    console.log(`  -> URL: ${req.url}`);
    console.log(`  -> Range: ${clientRange || 'NENHUM (sem range)'}`);
    console.log(`  -> videoId: ${videoId || '(vazio)'} | title: "${title}" | artist: "${artist}"`);
    console.log(`  -> User-Agent: ${userAgent.substring(0, 70)}...`);

    if (!title && !videoId) {
      return res.status(400).json({ error: 'Título ou ID obrigatório para streaming' });
    }

    const { cleanArtist, cleanSong } = extractCleanArtistAndSong(title, artist);
    const standardKey = getCacheKey(cleanArtist, cleanSong, `${videoId || ''}_192_aud`);
    const targetCachePath = path.join(CACHE_DIR, `${standardKey}.webm`);

    // 1. Busca no cache em disco: se já existe (> 150KB), serve IMEDIATAMENTE (0ms)
    const checkDirs = [CACHE_DIR, LEGACY_CACHE_DIR].filter(d => fs.existsSync(d));
    let cachedFilePath: string | null = null;
    let cachedMimeType = 'audio/webm';

    for (const dir of checkDirs) {
      for (const ext of ['.webm', '.m4a', '.mp3', '.ogg']) {
        const candidate = path.join(dir, `${standardKey}${ext}`);
        if (fs.existsSync(candidate) && fs.statSync(candidate).size > 150000) {
          cachedFilePath = candidate;
          cachedMimeType = ext === '.mp3' ? 'audio/mpeg' : ext === '.m4a' ? 'audio/mp4' : 'audio/webm';
          break;
        }
      }
      if (cachedFilePath) break;

      try {
        const files = fs.readdirSync(dir);
        if (videoId) {
          const matchVid = files.find(f => f.includes(videoId.toLowerCase()) && (f.endsWith('.webm') || f.endsWith('.mp3') || f.endsWith('.m4a') || f.endsWith('.ogg')));
          if (matchVid) {
            const p = path.join(dir, matchVid);
            if (fs.statSync(p).size > 150000) {
              cachedFilePath = p;
              cachedMimeType = p.endsWith('.mp3') ? 'audio/mpeg' : p.endsWith('.m4a') ? 'audio/mp4' : 'audio/webm';
              break;
            }
          }
        }
        if (!cachedFilePath && cleanSong) {
          const sClean = cleanSong.toLowerCase().replace(/[^a-z0-9]/g, '_');
          const aClean = cleanArtist.toLowerCase().replace(/[^a-z0-9]/g, '_');
          const match = files.find(f => {
            const lower = f.toLowerCase();
            return lower.includes(sClean) && (aClean ? lower.includes(aClean) : true) && (lower.endsWith('.webm') || lower.endsWith('.mp3') || lower.endsWith('.m4a') || lower.endsWith('.ogg'));
          });
          if (match) {
            const p = path.join(dir, match);
            if (fs.statSync(p).size > 150000) {
              cachedFilePath = p;
              cachedMimeType = p.endsWith('.mp3') ? 'audio/mpeg' : p.endsWith('.m4a') ? 'audio/mp4' : 'audio/webm';
              break;
            }
          }
        }
      } catch {}
    }

    // Se já estiver em disco com áudio completo, serve via HTTP 206 Partial Content instantâneo
    if (cachedFilePath && fs.existsSync(cachedFilePath)) {
      const stat = fs.statSync(cachedFilePath);
      console.log(`[PERF BACKEND][${requestId}][+${Date.now() - reqStart}ms] CACHE HIT EM DISCO: ${cachedFilePath} (${(stat.size / 1024 / 1024).toFixed(2)} MB)`);
      if (stat.size > 150000) {
        const range = req.headers.range;

        if (range) {
          const parts = range.replace(/bytes=/, '').split('-');
          const start = parseInt(parts[0], 10);
          const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
          const chunksize = end - start + 1;

          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': chunksize,
            'Content-Type': cachedMimeType
          });
          res.flushHeaders();

          if (req.method === 'HEAD') { res.end(); return; }
          const diskStream = fs.createReadStream(cachedFilePath, { start, end });
          let firstByteSent = false;
          diskStream.on('data', () => {
            if (!firstByteSent) {
              firstByteSent = true;
              console.log(`[PERF BACKEND][${requestId}][+${Date.now() - reqStart}ms] PRIMEIRO BYTE do cache enviado ao cliente`);
            }
          });
          diskStream.on('end', () => {
            console.log(`[PERF BACKEND][${requestId}][+${Date.now() - reqStart}ms] ÚLTIMO BYTE do cache enviado`);
          });
          diskStream.pipe(res);
          return;
        } else {
          res.writeHead(200, {
            'Content-Length': stat.size,
            'Content-Type': cachedMimeType,
            'Accept-Ranges': 'bytes'
          });
          res.flushHeaders();

          if (req.method === 'HEAD') { res.end(); return; }
          const diskStream = fs.createReadStream(cachedFilePath);
          let firstByteSent = false;
          diskStream.on('data', () => {
            if (!firstByteSent) {
              firstByteSent = true;
              console.log(`[PERF BACKEND][${requestId}][+${Date.now() - reqStart}ms] PRIMEIRO BYTE do cache enviado ao cliente (200 OK)`);
            }
          });
          diskStream.on('end', () => {
            console.log(`[PERF BACKEND][${requestId}][+${Date.now() - reqStart}ms] ÚLTIMO BYTE do cache enviado`);
          });
          diskStream.pipe(res);
          return;
        }
      }
    }

    console.log(`[PERF BACKEND][${requestId}][+${Date.now() - reqStart}ms] CACHE MISS: Áudio precisa ser resolvido/transmitido online`);

    // 2. Se não estiver em disco e videoId estiver ausente, busca no yt-search
    if (!videoId && (cleanArtist || cleanSong)) {
      const tSearchStart = Date.now();
      console.log(`[PERF BACKEND][${requestId}][+${tSearchStart - reqStart}ms] Iniciando yt-search para "${cleanArtist} ${cleanSong}"...`);
      try {
        const searchRes = await yts(`${cleanArtist} ${cleanSong}`.trim());
        const topVideo = searchRes.videos?.[0];
        if (topVideo?.videoId) {
          videoId = topVideo.videoId;
          console.log(`[PERF BACKEND][${requestId}][+${Date.now() - reqStart}ms] yt-search CONCLUÍDO em ${Date.now() - tSearchStart}ms -> videoId: ${videoId}`);
        } else {
          console.log(`[PERF BACKEND][${requestId}][+${Date.now() - reqStart}ms] yt-search CONCLUÍDO em ${Date.now() - tSearchStart}ms SEM resultados de vídeo`);
        }
      } catch (searchErr: any) {
        console.warn(`[PERF BACKEND][${requestId}][+${Date.now() - reqStart}ms] yt-search FALHOU após ${Date.now() - tSearchStart}ms:`, searchErr.message);
      }
    }

    if (videoId) {
      const tResolveStart = Date.now();
      console.log(`[PERF BACKEND][${requestId}][+${tResolveStart - reqStart}ms] Início da resolução de URL direta (resolveDirectAudioStreamUrl) para videoId: ${videoId}...`);
      const directStreamUrl = await resolveDirectAudioStreamUrl(videoId, cleanSong, cleanArtist);
      console.log(`[PERF BACKEND][${requestId}][+${Date.now() - reqStart}ms] Fim de resolveDirectAudioStreamUrl (durou ${Date.now() - tResolveStart}ms) -> ${directStreamUrl ? 'URL ENCONTRADA' : 'NENHUMA URL'}`);

      if (directStreamUrl) {
        try {
          const proxyHeaders: Record<string, string> = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            'Range': clientRange || 'bytes=0-'
          };

          const tFetchStart = Date.now();
          console.log(`[PERF BACKEND][${requestId}][+${tFetchStart - reqStart}ms] Início do fetch da URL remota...`);
          const remoteRes = await fetch(directStreamUrl, { headers: proxyHeaders });
          console.log(`[PERF BACKEND][${requestId}][+${Date.now() - reqStart}ms] Fetch da URL remota retornou em ${Date.now() - tFetchStart}ms -> HTTP ${remoteRes.status}`);

          if (remoteRes.ok || remoteRes.status === 206) {
            const rawType = (remoteRes.headers.get('content-type') || '').toLowerCase();
            if (rawType.includes('text/html') || rawType.includes('text/plain')) {
              console.warn('[Stream Proxy] Resposta remota retornou HTML em vez de áudio.');
              throw new Error('Conteúdo retornado é HTML, não fluxo de áudio');
            }

            const respHeaders: Record<string, string | number> = {
              'Content-Type': rawType && !rawType.includes('text') ? rawType : 'audio/webm',
              'Accept-Ranges': 'bytes'
            };
            const cl = remoteRes.headers.get('content-length');
            if (cl) respHeaders['Content-Length'] = cl;
            const cr = remoteRes.headers.get('content-range');
            if (cr && clientRange) respHeaders['Content-Range'] = cr;

            const statusCode = clientRange ? remoteRes.status : 200;
            res.writeHead(statusCode, respHeaders);
            res.flushHeaders();

            if (req.method === 'HEAD') {
              res.end();
              return;
            }

            const webStream = Readable.fromWeb(remoteRes.body as any);
            let firstByteSent = false;
            webStream.on('data', (chunk) => {
              if (!firstByteSent) {
                firstByteSent = true;
                console.log(`[PERF BACKEND][${requestId}][+${Date.now() - reqStart}ms] PRIMEIRO BYTE do fluxo remoto enviado ao cliente! (chunk de ${chunk.length} bytes)`);
              }
            });
            webStream.on('end', () => {
              console.log(`[PERF BACKEND][${requestId}][+${Date.now() - reqStart}ms] ÚLTIMO BYTE do fluxo remoto transferido`);
            });

            // Streaming Progressivo com Desacoplamento de Backpressure
            // Só grava no cache se for o fluxo COMPLETO (bytes=0- aberto, nunca bytes=0-65535) e se terminar sem aborto
            const isFullStream = !clientRange || clientRange.trim() === 'bytes=0-';
            const expectedLen = cl ? parseInt(cl, 10) : 0;
            if (isFullStream && !fs.existsSync(targetCachePath)) {
              const tempWritingPath = `${targetCachePath}.pipe_${Date.now()}`;
              const diskWriteStream = fs.createWriteStream(tempWritingPath);
              let remoteCompleted = false;
              let remoteAborted = false;

              req.once('close', () => {
                if (!remoteCompleted) {
                  remoteAborted = true;
                  try { diskWriteStream.destroy(); } catch {}
                  try { if (fs.existsSync(tempWritingPath)) fs.unlinkSync(tempWritingPath); } catch {}
                }
              });

              webStream.pipe(res);

              webStream.on('data', (chunk) => {
                if (!remoteAborted) {
                  try { diskWriteStream.write(chunk); } catch {}
                }
              });
              webStream.on('end', () => {
                remoteCompleted = !remoteAborted;
                try { diskWriteStream.end(); } catch {}
              });
              webStream.on('error', () => {
                remoteAborted = true;
                try {
                  diskWriteStream.destroy();
                  if (fs.existsSync(tempWritingPath)) fs.unlinkSync(tempWritingPath);
                } catch {}
              });
              diskWriteStream.on('finish', () => {
                try {
                  const fileSize = fs.existsSync(tempWritingPath) ? fs.statSync(tempWritingPath).size : 0;
                  const matchesExpected = expectedLen <= 0 || fileSize >= expectedLen * 0.98;
                  if (remoteCompleted && !remoteAborted && matchesExpected && fileSize > 800000) {
                    fs.renameSync(tempWritingPath, targetCachePath);
                    console.log(`[Stream Pipe] Faixa completa em cache gravada: ${path.basename(targetCachePath)} (${(fileSize / 1024 / 1024).toFixed(2)} MB)`);
                  } else if (fs.existsSync(tempWritingPath)) {
                    fs.unlinkSync(tempWritingPath);
                  }
                } catch {}
              });
              diskWriteStream.on('error', () => {
                try { if (fs.existsSync(tempWritingPath)) fs.unlinkSync(tempWritingPath); } catch {}
              });
              return;
            } else {
              webStream.pipe(res);
              return;
            }
          }
        } catch (proxyErr: any) {
          console.warn(`[PERF BACKEND][${requestId}][+${Date.now() - reqStart}ms] Falha no proxy direto: ${proxyErr.message}, ativando fallback yt-dlp stdout pipe...`);
        }
      }
    }

    // 3. Fallback Multi-Fonte Resiliente via Pipe Direto (YouTube -> SoundCloud -> General Search)
    const candidates: { name: string; target: string; isSc?: boolean }[] = [];
    if (videoId) {
      candidates.push({ name: 'YouTube Direct', target: `https://www.youtube.com/watch?v=${videoId}` });
    }
    const cleanSearchQuery = `${cleanArtist} ${cleanSong}`.trim() || title;
    if (cleanSearchQuery) {
      candidates.push({ name: 'SoundCloud Query', target: `scsearch8:${cleanSearchQuery}`, isSc: true });
      if (title && title !== cleanSearchQuery) {
        candidates.push({ name: 'SoundCloud Title', target: `scsearch8:${title}`, isSc: true });
      }
    }

    let streamEstablished = false;

    for (const candidate of candidates) {
      if (streamEstablished || res.writableEnded) break;
      console.log(`[PERF BACKEND][${requestId}][+${Date.now() - reqStart}ms] Tentando pipe de áudio via ${candidate.name}: "${candidate.target}"...`);

      const ytdlpArgs = candidate.isSc
        ? [
            '-4',
            '--no-playlist',
            '--no-warnings',
            '--ignore-errors',
            '--match-filter', 'duration > 75 & !is_live',
            '--max-downloads', '1',
            '-f', 'bestaudio[format_id!*=preview][url!*=preview]/bestaudio[format_id!*=preview]',
            '-o', '-',
            candidate.target
          ]
        : getYtDlpBaseArgs([
            '--no-playlist',
            '--no-warnings',
            '--ignore-errors',
            '-f', 'ba/b/140/251/18',
            '-o', '-',
            candidate.target
          ]);

      const success = await new Promise<boolean>((resolvePipe) => {
        let childProcess: any = null;
        let pipeResponded = false;
        let streamCompleted = false;
        let clientAborted = false;
        let tempWritingPath: string | null = null;
        let diskWriteStream: fs.WriteStream | null = null;

        const killTimeout = setTimeout(() => {
          if (!pipeResponded) {
            console.warn(`[PERF BACKEND][${requestId}] Timeout no pipe ${candidate.name}`);
            pipeResponded = true;
            try { childProcess?.kill('SIGKILL'); } catch {}
            resolvePipe(false);
          }
        }, 8000);

        try {
          childProcess = spawn(ytDlpPath, ytdlpArgs, {
            cwd: '/tmp',
            env: { ...process.env, PYTHONWARNINGS: 'ignore' }
          });
        } catch (spawnErr) {
          clearTimeout(killTimeout);
          resolvePipe(false);
          return;
        }

        const onClientClose = () => {
          if (!streamCompleted) {
            clientAborted = true;
            try { childProcess?.kill('SIGKILL'); } catch {}
            try { diskWriteStream?.destroy(); } catch {}
            try {
              if (tempWritingPath && fs.existsSync(tempWritingPath)) {
                fs.unlinkSync(tempWritingPath);
              }
            } catch {}
          }
        };
        req.once('close', onClientClose);

        childProcess.stdout.once('data', (firstChunk: Buffer) => {
          if (pipeResponded || clientAborted) return;
          pipeResponded = true;
          clearTimeout(killTimeout);

          if (!firstChunk || firstChunk.length === 0) {
            resolvePipe(false);
            return;
          }

          console.log(`[PERF BACKEND][${requestId}][+${Date.now() - reqStart}ms] PRIMEIRO BYTE do pipe (${candidate.name}) recebido! (${firstChunk.length} bytes)`);

          const isMp4 = firstChunk.includes(Buffer.from('ftyp')) || candidate.isSc;
          const isWebm = firstChunk.includes(Buffer.from('webm'));
          const mimeType = isMp4 ? 'audio/mp4' : (isWebm ? 'audio/webm' : 'audio/mpeg');
          const ext = isMp4 ? '.m4a' : (isWebm ? '.webm' : '.mp3');
          const saveCachePath = path.join(CACHE_DIR, `${standardKey}${ext}`);

          tempWritingPath = `${saveCachePath}.pipe_${Date.now()}`;
          diskWriteStream = fs.createWriteStream(tempWritingPath);
          diskWriteStream.on('error', () => {
            try {
              if (tempWritingPath && fs.existsSync(tempWritingPath)) {
                fs.unlinkSync(tempWritingPath);
              }
            } catch {}
          });
          res.on('error', () => {
            onClientClose();
          });

          res.writeHead(200, {
            'Content-Type': mimeType,
            'Accept-Ranges': 'bytes'
          });
          res.flushHeaders();

          if (req.method === 'HEAD') {
            res.end();
            try { childProcess?.kill('SIGKILL'); } catch {}
            resolvePipe(true);
            return;
          }

          if (!res.destroyed && !res.writableEnded) {
            try { res.write(firstChunk); } catch {}
          }
          if (diskWriteStream && !diskWriteStream.destroyed && !diskWriteStream.writableEnded) {
            try { diskWriteStream.write(firstChunk); } catch {}
          }

          childProcess.stdout.on('data', (chunk: Buffer) => {
            if (clientAborted || res.destroyed || res.writableEnded) return;
            try { res.write(chunk); } catch {}
            if (diskWriteStream && !diskWriteStream.destroyed && !diskWriteStream.writableEnded) {
              try { diskWriteStream.write(chunk); } catch {}
            }
          });

          childProcess.stdout.on('end', () => {
            streamCompleted = !clientAborted;
            req.removeListener('close', onClientClose);
            console.log(`[PERF BACKEND][${requestId}][+${Date.now() - reqStart}ms] ÚLTIMO BYTE do pipe (${candidate.name}) enviado`);
            try { if (!res.destroyed && !res.writableEnded) res.end(); } catch {}
            try {
              if (diskWriteStream && !diskWriteStream.destroyed && !diskWriteStream.writableEnded) {
                diskWriteStream.end();
              }
            } catch {}
          });

          diskWriteStream.on('finish', () => {
            try {
              if (streamCompleted && tempWritingPath && fs.existsSync(tempWritingPath) && fs.statSync(tempWritingPath).size > 800000) {
                fs.renameSync(tempWritingPath, saveCachePath);
                console.log(`[Stream Pipe Cache] Faixa completa salva em cache: ${path.basename(saveCachePath)}`);
              } else if (tempWritingPath && fs.existsSync(tempWritingPath)) {
                fs.unlinkSync(tempWritingPath);
              }
            } catch {}
          });

          resolvePipe(true);
        });

        childProcess.on('error', () => {
          if (!pipeResponded) {
            pipeResponded = true;
            clearTimeout(killTimeout);
            resolvePipe(false);
          }
        });

        childProcess.on('close', () => {
          if (!pipeResponded) {
            pipeResponded = true;
            clearTimeout(killTimeout);
            resolvePipe(false);
          }
        });
      });

      if (success) {
        streamEstablished = true;
        return;
      }
    }
    console.log(`[PERF BACKEND][${requestId}][+${Date.now() - reqStart}ms] FALHA TOTAL: Nenhum stream pôde ser obtido`);
    res.status(503).json({ error: 'Fluxo temporariamente indisponível' });
  } catch (err: any) {
    console.error(`[PERF BACKEND][${requestId}][+${Date.now() - reqStart}ms] Exceção em /api/music/stream-audio:`, err);
    res.status(500).json({ error: 'Falha ao transmitir áudio completo', details: err.message });
  }
});

// 2.3.5 Rota de Letras Sincronizadas (Estilo Karaokê / LRC)
app.get('/api/music/lyrics', async (req, res) => {
  try {
    const rawTitle = String(req.query.title || '').trim();
    const rawArtist = String(req.query.artist || '').trim();
    const duration = Number(req.query.duration) || 0;

    if (!rawTitle) {
      return res.status(400).json({ error: 'Título é obrigatório' });
    }

    const { cleanArtist, cleanSong } = extractCleanArtistAndSong(rawTitle, rawArtist);
    const artistQuery = cleanArtist || rawArtist;
    const songQuery = cleanSong || rawTitle;

    // 1. Tenta LRCLIB com correspondência direta
    let lyricsData: any = null;
    try {
      const getUrl = `https://lrclib.net/api/get?track_name=${encodeURIComponent(songQuery)}&artist_name=${encodeURIComponent(artistQuery)}${duration > 0 ? `&duration=${Math.round(duration)}` : ''}`;
      const lrclibResp = await fetch(getUrl, {
        headers: { 'User-Agent': 'AudioFlix/2.0 (contact@audioflix.app)' },
        signal: AbortSignal.timeout(5000)
      });
      if (lrclibResp.ok) {
        lyricsData = await lrclibResp.json();
      }
    } catch {}

    // 2. Se não encontrou exato, tenta busca no LRCLIB por artista + faixa
    if (!lyricsData || (!lyricsData.syncedLyrics && !lyricsData.plainLyrics)) {
      try {
        const searchUrl = `https://lrclib.net/api/search?track_name=${encodeURIComponent(songQuery)}&artist_name=${encodeURIComponent(artistQuery)}`;
        const sResp = await fetch(searchUrl, {
          headers: { 'User-Agent': 'AudioFlix/2.0 (contact@audioflix.app)' },
          signal: AbortSignal.timeout(5000)
        });
        if (sResp.ok) {
          const list = await sResp.json();
          if (Array.isArray(list) && list.length > 0) {
            lyricsData = list.find((item: any) => item.syncedLyrics) || list[0];
          }
        }
      } catch {}
    }

    // 3. Fallback adicional por query livre
    if (!lyricsData || (!lyricsData.syncedLyrics && !lyricsData.plainLyrics)) {
      try {
        const freeQuery = `${artistQuery} ${songQuery}`.trim();
        const sResp2 = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(freeQuery)}`, {
          headers: { 'User-Agent': 'AudioFlix/2.0 (contact@audioflix.app)' },
          signal: AbortSignal.timeout(5000)
        });
        if (sResp2.ok) {
          const list = await sResp2.json();
          if (Array.isArray(list) && list.length > 0) {
            lyricsData = list.find((item: any) => item.syncedLyrics) || list[0];
          }
        }
      } catch {}
    }

    if (!lyricsData || (!lyricsData.syncedLyrics && !lyricsData.plainLyrics)) {
      return res.json({
        found: false,
        title: rawTitle,
        artist: rawArtist,
        message: 'Letra não encontrada para esta faixa'
      });
    }

    // Processa linhas sincronizadas (formato LRC: [mm:ss.xx] ou [mm:ss])
    const syncedLines: Array<{ time: number; text: string }> = [];
    if (lyricsData.syncedLyrics) {
      const rawLines = lyricsData.syncedLyrics.split('\n');
      const timeRegex = /\[(\d{2}):(\d{2}(?:\.\d{1,3})?)\](.*)/;
      for (const line of rawLines) {
        const match = line.match(timeRegex);
        if (match) {
          const minutes = parseInt(match[1], 10);
          const seconds = parseFloat(match[2]);
          const text = match[3].trim();
          const totalSeconds = minutes * 60 + seconds;
          syncedLines.push({ time: totalSeconds, text });
        }
      }
    }

    return res.json({
      found: true,
      title: lyricsData.trackName || lyricsData.name || rawTitle,
      artist: lyricsData.artistName || rawArtist,
      isSynced: syncedLines.length > 0,
      lines: syncedLines,
      plainLyrics: lyricsData.plainLyrics || null
    });
  } catch (err: any) {
    console.error('Erro na rota /api/music/lyrics:', err);
    res.status(500).json({ error: 'Falha ao buscar letra da música', details: err.message });
  }
});

// 2.4 Rota de Pré-Aquecimento Agressivo da Fila (Solução 3: Background Pre-Caching com Streaming Direto)
app.post('/api/music/prefetch', async (req, res) => {
  try {
    const tracks = Array.isArray(req.body.tracks) ? req.body.tracks : [];
    if (tracks.length === 0) {
      return res.json({ status: 'ok', preloaded: 0 });
    }

    // Responde imediatamente ao frontend para não travar nenhuma operação na UI
    res.json({ status: 'ok', queued: tracks.length });

    // Processa o pré-carregamento dos próximos itens em paralelo e baixa prioridade em segundo plano
    Promise.allSettled(
      tracks.slice(0, 3).map(async (t: any) => {
        try {
          const title = String(t.title || '').trim();
          const artist = String(t.artist || '').trim();
          let videoId = String(t.youtubeId || t.id || '').trim();
          if (!title && !videoId) return;

          const { cleanArtist, cleanSong } = extractCleanArtistAndSong(title, artist);
          const standardKey = getCacheKey(cleanArtist, cleanSong, `${videoId || ''}_192_aud`);
          const cachedFilePath = path.join(CACHE_DIR, `${standardKey}.mp3`);

          if (fs.existsSync(cachedFilePath)) return;

          if (!videoId && (cleanArtist || cleanSong)) {
            const searchRes = await yts(`${cleanArtist} ${cleanSong}`.trim());
            if (searchRes.videos?.[0]?.videoId) {
              videoId = searchRes.videos[0].videoId;
            }
          }

          if (videoId) {
            const directUrl = await resolveDirectAudioStreamUrl(videoId, cleanSong, cleanArtist);
            if (directUrl) {
              const tempWritingPath = `${cachedFilePath}.prefetch_${Date.now()}`;
              const fileStream = fs.createWriteStream(tempWritingPath);
              const dlRes = await fetch(directUrl, {
                headers: {
                  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
                },
                signal: AbortSignal.timeout(35000)
              });
              if (dlRes.ok && dlRes.body) {
                await pipeline(Readable.fromWeb(dlRes.body as any), fileStream);
                if (fs.existsSync(tempWritingPath) && fs.statSync(tempWritingPath).size > 100000) {
                  fs.renameSync(tempWritingPath, cachedFilePath);
                  console.log(`[Pré-aquecimento Fila] Sucesso antecipado em cache: "${cleanSong}" - ${cleanArtist}`);
                  return;
                }
              }
              try { if (fs.existsSync(tempWritingPath)) fs.unlinkSync(tempWritingPath); } catch {}
            }
          }

          // Se o streaming direto não gravou, executa rotina de download completo
          console.log(`[Pré-aquecimento Fila] Pré-carregando em segundo plano: "${cleanSong}" - ${cleanArtist}`);
          await downloadFullTrackAsMp3(title, artist, videoId || undefined);
        } catch (err: any) {
          console.warn('[Pré-aquecimento Fila] Aviso:', err.message);
        }
      })
    ).catch(() => {});
  } catch (err: any) {
    res.status(500).json({ error: 'Erro no prefetch', details: err.message });
  }
});

// 2.3 Rota de Obtenção de Stream Direto de Áudio para o Reprodutor
app.get('/api/youtube/stream-url', async (req, res) => {
  try {
    const input = String(req.query.url || req.query.id || '').trim();
    const videoId = extractYouTubeVideoId(input);
    if (!videoId) return res.status(400).json({ error: 'ID ou URL obrigatório' });

    const cookiesPath = path.resolve(process.cwd(), 'cookies.txt');
    const ytdlpStreamArgs = [
      '--js-runtimes', `node:${process.execPath}`,
      '-4',
      '--http-chunk-size', '10485760',
      '--buffer-size', '16K',
      '-g',
      '-f', '140/251/bestaudio',
      `https://www.youtube.com/watch?v=${videoId}`
    ];
    if (fs.existsSync(cookiesPath) && fs.statSync(cookiesPath).size > 50) {
      ytdlpStreamArgs.unshift('--cookies', cookiesPath);
    }

    const { stdout } = await execFilePromise(ytDlpPath, ytdlpStreamArgs, { timeout: 15000 });

    const streamUrl = stdout.trim().split('\n')[0];
    res.json({ videoId, streamUrl });
  } catch (err: any) {
    res.status(500).json({ error: 'Falha ao extrair stream', details: err.message });
  }
});

// 2.4 Rotas de Gerenciamento de Cookies do YouTube (Para autenticação opcional direta)
app.get('/api/youtube/cookies-status', (_req, res) => {
  const cookiesPath = path.resolve(process.cwd(), 'cookies.txt');
  const exists = fs.existsSync(cookiesPath) && fs.statSync(cookiesPath).size > 50;
  res.json({ hasCookies: exists });
});

app.post('/api/youtube/cookies', express.text({ type: ['text/plain', 'application/octet-stream', 'multipart/form-data', '*/*'], limit: '10mb' }), (req, res) => {
  try {
    const cookiesContent = req.body;
    if (!cookiesContent || typeof cookiesContent !== 'string' || cookiesContent.length < 50) {
      return res.status(400).json({ error: 'Conteúdo de cookies.txt inválido ou muito curto' });
    }
    const cookiesPath = path.resolve(process.cwd(), 'cookies.txt');
    fs.writeFileSync(cookiesPath, cookiesContent, 'utf-8');
    console.log('[YouTube Auth] Arquivo cookies.txt salvo com sucesso.');
    res.json({ success: true, message: 'Cookies do YouTube salvos com sucesso!' });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao salvar cookies', details: err.message });
  }
});

app.delete('/api/youtube/cookies', (_req, res) => {
  try {
    const cookiesPath = path.resolve(process.cwd(), 'cookies.txt');
    if (fs.existsSync(cookiesPath)) fs.unlinkSync(cookiesPath);
    console.log('[YouTube Auth] Arquivo cookies.txt removido.');
    res.json({ success: true, message: 'Cookies removidos com sucesso.' });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao remover cookies', details: err.message });
  }
});

// 3. Rota de Catálogo Musical Oficial (iTunes / Apple Music com country=BR e Categorização)
// Busca Artistas, Álbuns, Músicas e Singles

// Proxy de capas: evita hotlink/bloqueio de mzstatic/ytimg no navegador.
app.get('/api/artwork', async (req,res)=>{
  try{
    const raw=String(req.query.url||''); const u=new URL(raw);
    if(!/(^|\.)mzstatic\.com$|(^|\.)ytimg\.com$|(^|\.)googleusercontent\.com$/.test(u.hostname)) return res.status(400).end();
    const r=await fetch(u.toString(),{headers:{'User-Agent':'Mozilla/5.0'}});
    if(!r.ok) return res.status(r.status).end();
    res.setHeader('Content-Type',r.headers.get('content-type')||'image/jpeg');
    res.setHeader('Cache-Control','public, max-age=604800, immutable');
    res.send(Buffer.from(await r.arrayBuffer()));
  }catch{res.status(502).end();}
});

app.get('/api/music/search', async (req, res) => {
  try {
    const query = String(req.query.q || '').trim();
    const type = String(req.query.type || 'all'); // 'artist' | 'song' | 'album' | 'all'

    if (!query) {
      return res.status(400).json({ error: 'Termo de busca obrigatório' });
    }

    if (type === 'artist') {
      const resp = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=musicArtist&country=BR&limit=15`);
      const data = await resp.json();
      let artists = (data.results || []).map((a: any) => ({
        id: a.artistId,
        name: a.artistName,
        genre: a.primaryGenreName || 'Música',
        url: a.artistLinkUrl,
        artwork: ''
      }));
      // iTunes não manda foto do artista: usa capa da faixa mais popular dele.
      try {
        const songResp = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=song&country=BR&limit=50`);
        const songData = await songResp.json();
        const byArtist = new Map<number,string>();
        for (const song of songData.results || []) {
          if (song.artistId && song.artworkUrl100 && !byArtist.has(song.artistId)) byArtist.set(song.artistId, song.artworkUrl100.replace('100x100bb','600x600bb'));
        }
        artists = artists.map((a:any)=>({...a, artwork: byArtist.get(a.id)||''}));
        await Promise.all(artists.slice(0,5).filter((a:any)=>!a.artwork).map(async(a:any)=>{
          try{const r=await fetch(`https://itunes.apple.com/lookup?id=${a.id}&entity=song&country=BR&limit=1`);const d=await r.json();const song=(d.results||[]).find((x:any)=>x.artworkUrl100);if(song)a.artwork=song.artworkUrl100.replace('100x100bb','600x600bb');}catch{}
        }));
      } catch {}

      // Se a busca for por Jorge & Mateus, garante que a dupla oficial esteja destacada no topo
      if (/jorge\s*(&|e)\s*mateus/i.test(query)) {
        const jmOfficial = {
          id: 503554352,
          name: 'Jorge & Mateus',
          genre: 'Sertanejo',
          url: 'https://music.apple.com/br/artist/jorge-mateus/503554352',
          artwork: artists.find((a:any)=>a.id===503554352)?.artwork || ''
        };
        artists = [jmOfficial, ...artists.filter((a: any) => a.id !== 503554352)];
      }

      return res.json({ results: artists });
    }

    if (type === 'album') {
      const resp = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=album&country=BR&limit=50`);
      const data = await resp.json();
      
      // Filtra para manter somente ÁLBUNS REAIS (pelo menos 3 faixas, ignorando singles avulsos de 1 ou 2 músicas)
      const albums = (data.results || [])
        .filter((al: any) => {
          const trackCount = Number(al.trackCount || 1);
          const title = (al.collectionName || '').toLowerCase();
          return trackCount >= 3 && !title.includes('- single') && !title.includes('(single)');
        })
        .map((al: any) => {
          const title = al.collectionName || '';
          const lower = title.toLowerCase();
          const trackCount = Number(al.trackCount || 1);
          let category: 'live' | 'studio' | 'ep' = 'studio';
          let categoryLabel = 'Álbum de Estúdio';

          if (lower.includes('ao vivo') || lower.includes('live') || lower.includes('dvd') || lower.includes('show') || lower.includes('sem cortes')) {
            category = 'live';
            categoryLabel = 'Álbum Ao Vivo & DVD';
          } else if (lower.includes('ep') || lower.includes('coletânea') || lower.includes('sucessos') || trackCount <= 6) {
            category = 'ep';
            categoryLabel = 'EP & Especial';
          }

          return {
            id: al.collectionId,
            title,
            artist: al.artistName,
            artistId: al.artistId,
            year: al.releaseDate ? al.releaseDate.substring(0, 4) : '',
            trackCount,
            artwork: (al.artworkUrl100 || '').replace('100x100bb', '600x600bb'),
            genre: al.primaryGenreName || 'Álbum',
            category,
            categoryLabel
          };
        });

      return res.json({ results: albums });
    }

    // Busca músicas e faixas com fluxo direto de inicialização instantânea
    const resp = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=song&country=BR&limit=40`);
    const data = await resp.json();
    const songs = (data.results || []).map((s: any) => ({
      id: s.trackId,
      title: s.trackName,
      artist: s.artistName,
      artistId: s.artistId,
      album: s.collectionName,
      albumId: s.collectionId,
      durationSeconds: Math.round((s.trackTimeMillis || 0) / 1000),
      artwork: (s.artworkUrl100 || '').replace('100x100bb', '600x600bb'),
      trackNumber: s.trackNumber,
      previewUrl: s.previewUrl
    }));

    res.json({ results: songs });
  } catch (error: any) {
    console.error('Erro na rota /api/music/search:', error);
    res.status(500).json({ error: 'Erro ao buscar catálogo de música', details: error.message });
  }
});

// 4. Rota para Obter Discografia Categorizada de um Artista Específico
// Distingue com precisão: Álbuns Ao Vivo/DVDs, Álbuns de Estúdio, EPs e Músicas Avulsas/Singles
app.get('/api/music/artist/:id/albums', async (req, res) => {
  try {
    const artistId = req.params.id;

    // Busca detalhes do artista
    const artistLookupResp = await fetch(`https://itunes.apple.com/lookup?id=${artistId}&entity=musicArtist&country=BR`);
    const artistLookupData = await artistLookupResp.json();
    const artistInfo = artistLookupData.results?.find((r: any) => r.wrapperType === 'artist') || null;
    const artistName = artistInfo ? artistInfo.artistName : 'Artista';

    // Top Faixas do Artista
    const topTracksResp = await fetch(`https://itunes.apple.com/lookup?id=${artistId}&entity=song&country=BR&limit=15`);
    const topTracksData = await topTracksResp.json();
    const topTracks = (topTracksData.results || [])
      .filter((r: any) => r.wrapperType === 'track')
      .map((s: any) => ({
        id: s.trackId,
        title: s.trackName,
        artist: s.artistName,
        album: s.collectionName,
        durationSeconds: Math.round((s.trackTimeMillis || 0) / 1000),
        artwork: (s.artworkUrl100 || '').replace('100x100bb', '600x600bb'),
        previewUrl: s.previewUrl
      }));

    // Se for Jorge & Mateus (por ID 503554352 ou por nome)
    if (artistId === '503554352' || /jorge\s*(&|e)\s*mateus/i.test(artistName)) {
      const discography = classifyReleases([], 'Jorge & Mateus');
      return res.json({
        artist: {
          id: 503554352,
          name: 'Jorge & Mateus',
          genre: 'Sertanejo'
        },
        discography,
        albums: discography.allAlbums,
        standaloneSingles: discography.standaloneSingles,
        topTracks
      });
    }

    // Para outros artistas: busca discografia completa (limit 200 no Brasil)
    const albumsResp = await fetch(`https://itunes.apple.com/lookup?id=${artistId}&entity=album&country=BR&limit=200`);
    const albumsData = await albumsResp.json();
    const rawCollections = (albumsData.results || []).filter((r: any) => r.wrapperType === 'collection');

    // Classifica automaticamente os lançamentos
    const discography = classifyReleases(rawCollections, artistName);

    res.json({
      artist: artistInfo ? {
        id: artistInfo.artistId,
        name: artistInfo.artistName,
        genre: artistInfo.primaryGenreName
      } : {
        id: artistId,
        name: artistName,
        genre: 'Música'
      },
      discography,
      albums: discography.allAlbums,
      standaloneSingles: discography.standaloneSingles,
      topTracks
    });
  } catch (error: any) {
    console.error('Erro na rota /api/music/artist/:id/albums:', error);
    res.status(500).json({ error: 'Erro ao carregar discografia do artista', details: error.message });
  }
});

// 4b. Rota para Obter Informações e Biografia Detalhada do Artista
app.get('/api/music/artist-info', async (req, res) => {
  try {
    const artistName = String(req.query.name || '').trim();
    if (!artistName) {
      return res.status(400).json({ error: 'Nome do artista é obrigatório' });
    }

    // 1. Busca dados no iTunes para gênero, id e imagem
    let itunesArtist: any = null;
    let avatarUrl = '';
    let genres: string[] = [];

    try {
      const itunesRes = await fetch(
        `https://itunes.apple.com/search?term=${encodeURIComponent(artistName)}&entity=musicArtist&limit=1&country=BR`,
        { signal: AbortSignal.timeout(4000) }
      );
      if (itunesRes.ok) {
        const iData = await itunesRes.json();
        if (iData.results && iData.results.length > 0) {
          itunesArtist = iData.results[0];
          if (itunesArtist.primaryGenreName) {
            genres.push(itunesArtist.primaryGenreName);
          }
        }
      }
    } catch {}

    // Busca músicas e capas recentes do artista
    let topSongs: any[] = [];
    try {
      const songsRes = await fetch(
        `https://itunes.apple.com/search?term=${encodeURIComponent(artistName)}&entity=song&limit=5&country=BR`,
        { signal: AbortSignal.timeout(4000) }
      );
      if (songsRes.ok) {
        const sData = await songsRes.json();
        if (sData.results && sData.results.length > 0) {
          avatarUrl = (sData.results[0].artworkUrl100 || '').replace('100x100bb', '600x600bb');
          topSongs = sData.results.map((t: any) => ({
            title: t.trackName,
            album: t.collectionName,
            year: t.releaseDate ? t.releaseDate.substring(0, 4) : undefined
          }));
        }
      }
    } catch {}

    // 2. Busca resumo enciclopédico na Wikipedia em português
    let bio = '';
    try {
      const wikiRes = await fetch(
        `https://pt.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(artistName.replace(/\s+/g, '_'))}`,
        {
          headers: { 'User-Agent': 'AudioFlix/1.0 (info@audioflix.app)' },
          signal: AbortSignal.timeout(4000)
        }
      );
      if (wikiRes.ok) {
        const wikiData = await wikiRes.json();
        if (wikiData.extract && wikiData.type !== 'disambiguation') {
          bio = wikiData.extract;
          if (wikiData.thumbnail?.source && !avatarUrl) {
            avatarUrl = wikiData.thumbnail.source;
          }
        }
      }
    } catch {}

    // Se não encontrou na Wikipédia em PT, tenta em inglês
    if (!bio) {
      try {
        const wikiEnRes = await fetch(
          `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(artistName.replace(/\s+/g, '_'))}`,
          {
            headers: { 'User-Agent': 'AudioFlix/1.0 (info@audioflix.app)' },
            signal: AbortSignal.timeout(4000)
          }
        );
        if (wikiEnRes.ok) {
          const wikiEnData = await wikiEnRes.json();
          if (wikiEnData.extract && wikiEnData.type !== 'disambiguation') {
            bio = wikiEnData.extract;
            if (wikiEnData.thumbnail?.source && !avatarUrl) {
              avatarUrl = wikiEnData.thumbnail.source;
            }
          }
        }
      } catch {}
    }

    res.json({
      artist: {
        id: itunesArtist?.artistId || null,
        name: itunesArtist?.artistName || artistName,
        genre: genres[0] || 'Música',
        avatar: avatarUrl || undefined,
        bio: bio || `${artistName} é um artista consagrado do cenário musical com sucessos tocados mundialmente.`,
        topSongs
      }
    });
  } catch (error: any) {
    console.error('Erro na rota /api/music/artist-info:', error);
    res.status(500).json({ error: 'Erro ao carregar detalhes do artista' });
  }
});

// 5. Rota para Obter Todas as Faixas de um Álbum ou Single
app.get('/api/music/album/:id/tracks', async (req, res) => {
  try {
    const albumId = req.params.id;

    // Tenta primeiro no Brasil
    let resp = await fetch(`https://itunes.apple.com/lookup?id=${albumId}&entity=song&country=BR&limit=60`);
    let data = await resp.json();

    // Se não encontrou no Brasil, tenta na loja global
    if (!data.results || data.results.length === 0) {
      resp = await fetch(`https://itunes.apple.com/lookup?id=${albumId}&entity=song&limit=60`);
      data = await resp.json();
    }

    const albumInfo = data.results?.find((r: any) => r.wrapperType === 'collection') || null;
    const tracks = (data.results || [])
      .filter((r: any) => r.wrapperType === 'track')
      .map((t: any) => ({
        id: t.trackId,
        trackNumber: t.trackNumber || 1,
        title: t.trackName,
        artist: t.artistName,
        album: t.collectionName,
        durationSeconds: Math.round((t.trackTimeMillis || 0) / 1000),
        artwork: (t.artworkUrl100 || albumInfo?.artworkUrl100 || '').replace('100x100bb', '600x600bb'),
        previewUrl: t.previewUrl
      }))
      .sort((a: any, b: any) => a.trackNumber - b.trackNumber);

    res.json({
      album: albumInfo ? {
        id: albumInfo.collectionId,
        title: albumInfo.collectionName,
        artist: albumInfo.artistName,
        year: albumInfo.releaseDate ? albumInfo.releaseDate.substring(0, 4) : '',
        trackCount: albumInfo.trackCount,
        artwork: (albumInfo.artworkUrl100 || '').replace('100x100bb', '600x600bb'),
        genre: albumInfo.primaryGenreName
      } : null,
      tracks
    });
  } catch (error: any) {
    console.error('Erro na rota /api/music/album/:id/tracks:', error);
    res.status(500).json({ error: 'Erro ao carregar faixas do álbum', details: error.message });
  }
});

// =========================================================================
// 6. ROTA DE MÚSICAS MAIS OUVIDAS (PARADAS OFICIAIS POR PAÍSES, ANOS E GÊNEROS)
// =========================================================================
const chartsMemoryCache = new Map<string, { timestamp: number; data: any }>();
const CHARTS_CACHE_TTL = 30 * 60 * 1000; // 30 minutos

// Mapeamento de Países para Paradas Musicais Oficiais
const OFFICIAL_COUNTRY_CHARTS: Record<string, { title: string; subtitle: string; playlistId: string; flag: string; itunesCountry: string }> = {
  br: { title: 'Brasil', subtitle: 'As 50 músicas mais tocadas no Brasil', playlistId: '37i9dQZEVXbMXbN3EUUhlg', flag: '🇧🇷', itunesCountry: 'BR' },
  global: { title: 'Global', subtitle: 'As 50 músicas mais tocadas em todo o mundo', playlistId: '37i9dQZEVXbMDoHDwVN2tF', flag: '🌐', itunesCountry: 'US' },
  us: { title: 'Estados Unidos', subtitle: 'As 50 músicas mais ouvidas nos Estados Unidos', playlistId: '37i9dQZEVXbLRQDuF5jeBp', flag: '🇺🇸', itunesCountry: 'US' },
  gb: { title: 'Reino Unido', subtitle: 'As 50 músicas mais ouvidas no Reino Unido', playlistId: '37i9dQZEVXbLnolsZ8PSNw', flag: '🇬🇧', itunesCountry: 'GB' },
  pt: { title: 'Portugal', subtitle: 'As músicas mais ouvidas em Portugal', playlistId: '37i9dQZEVXbKyJS5621ygD', flag: '🇵🇹', itunesCountry: 'PT' },
  es: { title: 'Espanha', subtitle: 'As 50 músicas mais ouvidas na Espanha', playlistId: '37i9dQZEVXbNFJfN1Vw8d9', flag: '🇪🇸', itunesCountry: 'ES' },
  mx: { title: 'México', subtitle: 'As 50 músicas mais ouvidas no México', playlistId: '37i9dQZEVXbO3qyFxbkOE1', flag: '🇲🇽', itunesCountry: 'MX' },
  ar: { title: 'Argentina', subtitle: 'As 50 músicas mais ouvidas na Argentina', playlistId: '37i9dQZEVXbMMy2roB9myp', flag: '🇦🇷', itunesCountry: 'AR' },
  it: { title: 'Itália', subtitle: 'As 50 músicas mais ouvidas na Itália', playlistId: '37i9dQZEVXbIQnj7RRhdSX', flag: '🇮🇹', itunesCountry: 'IT' },
  fr: { title: 'França', subtitle: 'As 50 músicas mais ouvidas na França', playlistId: '37i9dQZEVXbIPWwFssbupI', flag: '🇫🇷', itunesCountry: 'FR' },
  de: { title: 'Alemanha', subtitle: 'As 50 músicas mais ouvidas na Alemanha', playlistId: '37i9dQZEVXbJiZcmkrIHGU', flag: '🇩🇪', itunesCountry: 'DE' },
  jp: { title: 'Japão', subtitle: 'As 50 músicas mais ouvidas no Japão', playlistId: '37i9dQZEVXbKXQ4mDTEBXq', flag: '🇯🇵', itunesCountry: 'JP' },
};

// Mapeamento de Gêneros Musicais Oficiais
const OFFICIAL_GENRE_CHARTS: Record<string, { title: string; subtitle: string; playlistId?: string; itunesTerm?: string; icon: string }> = {
  flashback: { title: 'Flashback & Clássicos', subtitle: 'Grandes sucessos nostálgicos das décadas de 70, 80, 90 e 2000', itunesTerm: 'flashback greatest hits 80s 90s', icon: '📻' },
  sertanejo: { title: 'Top Sertanejo', subtitle: 'Os maiores sucessos e lançamentos do sertanejo', playlistId: '37i9dQZF1DXdSjVZQzv2tl', icon: '🤠' },
  pop: { title: 'Pop Internacional', subtitle: 'Os maiores hits do pop mundial', playlistId: '37i9dQZF1DXcBWIGoYBM5M', icon: '🎤' },
  funk: { title: 'Funk Brasil', subtitle: 'Os maiores sucessos de funk dos bailes e paradas', itunesTerm: 'funk brasil hits', icon: '🇧🇷' },
  pagode: { title: 'Pagode & Samba', subtitle: 'Os maiores sucessos de pagode e samba', itunesTerm: 'pagode ao vivo sucessos', icon: '🥁' },
  trap: { title: 'Trap Brasil', subtitle: 'O melhor do trap e hip-hop nacional', itunesTerm: 'trap brasil', icon: '⚡' },
  forro: { title: 'Forró & Piseiro', subtitle: 'Os hits mais quentes de forró e piseiro', itunesTerm: 'forro piseiro hits', icon: '🪗' },
  mpb: { title: 'Grandes Clássicos MPB', subtitle: 'As canções imortais da Música Popular Brasileira', itunesTerm: 'mpb clássicos', icon: '🌿' },
  rock: { title: 'Rock Classics', subtitle: 'Os maiores clássicos do rock de todos os tempos', playlistId: '37i9dQZF1DWXRqgorJj26U', icon: '🎸' },
  eletronica: { title: 'Eletrônica & Dance', subtitle: 'O melhor da música eletrônica, house e club', playlistId: '37i9dQZF1DX4dyzvuaRJ0n', icon: '🎧' },
  hiphop: { title: 'Rap & Hip-Hop', subtitle: 'As faixas mais pesadas e influentes do rap mundial', playlistId: '37i9dQZF1DX0XUsuxWHRQd', icon: '🌍' },
  latino: { title: 'Reggaeton & Latino', subtitle: 'O melhor do reggaeton, bachata e ritmos latinos', playlistId: '37i9dQZF1DX10zKzsJ2jva', icon: '💃' },
  virais: { title: 'Hits Virais', subtitle: 'Músicas que estão explodindo nas redes sociais', playlistId: '37i9dQZF1DX2L0iB23Enbq', icon: '🔥' },
  chill: { title: 'Acústico & Chill', subtitle: 'Músicas suaves, acústicas e relaxantes', playlistId: '37i9dQZF1DX4WYpdgoIcn6', icon: '☕' },
};

// Coleção Curada de Sucessos Históricos por Ano no Brasil
const HISTORICAL_YEAR_HITS_BR: Record<string, Array<{ title: string; artist: string; album?: string; durationSeconds: number }>> = {
  '2024': [
    { title: 'Barulho do Foguete', artist: 'Zé Neto & Cristiano', album: 'Escolhas, Vol. 2', durationSeconds: 154 },
    { title: 'Nosso Quadro', artist: 'Ana Castela', album: 'Boiadeira Internacional', durationSeconds: 174 },
    { title: 'Me Leva Pra Casa / Escrito nas Estrelas', artist: 'Lauana Prado', album: 'Raiz Goiânia', durationSeconds: 236 },
    { title: 'Daqui pra Sempre', artist: 'Manu Bahtidão & Simone Mendes', album: 'Daqui pra Sempre', durationSeconds: 191 },
    { title: 'Haverá Sinais', artist: 'Jorge & Mateus & Lauana Prado', album: 'Haverá Sinais', durationSeconds: 182 },
    { title: 'Dois Tristes', artist: 'Simone Mendes', album: 'Cantando Sua História', durationSeconds: 168 },
    { title: 'Pocpoc', artist: 'Pedro Sampaio', album: 'Astro', durationSeconds: 130 },
    { title: 'Deja Vu', artist: 'Luan Santana & Ana Castela', album: 'Luan City 2.0', durationSeconds: 187 },
    { title: 'The Box Medley Funk 2', artist: 'THE BOX & Mc Brinquedo & MC Cebezinho', album: 'The Box Medley', durationSeconds: 310 },
    { title: 'Casca de Bala', artist: 'Thullio Milionário', album: 'Casca de Bala', durationSeconds: 142 }
  ],
  '2023': [
    { title: 'Nosso Quadro', artist: 'Ana Castela', album: 'Boiadeira', durationSeconds: 174 },
    { title: 'Erro Gostoso (Ao Vivo)', artist: 'Simone Mendes', album: 'Cintilante', durationSeconds: 185 },
    { title: 'Leão', artist: 'Marília Mendonça', album: 'Decretos Reais', durationSeconds: 166 },
    { title: 'Seu Brilho Sumiu (Ao Vivo)', artist: 'Israel & Rodolffo & Mari Fernandez', album: 'Let\'s Bora', durationSeconds: 169 },
    { title: 'Oi Balde (Ao Vivo)', artist: 'Zé Neto & Cristiano', album: 'Escolhas, Vol. 1', durationSeconds: 156 },
    { title: 'Bombonzinho (Ao Vivo)', artist: 'Israel & Rodolffo & Ana Castela', album: 'Let\'s Bora', durationSeconds: 159 },
    { title: 'Coração de Gelo', artist: 'WIU', album: 'Manual de Como Amar Errado', durationSeconds: 161 },
    { title: 'Roça em Mim', artist: 'Zé Felipe, Ana Castela & Luan Pereira', album: 'Roça em Mim', durationSeconds: 156 },
    { title: 'Haja Colírio (Ao Vivo)', artist: 'Guilherme & Benuto & Hugo & Guilherme', album: 'No Boteco', durationSeconds: 173 },
    { title: 'Zona de Perigo', artist: 'Léo Santana', album: 'Zona de Perigo', durationSeconds: 136 }
  ],
  '2022': [
    { title: 'Mal Feito (Ao Vivo)', artist: 'Hugo & Guilherme & Marília Mendonça', album: 'Próximo Passo', durationSeconds: 170 },
    { title: 'Vai Lá em Casa Hoje', artist: 'George Henrique & Rodrigo & Marília Mendonça', album: 'Ao Vivo em Brasília', durationSeconds: 165 },
    { title: 'Molhando o Volante', artist: 'Jorge & Mateus', album: 'É Simples Assim', durationSeconds: 162 },
    { title: 'Dançarina', artist: 'Pedro Sampaio & MC Pedrinho', album: 'Chama Meu Nome', durationSeconds: 110 },
    { title: 'Envolver', artist: 'Anitta', album: 'Versions of Me', durationSeconds: 193 },
    { title: 'Bloqueado (Ao Vivo)', artist: 'Gusttavo Lima', album: 'Buteco in Boston', durationSeconds: 198 },
    { title: 'Termina Comigo Antes', artist: 'Gusttavo Lima', album: 'Termina Comigo Antes', durationSeconds: 165 },
    { title: 'Pipoco', artist: 'Ana Castela, Melody & DJ Chris no Beat', album: 'Pipoco', durationSeconds: 200 },
    { title: 'Acorda Pedrinho', artist: 'Jovem Dionísio', album: 'Acorda Pedrinho', durationSeconds: 142 },
    { title: 'Batom de Cereja (Ao Vivo)', artist: 'Israel & Rodolffo', album: 'Aqui e Agora', durationSeconds: 140 }
  ],
  '2021': [
    { title: 'Batom de Cereja (Ao Vivo)', artist: 'Israel & Rodolffo', album: 'Aqui e Agora', durationSeconds: 140 },
    { title: 'Facas (Ao Vivo)', artist: 'Diego & Victor Hugo & Bruno & Marrone', album: 'Equilíbrio', durationSeconds: 181 },
    { title: 'Meu Pedaço de Pecado', artist: 'João Gomes', album: 'Eu Tenho a Senha', durationSeconds: 150 },
    { title: 'Baby Me Atende', artist: 'Matheus Fernandes & Dilsinho', album: 'Baby Me Atende', durationSeconds: 185 },
    { title: 'Coração Cachorro', artist: 'Ávine Vinny & Matheus Fernandes', album: 'Coração Cachorro', durationSeconds: 142 },
    { title: 'Ele É Ele, Eu Sou Eu', artist: 'Wesley Safadão & Barões da Pisadinha', album: 'Safadão Amplificado', durationSeconds: 144 },
    { title: 'Ficha Limpa', artist: 'Gusttavo Lima', album: 'O Embaixador Falando de Amor', durationSeconds: 193 },
    { title: 'Morena', artist: 'Luan Santana', album: 'Morena', durationSeconds: 166 },
    { title: 'Tapão na Raba', artist: 'Raí Saia Rodada', album: 'Som no Talo', durationSeconds: 140 },
    { title: 'Aquele Ex (Ao Vivo)', artist: 'João Bosco & Gabriel', album: 'Diamante', durationSeconds: 178 }
  ],
  '2020': [
    { title: 'Liberdade Provisória (Ao Vivo)', artist: 'Henrique & Juliano', album: 'Ao Vivo no Ibirapuera', durationSeconds: 178 },
    { title: 'A Gente Fez Amor (Ao Vivo)', artist: 'Gusttavo Lima', album: 'O Embaixador in Cariri', durationSeconds: 220 },
    { title: 'Graveto (Ao Vivo)', artist: 'Marília Mendonça', album: 'Todos os Cantos', durationSeconds: 153 },
    { title: 'Recairei (Ao Vivo)', artist: 'Os Barões da Pisadinha', album: 'Conquistas', durationSeconds: 150 },
    { title: 'Basta Você Me Ligar', artist: 'Os Barões da Pisadinha & Xand Avião', album: 'Basta Você Me Ligar', durationSeconds: 154 },
    { title: 'Com ou Sem Mim (Ao Vivo)', artist: 'Gustavo Mioto', album: 'Ao Vivo em Fortaleza', durationSeconds: 194 },
    { title: 'S de Saudade', artist: 'Luíza & Maurílio & Zé Neto & Cristiano', album: 'Segunda Dose', durationSeconds: 168 },
    { title: 'Briga Feia (Ao Vivo)', artist: 'Henrique & Juliano', album: 'Ao Vivo no Ibirapuera', durationSeconds: 172 },
    { title: 'Volta por Baixo (Ao Vivo)', artist: 'Henrique & Juliano', album: 'Ao Vivo no Ibirapuera', durationSeconds: 154 },
    { title: 'Barzinho Aleatório (Ao Vivo)', artist: 'Zé Neto & Cristiano', album: 'Por Mais Beijos Ao Vivo', durationSeconds: 176 }
  ],
  '2019': [
    { title: 'Lençol Dobrado', artist: 'João Gustavo e Murilo', album: 'Ao Vivo', durationSeconds: 165 },
    { title: 'Atrasadinha (Ao Vivo)', artist: 'Felipe Araújo & Ferrugem', album: 'Por Inteiro', durationSeconds: 172 },
    { title: 'Notificação Preferida (Ao Vivo)', artist: 'Zé Neto & Cristiano', album: 'Esquece o Mundo Lá Fora', durationSeconds: 178 },
    { title: 'Ciumeira (Ao Vivo)', artist: 'Marília Mendonça', album: 'Todos os Cantos', durationSeconds: 194 },
    { title: 'Todo Mundo Vai Sofrer (Ao Vivo)', artist: 'Marília Mendonça', album: 'Todos os Cantos', durationSeconds: 154 },
    { title: 'Solteiro Não Trai (Ao Vivo)', artist: 'Gustavo Mioto', album: 'Ao Vivo', durationSeconds: 174 },
    { title: 'Bebi Liguei (Ao Vivo)', artist: 'Marília Mendonça', album: 'Todos os Cantos', durationSeconds: 160 },
    { title: 'Cobaia (Ao Vivo)', artist: 'Lauana Prado & Maiara & Maraisa', album: 'Verdade', durationSeconds: 178 },
    { title: 'Quando a Bad Bater (Ao Vivo)', artist: 'Luan Santana', album: 'Viva', durationSeconds: 177 },
    { title: 'Vou Ter Que Superar (Ao Vivo)', artist: 'Matheus & Kauan & Marília Mendonça', album: 'Tem Moda Pra Tudo', durationSeconds: 196 }
  ],
  '2018': [
    { title: 'Propaganda (Ao Vivo)', artist: 'Jorge & Mateus', album: 'Terra Sem CEP', durationSeconds: 162 },
    { title: 'Largado às Traças (Ao Vivo)', artist: 'Zé Neto & Cristiano', album: 'Esquece o Mundo Lá Fora', durationSeconds: 215 },
    { title: 'Apelido Carinhoso', artist: 'Gusttavo Lima', album: 'Buteco do Gusttavo Lima 2', durationSeconds: 202 },
    { title: 'Status Que Eu Não Queria (Ao Vivo)', artist: 'Zé Neto & Cristiano', album: 'Esquece o Mundo Lá Fora', durationSeconds: 168 },
    { title: 'Dona Maria', artist: 'Thiago Brava & Jorge', album: 'Dona Maria', durationSeconds: 184 },
    { title: 'Pesadão', artist: 'IZA & Marcelo Falcão', album: 'Dona de Mim', durationSeconds: 198 },
    { title: 'Ao Vivo e a Cores', artist: 'Matheus & Kauan & Anitta', album: 'Intensamente Hoje', durationSeconds: 165 },
    { title: 'Anti-Amor (Ao Vivo)', artist: 'Gustavo Mioto & Jorge & Mateus', album: 'Ao Vivo em SP', durationSeconds: 171 },
    { title: 'Medicina', artist: 'Anitta', album: 'Medicina', durationSeconds: 141 },
    { title: 'Vai Malandra', artist: 'Anitta, Mc Zaac, Maejor', album: 'CheckMate', durationSeconds: 182 }
  ],
  '2015': [
    { title: 'Aquele 1% (Ao Vivo)', artist: 'Marcos & Belutti & Wesley Safadão', album: 'Acústico Tão Feliz', durationSeconds: 178 },
    { title: 'Suíte 14 (Ao Vivo)', artist: 'Henrique & Diego & MC Guimê', album: 'Tempo Certo', durationSeconds: 184 },
    { title: 'Sosseguei (Ao Vivo)', artist: 'Jorge & Mateus', album: 'Como Sempre Feito Nunca', durationSeconds: 203 },
    { title: 'Camarote', artist: 'Wesley Safadão', album: 'Ao Vivo em Brasília', durationSeconds: 180 },
    { title: 'Escreve Aí (Ao Vivo)', artist: 'Luan Santana', album: 'Acústico', durationSeconds: 218 },
    { title: 'Cuida Bem Dela (Ao Vivo)', artist: 'Henrique & Juliano', album: 'Ao Vivo em Brasília', durationSeconds: 209 },
    { title: 'Os Anjos Cantam', artist: 'Jorge & Mateus', album: 'Os Anjos Cantam', durationSeconds: 196 },
    { title: '10% (Ao Vivo)', artist: 'Maiara & Maraisa', album: 'Ao Vivo em Goiânia', durationSeconds: 168 },
    { title: 'Mudando de Assunto (Ao Vivo)', artist: 'Henrique & Juliano', album: 'Ao Vivo em Brasília', durationSeconds: 188 },
    { title: 'Previsão do Tempo', artist: 'Jorge & Mateus', album: 'Os Anjos Cantam', durationSeconds: 198 }
  ],
  '2010': [
    { title: 'Meteoro (Ao Vivo)', artist: 'Luan Santana', album: 'Ao Vivo', durationSeconds: 200 },
    { title: 'Você Não Vale Nada', artist: 'Calcinha Preta', album: 'Volume 20', durationSeconds: 205 },
    { title: 'Chora, Me Liga (Ao Vivo)', artist: 'João Bosco & Vinícius', album: 'Curtição', durationSeconds: 183 },
    { title: 'Ai Se Eu Te Pego', artist: 'Michel Teló', album: 'Na Balada', durationSeconds: 166 },
    { title: 'Fugidinha (Ao Vivo)', artist: 'Michel Teló', album: 'Ao Vivo', durationSeconds: 188 },
    { title: 'E Daí? (Ao Vivo)', artist: 'Guilherme & Santiago', album: 'Tudo Tem Um Porquê', durationSeconds: 195 },
    { title: 'Borboletas', artist: 'Victor & Leo', album: 'Borboletas', durationSeconds: 196 },
    { title: 'Sinais (Ao Vivo)', artist: 'Luan Santana', album: 'Ao Vivo', durationSeconds: 222 },
    { title: 'Amo Noite e Dia (Ao Vivo)', artist: 'Jorge & Mateus', album: 'Aí Já Era', durationSeconds: 194 },
    { title: 'Sem Esse Coração (Ao Vivo)', artist: 'João Neto & Frederico', album: 'Vale a Pena Sonhar', durationSeconds: 184 }
  ],
  '2000': [
    { title: 'Dormi na Praça (Ao Vivo)', artist: 'Bruno & Marrone', album: 'Acústico', durationSeconds: 164 },
    { title: 'Evidências', artist: 'Chitãozinho & Xororó', album: 'Cowboy do Asfalto', durationSeconds: 295 },
    { title: 'Amor Perfeito', artist: 'Babado Novo', album: 'Sem Vergonha', durationSeconds: 215 },
    { title: 'Festa no Apê', artist: 'Latino', album: 'A Festa Continua', durationSeconds: 245 },
    { title: 'Tô Nem Aí', artist: 'Luka', album: 'Porta Aberta', durationSeconds: 155 },
    { title: 'Rindo à Toa', artist: 'Falamansa', album: 'Deixa Entrar', durationSeconds: 210 },
    { title: 'Vou Deixar', artist: 'Skank', album: 'Cosmotron', durationSeconds: 275 },
    { title: 'Dias Atrás', artist: 'CPM 22', album: 'Chegou a Hora de Recomeçar', durationSeconds: 248 },
    { title: 'Anna Júlia', artist: 'Los Hermanos', album: 'Los Hermanos', durationSeconds: 212 },
    { title: 'Velha Infância', artist: 'Tribalistas', album: 'Tribalistas', durationSeconds: 250 }
  ],
  '1990': [
    { title: 'É o Amor', artist: 'Zezé Di Camargo & Luciano', album: 'Zezé Di Camargo & Luciano', durationSeconds: 202 },
    { title: 'Evidências', artist: 'Chitãozinho & Xororó', album: 'Cowboy do Asfalto', durationSeconds: 295 },
    { title: 'Pensa em Mim', artist: 'Leandro & Leonardo', album: 'Volume 4', durationSeconds: 195 },
    { title: 'Temporal de Amor', artist: 'Leandro & Leonardo', album: 'Volume 6', durationSeconds: 245 },
    { title: 'Cheia de Manias', artist: 'Raça Negra', album: 'Raça Negra Vol. 3', durationSeconds: 204 },
    { title: 'Cilada', artist: 'Molejo', album: 'Não Era Amor', durationSeconds: 220 },
    { title: 'O Canto da Cidade', artist: 'Daniela Mercury', album: 'O Canto da Cidade', durationSeconds: 202 },
    { title: 'Pelados em Santos', artist: 'Mamonas Assassinas', album: 'Mamonas Assassinas', durationSeconds: 203 },
    { title: 'Vira-Vira', artist: 'Mamonas Assassinas', album: 'Mamonas Assassinas', durationSeconds: 144 },
    { title: 'Garota Nacional', artist: 'Skank', album: 'O Samba Poconé', durationSeconds: 317 }
  ],
  '1980': [
    { title: 'Exagerado', artist: 'Cazuza', album: 'Exagerado', durationSeconds: 225 },
    { title: 'Tempo Perdido', artist: 'Legião Urbana', album: 'Dois', durationSeconds: 302 },
    { title: 'Eduardo e Mônica', artist: 'Legião Urbana', album: 'Dois', durationSeconds: 272 },
    { title: 'Faroeste Caboclo', artist: 'Legião Urbana', album: 'Que País É Este', durationSeconds: 543 },
    { title: 'Inútil', artist: 'Ultraje a Rigor', album: 'Nós Vamos Invadir Sua Praia', durationSeconds: 172 },
    { title: 'Primeiros Erros (Chove)', artist: 'Kiko Zambianchi', album: 'Choque', durationSeconds: 210 },
    { title: 'Olhar 43', artist: 'RPM', album: 'Rádio Pirata Ao Vivo', durationSeconds: 185 },
    { title: 'Rádio Pirata', artist: 'RPM', album: 'Revoluções por Minuto', durationSeconds: 210 },
    { title: 'Meu Erro', artist: 'Os Paralamas do Sucesso', album: 'O Passo do Lui', durationSeconds: 208 },
    { title: 'Menina Veneno', artist: 'Ritchie', album: 'Voo de Coração', durationSeconds: 280 }
  ],
  '1970': [
    { title: 'Como Nossos Pais', artist: 'Elis Regina', album: 'Falso Brilhante', durationSeconds: 279 },
    { title: 'Águas de Março', artist: 'Elis Regina & Tom Jobim', album: 'Elis & Tom', durationSeconds: 212 },
    { title: 'Construção', artist: 'Chico Buarque', album: 'Construção', durationSeconds: 258 },
    { title: 'Sampa', artist: 'Caetano Veloso', album: 'Muito', durationSeconds: 198 },
    { title: 'Gita', artist: 'Raul Seixas', album: 'Gita', durationSeconds: 290 },
    { title: 'Metamorfose Ambulante', artist: 'Raul Seixas', album: 'Krig-ha, Bandolo!', durationSeconds: 230 },
    { title: 'O Bêbado e a Equilibrista', artist: 'Elis Regina', album: 'Essa Mulher', durationSeconds: 227 },
    { title: 'Não Deixe o Samba Morrer', artist: 'Alcione', album: 'A Voz do Samba', durationSeconds: 274 },
    { title: 'Primavera', artist: 'Tim Maia', album: 'Tim Maia', durationSeconds: 133 },
    { title: 'Azul da Cor do Mar', artist: 'Tim Maia', album: 'Tim Maia', durationSeconds: 200 }
  ]
};

// Rota de Rankings e Paradas Musicais
app.get('/api/music/charts', async (req, res) => {
  try {
    const type = String(req.query.type || 'country'); // 'country' | 'genre'
    const code = String(req.query.code || (type === 'country' ? 'br' : 'sertanejo')).toLowerCase();
    const year = String(req.query.year || '').trim(); // e.g. '2024', '2023', '2020', '2015', '2010', '2000', '1990', '1980' ou vazio/'atual'

    const cacheKey = `${type}_${code}_${year || 'latest'}`;

    // 1. Verifica cache em memória
    const cached = chartsMemoryCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp < CHARTS_CACHE_TTL)) {
      return res.json(cached.data);
    }

    const countryConfig = OFFICIAL_COUNTRY_CHARTS[code] || OFFICIAL_COUNTRY_CHARTS['br'];
    const genreConfig = OFFICIAL_GENRE_CHARTS[code] || OFFICIAL_GENRE_CHARTS['flashback'] || OFFICIAL_GENRE_CHARTS['sertanejo'];

    let chartInfo = {
      title: type === 'genre' ? genreConfig.title : countryConfig.title,
      subtitle: type === 'genre' ? genreConfig.subtitle : countryConfig.subtitle,
      flagOrIcon: type === 'genre' ? genreConfig.icon : countryConfig.flag,
      type,
      code,
      year: year && year !== 'atual' ? year : 'Atual',
      playlistCover: '',
      updatedAt: new Date().toISOString()
    };
    let tracks: any[] = [];

    // CASO 1: REQUISIÇÃO DE GÊNERO MUSICAL
    if (type === 'genre') {
      chartInfo.flagOrIcon = genreConfig.icon;

      // Se possui filtro de ano específico para o gênero
      if (year && year !== 'atual') {
        chartInfo.title = `${genreConfig.title} (${year})`;
        chartInfo.subtitle = `Os maiores sucessos e clássicos de ${genreConfig.title.replace('Top ', '')} no período de ${year}`;

        let searchTerm = `${genreConfig.title} ${year}`;
        if (code === 'flashback') {
          if (year === '1970') searchTerm = '70s greatest hits disco rock flashback classics';
          else if (year === '1980') searchTerm = '80s greatest hits flashback pop rock';
          else if (year === '1990') searchTerm = '90s greatest hits flashback dance pop';
          else if (year === '2000') searchTerm = '2000s flashback greatest hits';
          else if (year === '2010') searchTerm = '2010s greatest hits';
          else searchTerm = `flashback greatest hits ${year}`;
        } else if (code === 'sertanejo') {
          searchTerm = `sertanejo sucessos ${year}`;
        } else if (code === 'rock') {
          searchTerm = `rock classics ${year}`;
        } else if (code === 'funk') {
          searchTerm = `funk brasil ${year}`;
        } else if (code === 'pagode') {
          searchTerm = `pagode samba ${year}`;
        } else if (code === 'forro') {
          searchTerm = `forro ${year}`;
        } else if (code === 'pop') {
          searchTerm = `pop hits ${year}`;
        } else if (code === 'eletronica') {
          searchTerm = `electronic dance music ${year}`;
        } else if (code === 'hiphop' || code === 'trap') {
          searchTerm = `rap hip hop ${year}`;
        } else if (code === 'mpb') {
          searchTerm = `mpb ${year}`;
        }

        const itunesResp = await fetch(
          `https://itunes.apple.com/search?term=${encodeURIComponent(searchTerm)}&entity=song&country=BR&limit=50`,
          { signal: AbortSignal.timeout(8000) }
        );
        const itunesData = await itunesResp.json();
        const results = itunesData.results || [];
        tracks = results.map((t: any, idx: number) => ({
          id: `genre_${code}_${year}_${t.trackId || idx + 1}`,
          rank: idx + 1,
          title: t.trackName,
          artist: t.artistName,
          album: t.collectionName || `${genreConfig.title} - ${year}`,
          durationSeconds: Math.round((t.trackTimeMillis || 180000) / 1000),
          artwork: (t.artworkUrl100 || '').replace('100x100bb', '600x600bb')
        }));
        if (tracks.length > 0) {
          chartInfo.playlistCover = tracks[0].artwork;
        }
      } else {
        // Gênero sem filtro de ano (Parada atual / Mais tocadas do gênero)
        chartInfo.title = genreConfig.title;
        chartInfo.subtitle = genreConfig.subtitle;

        if (genreConfig.playlistId) {
          const embedUrl = `https://open.spotify.com/embed/playlist/${genreConfig.playlistId}`;
          const embedResp = await fetch(embedUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
            signal: AbortSignal.timeout(10000)
          });
          const html = await embedResp.text();
          const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">(.*?)<\/script>/);

          if (m) {
            const d = JSON.parse(m[1]);
            const entity = d.props?.pageProps?.state?.data?.entity || {};
            const coverArt = entity.coverArt?.sources?.[0]?.url || '';
            chartInfo.playlistCover = coverArt;

            const rawList = entity.trackList || [];
            tracks = rawList.map((t: any, idx: number) => {
              const trackId = t.uri ? t.uri.replace('spotify:track:', '') : `track_${idx + 1}`;
              return {
                id: trackId,
                rank: idx + 1,
                title: t.title,
                artist: (t.subtitle || 'Artista').replace(/\u00a0/g, ' '),
                durationSeconds: Math.round((t.duration || 180000) / 1000),
                artwork: coverArt
              };
            });

            // Enriquece os primeiros 20
            const topSlice = tracks.slice(0, 20);
            await Promise.all(
              topSlice.map(async (item) => {
                try {
                  const oRes = await fetch(`https://open.spotify.com/oembed?url=https://open.spotify.com/track/${item.id}`, {
                    signal: AbortSignal.timeout(3000)
                  });
                  if (oRes.ok) {
                    const oData = await oRes.json();
                    if (oData.thumbnail_url) item.artwork = oData.thumbnail_url;
                  }
                } catch {}
              })
            );
          }
        } else if (genreConfig.itunesTerm) {
          const itunesResp = await fetch(
            `https://itunes.apple.com/search?term=${encodeURIComponent(genreConfig.itunesTerm)}&entity=song&country=BR&limit=50`,
            { signal: AbortSignal.timeout(10000) }
          );
          const itunesData = await itunesResp.json();
          const results = itunesData.results || [];
          tracks = results.map((t: any, idx: number) => ({
            id: `chart_genre_${t.trackId || idx + 1}`,
            rank: idx + 1,
            title: t.trackName,
            artist: t.artistName,
            album: t.collectionName,
            durationSeconds: Math.round((t.trackTimeMillis || 180000) / 1000),
            artwork: (t.artworkUrl100 || '').replace('100x100bb', '600x600bb')
          }));
          if (tracks.length > 0) {
            chartInfo.playlistCover = tracks[0].artwork;
          }
        }
      }
    } else {
      // CASO 2: REQUISIÇÃO DE PAÍS / REGIÃO
      if (year && year !== 'atual') {
        chartInfo.title = `Mais Ouvidas de ${year} - ${countryConfig.title}`;
        chartInfo.subtitle = `Os maiores sucessos e músicas mais tocadas de ${year} em ${countryConfig.title}`;

        // Se temos o ano curado para o Brasil
        if (code === 'br' && HISTORICAL_YEAR_HITS_BR[year]) {
          const hits = HISTORICAL_YEAR_HITS_BR[year];
          tracks = await Promise.all(
            hits.map(async (hit, idx) => {
              let artwork = '';
              try {
                const sr = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(`${hit.title} ${hit.artist}`)}&entity=song&country=BR&limit=1`, {
                  signal: AbortSignal.timeout(3000)
                });
                if (sr.ok) {
                  const sdata = await sr.json();
                  if (sdata.results && sdata.results.length > 0) {
                    artwork = (sdata.results[0].artworkUrl100 || '').replace('100x100bb', '600x600bb');
                  }
                }
              } catch {}

              return {
                id: `hist_${year}_${idx + 1}`,
                rank: idx + 1,
                title: hit.title,
                artist: hit.artist,
                album: hit.album || `Hits de ${year}`,
                durationSeconds: hit.durationSeconds,
                artwork: artwork || 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?auto=format&fit=crop&w=600&q=80'
              };
            })
          );
          chartInfo.playlistCover = tracks[0]?.artwork || '';
        } else {
          // Busca dinâmica de sucessos do ano para o país
          const itunesCountry = countryConfig.itunesCountry || 'BR';
          const searchTerm = itunesCountry === 'BR' || itunesCountry === 'PT'
            ? `as mais tocadas ${year}`
            : `top hits ${year}`;

          const itunesResp = await fetch(
            `https://itunes.apple.com/search?term=${encodeURIComponent(searchTerm)}&entity=song&country=${itunesCountry}&limit=50`,
            { signal: AbortSignal.timeout(8000) }
          );
          const itunesData = await itunesResp.json();
          const results = itunesData.results || [];

          tracks = results.map((t: any, idx: number) => ({
            id: `year_${year}_${t.trackId || idx + 1}`,
            rank: idx + 1,
            title: t.trackName,
            artist: t.artistName,
            album: t.collectionName || `Sucessos de ${year}`,
            durationSeconds: Math.round((t.trackTimeMillis || 180000) / 1000),
            artwork: (t.artworkUrl100 || '').replace('100x100bb', '600x600bb')
          }));
          if (tracks.length > 0) {
            chartInfo.playlistCover = tracks[0].artwork;
          }
        }
      } else {
        // Parada atual do país
        chartInfo.title = `Top 50 - ${countryConfig.title}`;
        chartInfo.subtitle = `As 50 músicas mais tocadas hoje em ${countryConfig.title}`;
        chartInfo.flagOrIcon = countryConfig.flag;

        const embedUrl = `https://open.spotify.com/embed/playlist/${countryConfig.playlistId}`;
        const embedResp = await fetch(embedUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
          signal: AbortSignal.timeout(10000)
        });
        const html = await embedResp.text();
        const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">(.*?)<\/script>/);

        if (m) {
          const d = JSON.parse(m[1]);
          const entity = d.props?.pageProps?.state?.data?.entity || {};
          const coverArt = entity.coverArt?.sources?.[0]?.url || '';
          chartInfo.playlistCover = coverArt;

          const rawList = entity.trackList || [];
          tracks = rawList.map((t: any, idx: number) => {
            const trackId = t.uri ? t.uri.replace('spotify:track:', '') : `track_${idx + 1}`;
            return {
              id: trackId,
              rank: idx + 1,
              title: t.title,
              artist: (t.subtitle || 'Artista').replace(/\u00a0/g, ' '),
              durationSeconds: Math.round((t.duration || 180000) / 1000),
              artwork: coverArt
            };
          });

          const topSlice = tracks.slice(0, 20);
          await Promise.all(
            topSlice.map(async (item) => {
              try {
                const oRes = await fetch(`https://open.spotify.com/oembed?url=https://open.spotify.com/track/${item.id}`, {
                  signal: AbortSignal.timeout(3000)
                });
                if (oRes.ok) {
                  const oData = await oRes.json();
                  if (oData.thumbnail_url) {
                    item.artwork = oData.thumbnail_url;
                  }
                }
              } catch {}
            })
          );
        }
      }
    }

    const payload = {
      chartInfo: {
        ...chartInfo,
        totalTracks: tracks.length
      },
      availableCountries: Object.entries(OFFICIAL_COUNTRY_CHARTS).map(([k, v]) => ({
        code: k,
        title: v.title,
        flag: v.flag
      })),
      availableYears: [
        { code: 'atual', label: 'Hoje (Em Alta)' },
        { code: '2024', label: '2024' },
        { code: '2023', label: '2023' },
        { code: '2022', label: '2022' },
        { code: '2021', label: '2021' },
        { code: '2020', label: '2020' },
        { code: '2019', label: '2019' },
        { code: '2018', label: '2018' },
        { code: '2015', label: '2015' },
        { code: '2010', label: '2010' },
        { code: '2000', label: 'Anos 2000' },
        { code: '1990', label: 'Anos 90' },
        { code: '1980', label: 'Anos 80' },
        { code: '1970', label: 'Anos 70' }
      ],
      availableGenres: Object.entries(OFFICIAL_GENRE_CHARTS).map(([k, v]) => ({
        code: k,
        title: v.title,
        icon: v.icon
      })),
      tracks
    };

    chartsMemoryCache.set(cacheKey, { timestamp: Date.now(), data: payload });
    res.json(payload);
  } catch (error: any) {
    console.error('Erro na rota /api/music/charts:', error);
    res.status(500).json({ error: 'Falha ao obter ranking de mais ouvidas', details: error.message });
  }
});

// =========================================================================
// SINCRONIZAÇÃO EM NUVEM E AUTENTICAÇÃO MULTI-DISPOSITIVO (YOUTUBE / GOOGLE)
// =========================================================================
interface UserCloudStore {
  user: {
    id: string;
    name: string;
    email: string;
    avatar?: string;
    provider: string;
    termsAccepted: boolean;
    termsAcceptedAt: string;
  };
  favorites: any[];
  playlists: any[];
  downloads: any[];
  queue: any[];
  updatedAt: string;
}

const userCloudDatabase = new Map<string, UserCloudStore>();

// 1. Login com Conta YouTube / Google & Aceite dos Termos de Uso
app.post('/api/auth/login-youtube', (req, res) => {
  try {
    const { name, email, avatar, provider = 'youtube', termsAccepted, termsAcceptedAt } = req.body || {};
    
    if (!termsAccepted) {
      return res.status(400).json({ error: 'É necessário aceitar os termos de uso e autorizações para sincronizar entre dispositivos.' });
    }

    const cleanEmail = String(email || 'usuario@audioflix.app').toLowerCase().trim();
    const userId = `user_${Buffer.from(cleanEmail).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 16) || 'guest'}`;

    const existing = userCloudDatabase.get(userId);
    const user = {
      id: userId,
      name: name || 'Usuário AudioFlix',
      email: cleanEmail,
      avatar: avatar || `https://api.dicebear.com/7.x/bottts/svg?seed=${encodeURIComponent(name || cleanEmail)}`,
      provider,
      termsAccepted: true,
      termsAcceptedAt: termsAcceptedAt || new Date().toISOString()
    };

    if (!existing) {
      userCloudDatabase.set(userId, {
        user,
        favorites: [],
        playlists: [],
        downloads: [],
        queue: [],
        updatedAt: new Date().toISOString()
      });
    } else {
      existing.user = user;
      existing.updatedAt = new Date().toISOString();
    }

    const currentStore = userCloudDatabase.get(userId)!;
    return res.json({
      success: true,
      user,
      cloudData: {
        favorites: currentStore.favorites,
        playlists: currentStore.playlists,
        downloads: currentStore.downloads,
        queue: currentStore.queue,
        updatedAt: currentStore.updatedAt
      }
    });
  } catch (error: any) {
    console.error('Erro no login:', error);
    res.status(500).json({ error: 'Erro ao processar login com conta do YouTube' });
  }
});

// 2. Obter Dados em Nuvem do Usuário (Favoritos, Playlists, Downloads, Fila)
app.get('/api/user/sync', (req, res) => {
  try {
    const userId = String(req.query.userId || '').trim();
    if (!userId) {
      return res.status(400).json({ error: 'ID de usuário não fornecido' });
    }

    const store = userCloudDatabase.get(userId);
    if (!store) {
      return res.json({
        found: false,
        favorites: [],
        playlists: [],
        downloads: [],
        queue: []
      });
    }

    return res.json({
      found: true,
      user: store.user,
      favorites: store.favorites,
      playlists: store.playlists,
      downloads: store.downloads,
      queue: store.queue,
      updatedAt: store.updatedAt
    });
  } catch (error: any) {
    console.error('Erro na sincronização GET:', error);
    res.status(500).json({ error: 'Erro ao buscar dados em nuvem' });
  }
});

// 3. Salvar e Sincronizar Dados em Nuvem (Multi-Dispositivo)
app.post('/api/user/sync', (req, res) => {
  try {
    const { userId, favorites, playlists, downloads, queue } = req.body || {};
    if (!userId) {
      return res.status(400).json({ error: 'ID de usuário obrigatório para sincronização' });
    }

    let store = userCloudDatabase.get(userId);
    if (!store) {
      store = {
        user: {
          id: userId,
          name: 'Usuário Conectado',
          email: `${userId}@audioflix.app`,
          provider: 'youtube',
          termsAccepted: true,
          termsAcceptedAt: new Date().toISOString()
        },
        favorites: Array.isArray(favorites) ? favorites : [],
        playlists: Array.isArray(playlists) ? playlists : [],
        downloads: Array.isArray(downloads) ? downloads : [],
        queue: Array.isArray(queue) ? queue : [],
        updatedAt: new Date().toISOString()
      };
      userCloudDatabase.set(userId, store);
    } else {
      if (Array.isArray(favorites)) store.favorites = favorites;
      if (Array.isArray(playlists)) store.playlists = playlists;
      if (Array.isArray(downloads)) store.downloads = downloads;
      if (Array.isArray(queue)) store.queue = queue;
      store.updatedAt = new Date().toISOString();
    }

    return res.json({
      success: true,
      syncedAt: store.updatedAt,
      itemsCount: {
        favorites: store.favorites.length,
        playlists: store.playlists.length,
        downloads: store.downloads.length,
        queue: store.queue.length
      }
    });
  } catch (error: any) {
    console.error('Erro na sincronização POST:', error);
    res.status(500).json({ error: 'Erro ao salvar dados na nuvem' });
  }
});

// /teste-tv — página mínima temporária: isola se a TV antiga alcança o Render.
// Só texto, sem JS, sem imagem externa, sem CSS de arquivo. Se isto não abrir,
// o problema é rede/HTTPS/navegador da TV, não a página /tv.
app.get('/teste-tv', (_req, res) => {
  const html = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Teste TV</title></head>'
    + '<body style="background:#000;color:#fff;font-family:Arial;text-align:center;padding-top:15%">'
    + '<h1 style="font-size:64px">AudioFlix TV OK</h1>'
    + '<p style="font-size:28px">Se voce esta lendo isto, a TV alcancou o servidor.</p>'
    + '<p style="font-size:22px;color:#aaa">Hora do servidor: ' + new Date().toISOString() + '</p>'
    + '<p style="font-size:24px"><a style="color:#7dd3fc" href="/tv">Abrir AudioFlix TV leve</a></p>'
    + '</body></html>';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', Buffer.byteLength(html));
  return res.end(html);
});

// ===== /tv — versão mínima pra TV antiga (ex.: AOC LE32S5970s 2019, Linux) =====
// HTML renderizado no servidor, sem framework, sem imagens, sem JS obrigatório:
// buscar e tocar funcionam só com links/formulário GET. Um script ES5 curtinho
// no fim só adiciona diagnóstico e setas do controle (progressivo).
function tvEsc(s: any): string {
  return String(s || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function tvSend(req: express.Request, res: express.Response, title: string, body: string) {
  const html = '<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>' + tvEsc(title) + '</title><style>'
    + '*{cursor:none!important}body{margin:0;background:#0b0b10;color:#f2f2f5;font-family:Arial,Helvetica,sans-serif}'
    + '.w{max-width:1000px;margin:0 auto;padding:28px 36px}'
    + 'h1{font-size:40px;margin:0 0 6px}h1 span{color:#e50914}'
    + 'p{font-size:19px;color:#b9b9c4}'
    + 'input{font-size:24px;padding:13px 15px;width:66%;border:2px solid #444;border-radius:8px;background:#17171f;color:#fff}'
    + 'button{font-size:24px;padding:13px 24px;border:0;border-radius:8px;background:#e50914;color:#fff}'
    + 'a.item{display:block;background:#17171f;color:#fff;text-decoration:none;border:2px solid #2a2a35;border-radius:10px;padding:15px 18px;margin:0 0 10px;font-size:23px}'
    + 'a.item small{display:block;color:#a7a7b3;font-size:18px;margin-top:3px}'
    + 'a:focus,button:focus,input:focus{outline:5px solid #22c55e;outline-offset:3px;background:#1d2b1d!important}'
    + 'audio{width:100%;margin:14px 0}'
    + '.diag{color:#777;font-size:15px;word-break:break-all}'
    + 'a{color:#7dd3fc}img.capa{width:72px;height:72px;float:left;margin-right:16px;border-radius:8px}img.grande{width:220px;height:220px;border-radius:12px;float:left;margin:0 22px 14px 0}.ctl button{margin:0 8px 10px 0}'
    + '</style></head><body><div class="w">'
    + '<h1>Audio<span>Flix</span> TV</h1>'
    + body
    + '<p class="diag" id="diag">Servidor respondeu e montou esta página. '
    + 'Se o texto abaixo não aparecer, o JavaScript da TV não rodou — mesmo assim buscar e tocar funcionam pelos links.</p>'
    + '</div><script>'
    + 'var d=document.getElementById("diag"),m="";'
    + 'try{m=document.createElement("audio").canPlayType("audio/mpeg")||"nao"}catch(e){m="erro"}'
    + 'd.innerHTML="Diagnostico: pagina do servidor OK, JavaScript antigo rodou, MP3: "+m+"<br>Navegador: "+navigator.userAgent;'
    + 'document.onkeydown=function(e){e=e||window.event;var c=e.keyCode||e.which;'
    + 'var n=document.querySelectorAll("a.item,input,button"),i=-1,j;'
    + 'for(j=0;j<n.length;j++)if(n[j]===document.activeElement)i=j;'
    + 'if(c===27){var sg=document.getElementById("sug");if(sg)sg.innerHTML="";var qq=document.getElementById("q");if(qq)qq.focus();return false}'
    + 'if(c===40&&document.activeElement&&document.activeElement.id==="q"){var fa=document.querySelector("#sug a.item");if(fa){fa.focus();return false}}'
    + 'if((c===40||c===39)&&i<n.length-1){n[i+1].focus();return false}'
    + 'if((c===38||c===37)&&i>0){n[i-1].focus();return false}'
    + 'if(c===13&&document.activeElement&&document.activeElement.tagName==="A"){location.href=document.activeElement.href;return false}'
    + 'if(c===179||c===19){var a=document.getElementById("audio");if(a){if(a.paused)a.play();else a.pause()}return false}'
    + '};'
    + 'var au=document.getElementById("audio");if(au){var tries=0;var go=function(){try{au.load();var pr=au.play();if(pr&&pr.catch)pr.catch(function(){})}catch(e){}};au.addEventListener("canplay",function(){try{au.play()}catch(e){}});au.addEventListener("error",function(){if(tries++<2)setTimeout(go,1500)});setTimeout(go,300);setTimeout(function(){if(au.paused&&au.readyState<3)go()},4000)}'
    + 'var nx=document.getElementById("next");if(au&&nx)au.addEventListener("ended",function(){location.href=nx.href});'
    + 'if(au){var dur=parseInt(au.getAttribute("data-dur")||"0",10);var bar=document.getElementById("bar");var tm=document.getElementById("time");var fmt=function(x){x=Math.max(0,Math.floor(x));return Math.floor(x/60)+":"+("0"+(x%60)).slice(-2)};au.addEventListener("timeupdate",function(){var d=dur||au.duration;if(bar&&d&&isFinite(d))bar.style.width=Math.min(100,au.currentTime/d*100)+"%";if(tm)tm.innerHTML=fmt(au.currentTime)+(d&&isFinite(d)?" / "+fmt(d):"")})}'

    + 'var qin=document.getElementById("q"),sug=document.getElementById("sug"),st=null,lastQ="";'
    + 'function escT(x){return String(x||"").replace(/&/g,"&amp;").replace(/</g,"&lt;")}'
    + 'function doSug(){var v=qin.value.replace(/^\\s+|\\s+$/g,"");if(v.length<2||v===lastQ){if(v.length<2)sug.innerHTML="";return}lastQ=v;'
    + 'var x=new XMLHttpRequest();x.open("GET","/api/tv/suggest?q="+encodeURIComponent(v),true);'
    + 'x.onreadystatechange=function(){if(x.readyState!==4)return;if(qin.value.replace(/^\\s+|\\s+$/g,"")!==v)return;'
    + 'try{var arr=JSON.parse(x.responseText),h="",i;for(i=0;i<arr.length;i++)h+="<a class=\\"item\\" href=\\""+arr[i].href+"\\">"+escT(arr[i].label)+"<small>"+escT(arr[i].sub)+"</small></a>";sug.innerHTML=h}catch(e){sug.innerHTML=""}};x.send()}'
    + 'if(qin&&sug){qin.onkeyup=function(e){e=e||window.event;var c=e.keyCode||e.which;if(c===40||c===38||c===13||c===27)return;clearTimeout(st);st=setTimeout(doSug,450)}}'
    + 'var f=document.getElementById("audio")||document.querySelector("a.item")||document.getElementById("q");if(f)f.focus();'
    + '</script></body></html>';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const accept = String(req.headers['accept-encoding'] || '');
  if (accept.indexOf('gzip') >= 0) {
    const gz = gzipSync(html);
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', gz.length);
    return res.end(gz);
  }
  res.setHeader('Content-Length', Buffer.byteLength(html));
  return res.end(html);
}

function tvForm(q: string): string {
  return '<p>Versão leve pra TV antiga: buscar e tocar. Setas escolhem, OK toca.</p>'
    + '<form method="get" action="/tv">'
    + '<input id="q" name="q" type="text" autocomplete="off" value="' + tvEsc(q) + '" placeholder="Buscar música ou artista"> '
    + '<button type="submit">Buscar</button></form><div id="sug"></div>';
}


app.get('/api/tv/suggest', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 80);
  res.setHeader('Cache-Control', 'no-cache');
  if (q.length < 2) return res.json([]);
  try {
    const resp = await fetch(
      'https://itunes.apple.com/search?term=' + encodeURIComponent(q) + '&entity=song&country=BR&limit=15',
      { signal: AbortSignal.timeout(6000) }
    );
    const data: any = await resp.json();
    const seen = new Set<string>(); const out: any[] = [];
    for (const s of data.results || []) {
      if (!s.trackName) continue;
      const key = (String(s.trackName) + '|' + String(s.artistName || '')).toLowerCase();
      if (seen.has(key)) continue; seen.add(key);
      out.push({
        label: s.trackName,
        sub: s.artistName || '',
        href: '/tv/play?title=' + encodeURIComponent(s.trackName || '')
          + '&artist=' + encodeURIComponent(s.artistName || '')
          + '&q=' + encodeURIComponent(q)
          + (s.trackTimeMillis ? '&dur=' + Math.round(s.trackTimeMillis / 1000) : '')
          + (s.artworkUrl100 ? '&img=' + encodeURIComponent(s.artworkUrl100) : ''),
      });
      if (out.length >= 6) break;
    }
    return res.json(out);
  } catch { return res.json([]); }
});

app.get('/tv', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 120);
  if (!q) return tvSend(req, res, 'AudioFlix TV', tvForm(''));
  let items: any[] = [];
  let erro = '';
  try {
    const resp = await fetch(
      'https://itunes.apple.com/search?term=' + encodeURIComponent(q) + '&entity=song&country=BR&limit=25',
      { signal: AbortSignal.timeout(8000) }
    );
    const data: any = await resp.json();
    const seen = new Set<string>();
    for (const s of data.results || []) {
      const key = (String(s.trackName || '') + '|' + String(s.artistName || '')).toLowerCase();
      if (!s.trackName || seen.has(key)) continue;
      seen.add(key);
      items.push(s);
      if (items.length >= 12) break;
    }
  } catch (e: any) {
    erro = 'Busca demorou ou falhou no servidor. Tenta de novo.';
  }
  let body = tvForm(q);
  if (erro) body += '<p>' + tvEsc(erro) + '</p>';
  else if (!items.length) body += '<p>Nada encontrado para "' + tvEsc(q) + '".</p>';
  else {
    body += '<p>' + items.length + ' resultados. OK numa música pra tocar:</p>';
    for (const s of items) {
      const href = '/tv/play?title=' + encodeURIComponent(s.trackName || '')
        + '&artist=' + encodeURIComponent(s.artistName || '')
        + '&q=' + encodeURIComponent(q)
        + (s.trackTimeMillis ? '&dur=' + Math.round(s.trackTimeMillis / 1000) : '')
        + (s.artworkUrl100 ? '&img=' + encodeURIComponent(s.artworkUrl100) : '');
      body += '<a class="item" href="' + tvEsc(href) + '">'
        + (s.artworkUrl100 ? '<img class="capa" src="' + tvEsc(s.artworkUrl100) + '" alt="">' : '')
        + tvEsc(s.trackName)
        + '<small>' + tvEsc(s.artistName) + (s.collectionName ? ' — ' + tvEsc(s.collectionName) : '') + '</small></a>';
    }
  }
  return tvSend(req, res, 'AudioFlix TV — ' + q, body);
});


// /api/tv/stream.mp3 — stream progressivo pra TV antiga: transcodifica pra MP3
// 128k e entrega os primeiros bytes assim que chegam, sem baixar a faixa
// inteira nem esperar loudnorm (que exige a faixa completa). Cache MP3
// normalizado, quando já existe, é servido com Range.
app.get('/api/tv/stream.mp3', async (req, res) => {
  const title = String(req.query.title || '').trim();
  const artist = String(req.query.artist || '').trim();
  let videoId = String(req.query.youtubeId || '').trim();
  if (!title && !videoId) return res.status(400).end('title obrigatorio');
  const { cleanArtist, cleanSong } = extractCleanArtistAndSong(title, artist);
  // Cache MP3 já normalizado: Range instantâneo.
  try {
    for (const dir of [CACHE_DIR, LEGACY_CACHE_DIR].filter(d => fs.existsSync(d))) {
      const files = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.mp3'));
      const sC = cleanSong.toLowerCase().replace(/[^a-z0-9]/g, '_');
      const aC = cleanArtist.toLowerCase().replace(/[^a-z0-9]/g, '_');
      const hit = files.find(f => { const l = f.toLowerCase(); return sC && l.includes(sC) && (!aC || l.includes(aC)); });
      if (hit) {
        const fp = path.join(dir, hit); const size = fs.statSync(fp).size;
        if (size > 150000) {
          res.setHeader('Content-Type', 'audio/mpeg'); res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('Content-Disposition', 'inline; filename="audioflix-tv.mp3"');
          let start = 0; let end = size - 1;
          const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
          if (m && (m[1] || m[2])) {
            if (m[1]) start = parseInt(m[1], 10);
            if (m[2]) end = Math.min(parseInt(m[2], 10), size - 1);
            if (!m[1] && m[2]) { start = Math.max(0, size - parseInt(m[2], 10)); end = size - 1; }
            if (start > end || start >= size) { res.setHeader('Content-Range', `bytes */${size}`); return res.status(416).end(); }
            res.status(206); res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
          }
          res.setHeader('Content-Length', end - start + 1);
          return fs.createReadStream(fp, { start, end }).pipe(res);
        }
      }
    }
  } catch {}
  // Sem cache: yt-dlp pipe -> ffmpeg MP3 progressivo (YouTube, depois SoundCloud).
  // Headers só depois do 1º chunk MP3: se a fonte falhar, tenta a próxima.
  try {
    if (!videoId) {
      try { const r = await yts(`${cleanArtist} ${cleanSong}`.trim()); videoId = r.videos?.[0]?.videoId || ''; } catch {}
    }
    const candidates: { args: string[] }[] = [];
    if (videoId) candidates.push({ args: getYtDlpBaseArgs(['--no-playlist','--no-warnings','--ignore-errors','-f','ba/b/140/251/18','-o','-',`https://www.youtube.com/watch?v=${videoId}`]) });
    const q = `${cleanArtist} ${cleanSong}`.trim();
    if (q) candidates.push({ args: ['-4','--no-playlist','--no-warnings','--ignore-errors','--match-filter','duration > 75 & !is_live','--max-downloads','1','-f','bestaudio[format_id!*=preview]/bestaudio','-o','-',`scsearch8:${q}`] });
    for (const cand of candidates) {
      const ok = await new Promise<boolean>((resolve) => {
        const yt = spawn(ytDlpPath, cand.args, { cwd: '/tmp', env: { ...process.env, PYTHONWARNINGS: 'ignore' } });
        const ff = spawn('ffmpeg', ['-hide_banner','-loglevel','error','-i','pipe:0','-vn',
          '-af','dynaudnorm=f=250:g=15:m=8','-codec:a','libmp3lame','-b:a','128k','-ar','44100',
          '-flush_packets','1','-f','mp3','pipe:1'], { stdio: ['pipe','pipe','pipe'] });
        let started = false; let done = false;
        const finish = (v: boolean) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
        const killAll = () => { try { yt.kill('SIGKILL'); } catch {} try { ff.kill('SIGKILL'); } catch {} };
        const timer = setTimeout(() => { if (!started) { killAll(); finish(false); } }, 20000);
        yt.stderr.on('data', () => {}); ff.stderr.on('data', () => {});
        yt.stdout.pipe(ff.stdin);
        ff.stdin.on('error', () => {});
        ff.stdout.once('data', (chunk: Buffer) => {
          started = true; clearTimeout(timer);
          res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'none',
            'Content-Disposition': 'inline; filename="audioflix-tv.mp3"',
            'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
          res.write(chunk);
          ff.stdout.pipe(res);
          finish(true);
        });
        ff.once('error', () => { if (!started) finish(false); });
        ff.once('close', () => { if (!started) finish(false); else { try { res.end(); } catch {} } });
        yt.once('error', () => { try { ff.stdin.end(); } catch {} });
        req.once('close', killAll); res.once('close', killAll);
      });
      if (ok) return;
      if (res.headersSent || res.writableEnded) return;
    }
    return res.status(502).end('stream indisponivel');
  } catch (e: any) {
    if (!res.headersSent) return res.status(502).end('stream indisponivel');
    try { res.end(); } catch {}
  }
});

app.get('/tv/play', async (req, res) => {
  const title = String(req.query.title || '').trim().slice(0, 160);
  const artist = String(req.query.artist || '').trim().slice(0, 160);
  const q = String(req.query.q || '').trim().slice(0, 120);
  const mode = String(req.query.mode || 'stream');
  if (!title) return tvSend(req, res, 'AudioFlix TV', tvForm(q) + '<p>Escolhe uma música na busca.</p>');
  const params = '?title=' + encodeURIComponent(title) + '&artist=' + encodeURIComponent(artist);
  // MP3 inline normalizado: formato que TV antiga decodifica. Stream é mais
  // rápido pra começar, mas pode vir em webm que ela não toca — fica como opção.
  const src = mode === 'mp3'
    ? '/api/music/download-full-track' + params + '&inline=1'
    : '/api/tv/stream.mp3' + params;
  const outro = mode === 'mp3'
    ? '<a href="/tv/play' + tvEsc(params) + '&q=' + encodeURIComponent(q) + '">Tentar stream rápido</a>'
    : '<a href="/tv/play' + tvEsc(params) + '&mode=mp3&q=' + encodeURIComponent(q) + '">Não tocou? Tentar MP3 completo</a>';
  const dur = parseInt(String(req.query.dur || '0'), 10) || 0;
  let proximas: any[] = [];
  try {
    const resp = await fetch('https://itunes.apple.com/search?term=' + encodeURIComponent(artist || title) + '&entity=song&country=BR&limit=25', { signal: AbortSignal.timeout(6000) });
    const data: any = await resp.json(); const seen = new Set<string>();
    for (const t of data.results || []) {
      const k = String(t.trackName || '').toLowerCase();
      if (!t.trackName || k === title.toLowerCase() || seen.has(k)) continue;
      if (/ao vivo|cover|karaok|remix|ac[uú]stic|vers[aã]o|instrumental|playback/i.test(t.trackName)) continue;
      seen.add(k); proximas.push(t); if (proximas.length >= 8) break;
    }
  } catch {}
  const nextHref = proximas.length ? '/tv/play?title=' + encodeURIComponent(proximas[0].trackName || '')
    + '&artist=' + encodeURIComponent(proximas[0].artistName || '') + '&q=' + encodeURIComponent(q)
    + (proximas[0].trackTimeMillis ? '&dur=' + Math.round(proximas[0].trackTimeMillis / 1000) : '')
    + (proximas[0].artworkUrl100 ? '&img=' + encodeURIComponent(proximas[0].artworkUrl100) : '') : '';
  let fila = '';
  if (proximas.length) {
    fila = '<p>Próximas:</p>';
    proximas.forEach((t: any, i: number) => {
      const h = '/tv/play?title=' + encodeURIComponent(t.trackName || '') + '&artist=' + encodeURIComponent(t.artistName || '')
        + '&q=' + encodeURIComponent(q) + (t.trackTimeMillis ? '&dur=' + Math.round(t.trackTimeMillis / 1000) : '')
        + (t.artworkUrl100 ? '&img=' + encodeURIComponent(t.artworkUrl100) : '');
      fila += '<a class="item"' + (i === 0 ? ' id="next"' : '') + ' href="' + tvEsc(h) + '">'
        + (t.artworkUrl100 ? '<img class="capa" src="' + tvEsc(t.artworkUrl100) + '" alt="">' : '')
        + tvEsc(t.trackName)
        + '<small>' + tvEsc(t.artistName) + '</small></a>';
    });
  }
  const img = String(req.query.img || '').slice(0, 300);
  const capaGrande = /^https:\/\//.test(img) ? '<img class="grande" src="' + tvEsc(img.replace('100x100', '400x400')) + '" alt="">' : '';
  const body = capaGrande + '<p>Tocando:</p><p style="font-size:28px;color:#fff"><b>' + tvEsc(title) + '</b>'
    + (artist ? ' — ' + tvEsc(artist) : '') + '</p>'
    + '<audio id="audio" controls autoplay preload="auto" data-dur="' + dur + '" src="' + tvEsc(src) + '"></audio>'
    + '<div style="height:14px;background:#2a2a35;border-radius:7px"><div id="bar" style="height:14px;width:0;background:#22c55e;border-radius:7px"></div></div>'
    + '<p id="time">0:00' + (dur ? ' / ' + Math.floor(dur / 60) + ':' + String(dur % 60).padStart(2, '0') : '') + '</p>'
    + '<p class="ctl"><button type="button" onclick="history.back()">⏮ Anterior</button>'
    + '<button type="button" onclick="var a=document.getElementById(\'audio\');a.currentTime=Math.max(0,a.currentTime-10)">⏪ -10s</button>'
    + '<button type="button" onclick="var a=document.getElementById(\'audio\');if(a.paused)a.play();else a.pause()">⏯ Pausar/Tocar</button>'
    + '<button type="button" onclick="var a=document.getElementById(\'audio\');a.currentTime=a.currentTime+10">⏩ +10s</button>'
    + (nextHref ? '<button type="button" onclick="location.href=document.getElementById(\'next\').href">⏭ Próxima</button>' : '')
    + '</p>'
    + fila
    + '<p>Se não começar sozinho, aperta OK/play. Volume é no controle da TV. '
    + 'Stream rápido: começa a tocar sem baixar a música inteira.</p>'
    + '<p>' + outro + '</p>'
    + '<p><a href="/tv?q=' + encodeURIComponent(q || artist || title) + '">Voltar pra busca</a></p>'
    + tvForm(q);
  return tvSend(req, res, 'AudioFlix TV — ' + title, body);
});

// Health check e suporte automático a TWA / Digital Asset Links (APK Android em tela cheia)
app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

app.get('/.well-known/assetlinks.json', (_req, res) => {
  res.setHeader('Content-Type', 'application/json');
  try {
    if (process.env.ANDROID_ASSETLINKS_JSON) {
      const parsed = JSON.parse(process.env.ANDROID_ASSETLINKS_JSON);
      return res.json(parsed);
    }

    const pkg = process.env.ANDROID_PACKAGE_NAME?.trim();
    const fpsRaw = process.env.ANDROID_SHA256_FINGERPRINTS?.trim();
    if (pkg && fpsRaw) {
      const fingerprints = fpsRaw
        .split(',')
        .map((fp) => fp.trim())
        .filter(Boolean);
      if (fingerprints.length > 0) {
        return res.json([
          {
            relation: ['delegate_permission/common.handle_all_urls'],
            target: {
              namespace: 'android_app',
              package_name: pkg,
              sha256_cert_fingerprints: fingerprints
            }
          }
        ]);
      }
    }

    const candidatePaths = [
      path.resolve(process.cwd(), 'dist/.well-known/assetlinks.json'),
      path.resolve(process.cwd(), 'public/.well-known/assetlinks.json')
    ];
    for (const filePath of candidatePaths) {
      if (fs.existsSync(filePath)) {
        const raw = fs.readFileSync(filePath, 'utf-8');
        return res.type('application/json').send(raw);
      }
    }
  } catch (err) {
    console.warn('Aviso ao carregar assetlinks.json:', err);
  }
  return res.json([]);
});

// Inicia servidor com Vite Dev Middlewares ou dist em produção
async function start() {
  ensurePoTokenProvider().catch(() => {});
  const isBuiltBundle = process.argv[1]?.replace(/\\/g, '/').endsWith('dist/server.js');
  const distDir = path.resolve(process.cwd(), 'dist');
  const distIndex = path.resolve(distDir, 'index.html');
  const isProduction =
    process.env.NODE_ENV === 'production' || (Boolean(isBuiltBundle) && fs.existsSync(distIndex));

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false
      },
      appType: 'spa'
    });
    app.get('/@vite/client', async (_req, res, next) => {
      try {
        const result = await vite.transformRequest('/@vite/client');
        if (result?.code) {
          const patched = result.code
            .replace(
              'transport.connect(createHMRHandler(handleMessage));',
              '/* HMR disabled: skip WebSocket connection */'
            )
            .replace(
              'else throw new SendBeforeConnectError("send was called before connect");',
              'else return;'
            )
            .replace(
              'else throw new SendBeforeConnectError("invoke was called before connect");',
              'else return undefined;'
            );
          res.setHeader('Content-Type', 'application/javascript');
          return res.send(patched);
        }
      } catch {}
      next();
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir, { dotfiles: 'allow' }));
    app.get('*', (_req, res) => {
      res.sendFile(distIndex);
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`AudioFlix server running on http://0.0.0.0:${PORT}`);
  });
}

start().catch(err => {
  console.error('Falha ao iniciar servidor:', err);
  process.exit(1);
});
