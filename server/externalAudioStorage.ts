import {
  DEFAULT_AUDIO_LIST_URL,
  mapExternalListedTracksToSongs,
  resolveAudioUploadResponseUrl,
  resolvePlayableAudioUrl,
  type AudioUploadResponse,
  type ExternalTracksListResponse,
} from '../src/config/audioStorage.ts';
import type { Song } from '../src/types/song.ts';

export interface ServerExternalAudioConfig {
  listUrl: string;
  uploadUrl: string;
  uploadSecret: string;
  baseUrl: string;
}

const DEFAULT_AUDIO_UPLOAD_URL = 'https://usafastleilao.com/radio/musicas/upload.php';
const DEFAULT_AUDIO_BASE_URL = 'https://usafastleilao.com/radio/musicas';

export function getServerExternalAudioConfig(
  env: Record<string, string | undefined> = process.env
): ServerExternalAudioConfig {
  const listUrl = (
    env.AUDIO_LIST_URL ||
    env.VITE_AUDIO_LIST_URL ||
    DEFAULT_AUDIO_LIST_URL
  ).trim();

  const uploadUrl = (
    env.AUDIO_UPLOAD_URL ||
    env.VITE_AUDIO_UPLOAD_URL ||
    DEFAULT_AUDIO_UPLOAD_URL
  ).trim();

  const uploadSecret = (
    env.AUDIO_UPLOAD_SECRET ||
    env.VITE_AUDIO_UPLOAD_SECRET ||
    ''
  ).trim();

  const baseUrl = (
    env.AUDIO_BASE_URL ||
    env.VITE_AUDIO_BASE_URL ||
    DEFAULT_AUDIO_BASE_URL
  )
    .trim()
    .replace(/\/+$/, '');

  return { listUrl, uploadUrl, uploadSecret, baseUrl };
}

export function isExternalAudioUploadConfigured(
  env: Record<string, string | undefined> = process.env
): boolean {
  const cfg = getServerExternalAudioConfig(env);
  return Boolean(cfg.uploadUrl && cfg.uploadSecret);
}

export function getExternalAudioBaseUrl(
  env: Record<string, string | undefined> = process.env
): string {
  return getServerExternalAudioConfig(env).baseUrl;
}

export function normalizeExternalAudioUrl(
  audioUrl?: string | null,
  env: Record<string, string | undefined> = process.env
): string {
  return resolvePlayableAudioUrl(audioUrl, getExternalAudioBaseUrl(env));
}

export async function fetchExternalAudioTracks(options?: {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
}): Promise<Song[]> {
  const cfg = getServerExternalAudioConfig(options?.env);
  if (!cfg.listUrl) return [];

  const fetchFn = options?.fetchImpl ?? fetch;
  const response = await fetchFn(cfg.listUrl, {
    method: 'GET',
    cache: 'no-store',
    headers: {
      Accept: 'application/json',
    },
  });

  if (!response.ok) {
    throw new Error(`Erro HTTP ${response.status} ao listar faixas de ${cfg.listUrl}`);
  }

  const rawText = await response.text();
  let parsed: ExternalTracksListResponse | null = null;
  try {
    parsed = rawText ? (JSON.parse(rawText) as ExternalTracksListResponse) : null;
  } catch {
    throw new Error(`Resposta não-JSON ao listar faixas de ${cfg.listUrl}`);
  }

  return mapExternalListedTracksToSongs(parsed, cfg.baseUrl);
}

export function parseExternalUploadJson(
  rawText: string,
  statusCode: number,
  baseUrl: string
): string {
  let parsed: AudioUploadResponse | null = null;
  try {
    parsed = rawText ? (JSON.parse(rawText) as AudioUploadResponse) : null;
  } catch {
    throw new Error(
      `Resposta não-JSON do servidor externo de áudio (HTTP ${statusCode}): ${rawText.slice(0, 160)}`
    );
  }

  if (statusCode < 200 || statusCode >= 300) {
    throw new Error(
      parsed?.error ||
        parsed?.message ||
        `Erro HTTP ${statusCode} ao enviar áudio para o servidor externo.`
    );
  }

  return resolveAudioUploadResponseUrl(parsed, baseUrl);
}

export async function uploadAudioBufferToExternalServer(
  buffer: Buffer,
  filename: string,
  contentType = 'audio/mpeg',
  options?: {
    fetchImpl?: typeof fetch;
    env?: Record<string, string | undefined>;
  }
): Promise<string> {
  const cfg = getServerExternalAudioConfig(options?.env);
  if (!cfg.uploadUrl) {
    throw new Error('AUDIO_UPLOAD_URL / VITE_AUDIO_UPLOAD_URL não configurado.');
  }
  if (!cfg.uploadSecret) {
    throw new Error(
      'AUDIO_UPLOAD_SECRET / VITE_AUDIO_UPLOAD_SECRET não configurado no servidor.'
    );
  }

  const formData = new FormData();
  const blob = new Blob([new Uint8Array(buffer)], { type: contentType || 'audio/mpeg' });
  formData.append('audio', blob, filename || `track-${Date.now()}.mp3`);

  const fetchFn = options?.fetchImpl ?? fetch;
  const response = await fetchFn(cfg.uploadUrl, {
    method: 'POST',
    headers: {
      'X-Upload-Secret': cfg.uploadSecret,
    },
    body: formData,
  });

  const rawText = await response.text();
  return parseExternalUploadJson(rawText, response.status, cfg.baseUrl);
}
