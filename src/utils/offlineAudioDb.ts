// Armazenamento persistente de arquivos de áudio offline via IndexedDB.
// Permite tocar músicas importadas do dispositivo ou salvas do Google Drive mesmo sem internet
// e após fechar/reabrir o aplicativo.

export interface OfflineAudioRecord {
  id: string;
  title: string;
  artist: string;
  album?: string;
  mimeType: string;
  size: number;
  durationSeconds?: number;
  source: 'local' | 'gdrive';
  driveFileId?: string;
  fileName?: string;
  savedAt: number;
  blob: Blob;
}

export type OfflineAudioMeta = Omit<OfflineAudioRecord, 'blob'>;

const DB_NAME = 'audioflix_offline_audio_v1';
const DB_VERSION = 1;
const STORE_NAME = 'tracks';

let dbPromise: Promise<IDBDatabase> | null = null;
const objectUrlCache = new Map<string, string>();

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('Armazenamento offline (IndexedDB) não suportado neste navegador.'));
      return;
    }

    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('savedAt', 'savedAt', { unique: false });
        store.createIndex('driveFileId', 'driveFileId', { unique: false });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      dbPromise = null;
      reject(request.error || new Error('Erro ao abrir banco offline.'));
    };
  });

  return dbPromise;
}

export function parseAudioFilename(rawName: string): { artist: string; title: string } {
  const withoutExt = rawName
    .replace(/\.[^/.]+$/, '')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Remove numeração inicial comum (ex: "01 - Artista - Música" ou "01. Música")
  const cleaned = withoutExt.replace(/^\d{1,3}[\s._-]+/, '').trim() || withoutExt;

  const dashIdx = cleaned.indexOf(' - ');
  if (dashIdx > 0 && dashIdx < cleaned.length - 3) {
    return {
      artist: cleaned.slice(0, dashIdx).trim(),
      title: cleaned.slice(dashIdx + 3).trim()
    };
  }

  return {
    artist: 'Biblioteca Offline',
    title: cleaned || 'Faixa sem título'
  };
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export async function saveOfflineAudioTrack(
  meta: Omit<OfflineAudioMeta, 'savedAt' | 'size' | 'mimeType'> & {
    savedAt?: number;
    mimeType?: string;
  },
  blob: Blob
): Promise<OfflineAudioMeta> {
  const db = await openDb();
  const record: OfflineAudioRecord = {
    id: meta.id,
    title: meta.title,
    artist: meta.artist,
    album: meta.album,
    mimeType: meta.mimeType || blob.type || 'audio/mpeg',
    size: blob.size,
    durationSeconds: meta.durationSeconds,
    source: meta.source,
    driveFileId: meta.driveFileId,
    fileName: meta.fileName,
    savedAt: meta.savedAt || Date.now(),
    blob
  };

  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Erro ao salvar áudio offline.'));
  });

  // Atualiza URL em memória se já existir
  const oldUrl = objectUrlCache.get(record.id);
  if (oldUrl) {
    try { URL.revokeObjectURL(oldUrl); } catch {}
    objectUrlCache.delete(record.id);
  }

  const { blob: _ignored, ...savedMeta } = record;
  return savedMeta;
}

export async function getOfflineAudioRecord(id: string): Promise<OfflineAudioRecord | null> {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(id);
      req.onsuccess = () => resolve((req.result as OfflineAudioRecord) || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function getOfflineAudioBlob(id: string): Promise<Blob | null> {
  const rec = await getOfflineAudioRecord(id);
  return rec?.blob || null;
}

export async function getOfflineAudioUrl(id: string): Promise<string | null> {
  const cached = objectUrlCache.get(id);
  if (cached) return cached;

  const blob = await getOfflineAudioBlob(id);
  if (!blob) return null;

  const url = URL.createObjectURL(blob);
  objectUrlCache.set(id, url);
  return url;
}

export async function hasOfflineAudio(id: string): Promise<boolean> {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).count(id);
      req.onsuccess = () => resolve((req.result || 0) > 0);
      req.onerror = () => resolve(false);
    });
  } catch {
    return false;
  }
}

export async function listOfflineAudioMeta(): Promise<OfflineAudioMeta[]> {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).openCursor();
      const items: OfflineAudioMeta[] = [];

      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          const val = cursor.value as OfflineAudioRecord;
          items.push({
            id: val.id,
            title: val.title,
            artist: val.artist,
            album: val.album,
            mimeType: val.mimeType,
            size: val.size,
            durationSeconds: val.durationSeconds,
            source: val.source,
            driveFileId: val.driveFileId,
            fileName: val.fileName,
            savedAt: val.savedAt
          });
          cursor.continue();
        } else {
          items.sort((a, b) => b.savedAt - a.savedAt);
          resolve(items);
        }
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

export async function deleteOfflineAudioTrack(id: string): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Erro ao remover áudio offline.'));
  });

  const cachedUrl = objectUrlCache.get(id);
  if (cachedUrl) {
    try { URL.revokeObjectURL(cachedUrl); } catch {}
    objectUrlCache.delete(id);
  }
}

export async function getOfflineStorageStats(): Promise<{ count: number; totalBytes: number }> {
  const list = await listOfflineAudioMeta();
  const totalBytes = list.reduce((sum, item) => sum + (item.size || 0), 0);
  return { count: list.length, totalBytes };
}
