import { upload } from '@vercel/blob/client';
import { Song } from '../types/song';
import { getAudioDurationFromFile } from './audioDuration';
import {
  getAudioStorageConfig,
  resolveAudioUploadResponseUrl,
  resolvePlayableAudioUrl,
  type AudioUploadResponse,
} from '../config/audioStorage';

export interface ExternalSongUploadInput {
  audioFile: File;
  coverFile?: File | null;
  bandPhotoFile?: File | null;
  title?: string;
  artist?: string;
  album?: string;
  stylePrompt?: string;
  mood?: string;
  rhythm?: string;
  lyrics?: string;
  nanoBananaPrompt?: string;
  playlistName?: string;
  sortOrder?: number;
  authHeaders: Record<string, string>;
  onProgress?: (info: { stage: string; percentage: number }) => void;
}

interface HealthStatus {
  externalAudioConfigured: boolean;
  externalAudioBaseUrl?: string;
  blobConfigured: boolean;
  supabaseConfigured: boolean;
  supabaseWriteConfigured: boolean;
  supabaseKeyRole?: string;
}

function sanitizeFilename(name: string): string {
  const lastDot = name.lastIndexOf('.');
  const base = lastDot > 0 ? name.slice(0, lastDot) : name;
  const ext = lastDot > 0 ? name.slice(lastDot).toLowerCase() : '';
  const cleanBase = base
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return `${cleanBase || 'audio'}${ext}`;
}

function inferImageContentType(file: File): string {
  if (file.type && file.type.startsWith('image/')) return file.type;
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  return 'image/jpeg';
}

async function fetchHealthStatus(): Promise<HealthStatus> {
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    if (!res.ok) {
      return {
        externalAudioConfigured: false,
        blobConfigured: false,
        supabaseConfigured: false,
        supabaseWriteConfigured: false,
      };
    }
    const data = await res.json();
    return {
      externalAudioConfigured: Boolean(data.externalAudioConfigured),
      externalAudioBaseUrl:
        typeof data.externalAudioBaseUrl === 'string' ? data.externalAudioBaseUrl : undefined,
      blobConfigured: Boolean(data.blobConfigured),
      supabaseConfigured: Boolean(data.supabaseConfigured),
      supabaseWriteConfigured: Boolean(data.supabaseWriteConfigured),
      supabaseKeyRole: data.supabaseKeyRole,
    };
  } catch {
    return {
      externalAudioConfigured: false,
      blobConfigured: false,
      supabaseConfigured: false,
      supabaseWriteConfigured: false,
    };
  }
}

async function uploadAudioViaXhrEndpoint(
  endpointUrl: string,
  file: File,
  headers: Record<string, string>,
  baseUrl: string,
  onUploadProgress?: (pct: number) => void
): Promise<{ url?: string; corsOrNetworkError?: boolean; error?: Error }> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', endpointUrl, true);

    for (const [key, value] of Object.entries(headers)) {
      if (value) {
        xhr.setRequestHeader(key, value);
      }
    }

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && evt.total > 0) {
        onUploadProgress?.(Math.round((evt.loaded / evt.total) * 100));
      }
    };

    xhr.onload = () => {
      const rawText = xhr.responseText || '';
      let parsed: AudioUploadResponse | null = null;
      try {
        parsed = rawText ? (JSON.parse(rawText) as AudioUploadResponse) : null;
      } catch {
        parsed = null;
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const finalUrl = resolveAudioUploadResponseUrl(parsed, baseUrl);
          resolve({ url: finalUrl });
        } catch (err: any) {
          resolve({ error: err instanceof Error ? err : new Error(String(err)) });
        }
        return;
      }

      const msg =
        parsed?.error ||
        parsed?.message ||
        `Erro HTTP ${xhr.status} ao enviar áudio para o servidor externo.`;
      resolve({ error: new Error(msg) });
    };

    xhr.onerror = () => {
      resolve({
        corsOrNetworkError: true,
        error: new Error('Falha de rede/CORS ao enviar áudio diretamente para o servidor externo.'),
      });
    };

    const formData = new FormData();
    formData.append('audio', file, sanitizeFilename(file.name));
    xhr.send(formData);
  });
}

/**
 * Sends an audio file via POST (multipart/form-data, field `audio`) with `X-Upload-Secret`
 * directly to `VITE_AUDIO_UPLOAD_URL`, returning the public `url` from `{ success: true, url }`.
 * Falls back automatically to the authenticated `/api/audio/external-upload` proxy if CORS blocks browser XHR
 * or if the client secret env var is intentionally omitted.
 */
export async function uploadAudioToExternalServer(
  file: File,
  authHeaders: Record<string, string>,
  onUploadProgress?: (pct: number) => void
): Promise<string> {
  const { uploadUrl, uploadSecret, baseUrl } = getAudioStorageConfig();

  if (uploadUrl && uploadSecret) {
    const directResult = await uploadAudioViaXhrEndpoint(
      uploadUrl,
      file,
      { 'X-Upload-Secret': uploadSecret },
      baseUrl,
      onUploadProgress
    );

    if (directResult.url) {
      return directResult.url;
    }

    if (!directResult.corsOrNetworkError) {
      throw directResult.error || new Error('Erro ao enviar áudio para o servidor externo.');
    }
  }

  // Fallback via authenticated server proxy when browser CORS blocks upload.php or client secret is not exposed
  const proxyResult = await uploadAudioViaXhrEndpoint(
    '/api/audio/external-upload',
    file,
    authHeaders,
    baseUrl,
    onUploadProgress
  );

  if (proxyResult.url) {
    return proxyResult.url;
  }

  throw (
    proxyResult.error ||
    new Error(
      'Não foi possível enviar o áudio para o servidor externo. Verifique VITE_AUDIO_UPLOAD_URL e VITE_AUDIO_UPLOAD_SECRET.'
    )
  );
}

