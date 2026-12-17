import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  HardDrive,
  Cloud,
  Folder,
  Music,
  Play,
  Download,
  CheckCircle2,
  Loader2,
  Search,
  RefreshCw,
  ChevronRight,
  ListPlus,
  FolderPlus,
  Trash2,
  Upload,
  WifiOff,
  LogOut,
  AlertCircle,
  X,
  Check
} from 'lucide-react';
import {
  signInWithGoogleDrive,
  getDriveAccessToken,
  clearDriveAccessToken,
  auth
} from '../services/firebase.ts';
import {
  listDriveAudioAndFolders,
  fetchDriveAudioBlob,
  clearSessionDriveAudioUrls,
  DriveItem,
  DriveAuthExpiredError
} from '../services/googleDrive.ts';
import {
  saveOfflineAudioTrack,
  listOfflineAudioMeta,
  deleteOfflineAudioTrack,
  parseAudioFilename,
  formatBytes,
  OfflineAudioMeta
} from '../utils/offlineAudioDb.ts';
import { usePlaylistContext, PlaylistTrack } from '../context/PlaylistContext.tsx';
import { PlayerTrack } from './AudioFlixPlayer.tsx';

interface GoogleDriveMusicViewProps {
  onPlayTrack: (track: PlayerTrack, playlist?: PlayerTrack[]) => void;
  activeTrackId?: string | number;
  initialTab?: 'drive' | 'offline';
}

interface BreadcrumbFolder {
  id: string;
  name: string;
}

