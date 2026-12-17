// Serviço cliente da Google Drive API v3 (somente leitura) para listar pastas/áudios
// e baixar/reproduzir músicas diretamente no navegador usando token em memória.

import { clearDriveAccessToken } from './firebase.ts';

export interface DriveItem {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  modifiedTime?: string;
  isFolder: boolean;
}

export class DriveAuthExpiredError extends Error {
  constructor(message = 'Sessão do Google Drive expirada. Conecte novamente para acessar seus arquivos.') {
    super(message);
    this.name = 'DriveAuthExpiredError';
  }
}

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const AUDIO_EXT_REGEX = /\.(mp3|m4a|flac|wav|aac|ogg|opus|wma|webm|3gp)$/i;

const sessionDriveBlobUrls = new Map<string, string>();

function isAudioDriveFile(item: { mimeType?: string; name?: string }): boolean {
  const mime = (item.mimeType || '').toLowerCase();
  if (mime.startsWith('audio/')) return true;
  if (item.name && AUDIO_EXT_REGEX.test(item.name)) return true;
  return false;
}

function escapeDriveQuery(str: string): string {
  return str.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export async function listDriveAudioAndFolders(
  accessToken: string,
  options: { folderId?: string; searchQuery?: string; allAudioOnly?: boolean } = {}
): Promise<DriveItem[]> {
  const { folderId = 'root', searchQuery = '', allAudioOnly = false } = options;
  const trimmedSearch = searchQuery.trim();

  const clauses: string[] = ['trashed = false'];

  if (trimmedSearch) {
    const safeQ = escapeDriveQuery(trimmedSearch);
    clauses.push(`name contains '${safeQ}'`);
    clauses.push(
      `(mimeType = '${FOLDER_MIME}' or mimeType contains 'audio/' or name contains '.mp3' or name contains '.m4a' or name contains '.wav' or name contains '.flac' or name contains '.ogg' or name contains '.aac' or name contains '.opus')`
    );
  } else if (allAudioOnly) {
    clauses.push(
      `(mimeType contains 'audio/' or name contains '.mp3' or name contains '.m4a' or name contains '.wav' or name contains '.flac' or name contains '.ogg' or name contains '.aac' or name contains '.opus')`
    );
  } else {
    clauses.push(`'${escapeDriveQuery(folderId)}' in parents`);
    clauses.push(
      `(mimeType = '${FOLDER_MIME}' or mimeType contains 'audio/' or name contains '.mp3' or name contains '.m4a' or name contains '.wav' or name contains '.flac' or name contains '.ogg' or name contains '.aac' or name contains '.opus')`
    );
  }

  const params = new URLSearchParams({
    q: clauses.join(' and '),
    fields: 'files(id,name,mimeType,size,modifiedTime)',
    pageSize: '200',
    orderBy: 'folder,name_natural',
    spaces: 'drive'
  });

  const res = await fetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`
    }
  });

  if (res.status === 401 || res.status === 403) {
    clearDriveAccessToken();
    throw new DriveAuthExpiredError();
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Erro ao listar arquivos do Google Drive (${res.status}). ${errText.slice(0, 120)}`);
  }

  const data = await res.json();
  const rawFiles: any[] = Array.isArray(data?.files) ? data.files : [];

  return rawFiles
    .filter((f) => f.mimeType === FOLDER_MIME || isAudioDriveFile(f))
    .map((f) => ({
      id: String(f.id),
      name: String(f.name || 'Arquivo'),
      mimeType: String(f.mimeType || 'audio/mpeg'),
      size: Number(f.size || 0),
      modifiedTime: f.modifiedTime,
      isFolder: f.mimeType === FOLDER_MIME
    }));
}

export async function fetchDriveAudioBlob(
  accessToken: string,
  fileId: string,
  onProgress?: (percent: number) => void
): Promise<Blob> {
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`
      }
    }
  );

  if (res.status === 401 || res.status === 403) {
    clearDriveAccessToken();
    throw new DriveAuthExpiredError();
  }

  if (!res.ok) {
    throw new Error(`Não foi possível carregar o áudio do Google Drive (${res.status}).`);
  }

  const contentType = res.headers.get('content-type') || 'audio/mpeg';
  const totalBytes = Number(res.headers.get('content-length') || 0);

  if (!res.body || !onProgress) {
    const blob = await res.blob();
    onProgress?.(100);
    return blob;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    if (totalBytes > 0) {
      onProgress(Math.min(99, Math.round((received / totalBytes) * 100)));
    }
  }

  onProgress(100);
  return new Blob(chunks as BlobPart[], { type: contentType });
}

export async function getOrFetchDriveAudioUrl(
  accessToken: string,
  fileId: string
): Promise<string> {
  const existing = sessionDriveBlobUrls.get(fileId);
  if (existing) return existing;

  const blob = await fetchDriveAudioBlob(accessToken, fileId);
  const url = URL.createObjectURL(blob);
  sessionDriveBlobUrls.set(fileId, url);
  return url;
}

export function clearSessionDriveAudioUrls(): void {
  sessionDriveBlobUrls.forEach((url) => {
    try { URL.revokeObjectURL(url); } catch {}
  });
  sessionDriveBlobUrls.clear();
}