async function compressImageToDataUrl(file: File, maxDimension = 900): Promise<string> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    throw new Error('Ambiente sem suporte para compressão de imagem.');
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Falha ao decodificar imagem.'));
      el.src = objectUrl;
    });

    const scale = Math.min(1, maxDimension / Math.max(img.width || 1, img.height || 1));
    const width = Math.max(1, Math.round(img.width * scale));
    const height = Math.max(1, Math.round(img.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas 2D indisponível para processamento da capa.');
    }
    ctx.drawImage(img, 0, 0, width, height);
    return canvas.toDataURL('image/jpeg', 0.85);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function uploadCoverAsset(
  file: File,
  authHeaders: Record<string, string>,
  onProgress?: (pct: number) => void
): Promise<string> {
  const health = await fetchHealthStatus();
  const contentType = inferImageContentType(file);

  if (health.blobConfigured) {
    const blob = await upload(`covers/${sanitizeFilename(file.name)}`, file, {
      access: 'public',
      handleUploadUrl: '/api/blob/upload',
      headers: authHeaders,
      contentType,
      multipart: file.size > 4 * 1024 * 1024,
      onUploadProgress: ({ percentage }) => onProgress?.(Math.round(percentage)),
    });
    return blob.url;
  }

  try {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('folder', 'covers');

    const res = await fetch('/api/upload-asset', {
      method: 'POST',
      headers: authHeaders,
      body: formData,
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.url) {
      onProgress?.(100);
      return String(data.url);
    }
  } catch {
    // fallback to compressed data URL below
  }

  const dataUrl = await compressImageToDataUrl(file);
  onProgress?.(100);
  return dataUrl;
}

export async function uploadMediaAsset(
  file: File,
  folder: 'tracks' | 'covers',
  authHeaders: Record<string, string>,
  onProgress?: (pct: number) => void
): Promise<{ url: string; duration?: number }> {
  if (folder === 'tracks') {
    const duration = await getAudioDurationFromFile(file);
    const url = await uploadAudioToExternalServer(file, authHeaders, onProgress);
    return { url, ...(duration ? { duration } : {}) };
  }

  const url = await uploadCoverAsset(file, authHeaders, onProgress);
  return { url };
}

export async function uploadSongToExternalServerAndSave(
  input: ExternalSongUploadInput
): Promise<{ song: Song; viaExternalServer: boolean; viaSupabase: boolean }> {
  const {
    audioFile,
    coverFile,
    bandPhotoFile,
    title,
    artist,
    album,
    stylePrompt,
    mood,
    rhythm,
    lyrics,
    nanoBananaPrompt,
    playlistName,
    sortOrder,
    authHeaders,
    onProgress,
  } = input;

  const measuredDuration = await getAudioDurationFromFile(audioFile);
  const finalTitle = title?.trim() || audioFile.name.replace(/\.[^/.]+$/, '');

  onProgress?.({ stage: 'Enviando áudio para o servidor externo...', percentage: 5 });

  const uploadedAudioUrl = await uploadAudioToExternalServer(audioFile, authHeaders, (pct) => {
    onProgress?.({
      stage: `Enviando áudio para o servidor externo (${pct}%)...`,
      percentage: Math.max(5, Math.min(82, Math.round(pct * 0.82))),
    });
  });

  const playableAudioUrl = resolvePlayableAudioUrl(uploadedAudioUrl);

  let coverUrl: string | undefined;
  if (coverFile) {
    onProgress?.({ stage: 'Processando capa da música...', percentage: 86 });
    coverUrl = await uploadCoverAsset(coverFile, authHeaders);
  }

  let bandPhotoUrl: string | undefined;
  if (bandPhotoFile) {
    onProgress?.({ stage: 'Processando foto da banda...', percentage: 92 });
    bandPhotoUrl = await uploadCoverAsset(bandPhotoFile, authHeaders);
  }

  onProgress?.({ stage: 'Salvando metadados e URL do áudio no Supabase Database...', percentage: 96 });
  const songPayload = {
    id: `ext-${Date.now()}`,
    title: finalTitle,
    artist: artist?.trim() || "Beto's Radio Artist",
    album: album?.trim() || 'Estúdio Original',
    audioUrl: playableAudioUrl,
    fileSize: audioFile.size,
    ...(coverUrl ? { coverUrl } : {}),
    ...(bandPhotoUrl ? { bandPhotoUrl } : {}),
    stylePrompt: stylePrompt?.trim() || 'Indie Chamber Pop / Complex Harmonies',
    mood: mood?.trim() || 'Contemplativo & Melancólico',
    rhythm: rhythm?.trim() || 'Andante Moderato (100 BPM)',
    ...(measuredDuration ? { duration: measuredDuration } : {}),
    lyrics: lyrics?.trim() || '[Áudio Carregado com Sucesso]',
    nanoBananaPrompt:
      nanoBananaPrompt?.trim() || `Band portrait in analog vintage format for ${finalTitle} --ar 16:9`,
    ...(playlistName?.trim() ? { playlistName: playlistName.trim() } : {}),
    ...(typeof sortOrder === 'number' ? { sortOrder } : {}),
    createdAt: new Date().toISOString(),
  };

  const res = await fetch('/api/songs', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    body: JSON.stringify(songPayload),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      data.error ||
        'Áudio enviado ao servidor externo, mas houve erro ao salvar os metadados no Supabase Database.'
    );
  }

  onProgress?.({ stage: 'Música salva com sucesso!', percentage: 100 });
  return {
    song: data.song,
    viaExternalServer: true,
    viaSupabase: Boolean(data.savedToSupabase),
  };
}
