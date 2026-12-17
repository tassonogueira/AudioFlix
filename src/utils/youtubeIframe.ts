// Utilitário para carregar a YouTube IFrame Player API oficial, resolver videoIds
// via /api/youtube/search (com cache em memória) e copiar links com fallback para iframe.

export interface YTPlayerInstance {
  loadVideoById: (videoId: string, startSeconds?: number) => void;
  cueVideoById: (videoId: string, startSeconds?: number) => void;
  playVideo: () => void;
  pauseVideo: () => void;
  stopVideo: () => void;
  seekTo: (seconds: number, allowSeekAhead?: boolean) => void;
  setVolume: (volume: number) => void;
  getVolume: () => number;
  mute: () => void;
  unMute: () => void;
  isMuted: () => boolean;
  getCurrentTime: () => number;
  getDuration: () => number;
  getPlayerState: () => number;
  destroy: () => void;
}

export interface YTNamespace {
  Player: new (
    element: HTMLElement | string,
    options: {
      width?: string | number;
      height?: string | number;
      videoId?: string;
      playerVars?: Record<string, string | number>;
      events?: {
        onReady?: (event: { target: YTPlayerInstance }) => void;
        onStateChange?: (event: { data: number; target: YTPlayerInstance }) => void;
        onError?: (event: { data: number; target: YTPlayerInstance }) => void;
      };
    }
  ) => YTPlayerInstance;
  PlayerState: {
    UNSTARTED: -1;
    ENDED: 0;
    PLAYING: 1;
    PAUSED: 2;
    BUFFERING: 3;
    CUED: 5;
  };
}

declare global {
  interface Window {
    YT?: YTNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

let apiLoadPromise: Promise<YTNamespace> | null = null;

export function loadYouTubeIframeAPI(): Promise<YTNamespace> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('YouTube IFrame API só está disponível no navegador.'));
  }

  if (window.YT && typeof window.YT.Player === 'function') {
    return Promise.resolve(window.YT);
  }

  if (apiLoadPromise) {
    return apiLoadPromise;
  }

  apiLoadPromise = new Promise<YTNamespace>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      if (window.YT && typeof window.YT.Player === 'function') {
        resolve(window.YT);
      } else {
        apiLoadPromise = null;
        reject(new Error('Tempo esgotado ao carregar o player oficial do YouTube.'));
      }
    }, 15000);

    const previousReady = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      window.clearTimeout(timeout);
      if (typeof previousReady === 'function') {
        try {
          previousReady();
        } catch {}
      }
      if (window.YT && typeof window.YT.Player === 'function') {
        resolve(window.YT);
      } else {
        apiLoadPromise = null;
        reject(new Error('API do YouTube inicializada sem construtor Player.'));
      }
    };

    const existingScript = document.querySelector<HTMLScriptElement>(
      'script[src="https://www.youtube.com/iframe_api"]'
    );
    if (!existingScript) {
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      script.onerror = () => {
        window.clearTimeout(timeout);
        apiLoadPromise = null;
        reject(new Error('Falha ao baixar o script do YouTube IFrame API.'));
      };
      document.head.appendChild(script);
    }
  });

  return apiLoadPromise;
}

const YT_ID_REGEX = /^[\w-]{11}$/;

export function isValidYouTubeId(id?: string | number | null): id is string {
  return typeof id === 'string' && YT_ID_REGEX.test(id.trim());
}

const videoIdCache = new Map<string, string>();
const inFlightLookups = new Map<string, Promise<string | null>>();

function getTrackCacheKey(title: string, artist: string): string {
  return `${artist.trim().toLowerCase()}|${title.trim().toLowerCase()}`;
}

export async function resolveYouTubeVideoId(track: {
  id?: string | number;
  title: string;
  artist: string;
  youtubeId?: string;
}): Promise<string | null> {
  if (isValidYouTubeId(track.youtubeId)) {
    return track.youtubeId.trim();
  }
  if (isValidYouTubeId(track.id)) {
    return track.id.trim();
  }

  const key = getTrackCacheKey(track.title || '', track.artist || '');
  const cached = videoIdCache.get(key);
  if (cached) return cached;

  const existing = inFlightLookups.get(key);
  if (existing) return existing;

  const query = `${track.artist ? `${track.artist} - ` : ''}${track.title}`.trim();
  if (!query) return null;

  const lookupPromise = fetch(`/api/youtube/search?q=${encodeURIComponent(query)}`)
    .then(async (res) => {
      if (!res.ok) return null;
      const data = await res.json().catch(() => null);
      const firstId = data?.results?.[0]?.id;
      if (isValidYouTubeId(firstId)) {
        const cleanId = firstId.trim();
        videoIdCache.set(key, cleanId);
        return cleanId;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => {
      inFlightLookups.delete(key);
    });

  inFlightLookups.set(key, lookupPromise);
  return lookupPromise;
}

export function getYouTubeWatchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId.trim())}`;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback para ambientes de iframe com permissão restrita de clipboard
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}
