import type { Song } from '../types/song';

export interface AudioStorageConfig {
  listUrl: string;
  uploadUrl: string;
  uploadSecret: string;
  baseUrl: string;
}

export interface AudioUploadResponse {
  success?: boolean;
  url?: string;
  error?: string;
  message?: string;
}

export interface ExternalListedTrack {
  filename?: string;
  title?: string;
  artist?: string;
  audio_url?: string;
  size_bytes?: number | string;
}

export interface ExternalTracksListResponse {
  success?: boolean;
  base_url?: string;
  total?: number;
  tracks?: ExternalListedTrack[];
}

export const DEFAULT_AUDIO_LIST_URL = 'https://usafastleilao.com/radio/listar.php';
export const DEFAULT_AUDIO_UPLOAD_URL = 'https://usafastleilao.com/radio/musicas/upload.php';
export const DEFAULT_AUDIO_BASE_URL = 'https://usafastleilao.com/radio/musicas/';
export const MIN_VALID_AUDIO_SIZE_BYTES = 1000;

function readEnvValue(
  key: string,
  override?: Record<string, string | undefined>
): string {
  if (override && typeof override[key] === 'string') {
    return override[key]!.trim();
  }
  const importMetaEnv =
    typeof import.meta !== 'undefined' ? ((import.meta as any).env as Record<string, unknown> | undefined) : undefined;
  const fromImportMeta = importMetaEnv && typeof importMetaEnv[key] === 'string'
    ? String(importMetaEnv[key]).trim()
    : '';
  if (fromImportMeta) return fromImportMeta;

  if (typeof process !== 'undefined' && process.env && typeof process.env[key] === 'string') {
    return process.env[key]!.trim();
  }
  return '';
}

export function getAudioStorageConfig(
  envOverride?: Record<string, string | undefined>
): AudioStorageConfig {
  const listUrl =
    readEnvValue('VITE_AUDIO_LIST_URL', envOverride) || DEFAULT_AUDIO_LIST_URL;
  const uploadUrl =
    readEnvValue('VITE_AUDIO_UPLOAD_URL', envOverride) || DEFAULT_AUDIO_UPLOAD_URL;
  const uploadSecret = readEnvValue('VITE_AUDIO_UPLOAD_SECRET', envOverride);
  const rawBaseUrl =
    readEnvValue('VITE_AUDIO_BASE_URL', envOverride) || DEFAULT_AUDIO_BASE_URL;

  return {
    listUrl,
    uploadUrl,
    uploadSecret,
    baseUrl: rawBaseUrl.replace(/\/+$/, ''),
  };
}

export function isSupabaseStorageUrl(url?: string | null): boolean {
  if (!url || typeof url !== 'string') return false;
  return /supabase\.co\/storage\/v1\/object\//i.test(url);
}

/**
 * Strips leading timestamp / date-hash prefixes (e.g. `1793240965 cerne de terra vermelha`
 * or `20261028_220059_fcf2c6_hiperespaco_carmesim`) and formats the display title legibly
 * without altering `audio_url`.
 */
