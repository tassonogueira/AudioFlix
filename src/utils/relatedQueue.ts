// Fila automática de relacionadas: escolhida primeiro, mesmo artista depois,
// nunca outras versões da mesma música (ao vivo, cover, karaokê, remix...).
const norm = (s: string) =>
  (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

export function coreTitle(title: string, artist = ''): string {
  let t = norm(title);
  const a = norm(artist).trim();
  if (a && t.startsWith(a)) t = t.slice(a.length);
  t = t.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');
  t = t.replace(/\b(feat|ft|part)\b.*$/, ' ');
  t = t.replace(
    /\b(ao vivo|live|remix|acoustic|acustico|cover|karaoke|instrumental|sped up|slowed|remaster(ed)?|official|video|audio|lyric|clipe)\b/g,
    ' '
  );
  t = t.replace(/[-–—|:].*$/, ' ');
  return t.replace(/[^a-z0-9]+/g, ' ').trim();
}

export function buildRelatedQueue<T extends { id: string | number; title: string; artist?: string }>(
  chosen: T,
  candidates: T[],
  limit = 20
): T[] {
  const seen = new Set([coreTitle(chosen.title, chosen.artist || '')]);
  const sameArtist: T[] = [];
  const others: T[] = [];
  for (const c of candidates) {
    if (String(c.id) === String(chosen.id)) continue;
    const core = coreTitle(c.title, c.artist || '');
    if (!core || seen.has(core)) continue;
    seen.add(core);
    (norm(c.artist || '') === norm(chosen.artist || '') ? sameArtist : others).push(c);
  }
  return [chosen, ...sameArtist, ...others].slice(0, limit + 1);
}
