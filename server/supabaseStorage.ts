import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { StoredSong } from './blobStorage.ts';
import { normalizeExternalAudioUrl } from './externalAudioStorage.ts';

const DEFAULT_COVER =
  'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?w=800&auto=format&fit=crop&q=80';

interface RadioSongRow {
  id: string;
  title: string;
  artist: string;
  album: string;
  audio_url: string;
  style_prompt?: string | null;
  mood?: string | null;
  rhythm?: string | null;
  duration?: number | null;
  source_url?: string | null;
  suno_id?: string | null;
  likes?: number | null;
  plays?: number | null;
  sort_order?: number | null;
  playlist_name?: string | null;
  created_at?: string | null;
}

interface RadioCoverRow {
  id: string;
  song_id: string;
  cover_url: string;
  nano_banana_prompt?: string | null;
  is_primary?: boolean | null;
  created_at?: string | null;
}

interface RadioBandImageRow {
  id: string;
  song_id: string;
  band_name: string;
  concept?: string | null;
  bio?: string | null;
  band_photo_url?: string | null;
  members?: any;
  nano_banana_main_prompt?: string | null;
  created_at?: string | null;
}

interface RadioLyricsRow {
  id: string;
  song_id: string;
  lyrics: string;
  language?: string | null;
  has_timestamps?: boolean | null;
  created_at?: string | null;
}

export interface SupabaseTableCounts {
  songs: number;
  covers: number;
  bandImages: number;
  lyrics: number;
}

function classifyKeyRole(key?: string): string {
  const trimmed = key?.trim();
  if (!trimmed) return 'none';
  if (trimmed.startsWith('sb_secret_')) return 'sb_secret';
  if (trimmed.startsWith('sb_publishable_')) return 'sb_publishable';
  const parts = trimmed.split('.');
  if (parts.length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { role?: string };
      if (payload?.role) return `jwt:${payload.role}`;
    } catch {
      // ignore invalid jwt
    }
  }
  return 'unknown';
}

function isWriteRole(role: string): boolean {
  return role === 'sb_secret' || role === 'jwt:service_role';
}

function getSupabaseEnv() {
  const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL)?.trim();
  const candidates = [
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim(),
    process.env.SUPABASE_SECRET_KEY?.trim(),
  ].filter((k): k is string => Boolean(k));

  const preferredWriteKey = candidates.find((k) => isWriteRole(classifyKeyRole(k)));
  const writeKey = preferredWriteKey || candidates[0];

  const readKey = (
    process.env.SUPABASE_ANON_KEY ||
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    process.env.VITE_SUPABASE_PUBLISHABLE_KEY
  )?.trim();

  return {
    url,
    writeKey,
    readKey,
    key: writeKey || readKey,
  };
}

export function getSupabaseKeySources() {
  return {
    serviceRoleEnv: classifyKeyRole(process.env.SUPABASE_SERVICE_ROLE_KEY),
    secretEnv: classifyKeyRole(process.env.SUPABASE_SECRET_KEY),
    anonEnv: classifyKeyRole(process.env.SUPABASE_ANON_KEY),
    publishableEnv: classifyKeyRole(process.env.SUPABASE_PUBLISHABLE_KEY),
  };
}

export function getSupabaseKeyRole(): string {
  const { writeKey, readKey } = getSupabaseEnv();
  return classifyKeyRole(writeKey || readKey);
}

export function isSupabaseConfigured(): boolean {
  const { url, key } = getSupabaseEnv();
  return Boolean(url && key && url.startsWith('https://'));
}

export function isSupabaseWriteConfigured(): boolean {
  const { url, writeKey } = getSupabaseEnv();
  if (!url || !writeKey || !url.startsWith('https://')) return false;
  const role = classifyKeyRole(writeKey);
  if (role === 'jwt:anon' || role === 'sb_publishable') return false;
  return true;
}