export function cleanTrackTitle(rawTitle?: string, filename?: string): string {
  const source = (rawTitle && rawTitle.trim()) || (filename && filename.trim()) || '';
  if (!source) return 'Faixa Sem Título';

  let cleaned = source.replace(/\.[^/.]+$/, '');
  // Remove leading YYYYMMDD_HHMMSS_hex6_ prefix if present
  cleaned = cleaned.replace(/^\d{8}[\s_-]+\d{6}[\s_-]+[0-9a-f]{4,10}[\s_-]+/i, '');
  // Remove leading unix timestamp / numeric prefix (e.g. "1793240965 cerne de terra vermelha")
  cleaned = cleaned.replace(/^\d{6,14}[\s_-]+/, '');
  cleaned = cleaned.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();

  if (!cleaned) {
    cleaned = source.replace(/\.[^/.]+$/, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  }
  if (!cleaned) return 'Faixa Sem Título';

  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function buildTrackMatchKey(value?: string | null): string {
  if (!value) return '';
  let str = value.trim();
  try {
    str = decodeURIComponent(str);
  } catch {
    // ignore malformed URI sequences
  }
  const filename = str.split('?')[0].split('/').pop() || str;
  return cleanTrackTitle(filename)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\busesuno\.com\b/gi, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function makeStableExternalSongId(filenameOrUrl: string): string {
  const clean = filenameOrUrl
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return `ext-${clean || Date.now()}`;
}

/**
 * Resolves the final public URL returned by the external upload endpoint.
 * Handles both full URLs (`https://...`) and relative filenames/paths resolved against `VITE_AUDIO_BASE_URL`.
 */
export function resolveAudioUploadResponseUrl(
  payload: AudioUploadResponse | null | undefined,
  baseUrlOverride?: string
): string {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Resposta inválida do servidor externo de áudio.');
  }
  if (payload.success === false) {
    throw new Error(payload.error || payload.message || 'O servidor externo recusou o upload do áudio.');
  }

  const rawUrl = typeof payload.url === 'string' ? payload.url.trim() : '';
  if (!rawUrl) {
    throw new Error(
      payload.error || payload.message || 'O servidor externo não retornou a URL pública do áudio.'
    );
  }

  return resolvePlayableAudioUrl(rawUrl, baseUrlOverride);
}

/**
 * Mandatory audio URL normalizer:
 * - Converts any legacy `supabase.co` or `/storage/v1/object/public/betos-radio-media/tracks/` URL
 *   by extracting its filename (basename) and pointing to `https://usafastleilao.com/radio/musicas/${filename}`.
 * - Keeps URLs already pointing to `VITE_AUDIO_BASE_URL` (`https://usafastleilao.com/radio/musicas/`) untouched.
 */
export function resolveAudioUrl(
  rawUrl?: string | null,
  baseUrlOverride?: string
): string {
  const raw = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!raw) return '';

  const baseUrl = (
    baseUrlOverride ?? getAudioStorageConfig().baseUrl ?? DEFAULT_AUDIO_BASE_URL
  ).replace(/\/+$/, '');
  const externalPrefix = `${baseUrl}/`;

  if (
    raw.startsWith(externalPrefix) ||
    raw.startsWith('https://usafastleilao.com/radio/musicas/')
  ) {
    return raw;
  }

  if (
    /\/storage\/v1\/object\/public\/betos-radio-media\/tracks\//i.test(raw) ||
    /supabase\.co/i.test(raw)
  ) {
    const withoutQuery = raw.split(/[?#]/)[0];
    const filename = withoutQuery.split('/').filter(Boolean).pop() || '';
    if (!filename) return '';
    return `${baseUrl}/${filename}`;
  }

  if (/^https?:\/\//i.test(raw) || raw.startsWith('blob:') || raw.startsWith('data:')) {
    return raw;
  }

  // Keep explicit app-relative routes such as /uploads/tracks/... untouched
  if (raw.startsWith('/uploads/')) {
    return raw;
  }

  const cleanRel = raw.replace(/^\/+/, '');
  return baseUrl ? `${baseUrl}/${cleanRel}` : raw;
}

/**
 * Resolves a stored audio URL for direct playback in `<audio>` and Cast without Supabase Storage URL signing.
 */
export function resolvePlayableAudioUrl(
  audioUrl?: string | null,
  baseUrlOverride?: string
): string {
  return resolveAudioUrl(audioUrl, baseUrlOverride);
}

/**
 * Converts `data.tracks` from `listar.php` into playable `Song[]`,
 * filtering out invalid/empty files (`size_bytes < 1000`) and normalizing any URL via `resolveAudioUrl`.
 */
export function mapExternalListedTracksToSongs(
  payload: ExternalTracksListResponse | null | undefined,
  baseUrlOverride?: string
): Song[] {
  if (!payload || !Array.isArray(payload.tracks)) return [];
  const effectiveBaseUrl = (
    payload.base_url ||
    baseUrlOverride ||
    getAudioStorageConfig().baseUrl
  ).replace(/\/+$/, '');

  const songs: Song[] = [];
  for (const track of payload.tracks) {
    if (!track || typeof track !== 'object') continue;
    const sizeBytes = Number(track.size_bytes ?? 0);
    if (!Number.isFinite(sizeBytes) || sizeBytes < MIN_VALID_AUDIO_SIZE_BYTES) {
      continue;
    }

    const rawAudio =
      (typeof track.audio_url === 'string' && track.audio_url.trim()) ||
      (typeof track.filename === 'string' && track.filename.trim()
        ? `${effectiveBaseUrl}/${encodeURIComponent(track.filename.trim())}`
        : '');

    if (!rawAudio) {
      continue;
    }

    const playableUrl = resolveAudioUrl(rawAudio, effectiveBaseUrl);
    if (!playableUrl || isSupabaseStorageUrl(playableUrl)) {
      continue;
    }

    const displayTitle = cleanTrackTitle(track.title, track.filename);
    const artist = (typeof track.artist === 'string' && track.artist.trim()) || "Beto's Radio Artist";
    const idSeed = (track.filename && track.filename.trim()) || playableUrl;

    songs.push({
      id: makeStableExternalSongId(idSeed),
      title: displayTitle,
      artist,
      album: "Beto's Radio • Acervo Direto",
      audioUrl: playableUrl,
      coverUrl: '/logo.jpg',
      fileSize: sizeBytes,
      stylePrompt: 'Streaming Direto • Acervo Oficial',
      mood: 'Contemplativo & Hi-Fi',
      rhythm: 'Moderato (100 BPM)',
      duration: 0,
      lyrics: `[${displayTitle}]\n\nTransmissão direta do servidor oficial Beto's Radio.`,
      likes: 0,
      plays: 0,
    });
  }

  return songs;
}

/**
 * Merges live directory tracks (`listar.php`) with optional DB metadata (`/api/songs`)
 * while strictly discarding any blocked `supabase.co/storage` audio or cover URLs.
 */
export function mergeExternalTracksWithMetadata(
  externalSongs: Song[],
  metadataSongs: Song[] = []
): Song[] {
  const safeMeta = metadataSongs.map((m) => ({
    ...m,
    coverUrl: isSupabaseStorageUrl(m.coverUrl) || !m.coverUrl ? '/logo.jpg' : m.coverUrl,
    ...(m.bandPhotoUrl && isSupabaseStorageUrl(m.bandPhotoUrl) ? { bandPhotoUrl: undefined } : {}),
  }));

  const byAudioUrl = new Map<string, Song>();
  const byMatchKey = new Map<string, Song>();

  for (const meta of safeMeta) {
    const normalizedMetaUrl = resolveAudioUrl(meta.audioUrl);
    if (normalizedMetaUrl) {
      byAudioUrl.set(normalizedMetaUrl, meta);
    }
    const key = buildTrackMatchKey(meta.title || meta.audioUrl);
    if (key && !byMatchKey.has(key)) {
      byMatchKey.set(key, meta);
    }
  }

  const seenUrls = new Set<string>();
  const result: Song[] = [];

  for (const ext of externalSongs) {
    const normalizedExtUrl = resolveAudioUrl(ext.audioUrl);
    if (!normalizedExtUrl) continue;
    const matchKey = buildTrackMatchKey(ext.title || normalizedExtUrl);
    const meta = byAudioUrl.get(normalizedExtUrl) || (matchKey ? byMatchKey.get(matchKey) : undefined);
    seenUrls.add(normalizedExtUrl);

    if (meta) {
      result.push({
        ...meta,
        audioUrl: normalizedExtUrl,
        title: ext.title || cleanTrackTitle(meta.title),
        fileSize: ext.fileSize ?? meta.fileSize,
        coverUrl: meta.coverUrl && !isSupabaseStorageUrl(meta.coverUrl) ? meta.coverUrl : ext.coverUrl,
      });
    } else {
      result.push({ ...ext, audioUrl: normalizedExtUrl });
    }
  }

  // Keep extra songs normalized via resolveAudioUrl, discarding unverified legacy Supabase orphans when listar.php is active
  for (const meta of safeMeta) {
    const hadSupabaseOrigin = /supabase\.co/i.test(meta.audioUrl || '');
    if (externalSongs.length > 0 && hadSupabaseOrigin) {
      continue;
    }
    const resolvedUrl = resolveAudioUrl(meta.audioUrl);
    if (!resolvedUrl || isSupabaseStorageUrl(resolvedUrl) || seenUrls.has(resolvedUrl)) {
      continue;
    }
    seenUrls.add(resolvedUrl);
    result.push({
      ...meta,
      title: cleanTrackTitle(meta.title),
      audioUrl: resolvedUrl,
    });
  }

  return result;
}
