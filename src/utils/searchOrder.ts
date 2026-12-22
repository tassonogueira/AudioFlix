// Ordem de busca inspirada no YouTube:
// artista -> artista oficial, mix, álbuns, faixas
// música  -> faixa oficial primeiro, depois versões
import { coreTitle } from './relatedQueue';

export type SearchIntent = 'artist' | 'song' | 'mixed';

const norm = (s = '') =>
  s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/&/g, ' e ').replace(/[^a-z0-9]+/g, ' ').trim();

const tokens = (s = '') => new Set(norm(s).split(' ').filter(Boolean));
const overlap = (a: string, b: string) => {
  const ta = tokens(a), tb = tokens(b);
  if (!ta.size || !tb.size) return 0;
  return [...ta].filter(t => tb.has(t)).length / Math.max(ta.size, tb.size);
};

export const isVersionTitle = (title = '') =>
  /\b(ao vivo|live|remix|acoustic|acustico|cover|karaoke|instrumental|sped up|slowed|remaster|versao|version)\b/i.test(norm(title));

function nameScore(query: string, name = '') {
  const q = norm(query), n = norm(name);
  if (!q || !n) return 0;
  if (q === n) return 100;
  if (n.startsWith(q) || q.startsWith(n)) return 82;
  if (n.includes(q) || q.includes(n)) return 72;
  return Math.round(overlap(q, n) * 65);
}

export function classifySearchIntent(
  query: string,
  artists: Array<{ name: string }> = [],
  songs: Array<{ title: string; artist?: string }> = [],
  albums: Array<{ artist?: string }> = []
): { intent: SearchIntent; artistName?: string; songQuery?: string } {
  const q = query.trim();
  // "Artista - Música" / "Música - Artista" é busca de faixa.
  const hasSeparator = /\s[-–—|]\s/.test(q);
  const bestArtist = [...artists].sort((a, b) => nameScore(q, b.name) - nameScore(q, a.name))[0];
  const artistScore = bestArtist ? nameScore(q, bestArtist.name) : 0;
  const songScore = Math.max(0, ...songs.map(s => nameScore(coreTitle(q), coreTitle(s.title, s.artist || ''))));
  const artistCatalog = bestArtist
    ? songs.filter(s => norm(s.artist) === norm(bestArtist.name)).length +
      albums.filter(a => norm(a.artist) === norm(bestArtist.name)).length
    : 0;

  // "Música Artista": sobra o título da faixa ao remover o nome do artista.
  const remainder = bestArtist ? norm(q).replace(norm(bestArtist.name), '').trim() : '';
  if (remainder && songs.some(song => nameScore(remainder, coreTitle(song.title, song.artist || '')) >= 72)) {
    return { intent: 'song', songQuery: remainder };
  }
  // Título exato de faixa vence artista homônimo obscuro; artista com
  // catálogo dominante nos resultados continua sendo busca de artista.
  if (songScore >= 95 && artistCatalog < 10) return { intent: 'song', songQuery: q };
  if (!hasSeparator && artistScore >= 72 && (artistScore >= songScore || artistCatalog >= 3)) {
    return { intent: 'artist', artistName: bestArtist.name };
  }
  if (songScore >= 72 && songScore > artistScore) return { intent: 'song', songQuery: q };
  if (hasSeparator && songScore >= 50) return { intent: 'song', songQuery: q };
  if (artistScore >= 82) return { intent: 'artist', artistName: bestArtist?.name };
  return { intent: 'mixed', artistName: bestArtist?.name };
}

export function orderArtists<T extends { name: string }>(query: string, artists: T[]): T[] {
  return [...artists].sort((a, b) => nameScore(query, b.name) - nameScore(query, a.name));
}

export function orderAlbums<T extends { title: string; artist?: string }>(artistName: string | undefined, albums: T[]): T[] {
  if (!artistName) return albums;
  return [...albums].sort((a, b) =>
    Number(norm(b.artist) === norm(artistName)) - Number(norm(a.artist) === norm(artistName)));
}

export function orderSongsForArtist<T extends { title: string; artist?: string }>(artistName: string | undefined, songs: T[]): T[] {
  if (!artistName) return songs;
  const seen = new Set<string>();
  return [...songs]
    .sort((a, b) => Number(norm(b.artist) === norm(artistName)) - Number(norm(a.artist) === norm(artistName)))
    .filter(s => {
      if (norm(s.artist) !== norm(artistName)) return true;
      const core = coreTitle(s.title, s.artist || '');
      if (seen.has(core)) return false;
      seen.add(core);
      return true;
    });
}

function officialSongScore(query: string, song: { title: string; artist?: string; album?: string }) {
  let score = nameScore(coreTitle(query), coreTitle(song.title, song.artist || ''));
  if (isVersionTitle(song.title)) score -= 45;
  if (song.album) score += 8;
  if (/\b(single|ep)\b/i.test(norm(song.album || ''))) score -= 2;
  return score;
}

export function orderSongsForSong<T extends { title: string; artist?: string; album?: string }>(query: string, songs: T[]): T[] {
  return [...songs].sort((a, b) => officialSongScore(query, b) - officialSongScore(query, a));
}

export function orderVideosForSong<T extends { title: string; author?: string; views?: number }>(query: string, videos: T[]): T[] {
  const score = (v: T) => {
    const qCore = coreTitle(query);
    let s = Math.max(nameScore(qCore, coreTitle(v.title, v.author || '')),
      norm(v.title).includes(norm(qCore)) ? 85 : 0);
    const all = norm(`${v.title} ${v.author || ''}`);
    if (/\b(oficial|official|vevo|topic)\b/.test(all)) s += 35;
    if (isVersionTitle(v.title)) s -= 40;
    if (/\b(cover|karaoke|instrumental)\b/.test(all)) s -= 25;
    s += Math.min(10, Math.log10(Math.max(1, v.views || 1)));
    return s;
  };
  return [...videos].sort((a, b) => score(b) - score(a));
}