export default function GoogleDriveMusicView({
  onPlayTrack,
  activeTrackId,
  initialTab = 'drive'
}: GoogleDriveMusicViewProps) {
  const { openAddToPlaylistModal, createPlaylist, showToast } = usePlaylistContext();

  const [activeTab, setActiveTab] = useState<'drive' | 'offline'>(
    typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : initialTab
  );

  // Estado Google Drive (token exclusivamente em memória)
  const [accessToken, setAccessToken] = useState<string | null>(() => getDriveAccessToken());
  const [driveUserEmail, setDriveUserEmail] = useState<string | null>(
    () => auth.currentUser?.email || null
  );
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [breadcrumbs, setBreadcrumbs] = useState<BreadcrumbFolder[]>([
    { id: 'root', name: 'Meu Drive' }
  ]);
  const [allAudioOnly, setAllAudioOnly] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const [activeSearch, setActiveSearch] = useState('');
  const [driveItems, setDriveItems] = useState<DriveItem[]>([]);
  const [isLoadingDrive, setIsLoadingDrive] = useState(false);
  const [driveError, setDriveError] = useState<string | null>(null);

  // Progresso de salvamento offline por fileId do Drive
  const [savingProgress, setSavingProgress] = useState<Record<string, number>>({});
  const [isBulkSaving, setIsBulkSaving] = useState(false);

  // Estado Biblioteca Offline (IndexedDB)
  const [offlineTracks, setOfflineTracks] = useState<OfflineAudioMeta[]>([]);
  const [isLoadingOffline, setIsLoadingOffline] = useState(true);
  const [isImportingLocal, setIsImportingLocal] = useState(false);
  const [offlineFilter, setOfflineFilter] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const localImportRef = useRef<HTMLInputElement | null>(null);

  const currentFolder = breadcrumbs[breadcrumbs.length - 1] || { id: 'root', name: 'Meu Drive' };

  const refreshOfflineLibrary = useCallback(async () => {
    setIsLoadingOffline(true);
    try {
      const list = await listOfflineAudioMeta();
      setOfflineTracks(list);
    } finally {
      setIsLoadingOffline(false);
    }
  }, []);

  useEffect(() => {
    refreshOfflineLibrary();
  }, [refreshOfflineLibrary]);

  // Mapa rápido de arquivos do Drive já salvos offline
  const savedDriveIds = new Set(
    offlineTracks.filter((t) => t.driveFileId).map((t) => t.driveFileId as string)
  );

  const loadDriveContents = useCallback(
    async (token: string, folderId: string, query: string, allOnly: boolean) => {
      setIsLoadingDrive(true);
      setDriveError(null);
      try {
        const items = await listDriveAudioAndFolders(token, {
          folderId,
          searchQuery: query,
          allAudioOnly: allOnly
        });
        setDriveItems(items);
      } catch (err: any) {
        if (err instanceof DriveAuthExpiredError) {
          setAccessToken(null);
          setAuthError(err.message);
        } else {
          setDriveError(err?.message || 'Não foi possível carregar os arquivos do Google Drive.');
        }
      } finally {
        setIsLoadingDrive(false);
      }
    },
    []
  );

  useEffect(() => {
    if (activeTab === 'drive' && accessToken) {
      loadDriveContents(accessToken, currentFolder.id, activeSearch, allAudioOnly);
    }
  }, [activeTab, accessToken, currentFolder.id, activeSearch, allAudioOnly, loadDriveContents]);

  const handleConnectDrive = async () => {
    setIsLoggingIn(true);
    setAuthError(null);
    try {
      const { user, accessToken: token } = await signInWithGoogleDrive();
      setAccessToken(token);
      setDriveUserEmail(user.email || user.displayName || null);
      showToast('Google Drive conectado! Carregando suas músicas...');
    } catch (err: any) {
      const code = err?.code || '';
      if (code === 'auth/popup-closed-by-user') {
        setAuthError('Login cancelado. Clique novamente para conectar seu Google Drive.');
      } else {
        setAuthError(err?.message || 'Falha ao conectar com o Google Drive.');
      }
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleDisconnectDrive = () => {
    clearDriveAccessToken();
    clearSessionDriveAudioUrls();
    setAccessToken(null);
    setDriveItems([]);
    setBreadcrumbs([{ id: 'root', name: 'Meu Drive' }]);
    showToast('Sessão do Google Drive desconectada.');
  };

  const driveItemToPlayerTrack = useCallback(
    (item: DriveItem): PlayerTrack => {
      const parsed = parseAudioFilename(item.name);
      const isSaved = savedDriveIds.has(item.id);
      const offlineId = `gdrive_${item.id}`;
      return {
        id: offlineId,
        title: parsed.title,
        artist: parsed.artist === 'Biblioteca Offline' ? 'Google Drive' : parsed.artist,
        album: currentFolder.name !== 'Meu Drive' ? currentFolder.name : 'Google Drive',
        driveFileId: item.id,
        offlineId: isSaved ? offlineId : undefined,
        isOfflineSaved: isSaved,
        source: 'gdrive'
      };
    },
    [savedDriveIds, currentFolder.name]
  );

  const offlineMetaToPlayerTrack = useCallback((meta: OfflineAudioMeta): PlayerTrack => {
    return {
      id: meta.id,
      title: meta.title,
      artist: meta.artist,
      album: meta.album || (meta.source === 'gdrive' ? 'Google Drive (Offline)' : 'Biblioteca Offline'),
      durationSeconds: meta.durationSeconds,
      offlineId: meta.id,
      driveFileId: meta.driveFileId,
      isOfflineSaved: true,
      isDeviceAudio: true,
      source: meta.source
    };
  }, []);

  const handleSaveDriveFileOffline = async (item: DriveItem): Promise<boolean> => {
    if (!accessToken) {
      setAuthError('Conecte seu Google Drive para salvar esta faixa offline.');
      return false;
    }
    if (savingProgress[item.id] !== undefined) return false;

    setSavingProgress((prev) => ({ ...prev, [item.id]: 5 }));
    try {
      const blob = await fetchDriveAudioBlob(accessToken, item.id, (pct) => {
        setSavingProgress((prev) => ({ ...prev, [item.id]: Math.max(5, pct) }));
      });
      const parsed = parseAudioFilename(item.name);
      const offlineId = `gdrive_${item.id}`;
      await saveOfflineAudioTrack(
        {
          id: offlineId,
          title: parsed.title,
          artist: parsed.artist === 'Biblioteca Offline' ? 'Google Drive' : parsed.artist,
          album: currentFolder.name !== 'Meu Drive' ? currentFolder.name : 'Google Drive',
          mimeType: item.mimeType || blob.type || 'audio/mpeg',
          source: 'gdrive',
          driveFileId: item.id,
          fileName: item.name
        },
        blob
      );
      await refreshOfflineLibrary();
      showToast(`Salva offline: "${parsed.title}"`);
      return true;
    } catch (err: any) {
      if (err instanceof DriveAuthExpiredError) {
        setAccessToken(null);
        setAuthError(err.message);
      } else {
        showToast(err?.message || `Erro ao salvar "${item.name}" offline.`);
      }
      return false;
    } finally {
      setSavingProgress((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
    }
  };

  const handleCreatePlaylistFromDriveFolder = async (alsoSaveOffline: boolean) => {
    const audioFiles = driveItems.filter((i) => !i.isFolder);
    if (audioFiles.length === 0) {
      showToast('Nenhum arquivo de áudio nesta visualização.');
      return;
    }

    const folderLabel = activeSearch
      ? `Drive: ${activeSearch}`
      : allAudioOnly
        ? 'Músicas do Google Drive'
        : currentFolder.name;

    if (alsoSaveOffline) {
      setIsBulkSaving(true);
      let savedCount = 0;
      for (const file of audioFiles) {
        if (savedDriveIds.has(file.id)) {
          savedCount++;
          continue;
        }
        const ok = await handleSaveDriveFileOffline(file);
        if (ok) savedCount++;
      }
      setIsBulkSaving(false);
      const tracks: PlaylistTrack[] = audioFiles.map((item) => {
        const parsed = parseAudioFilename(item.name);
        const offlineId = `gdrive_${item.id}`;
        return {
          id: offlineId,
          title: parsed.title,
          artist: parsed.artist === 'Biblioteca Offline' ? 'Google Drive' : parsed.artist,
          album: folderLabel,
          driveFileId: item.id,
          offlineId,
          isOfflineSaved: true,
          source: 'gdrive'
        };
      });
      createPlaylist(folderLabel, `${savedCount} faixas do Google Drive salvas offline`, tracks);
    } else {
      const tracks: PlaylistTrack[] = audioFiles.map((item) => driveItemToPlayerTrack(item));
      createPlaylist(folderLabel, 'Playlist vinculada ao seu Google Drive', tracks);
    }
  };

  const handleImportLocalFilesOffline = async (files: File[]) => {
    if (!files || files.length === 0) return;
    setIsImportingLocal(true);
    let importedCount = 0;
    try {
      for (const file of files) {
        const parsed = parseAudioFilename(file.name);
        const id = `offline_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        await saveOfflineAudioTrack(
          {
            id,
            title: parsed.title,
            artist: parsed.artist,
            album: 'Importado do Dispositivo',
            mimeType: file.type || 'audio/mpeg',
            source: 'local',
            fileName: file.name
          },
          file
        );
        importedCount++;
      }
      await refreshOfflineLibrary();
      showToast(
        importedCount === 1
          ? '1 música salva para ouvir offline!'
          : `${importedCount} músicas salvas para ouvir offline!`
      );
    } catch (err: any) {
      showToast(err?.message || 'Erro ao salvar arquivos offline.');
    } finally {
      setIsImportingLocal(false);
    }
  };

  const handleDeleteOfflineTrack = async (meta: OfflineAudioMeta) => {
    await deleteOfflineAudioTrack(meta.id);
    setConfirmDeleteId(null);
    await refreshOfflineLibrary();
    showToast(`"${meta.title}" removida do armazenamento offline.`);
  };

  const driveFolders = driveItems.filter((i) => i.isFolder);
  const driveAudios = driveItems.filter((i) => !i.isFolder);
  const drivePlaylistTracks = driveAudios.map(driveItemToPlayerTrack);

  const totalOfflineBytes = offlineTracks.reduce((sum, t) => sum + (t.size || 0), 0);
  const filteredOfflineTracks = offlineTracks.filter((t) => {
    if (!offlineFilter.trim()) return true;
    const q = offlineFilter.toLowerCase();
    return t.title.toLowerCase().includes(q) || t.artist.toLowerCase().includes(q);
  });
  const offlinePlaylistTracks = filteredOfflineTracks.map(offlineMetaToPlayerTrack);

  return (
    <div className="max-w-6xl mx-auto space-y-6 animate-in fade-in duration-300 pb-28">
      {/* Cabeçalho */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-3xl p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm">
        <div>
          <div className="flex items-center gap-2 text-xs font-bold text-emerald-400 uppercase tracking-wider">
            <Cloud className="w-3.5 h-3.5" />
            <span>Nuvem & Modo Offline</span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-black text-white tracking-tight mt-1">
            Google Drive & Offline
          </h1>
          <p className="text-xs text-slate-400 mt-1">
            Toque músicas direto do seu Google Drive ou salve arquivos no aparelho para ouvir sem internet.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => localImportRef.current?.click()}
            disabled={isImportingLocal}
            className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs rounded-xl transition flex items-center gap-2 shadow-lg shadow-emerald-950/40 cursor-pointer disabled:opacity-60"
          >
            {isImportingLocal ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Upload className="w-4 h-4" />
            )}
            <span>Importar MP3 Offline</span>
          </button>
        </div>
      </div>

      <input
        ref={localImportRef}
        type="file"
        multiple
        accept="audio/*,.mp3,.m4a,.flac,.wav,.aac,.ogg,.opus,.wma,.webm,.3gp"
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            handleImportLocalFilesOffline(Array.from(e.target.files));
            setActiveTab('offline');
            e.target.value = '';
          }
        }}
      />

      {/* Abas */}
      <div className="flex flex-wrap items-center gap-2.5 border-b border-slate-800 pb-3">
        <button
          type="button"
          onClick={() => setActiveTab('drive')}
          className={`px-4 py-2 rounded-xl text-xs sm:text-sm font-bold transition flex items-center gap-2 cursor-pointer ${
            activeTab === 'drive'
              ? 'bg-sky-600 text-white shadow-md shadow-sky-950/40'
              : 'bg-slate-900 hover:bg-slate-800 text-slate-400 hover:text-slate-200 border border-slate-800'
          }`}
        >
          <Cloud className="w-4 h-4" />
          <span>Google Drive</span>
          {accessToken && (
            <span className="w-2 h-2 rounded-full bg-emerald-300" title="Conectado" />
          )}
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('offline')}
          className={`px-4 py-2 rounded-xl text-xs sm:text-sm font-bold transition flex items-center gap-2 cursor-pointer ${
            activeTab === 'offline'
              ? 'bg-emerald-600 text-white shadow-md shadow-emerald-950/40'
              : 'bg-slate-900 hover:bg-slate-800 text-slate-400 hover:text-slate-200 border border-slate-800'
          }`}
        >
          <HardDrive className="w-4 h-4" />
          <span>Biblioteca Offline</span>
          <span
            className={`px-2 py-0.5 rounded-full text-[11px] font-mono ${
              activeTab === 'offline' ? 'bg-emerald-700 text-white' : 'bg-slate-800 text-slate-300'
            }`}
          >
            {offlineTracks.length}
          </span>
        </button>
      </div>

      {/* ========================================================= */}
      {/* ABA 1: GOOGLE DRIVE                                       */}
      {/* ========================================================= */}
      {activeTab === 'drive' && (
        <div className="space-y-4">
          {!accessToken ? (
            <div className="bg-slate-900/90 border border-slate-800 rounded-3xl p-8 sm:p-12 text-center space-y-5 max-w-xl mx-auto">
              <div className="w-16 h-16 rounded-2xl bg-sky-500/10 border border-sky-500/30 flex items-center justify-center mx-auto text-sky-400">
                <Cloud className="w-8 h-8" />
              </div>

              <div className="space-y-2">
                <h2 className="text-xl font-black text-white">Conecte seu Google Drive</h2>
                <p className="text-xs sm:text-sm text-slate-400 leading-relaxed">
                  Acesse suas pastas de músicas (MP3, M4A, WAV, FLAC, OGG) em modo <strong>somente leitura</strong> para tocar online, montar playlists ou salvar no aparelho para ouvir sem internet.
                </p>
              </div>

              {authError && (
                <div className="p-3 rounded-xl bg-amber-950/60 border border-amber-500/40 text-amber-200 text-xs flex items-center gap-2 text-left">
                  <AlertCircle className="w-4 h-4 text-amber-400 shrink-0" />
                  <span>{authError}</span>
                </div>
              )}

              {/* Botão oficial estilo "Sign in with Google" */}
              <div className="flex justify-center pt-1">
                <button
                  type="button"
                  onClick={handleConnectDrive}
                  disabled={isLoggingIn}
                  className="inline-flex items-center gap-3 px-5 py-2.5 rounded-full bg-white hover:bg-slate-100 active:bg-slate-200 text-[#1f1f1f] font-medium text-sm shadow-lg border border-slate-300 transition cursor-pointer disabled:opacity-60"
                >
                  {isLoggingIn ? (
                    <Loader2 className="w-5 h-5 animate-spin text-slate-600" />
                  ) : (
                    <svg className="w-5 h-5 shrink-0" viewBox="0 0 48 48" aria-hidden="true">
                      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
                      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
                      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
                      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
                    </svg>
                  )}
                  <span>{isLoggingIn ? 'Conectando...' : 'Entrar com o Google'}</span>
                </button>
              </div>

              <p className="text-[11px] text-slate-500">
                O AudioFlix nunca altera ou exclui seus arquivos no Google Drive.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Barra superior de busca, modo e conta */}
              <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-4 space-y-3">
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      setActiveSearch(searchInput.trim());
                    }}
                    className="flex-1 flex items-center gap-2 bg-slate-950 border border-slate-800 focus-within:border-sky-500/60 rounded-xl px-3 py-2"
                  >
                    <Search className="w-4 h-4 text-slate-400 shrink-0" />
                    <input
                      type="text"
                      value={searchInput}
                      onChange={(e) => setSearchInput(e.target.value)}
                      placeholder="Buscar música ou pasta no Google Drive..."
                      className="w-full bg-transparent text-xs sm:text-sm text-white placeholder-slate-500 focus:outline-none"
                    />
                    {(searchInput || activeSearch) && (
                      <button
                        type="button"
                        onClick={() => {
                          setSearchInput('');
                          setActiveSearch('');
                        }}
                        className="p-0.5 text-slate-400 hover:text-white cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                    <button
                      type="submit"
                      className="px-3 py-1 bg-sky-600 hover:bg-sky-500 text-white text-xs font-bold rounded-lg transition cursor-pointer shrink-0"
                    >
                      Buscar
                    </button>
                  </form>

                  <div className="flex items-center gap-2 flex-wrap">
                    <button
                      type="button"
                      onClick={() => {
                        setAllAudioOnly((prev) => !prev);
                        setActiveSearch('');
                        setSearchInput('');
                      }}
                      className={`px-3 py-2 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                        allAudioOnly
                          ? 'bg-sky-600/20 text-sky-300 border-sky-500/50'
                          : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-700'
                      }`}
                    >
                      {allAudioOnly ? 'Ver por Pastas' : 'Todos os Áudios'}
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        loadDriveContents(accessToken, currentFolder.id, activeSearch, allAudioOnly)
                      }
                      className="p-2 rounded-xl bg-slate-950 hover:bg-slate-800 text-slate-300 border border-slate-800 transition cursor-pointer"
                      title="Atualizar lista"
                    >
                      <RefreshCw className={`w-4 h-4 ${isLoadingDrive ? 'animate-spin' : ''}`} />
                    </button>

                    <button
                      type="button"
                      onClick={handleDisconnectDrive}
                      className="px-3 py-2 rounded-xl bg-slate-950 hover:bg-rose-950/60 text-slate-400 hover:text-rose-300 border border-slate-800 hover:border-rose-800/50 text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer"
                      title={driveUserEmail ? `Desconectar (${driveUserEmail})` : 'Desconectar Drive'}
                    >
                      <LogOut className="w-3.5 h-3.5" />
                      <span className="hidden sm:inline">Sair</span>
                    </button>
                  </div>
                </div>

                {/* Breadcrumb + ações em lote */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-800/80">
                  <div className="flex items-center gap-1 text-xs text-slate-400 overflow-x-auto">
                    {activeSearch ? (
                      <span className="text-sky-300 font-semibold">
                        Resultados para &ldquo;{activeSearch}&rdquo;
                      </span>
                    ) : allAudioOnly ? (
                      <span className="text-sky-300 font-semibold">
                        Todos os arquivos de áudio no Drive
                      </span>
                    ) : (
                      breadcrumbs.map((crumb, idx) => (
                        <React.Fragment key={crumb.id}>
                          {idx > 0 && <ChevronRight className="w-3.5 h-3.5 text-slate-600 shrink-0" />}
                          <button
                            type="button"
                            onClick={() => setBreadcrumbs((prev) => prev.slice(0, idx + 1))}
                            className={`px-1.5 py-0.5 rounded hover:bg-slate-800 transition cursor-pointer truncate max-w-[160px] ${
                              idx === breadcrumbs.length - 1
                                ? 'text-white font-bold'
                                : 'text-slate-400 hover:text-slate-200'
                            }`}
                          >
                            {crumb.name}
                          </button>
                        </React.Fragment>
                      ))
                    )}
                  </div>

                  {driveAudios.length > 0 && (
                    <div className="flex items-center gap-2 flex-wrap">
                      <button
                        type="button"
                        onClick={() => onPlayTrack(drivePlaylistTracks[0], drivePlaylistTracks)}
                        className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1.5 transition cursor-pointer"
                      >
                        <Play className="w-3.5 h-3.5 fill-current" />
                        <span>Tocar ({driveAudios.length})</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleCreatePlaylistFromDriveFolder(false)}
                        className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer"
                      >
                        <FolderPlus className="w-3.5 h-3.5 text-sky-400" />
                        <span>Criar Playlist</span>
                      </button>

                      <button
                        type="button"
                        disabled={isBulkSaving}
                        onClick={() => handleCreatePlaylistFromDriveFolder(true)}
                        className="px-3 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/40 text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer disabled:opacity-60"
                      >
                        {isBulkSaving ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Download className="w-3.5 h-3.5" />
                        )}
                        <span>{isBulkSaving ? 'Salvando...' : 'Playlist Offline'}</span>
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {driveError && (
                <div className="p-3.5 rounded-2xl bg-rose-950/60 border border-rose-500/40 text-rose-200 text-xs flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
                  <span>{driveError}</span>
                </div>
              )}

              {/* Lista de pastas e arquivos */}
              <div className="bg-slate-900/80 border border-slate-800 rounded-2xl overflow-hidden">
                {isLoadingDrive ? (
                  <div className="py-16 flex flex-col items-center justify-center gap-3 text-slate-400 text-xs">
                    <Loader2 className="w-7 h-7 animate-spin text-sky-400" />
                    <span>Carregando arquivos do Google Drive...</span>
                  </div>
                ) : driveItems.length === 0 ? (
                  <div className="py-16 text-center space-y-2 px-4">
                    <Music className="w-10 h-10 text-slate-600 mx-auto" />
                    <p className="text-sm font-semibold text-slate-300">
                      Nenhuma pasta ou música encontrada aqui.
                    </p>
                    <p className="text-xs text-slate-500">
                      Clique em &ldquo;Todos os Áudios&rdquo; para listar todos os MP3s do seu Google Drive de uma vez.
                    </p>
                  </div>
                ) : (
                  <div className="divide-y divide-slate-800/70">
                    {/* Pastas */}
                    {driveFolders.map((folder) => (
                      <button
                        key={folder.id}
                        type="button"
                        onClick={() => {
                          setAllAudioOnly(false);
                          setActiveSearch('');
                          setSearchInput('');
                          setBreadcrumbs((prev) => [...prev, { id: folder.id, name: folder.name }]);
                        }}
                        className="w-full px-4 py-3 flex items-center justify-between gap-3 hover:bg-slate-800/60 transition text-left cursor-pointer group"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="w-10 h-10 rounded-xl bg-amber-500/10 border border-amber-500/25 flex items-center justify-center text-amber-400 shrink-0">
                            <Folder className="w-5 h-5" />
                          </div>
                          <span className="text-sm font-bold text-slate-100 group-hover:text-amber-300 truncate">
                            {folder.name}
                          </span>
                        </div>
                        <ChevronRight className="w-4 h-4 text-slate-500 group-hover:text-slate-200 shrink-0" />
                      </button>
                    ))}

                    {/* Arquivos de Áudio */}
                    {driveAudios.map((item) => {
                      const track = driveItemToPlayerTrack(item);
                      const isSaved = savedDriveIds.has(item.id);
                      const pct = savingProgress[item.id];
                      const isSaving = pct !== undefined;
                      const isActive = activeTrackId && String(activeTrackId) === String(track.id);

                      return (
                        <div
                          key={item.id}
                          className={`px-4 py-3 flex items-center justify-between gap-3 transition ${
                            isActive ? 'bg-emerald-500/10' : 'hover:bg-slate-800/50'
                          }`}
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <button
                              type="button"
                              onClick={() => onPlayTrack(track, drivePlaylistTracks)}
                              className="w-10 h-10 rounded-xl bg-sky-500/15 hover:bg-emerald-600 text-sky-300 hover:text-white border border-sky-500/30 hover:border-emerald-500 flex items-center justify-center shrink-0 transition cursor-pointer"
                              title="Tocar música"
                            >
                              <Play className="w-4 h-4 fill-current ml-0.5" />
                            </button>

                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span
                                  className={`text-xs sm:text-sm font-bold truncate ${
                                    isActive ? 'text-emerald-300' : 'text-white'
                                  }`}
                                >
                                  {track.title}
                                </span>
                                {isSaved && (
                                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 text-[9px] font-bold shrink-0">
                                    <CheckCircle2 className="w-2.5 h-2.5" />
                                    Offline
                                  </span>
                                )}
                              </div>
                              <span className="text-[11px] text-slate-400 truncate block">
                                {track.artist}
                                {item.size > 0 ? ` • ${formatBytes(item.size)}` : ''}
                              </span>
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => openAddToPlaylistModal(track as PlaylistTrack)}
                              className="p-2 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-slate-300 hover:text-emerald-300 border border-slate-700/80 transition cursor-pointer"
                              title="Adicionar a uma playlist"
                            >
                              <ListPlus className="w-4 h-4" />
                            </button>

                            {isSaved ? (
                              <span className="px-2.5 py-1.5 rounded-lg bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 text-[11px] font-semibold hidden sm:inline-flex items-center gap-1">
                                <Check className="w-3.5 h-3.5" />
                                Salva
                              </span>
                            ) : (
                              <button
                                type="button"
                                disabled={isSaving}
                                onClick={() => handleSaveDriveFileOffline(item)}
                                className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-emerald-600/20 text-slate-200 hover:text-emerald-300 border border-slate-700 hover:border-emerald-500/40 text-[11px] font-semibold flex items-center gap-1.5 transition cursor-pointer disabled:opacity-60"
                                title="Salvar no aparelho para ouvir sem internet"
                              >
                                {isSaving ? (
                                  <>
                                    <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-400" />
                                    <span className="font-mono">{pct}%</span>
                                  </>
                                ) : (
                                  <>
                                    <Download className="w-3.5 h-3.5 text-emerald-400" />
                                    <span className="hidden sm:inline">Salvar Offline</span>
                                  </>
                                )}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ========================================================= */}
      {/* ABA 2: BIBLIOTECA OFFLINE (INDEXEDDB)                     */}
      {/* ========================================================= */}
      {activeTab === 'offline' && (
        <div className="space-y-4">
          <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 flex items-center justify-center shrink-0">
                <WifiOff className="w-5 h-5" />
              </div>
              <div>
                <p className="text-sm font-bold text-white">
                  {offlineTracks.length}{' '}
                  {offlineTracks.length === 1 ? 'música salva' : 'músicas salvas'} no aparelho
                </p>
                <p className="text-xs text-slate-400">
                  Espaço usado: <strong className="text-slate-200 font-mono">{formatBytes(totalOfflineBytes)}</strong> • Funciona 100% sem internet
                </p>
              </div>
            </div>

            {offlineTracks.length > 0 && (
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={() => onPlayTrack(offlinePlaylistTracks[0], offlinePlaylistTracks)}
                  className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1.5 transition cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5 fill-current" />
                  <span>Tocar Todas</span>
                </button>

                <button
                  type="button"
                  onClick={() =>
                    createPlaylist(
                      'Músicas Offline',
                      'Salvas no aparelho para ouvir sem internet',
                      offlineTracks.map((m) => offlineMetaToPlayerTrack(m) as PlaylistTrack)
                    )
                  }
                  className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer"
                >
                  <FolderPlus className="w-3.5 h-3.5 text-emerald-400" />
                  <span>Criar Playlist</span>
                </button>
              </div>
            )}
          </div>

          {offlineTracks.length > 3 && (
            <div className="relative max-w-md">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={offlineFilter}
                onChange={(e) => setOfflineFilter(e.target.value)}
                placeholder="Filtrar músicas offline..."
                className="w-full pl-10 pr-4 py-2 bg-slate-900 border border-slate-800 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
              />
            </div>
          )}

          <div className="bg-slate-900/80 border border-slate-800 rounded-2xl overflow-hidden">
            {isLoadingOffline ? (
              <div className="py-16 flex flex-col items-center justify-center gap-3 text-slate-400 text-xs">
                <Loader2 className="w-7 h-7 animate-spin text-emerald-400" />
                <span>Carregando biblioteca offline...</span>
              </div>
            ) : filteredOfflineTracks.length === 0 ? (
              <div className="py-16 text-center space-y-4 px-4">
                <HardDrive className="w-10 h-10 text-slate-600 mx-auto" />
                <div className="space-y-1">
                  <p className="text-sm font-bold text-slate-200">
                    Sua biblioteca offline está vazia
                  </p>
                  <p className="text-xs text-slate-400 max-w-md mx-auto">
                    Importe arquivos MP3/M4A/WAV do seu celular ou PC, ou salve músicas do seu Google Drive para ouvir mesmo sem internet.
                  </p>
                </div>
                <div className="flex items-center justify-center gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={() => localImportRef.current?.click()}
                    className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold rounded-xl inline-flex items-center gap-2 transition cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>Importar do Aparelho</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('drive')}
                    className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold rounded-xl border border-slate-700 inline-flex items-center gap-2 transition cursor-pointer"
                  >
                    <Cloud className="w-3.5 h-3.5 text-sky-400" />
                    <span>Ir para Google Drive</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="divide-y divide-slate-800/70">
                {filteredOfflineTracks.map((meta) => {
                  const track = offlineMetaToPlayerTrack(meta);
                  const isActive = activeTrackId && String(activeTrackId) === String(meta.id);
                  return (
                    <div
                      key={meta.id}
                      className={`px-4 py-3 flex items-center justify-between gap-3 transition ${
                        isActive ? 'bg-emerald-500/10' : 'hover:bg-slate-800/50'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <button
                          type="button"
                          onClick={() => onPlayTrack(track, offlinePlaylistTracks)}
                          className="w-10 h-10 rounded-xl bg-emerald-500/15 hover:bg-emerald-600 text-emerald-300 hover:text-white border border-emerald-500/30 flex items-center justify-center shrink-0 transition cursor-pointer"
                          title="Tocar offline"
                        >
                          <Play className="w-4 h-4 fill-current ml-0.5" />
                        </button>

                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span
                              className={`text-xs sm:text-sm font-bold truncate ${
                                isActive ? 'text-emerald-300' : 'text-white'
                              }`}
                            >
                              {meta.title}
                            </span>
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 text-[9px] font-bold shrink-0">
                              {meta.source === 'gdrive' ? 'Drive Offline' : 'Offline'}
                            </span>
                          </div>
                          <span className="text-[11px] text-slate-400 truncate block">
                            {meta.artist} • {formatBytes(meta.size)}
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => openAddToPlaylistModal(track as PlaylistTrack)}
                          className="p-2 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-slate-300 hover:text-emerald-300 border border-slate-700/80 transition cursor-pointer"
                          title="Adicionar a uma playlist"
                        >
                          <ListPlus className="w-4 h-4" />
                        </button>

                        {confirmDeleteId === meta.id ? (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleDeleteOfflineTrack(meta)}
                              className="px-2 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-[10px] font-bold cursor-pointer"
                            >
                              Remover
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="p-1 text-slate-400 hover:text-white cursor-pointer"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(meta.id)}
                            className="p-2 rounded-lg text-slate-500 hover:text-rose-400 hover:bg-rose-500/10 transition cursor-pointer"
                            title="Remover cópia offline"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