function getSupabaseClient(): SupabaseClient {
  const { url, key } = getSupabaseEnv();

  if (!url || !key) {
    throw new Error(
      'Supabase não configurado. Defina SUPABASE_URL e SUPABASE_SECRET_KEY (ou SUPABASE_SERVICE_ROLE_KEY / SUPABASE_PUBLISHABLE_KEY) nas variáveis de ambiente.'
    );
  }

  return createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}

function isMissingPlaysColumnError(message?: string): boolean {
  if (!message) return false;
  return /column.*plays.*does not exist|Could not find the ['"]plays['"] column/i.test(message);
}

function isMissingOptionalSongColumnError(message?: string): boolean {
  if (!message) return false;
  return /column.*(plays|sort_order|playlist_name).*does not exist|Could not find the ['"](plays|sort_order|playlist_name)['"] column/i.test(
    message
  );
}

function mapSupabaseRowsToSong(
  row: RadioSongRow,
  cover?: RadioCoverRow,
  band?: RadioBandImageRow,
  lyr?: RadioLyricsRow
): StoredSong {
  const bandInfo = band
    ? {
        bandName: band.band_name || row.artist,
        concept: band.concept || '',
        ...(band.bio ? { bio: band.bio } : {}),
        members: Array.isArray(band.members) ? band.members : [],
        ...(band.nano_banana_main_prompt
          ? { nanoBananaMainPrompt: band.nano_banana_main_prompt }
          : {}),
      }
    : undefined;

  const nanoBananaPrompt =
    cover?.nano_banana_prompt || band?.nano_banana_main_prompt || undefined;

  const resolvedPlays = typeof row.plays === 'number' ? row.plays : 0;

  return {
    id: row.id,
    title: row.title || 'Faixa Sem Título',
    artist: row.artist || "Beto's Radio",
    album: row.album || 'Acervo Supabase',
    audioUrl: normalizeExternalAudioUrl(row.audio_url),
    coverUrl: cover?.cover_url || DEFAULT_COVER,
    ...(row.source_url ? { sourceUrl: row.source_url } : {}),
    ...(row.suno_id !== undefined ? { sunoId: row.suno_id } : {}),
    stylePrompt: row.style_prompt || 'Indie Chamber Pop / Complex Harmonies',
    mood: row.mood || 'Contemplativo & Melancólico',
    rhythm: row.rhythm || 'Andante Moderato (100 BPM)',
    duration: typeof row.duration === 'number' ? row.duration : 180,
    lyrics: lyr?.lyrics || '[Letra não cadastrada na tabela radio_lyrics]',
    ...(nanoBananaPrompt ? { nanoBananaPrompt } : {}),
    ...(band?.band_photo_url ? { bandPhotoUrl: band.band_photo_url } : {}),
    ...(bandInfo ? { bandInfo } : {}),
    likes: typeof row.likes === 'number' ? row.likes : 0,
    plays: resolvedPlays,
    ...(typeof row.sort_order === 'number' ? { sortOrder: row.sort_order } : {}),
    ...(row.playlist_name ? { playlistName: row.playlist_name } : {}),
    createdAt: row.created_at || new Date().toISOString(),
  };
}

export async function getSupabaseTableCounts(): Promise<SupabaseTableCounts> {
  const supabase = getSupabaseClient();

  const [songsRes, coversRes, bandsRes, lyricsRes] = await Promise.all([
    supabase.from('radio_songs').select('*', { count: 'exact', head: true }),
    supabase.from('radio_covers').select('*', { count: 'exact', head: true }),
    supabase.from('radio_band_images').select('*', { count: 'exact', head: true }),
    supabase.from('radio_lyrics').select('*', { count: 'exact', head: true }),
  ]);

  const firstError = songsRes.error || coversRes.error || bandsRes.error || lyricsRes.error;
  if (firstError) {
    throw new Error(`Erro ao consultar tabelas no Supabase: ${firstError.message}`);
  }

  return {
    songs: songsRes.count ?? 0,
    covers: coversRes.count ?? 0,
    bandImages: bandsRes.count ?? 0,
    lyrics: lyricsRes.count ?? 0,
  };
}

export async function inspectSupabaseCatalog() {
  const { url, key } = getSupabaseEnv();
  if (!url || !key) {
    throw new Error('Supabase não configurado.');
  }

  const supabase = getSupabaseClient();

  let tables: Array<{ name: string; count: number | null; columns: string[]; error?: string }> = [];
  try {
    const restRes = await fetch(`${url}/rest/v1/`, {
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
      },
    });
    if (restRes.ok) {
      const spec = (await restRes.json()) as {
        paths?: Record<string, unknown>;
        definitions?: Record<string, { properties?: Record<string, unknown> }>;
      };
      const tableNames = Object.keys(spec.paths || {})
        .map((p) => p.replace(/^\//, ''))
        .filter((name) => name && !name.startsWith('rpc/'));

      tables = await Promise.all(
        tableNames.map(async (name) => {
          const { count, error } = await supabase
            .from(name)
            .select('*', { count: 'exact', head: true });
          const columns = Object.keys(spec.definitions?.[name]?.properties || {});
          return {
            name,
            count: count ?? null,
            columns,
            ...(error ? { error: error.message } : {}),
          };
        })
      );
    }
  } catch (err: any) {
    console.warn('Error inspecting Supabase OpenAPI spec:', err?.message);
  }

  const host = (() => {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  })();

  return { host, keyRole: getSupabaseKeyRole(), tables };
}

export async function findSongInSupabase(id: string): Promise<StoredSong | null> {
  const supabase = getSupabaseClient();

  const [songRes, coverRes, bandRes, lyrRes] = await Promise.all([
    supabase.from('radio_songs').select('*').eq('id', id).maybeSingle(),
    supabase.from('radio_covers').select('*').eq('song_id', id),
    supabase.from('radio_band_images').select('*').eq('song_id', id).maybeSingle(),
    supabase.from('radio_lyrics').select('*').eq('song_id', id).maybeSingle(),
  ]);

  if (songRes.error) {
    throw new Error(`Erro ao buscar música no Supabase: ${songRes.error.message}`);
  }
  if (!songRes.data) {
    return null;
  }

  const covers = (coverRes.data || []) as RadioCoverRow[];
  const primaryCover = covers.find((c) => c.is_primary) || covers[0];
  const rowData = songRes.data as RadioSongRow;

  return mapSupabaseRowsToSong(
    rowData,
    primaryCover,
    (bandRes.data as RadioBandImageRow | null) || undefined,
    (lyrRes.data as RadioLyricsRow | null) || undefined
  );
}

export async function importSongsFromSupabase(): Promise<{
  songs: StoredSong[];
  breakdown: SupabaseTableCounts;
}> {
  const supabase = getSupabaseClient();

  const [songsRes, coversRes, bandsRes, lyricsRes] = await Promise.all([
    supabase.from('radio_songs').select('*').order('created_at', { ascending: false }),
    supabase.from('radio_covers').select('*'),
    supabase.from('radio_band_images').select('*'),
    supabase.from('radio_lyrics').select('*'),
  ]);

  if (songsRes.error) {
    throw new Error(`Erro ao importar tabela radio_songs: ${songsRes.error.message}`);
  }
  if (coversRes.error) {
    throw new Error(`Erro ao importar tabela radio_covers: ${coversRes.error.message}`);
  }
  if (bandsRes.error) {
    throw new Error(`Erro ao importar tabela radio_band_images: ${bandsRes.error.message}`);
  }
  if (lyricsRes.error) {
    throw new Error(`Erro ao importar tabela radio_lyrics: ${lyricsRes.error.message}`);
  }

  const songRows = (songsRes.data || []) as RadioSongRow[];
  const coverRows = (coversRes.data || []) as RadioCoverRow[];
  const bandRows = (bandsRes.data || []) as RadioBandImageRow[];
  const lyricsRows = (lyricsRes.data || []) as RadioLyricsRow[];

  const coversBySongId = new Map<string, RadioCoverRow>();
  for (const cover of coverRows) {
    const existing = coversBySongId.get(cover.song_id);
    if (!existing || cover.is_primary) {
      coversBySongId.set(cover.song_id, cover);
    }
  }

  const bandsBySongId = new Map<string, RadioBandImageRow>();
  for (const band of bandRows) {
    bandsBySongId.set(band.song_id, band);
  }

  const lyricsBySongId = new Map<string, RadioLyricsRow>();
  for (const lyr of lyricsRows) {
    lyricsBySongId.set(lyr.song_id, lyr);
  }

  const importedSongs: StoredSong[] = songRows
    .filter((row) => Boolean(row.audio_url))
    .map((row) =>
      mapSupabaseRowsToSong(
        row,
        coversBySongId.get(row.id),
        bandsBySongId.get(row.id),
        lyricsBySongId.get(row.id)
      )
    );

  return {
    songs: importedSongs,
    breakdown: {
      songs: songRows.length,
      covers: coverRows.length,
      bandImages: bandRows.length,
      lyrics: lyricsRows.length,
    },
  };
}

export async function exportSongsToSupabase(songs: StoredSong[]): Promise<{ exportedCount: number }> {
  if (!isSupabaseWriteConfigured()) {
    throw new Error(
      'Para enviar faixas para o Supabase pelo servidor, defina SUPABASE_SECRET_KEY ou SUPABASE_SERVICE_ROLE_KEY nas variáveis de ambiente.'
    );
  }

  const supabase = getSupabaseClient();
  if (songs.length === 0) {
    return { exportedCount: 0 };
  }

  const songPayloads = songs.map((s) => ({
    id: s.id,
    title: s.title,
    artist: s.artist,
    album: s.album,
    audio_url: normalizeExternalAudioUrl(s.audioUrl),
    style_prompt: s.stylePrompt,
    mood: s.mood,
    rhythm: s.rhythm,
    duration: typeof s.duration === 'number' ? Math.round(s.duration) : 180,
    source_url: s.sourceUrl || null,
    suno_id: s.sunoId || null,
    likes: typeof s.likes === 'number' ? s.likes : 0,
    plays: typeof s.plays === 'number' ? s.plays : 0,
    ...(typeof s.sortOrder === 'number' ? { sort_order: Math.round(s.sortOrder) } : {}),
    ...(s.playlistName ? { playlist_name: s.playlistName } : {}),
    created_at: s.createdAt && !Number.isNaN(Date.parse(s.createdAt))
      ? new Date(s.createdAt).toISOString()
      : new Date().toISOString(),
  }));

  let { error: songsErr } = await supabase
    .from('radio_songs')
    .upsert(songPayloads, { onConflict: 'id' });
  if (songsErr && isMissingOptionalSongColumnError(songsErr.message)) {
    const corePayloads = songPayloads.map(
      ({ plays: _plays, sort_order: _sortOrder, playlist_name: _playlistName, ...rest }) => rest
    );
    const retry = await supabase
      .from('radio_songs')
      .upsert(corePayloads, { onConflict: 'id' });
    songsErr = retry.error;
  }
  if (songsErr) {
    throw new Error(`Erro ao enviar radio_songs: ${songsErr.message}`);
  }

  const coverPayloads = songs.map((s) => ({
    song_id: s.id,
    cover_url: s.coverUrl || DEFAULT_COVER,
    nano_banana_prompt: s.nanoBananaPrompt || null,
    is_primary: true,
  }));

  const { error: coversErr } = await supabase
    .from('radio_covers')
    .upsert(coverPayloads, { onConflict: 'song_id,is_primary' });
  if (coversErr) {
    throw new Error(`Erro ao enviar radio_covers: ${coversErr.message}`);
  }

  const bandPayloads = songs
    .filter((s) => s.bandPhotoUrl || s.bandInfo)
    .map((s) => ({
      song_id: s.id,
      band_name: s.bandInfo?.bandName || s.artist,
      concept: s.bandInfo?.concept || null,
      bio: s.bandInfo?.bio || null,
      band_photo_url: s.bandPhotoUrl || null,
      members: Array.isArray(s.bandInfo?.members) ? s.bandInfo.members : [],
      nano_banana_main_prompt: s.bandInfo?.nanoBananaMainPrompt || s.nanoBananaPrompt || null,
    }));

  if (bandPayloads.length > 0) {
    const { error: bandsErr } = await supabase
      .from('radio_band_images')
      .upsert(bandPayloads, { onConflict: 'song_id' });
    if (bandsErr) {
      throw new Error(`Erro ao enviar radio_band_images: ${bandsErr.message}`);
    }
  }

  const lyricsPayloads = songs
    .filter((s) => Boolean(s.lyrics && s.lyrics.trim()))
    .map((s) => ({
      song_id: s.id,
      lyrics: s.lyrics,
      language: 'pt-BR',
      has_timestamps: /\[\d{1,2}:\d{2}/.test(s.lyrics),
    }));

  if (lyricsPayloads.length > 0) {
    const { error: lyricsErr } = await supabase
      .from('radio_lyrics')
      .upsert(lyricsPayloads, { onConflict: 'song_id' });
    if (lyricsErr) {
      throw new Error(`Erro ao enviar radio_lyrics: ${lyricsErr.message}`);
    }
  }

  return { exportedCount: songs.length };
}

export async function upsertSongToSupabase(song: StoredSong): Promise<StoredSong> {
  await exportSongsToSupabase([song]);
  return song;
}

export async function updateSongLikesInSupabase(
  id: string,
  likes: number
): Promise<StoredSong | null> {
  if (!isSupabaseWriteConfigured()) {
    throw new Error(
      'Para atualizar curtidas no Supabase, defina SUPABASE_SERVICE_ROLE_KEY nas variáveis de ambiente.'
    );
  }

  const supabase = getSupabaseClient();
  const safeLikes = Math.max(0, Math.round(likes));
  const { error } = await supabase
    .from('radio_songs')
    .update({ likes: safeLikes })
    .eq('id', id);

  if (error) {
    throw new Error(`Erro ao atualizar curtidas no Supabase: ${error.message}`);
  }

  return findSongInSupabase(id);
}

export async function incrementSongPlaysInSupabase(
  id: string
): Promise<{ plays: number; song: StoredSong | null }> {
  if (!isSupabaseWriteConfigured()) {
    throw new Error(
      'Para atualizar reproduções no Supabase, defina SUPABASE_SECRET_KEY ou SUPABASE_SERVICE_ROLE_KEY.'
    );
  }

  const supabase = getSupabaseClient();
  const { data: rowData, error: fetchErr } = await supabase
    .from('radio_songs')
    .select('*')
    .eq('id', id)
    .maybeSingle();

  if (fetchErr) {
    throw new Error(`Erro ao consultar reproduções no Supabase: ${fetchErr.message}`);
  }
  if (!rowData) {
    return { plays: 0, song: null };
  }

  if (Object.prototype.hasOwnProperty.call(rowData, 'plays')) {
    const nextPlays = Math.max(0, Number(rowData.plays || 0)) + 1;
    const { error: updateErr } = await supabase
      .from('radio_songs')
      .update({ plays: nextPlays })
      .eq('id', id);

    if (!updateErr) {
      const updated = await findSongInSupabase(id);
      return { plays: nextPlays, song: updated };
    }
    if (!isMissingPlaysColumnError(updateErr.message)) {
      throw new Error(`Erro ao atualizar reproduções no Supabase: ${updateErr.message}`);
    }
  }

  // No Supabase Storage fallback: keep database metadata-only if SQL plays column has not been migrated yet
  const song = await findSongInSupabase(id);
  return {
    plays: song?.plays ?? 0,
    song,
  };
}

export async function deleteSongFromSupabase(id: string): Promise<boolean> {
  if (!isSupabaseWriteConfigured()) {
    throw new Error(
      'Para excluir músicas no Supabase, defina SUPABASE_SERVICE_ROLE_KEY nas variáveis de ambiente.'
    );
  }

  const supabase = getSupabaseClient();
  const { error } = await supabase.from('radio_songs').delete().eq('id', id);
  if (error) {
    throw new Error(`Erro ao excluir música no Supabase: ${error.message}`);
  }
  return true;
}
