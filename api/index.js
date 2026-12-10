// server/apiApp.ts
import express from "express";
import crypto2 from "node:crypto";
import path from "node:path";
import fs from "node:fs";
import multer from "multer";
import { GoogleGenAI, Type } from "@google/genai";
import { handleUpload } from "@vercel/blob/client";

// server/blobStorage.ts
import crypto from "node:crypto";
import { del, list, put } from "@vercel/blob";
var DEFAULT_COVERS = [
  "https://images.unsplash.com/photo-1518709268805-4e9042af9f23?w=800&auto=format&fit=crop&q=80",
  "https://images.unsplash.com/photo-1507676184212-d03ab07a01bf?w=800&auto=format&fit=crop&q=80",
  "https://images.unsplash.com/photo-1508700115892-45ecd05ae2ad?w=800&auto=format&fit=crop&q=80"
];
var AUDIO_EXT_REGEX = /\.(mp3|wav|ogg|m4a|aac|flac|webm|opus)$/i;
function isBlobConfigured() {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN && process.env.BLOB_READ_WRITE_TOKEN.trim().length > 0);
}
function isVercelBlobUrl(url) {
  if (!url || typeof url !== "string") return false;
  return url.includes(".blob.vercel-storage.com") || url.includes(".public.blob.vercel-storage.com");
}
function deterministicBlobId(pathname) {
  const hash = crypto.createHash("sha1").update(pathname).digest("hex").slice(0, 16);
  return `blob-${hash}`;
}
function parseTitleFromPathname(pathname) {
  const filename = pathname.split("/").pop() || pathname;
  const withoutExt = filename.replace(/\.[^/.]+$/, "");
  const withoutRandomSuffix = withoutExt.replace(/-[A-Za-z0-9]{20,}$/, "");
  const withoutTimestamp = withoutRandomSuffix.replace(/^\d{10,14}-/, "");
  const cleaned = withoutTimestamp.replace(/[-_]+/g, " ").trim();
  return cleaned || "Faixa do Vercel Blob";
}
async function listAllBlobs() {
  const allBlobs = [];
  let cursor;
  do {
    const result = await list({ cursor, limit: 1e3 });
    allBlobs.push(...result.blobs);
    cursor = result.hasMore ? result.cursor : void 0;
  } while (cursor);
  return allBlobs;
}
async function fetchMetadataJson(blob) {
  try {
    const separator = blob.url.includes("?") ? "&" : "?";
    const cacheBustedUrl = `${blob.url}${separator}etag=${encodeURIComponent(blob.etag || "")}`;
    const res = await fetch(cacheBustedUrl, { cache: "no-store" });
    if (!res.ok) return null;
    const parsed = await res.json();
    if (!parsed || typeof parsed !== "object" || !parsed.audioUrl) return null;
    return parsed;
  } catch (err) {
    console.warn(`Could not parse metadata blob ${blob.pathname}:`, err);
    return null;
  }
}
async function listSongsFromBlob() {
  const allBlobs = await listAllBlobs();
  const metadataBlobs = allBlobs.filter(
    (b) => b.pathname.startsWith("metadata/") && b.pathname.endsWith(".json")
  );
  const audioBlobs = allBlobs.filter(
    (b) => !b.pathname.startsWith("metadata/") && AUDIO_EXT_REGEX.test(b.pathname)
  );
  const metadataResults = await Promise.all(metadataBlobs.map(fetchMetadataJson));
  const validMetadata = metadataResults.filter((m) => m !== null);
  const byAudioUrl = /* @__PURE__ */ new Map();
  const byPathname = /* @__PURE__ */ new Map();
  const mergedSongs = /* @__PURE__ */ new Map();
  for (const meta of validMetadata) {
    if (meta.audioUrl) byAudioUrl.set(meta.audioUrl, meta);
    if (meta.blobPathname) byPathname.set(meta.blobPathname, meta);
    mergedSongs.set(meta.id, meta);
  }
  for (const audioBlob of audioBlobs) {
    const existing = byAudioUrl.get(audioBlob.url) || byPathname.get(audioBlob.pathname);
    if (existing) {
      mergedSongs.set(existing.id, {
        ...existing,
        audioUrl: audioBlob.url,
        blobPathname: audioBlob.pathname,
        fileSize: audioBlob.size,
        createdAt: existing.createdAt || (audioBlob.uploadedAt instanceof Date ? audioBlob.uploadedAt.toISOString() : String(audioBlob.uploadedAt))
      });
    } else {
      const id = deterministicBlobId(audioBlob.pathname);
      const title = parseTitleFromPathname(audioBlob.pathname);
      const coverIdx = audioBlob.pathname.length % DEFAULT_COVERS.length;
      mergedSongs.set(id, {
        id,
        title,
        artist: "Beto's Radio",
        album: "Acervo Vercel Blob",
        audioUrl: audioBlob.url,
        coverUrl: DEFAULT_COVERS[coverIdx],
        blobPathname: audioBlob.pathname,
        fileSize: audioBlob.size,
        stylePrompt: "Streaming Direto Vercel Blob \u2022 Hi-Fi",
        mood: "Contemplativo & Hi-Fi",
        rhythm: "Andante (100 BPM)",
        duration: 180,
        lyrics: "[\xC1udio carregado diretamente do Vercel Blob]",
        createdAt: audioBlob.uploadedAt instanceof Date ? audioBlob.uploadedAt.toISOString() : String(audioBlob.uploadedAt)
      });
    }
  }
  return Array.from(mergedSongs.values()).sort((a, b) => {
    const timeA = a.createdAt ? Date.parse(a.createdAt) : 0;
    const timeB = b.createdAt ? Date.parse(b.createdAt) : 0;
    return timeB - timeA;
  });
}
async function saveSongMetadataToBlob(song) {
  const pathname = `metadata/${song.id}.json`;
  await put(pathname, JSON.stringify(song, null, 2), {
    access: "public",
    allowOverwrite: true,
    addRandomSuffix: false,
    contentType: "application/json",
    cacheControlMaxAge: 60
  });
  return song;
}
async function findSongInBlob(id) {
  const songs = await listSongsFromBlob();
  return songs.find((s) => s.id === id) || null;
}
async function deleteSongFromBlob(id) {
  const allBlobs = await listAllBlobs();
  const urlsToDelete = /* @__PURE__ */ new Set();
  const metaBlob = allBlobs.find((b) => b.pathname === `metadata/${id}.json`);
  if (metaBlob) {
    urlsToDelete.add(metaBlob.url);
    const parsed = await fetchMetadataJson(metaBlob);
    if (parsed) {
      if (parsed.audioUrl && isVercelBlobUrl(parsed.audioUrl)) urlsToDelete.add(parsed.audioUrl);
      if (parsed.coverUrl && isVercelBlobUrl(parsed.coverUrl)) urlsToDelete.add(parsed.coverUrl);
      if (parsed.bandPhotoUrl && isVercelBlobUrl(parsed.bandPhotoUrl)) urlsToDelete.add(parsed.bandPhotoUrl);
    }
  }
  for (const blob of allBlobs) {
    if (!blob.pathname.startsWith("metadata/") && AUDIO_EXT_REGEX.test(blob.pathname)) {
      if (deterministicBlobId(blob.pathname) === id) {
        urlsToDelete.add(blob.url);
      }
    }
  }
  if (urlsToDelete.size > 0) {
    await del(Array.from(urlsToDelete));
  }
  return { deletedCount: urlsToDelete.size };
}
async function uploadBufferToBlob(pathname, buffer, contentType) {
  const result = await put(pathname, buffer, {
    access: "public",
    addRandomSuffix: true,
    contentType
  });
  return { url: result.url, pathname: result.pathname };
}

// server/supabaseStorage.ts
import { createClient } from "@supabase/supabase-js";

// src/config/audioStorage.ts
var DEFAULT_AUDIO_LIST_URL = "https://usafastleilao.com/radio/listar.php";
var DEFAULT_AUDIO_UPLOAD_URL = "https://usafastleilao.com/radio/musicas/upload.php";
var DEFAULT_AUDIO_BASE_URL = "https://usafastleilao.com/radio/musicas/";
var MIN_VALID_AUDIO_SIZE_BYTES = 1e3;
function readEnvValue(key, override) {
  if (override && typeof override[key] === "string") {
    return override[key].trim();
  }
  const importMetaEnv = typeof import.meta !== "undefined" ? import.meta.env : void 0;
  const fromImportMeta = importMetaEnv && typeof importMetaEnv[key] === "string" ? String(importMetaEnv[key]).trim() : "";
  if (fromImportMeta) return fromImportMeta;
  if (typeof process !== "undefined" && process.env && typeof process.env[key] === "string") {
    return process.env[key].trim();
  }
  return "";
}
function getAudioStorageConfig(envOverride) {
  const listUrl = readEnvValue("VITE_AUDIO_LIST_URL", envOverride) || DEFAULT_AUDIO_LIST_URL;
  const uploadUrl = readEnvValue("VITE_AUDIO_UPLOAD_URL", envOverride) || DEFAULT_AUDIO_UPLOAD_URL;
  const uploadSecret = readEnvValue("VITE_AUDIO_UPLOAD_SECRET", envOverride);
  const rawBaseUrl = readEnvValue("VITE_AUDIO_BASE_URL", envOverride) || DEFAULT_AUDIO_BASE_URL;
  return {
    listUrl,
    uploadUrl,
    uploadSecret,
    baseUrl: rawBaseUrl.replace(/\/+$/, "")
  };
}
function isSupabaseStorageUrl(url) {
  if (!url || typeof url !== "string") return false;
  return /supabase\.co\/storage\/v1\/object\//i.test(url);
}
function cleanTrackTitle(rawTitle, filename) {
  const source = rawTitle && rawTitle.trim() || filename && filename.trim() || "";
  if (!source) return "Faixa Sem T\xEDtulo";
  let cleaned = source.replace(/\.[^/.]+$/, "");
  cleaned = cleaned.replace(/^\d{8}[\s_-]+\d{6}[\s_-]+[0-9a-f]{4,10}[\s_-]+/i, "");
  cleaned = cleaned.replace(/^\d{6,14}[\s_-]+/, "");
  cleaned = cleaned.replace(/_/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) {
    cleaned = source.replace(/\.[^/.]+$/, "").replace(/_/g, " ").replace(/\s+/g, " ").trim();
  }
  if (!cleaned) return "Faixa Sem T\xEDtulo";
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}
function buildTrackMatchKey(value) {
  if (!value) return "";
  let str = value.trim();
  try {
    str = decodeURIComponent(str);
  } catch {
  }
  const filename = str.split("?")[0].split("/").pop() || str;
  return cleanTrackTitle(filename).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\busesuno\.com\b/gi, "").replace(/[^a-z0-9]+/g, " ").trim();
}
function makeStableExternalSongId(filenameOrUrl) {
  const clean = filenameOrUrl.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  return `ext-${clean || Date.now()}`;
}
function resolveAudioUploadResponseUrl(payload, baseUrlOverride) {
  if (!payload || typeof payload !== "object") {
    throw new Error("Resposta inv\xE1lida do servidor externo de \xE1udio.");
  }
  if (payload.success === false) {
    throw new Error(payload.error || payload.message || "O servidor externo recusou o upload do \xE1udio.");
  }
  const rawUrl = typeof payload.url === "string" ? payload.url.trim() : "";
  if (!rawUrl) {
    throw new Error(
      payload.error || payload.message || "O servidor externo n\xE3o retornou a URL p\xFAblica do \xE1udio."
    );
  }
  return resolvePlayableAudioUrl(rawUrl, baseUrlOverride);
}
function resolveAudioUrl(rawUrl, baseUrlOverride) {
  const raw = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!raw) return "";
  const baseUrl = (baseUrlOverride ?? getAudioStorageConfig().baseUrl ?? DEFAULT_AUDIO_BASE_URL).replace(/\/+$/, "");
  const externalPrefix = `${baseUrl}/`;
  if (raw.startsWith(externalPrefix) || raw.startsWith("https://usafastleilao.com/radio/musicas/")) {
    return raw;
  }
  if (/\/storage\/v1\/object\/public\/betos-radio-media\/tracks\//i.test(raw) || /supabase\.co/i.test(raw)) {
    const withoutQuery = raw.split(/[?#]/)[0];
    const filename = withoutQuery.split("/").filter(Boolean).pop() || "";
    if (!filename) return "";
    return `${baseUrl}/${filename}`;
  }
  if (/^https?:\/\//i.test(raw) || raw.startsWith("blob:") || raw.startsWith("data:")) {
    return raw;
  }
  if (raw.startsWith("/uploads/")) {
    return raw;
  }
  const cleanRel = raw.replace(/^\/+/, "");
  return baseUrl ? `${baseUrl}/${cleanRel}` : raw;
}
function resolvePlayableAudioUrl(audioUrl, baseUrlOverride) {
  return resolveAudioUrl(audioUrl, baseUrlOverride);
}
function mapExternalListedTracksToSongs(payload, baseUrlOverride) {
  if (!payload || !Array.isArray(payload.tracks)) return [];
  const effectiveBaseUrl = (payload.base_url || baseUrlOverride || getAudioStorageConfig().baseUrl).replace(/\/+$/, "");
  const songs = [];
  for (const track of payload.tracks) {
    if (!track || typeof track !== "object") continue;
    const sizeBytes = Number(track.size_bytes ?? 0);
    if (!Number.isFinite(sizeBytes) || sizeBytes < MIN_VALID_AUDIO_SIZE_BYTES) {
      continue;
    }
    const rawAudio = typeof track.audio_url === "string" && track.audio_url.trim() || (typeof track.filename === "string" && track.filename.trim() ? `${effectiveBaseUrl}/${encodeURIComponent(track.filename.trim())}` : "");
    if (!rawAudio) {
      continue;
    }
    const playableUrl = resolveAudioUrl(rawAudio, effectiveBaseUrl);
    if (!playableUrl || isSupabaseStorageUrl(playableUrl)) {
      continue;
    }
    const displayTitle = cleanTrackTitle(track.title, track.filename);
    const artist = typeof track.artist === "string" && track.artist.trim() || "Beto's Radio Artist";
    const idSeed = track.filename && track.filename.trim() || playableUrl;
    songs.push({
      id: makeStableExternalSongId(idSeed),
      title: displayTitle,
      artist,
      album: "Beto's Radio \u2022 Acervo Direto",
      audioUrl: playableUrl,
      coverUrl: "/logo.jpg",
      fileSize: sizeBytes,
      stylePrompt: "Streaming Direto \u2022 Acervo Oficial",
      mood: "Contemplativo & Hi-Fi",
      rhythm: "Moderato (100 BPM)",
      duration: 0,
      lyrics: `[${displayTitle}]

Transmiss\xE3o direta do servidor oficial Beto's Radio.`,
      likes: 0,
      plays: 0
    });
  }
  return songs;
}
function mergeExternalTracksWithMetadata(externalSongs, metadataSongs = []) {
  const safeMeta = metadataSongs.map((m) => ({
    ...m,
    coverUrl: isSupabaseStorageUrl(m.coverUrl) || !m.coverUrl ? "/logo.jpg" : m.coverUrl,
    ...m.bandPhotoUrl && isSupabaseStorageUrl(m.bandPhotoUrl) ? { bandPhotoUrl: void 0 } : {}
  }));
  const byAudioUrl = /* @__PURE__ */ new Map();
  const byMatchKey = /* @__PURE__ */ new Map();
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
  const seenUrls = /* @__PURE__ */ new Set();
  const result = [];
  for (const ext of externalSongs) {
    const normalizedExtUrl = resolveAudioUrl(ext.audioUrl);
    if (!normalizedExtUrl) continue;
    const matchKey = buildTrackMatchKey(ext.title || normalizedExtUrl);
    const meta = byAudioUrl.get(normalizedExtUrl) || (matchKey ? byMatchKey.get(matchKey) : void 0);
    seenUrls.add(normalizedExtUrl);
    if (meta) {
      result.push({
        ...meta,
        audioUrl: normalizedExtUrl,
        title: ext.title || cleanTrackTitle(meta.title),
        fileSize: ext.fileSize ?? meta.fileSize,
        coverUrl: meta.coverUrl && !isSupabaseStorageUrl(meta.coverUrl) ? meta.coverUrl : ext.coverUrl
      });
    } else {
      result.push({ ...ext, audioUrl: normalizedExtUrl });
    }
  }
  for (const meta of safeMeta) {
    const hadSupabaseOrigin = /supabase\.co/i.test(meta.audioUrl || "");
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
      audioUrl: resolvedUrl
    });
  }
  return result;
}

// server/externalAudioStorage.ts
var DEFAULT_AUDIO_UPLOAD_URL2 = "https://usafastleilao.com/radio/musicas/upload.php";
var DEFAULT_AUDIO_BASE_URL2 = "https://usafastleilao.com/radio/musicas";
function getServerExternalAudioConfig(env = process.env) {
  const listUrl = (env.AUDIO_LIST_URL || env.VITE_AUDIO_LIST_URL || DEFAULT_AUDIO_LIST_URL).trim();
  const uploadUrl = (env.AUDIO_UPLOAD_URL || env.VITE_AUDIO_UPLOAD_URL || DEFAULT_AUDIO_UPLOAD_URL2).trim();
  const uploadSecret = (env.AUDIO_UPLOAD_SECRET || env.VITE_AUDIO_UPLOAD_SECRET || "").trim();
  const baseUrl = (env.AUDIO_BASE_URL || env.VITE_AUDIO_BASE_URL || DEFAULT_AUDIO_BASE_URL2).trim().replace(/\/+$/, "");
  return { listUrl, uploadUrl, uploadSecret, baseUrl };
}
function isExternalAudioUploadConfigured(env = process.env) {
  const cfg = getServerExternalAudioConfig(env);
  return Boolean(cfg.uploadUrl && cfg.uploadSecret);
}
function getExternalAudioBaseUrl(env = process.env) {
  return getServerExternalAudioConfig(env).baseUrl;
}
function normalizeExternalAudioUrl(audioUrl, env = process.env) {
  return resolvePlayableAudioUrl(audioUrl, getExternalAudioBaseUrl(env));
}
async function fetchExternalAudioTracks(options) {
  const cfg = getServerExternalAudioConfig(options?.env);
  if (!cfg.listUrl) return [];
  const fetchFn = options?.fetchImpl ?? fetch;
  const response = await fetchFn(cfg.listUrl, {
    method: "GET",
    cache: "no-store",
    headers: {
      Accept: "application/json"
    }
  });
  if (!response.ok) {
    throw new Error(`Erro HTTP ${response.status} ao listar faixas de ${cfg.listUrl}`);
  }
  const rawText = await response.text();
  let parsed = null;
  try {
    parsed = rawText ? JSON.parse(rawText) : null;
  } catch {
    throw new Error(`Resposta n\xE3o-JSON ao listar faixas de ${cfg.listUrl}`);
  }
  return mapExternalListedTracksToSongs(parsed, cfg.baseUrl);
}
function parseExternalUploadJson(rawText, statusCode, baseUrl) {
  let parsed = null;
  try {
    parsed = rawText ? JSON.parse(rawText) : null;
  } catch {
    throw new Error(
      `Resposta n\xE3o-JSON do servidor externo de \xE1udio (HTTP ${statusCode}): ${rawText.slice(0, 160)}`
    );
  }
  if (statusCode < 200 || statusCode >= 300) {
    throw new Error(
      parsed?.error || parsed?.message || `Erro HTTP ${statusCode} ao enviar \xE1udio para o servidor externo.`
    );
  }
  return resolveAudioUploadResponseUrl(parsed, baseUrl);
}
async function uploadAudioBufferToExternalServer(buffer, filename, contentType = "audio/mpeg", options) {
  const cfg = getServerExternalAudioConfig(options?.env);
  if (!cfg.uploadUrl) {
    throw new Error("AUDIO_UPLOAD_URL / VITE_AUDIO_UPLOAD_URL n\xE3o configurado.");
  }
  if (!cfg.uploadSecret) {
    throw new Error(
      "AUDIO_UPLOAD_SECRET / VITE_AUDIO_UPLOAD_SECRET n\xE3o configurado no servidor."
    );
  }
  const formData = new FormData();
  const blob = new Blob([new Uint8Array(buffer)], { type: contentType || "audio/mpeg" });
  formData.append("audio", blob, filename || `track-${Date.now()}.mp3`);
  const fetchFn = options?.fetchImpl ?? fetch;
  const response = await fetchFn(cfg.uploadUrl, {
    method: "POST",
    headers: {
      "X-Upload-Secret": cfg.uploadSecret
    },
    body: formData
  });
  const rawText = await response.text();
  return parseExternalUploadJson(rawText, response.status, cfg.baseUrl);
}

// server/supabaseStorage.ts
var DEFAULT_COVER = "https://images.unsplash.com/photo-1518709268805-4e9042af9f23?w=800&auto=format&fit=crop&q=80";
function classifyKeyRole(key) {
  const trimmed = key?.trim();
  if (!trimmed) return "none";
  if (trimmed.startsWith("sb_secret_")) return "sb_secret";
  if (trimmed.startsWith("sb_publishable_")) return "sb_publishable";
  const parts = trimmed.split(".");
  if (parts.length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
      if (payload?.role) return `jwt:${payload.role}`;
    } catch {
    }
  }
  return "unknown";
}
function isWriteRole(role) {
  return role === "sb_secret" || role === "jwt:service_role";
}
function getSupabaseEnv() {
  const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL)?.trim();
  const candidates = [
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim(),
    process.env.SUPABASE_SECRET_KEY?.trim()
  ].filter((k) => Boolean(k));
  const preferredWriteKey = candidates.find((k) => isWriteRole(classifyKeyRole(k)));
  const writeKey = preferredWriteKey || candidates[0];
  const readKey = (process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_PUBLISHABLE_KEY || process.env.VITE_SUPABASE_PUBLISHABLE_KEY)?.trim();
  return {
    url,
    writeKey,
    readKey,
    key: writeKey || readKey
  };
}
function getSupabaseKeySources() {
  return {
    serviceRoleEnv: classifyKeyRole(process.env.SUPABASE_SERVICE_ROLE_KEY),
    secretEnv: classifyKeyRole(process.env.SUPABASE_SECRET_KEY),
    anonEnv: classifyKeyRole(process.env.SUPABASE_ANON_KEY),
    publishableEnv: classifyKeyRole(process.env.SUPABASE_PUBLISHABLE_KEY)
  };
}
function getSupabaseKeyRole() {
  const { writeKey, readKey } = getSupabaseEnv();
  return classifyKeyRole(writeKey || readKey);
}
function isSupabaseConfigured() {
  const { url, key } = getSupabaseEnv();
  return Boolean(url && key && url.startsWith("https://"));
}
function isSupabaseWriteConfigured() {
  const { url, writeKey } = getSupabaseEnv();
  if (!url || !writeKey || !url.startsWith("https://")) return false;
  const role = classifyKeyRole(writeKey);
  if (role === "jwt:anon" || role === "sb_publishable") return false;
  return true;
}
function getSupabaseClient() {
  const { url, key } = getSupabaseEnv();
  if (!url || !key) {
    throw new Error(
      "Supabase n\xE3o configurado. Defina SUPABASE_URL e SUPABASE_SECRET_KEY (ou SUPABASE_SERVICE_ROLE_KEY / SUPABASE_PUBLISHABLE_KEY) nas vari\xE1veis de ambiente."
    );
  }
  return createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    }
  });
}
function isMissingPlaysColumnError(message) {
  if (!message) return false;
  return /column.*plays.*does not exist|Could not find the ['"]plays['"] column/i.test(message);
}
function isMissingOptionalSongColumnError(message) {
  if (!message) return false;
  return /column.*(plays|sort_order|playlist_name).*does not exist|Could not find the ['"](plays|sort_order|playlist_name)['"] column/i.test(
    message
  );
}
function mapSupabaseRowsToSong(row, cover, band, lyr) {
  const bandInfo = band ? {
    bandName: band.band_name || row.artist,
    concept: band.concept || "",
    ...band.bio ? { bio: band.bio } : {},
    members: Array.isArray(band.members) ? band.members : [],
    ...band.nano_banana_main_prompt ? { nanoBananaMainPrompt: band.nano_banana_main_prompt } : {}
  } : void 0;
  const nanoBananaPrompt = cover?.nano_banana_prompt || band?.nano_banana_main_prompt || void 0;
  const resolvedPlays = typeof row.plays === "number" ? row.plays : 0;
  return {
    id: row.id,
    title: row.title || "Faixa Sem T\xEDtulo",
    artist: row.artist || "Beto's Radio",
    album: row.album || "Acervo Supabase",
    audioUrl: normalizeExternalAudioUrl(row.audio_url),
    coverUrl: cover?.cover_url || DEFAULT_COVER,
    ...row.source_url ? { sourceUrl: row.source_url } : {},
    ...row.suno_id !== void 0 ? { sunoId: row.suno_id } : {},
    stylePrompt: row.style_prompt || "Indie Chamber Pop / Complex Harmonies",
    mood: row.mood || "Contemplativo & Melanc\xF3lico",
    rhythm: row.rhythm || "Andante Moderato (100 BPM)",
    duration: typeof row.duration === "number" ? row.duration : 180,
    lyrics: lyr?.lyrics || "[Letra n\xE3o cadastrada na tabela radio_lyrics]",
    ...nanoBananaPrompt ? { nanoBananaPrompt } : {},
    ...band?.band_photo_url ? { bandPhotoUrl: band.band_photo_url } : {},
    ...bandInfo ? { bandInfo } : {},
    likes: typeof row.likes === "number" ? row.likes : 0,
    plays: resolvedPlays,
    ...typeof row.sort_order === "number" ? { sortOrder: row.sort_order } : {},
    ...row.playlist_name ? { playlistName: row.playlist_name } : {},
    createdAt: row.created_at || (/* @__PURE__ */ new Date()).toISOString()
  };
}
async function getSupabaseTableCounts() {
  const supabase = getSupabaseClient();
  const [songsRes, coversRes, bandsRes, lyricsRes] = await Promise.all([
    supabase.from("radio_songs").select("*", { count: "exact", head: true }),
    supabase.from("radio_covers").select("*", { count: "exact", head: true }),
    supabase.from("radio_band_images").select("*", { count: "exact", head: true }),
    supabase.from("radio_lyrics").select("*", { count: "exact", head: true })
  ]);
  const firstError = songsRes.error || coversRes.error || bandsRes.error || lyricsRes.error;
  if (firstError) {
    throw new Error(`Erro ao consultar tabelas no Supabase: ${firstError.message}`);
  }
  return {
    songs: songsRes.count ?? 0,
    covers: coversRes.count ?? 0,
    bandImages: bandsRes.count ?? 0,
    lyrics: lyricsRes.count ?? 0
  };
}
async function inspectSupabaseCatalog() {
  const { url, key } = getSupabaseEnv();
  if (!url || !key) {
    throw new Error("Supabase n\xE3o configurado.");
  }
  const supabase = getSupabaseClient();
  let tables = [];
  try {
    const restRes = await fetch(`${url}/rest/v1/`, {
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`
      }
    });
    if (restRes.ok) {
      const spec = await restRes.json();
      const tableNames = Object.keys(spec.paths || {}).map((p) => p.replace(/^\//, "")).filter((name) => name && !name.startsWith("rpc/"));
      tables = await Promise.all(
        tableNames.map(async (name) => {
          const { count, error } = await supabase.from(name).select("*", { count: "exact", head: true });
          const columns = Object.keys(spec.definitions?.[name]?.properties || {});
          return {
            name,
            count: count ?? null,
            columns,
            ...error ? { error: error.message } : {}
          };
        })
      );
    }
  } catch (err) {
    console.warn("Error inspecting Supabase OpenAPI spec:", err?.message);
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
async function findSongInSupabase(id) {
  const supabase = getSupabaseClient();
  const [songRes, coverRes, bandRes, lyrRes] = await Promise.all([
    supabase.from("radio_songs").select("*").eq("id", id).maybeSingle(),
    supabase.from("radio_covers").select("*").eq("song_id", id),
    supabase.from("radio_band_images").select("*").eq("song_id", id).maybeSingle(),
    supabase.from("radio_lyrics").select("*").eq("song_id", id).maybeSingle()
  ]);
  if (songRes.error) {
    throw new Error(`Erro ao buscar m\xFAsica no Supabase: ${songRes.error.message}`);
  }
  if (!songRes.data) {
    return null;
  }
  const covers = coverRes.data || [];
  const primaryCover = covers.find((c) => c.is_primary) || covers[0];
  const rowData = songRes.data;
  return mapSupabaseRowsToSong(
    rowData,
    primaryCover,
    bandRes.data || void 0,
    lyrRes.data || void 0
  );
}
async function importSongsFromSupabase() {
  const supabase = getSupabaseClient();
  const [songsRes, coversRes, bandsRes, lyricsRes] = await Promise.all([
    supabase.from("radio_songs").select("*").order("created_at", { ascending: false }),
    supabase.from("radio_covers").select("*"),
    supabase.from("radio_band_images").select("*"),
    supabase.from("radio_lyrics").select("*")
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
  const songRows = songsRes.data || [];
  const coverRows = coversRes.data || [];
  const bandRows = bandsRes.data || [];
  const lyricsRows = lyricsRes.data || [];
  const coversBySongId = /* @__PURE__ */ new Map();
  for (const cover of coverRows) {
    const existing = coversBySongId.get(cover.song_id);
    if (!existing || cover.is_primary) {
      coversBySongId.set(cover.song_id, cover);
    }
  }
  const bandsBySongId = /* @__PURE__ */ new Map();
  for (const band of bandRows) {
    bandsBySongId.set(band.song_id, band);
  }
  const lyricsBySongId = /* @__PURE__ */ new Map();
  for (const lyr of lyricsRows) {
    lyricsBySongId.set(lyr.song_id, lyr);
  }
  const importedSongs = songRows.filter((row) => Boolean(row.audio_url)).map(
    (row) => mapSupabaseRowsToSong(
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
      lyrics: lyricsRows.length
    }
  };
}
async function exportSongsToSupabase(songs) {
  if (!isSupabaseWriteConfigured()) {
    throw new Error(
      "Para enviar faixas para o Supabase pelo servidor, defina SUPABASE_SECRET_KEY ou SUPABASE_SERVICE_ROLE_KEY nas vari\xE1veis de ambiente."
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
    duration: typeof s.duration === "number" ? Math.round(s.duration) : 180,
    source_url: s.sourceUrl || null,
    suno_id: s.sunoId || null,
    likes: typeof s.likes === "number" ? s.likes : 0,
    plays: typeof s.plays === "number" ? s.plays : 0,
    ...typeof s.sortOrder === "number" ? { sort_order: Math.round(s.sortOrder) } : {},
    ...s.playlistName ? { playlist_name: s.playlistName } : {},
    created_at: s.createdAt && !Number.isNaN(Date.parse(s.createdAt)) ? new Date(s.createdAt).toISOString() : (/* @__PURE__ */ new Date()).toISOString()
  }));
  let { error: songsErr } = await supabase.from("radio_songs").upsert(songPayloads, { onConflict: "id" });
  if (songsErr && isMissingOptionalSongColumnError(songsErr.message)) {
    const corePayloads = songPayloads.map(
      ({ plays: _plays, sort_order: _sortOrder, playlist_name: _playlistName, ...rest }) => rest
    );
    const retry = await supabase.from("radio_songs").upsert(corePayloads, { onConflict: "id" });
    songsErr = retry.error;
  }
  if (songsErr) {
    throw new Error(`Erro ao enviar radio_songs: ${songsErr.message}`);
  }
  const coverPayloads = songs.map((s) => ({
    song_id: s.id,
    cover_url: s.coverUrl || DEFAULT_COVER,
    nano_banana_prompt: s.nanoBananaPrompt || null,
    is_primary: true
  }));
  const { error: coversErr } = await supabase.from("radio_covers").upsert(coverPayloads, { onConflict: "song_id,is_primary" });
  if (coversErr) {
    throw new Error(`Erro ao enviar radio_covers: ${coversErr.message}`);
  }
  const bandPayloads = songs.filter((s) => s.bandPhotoUrl || s.bandInfo).map((s) => ({
    song_id: s.id,
    band_name: s.bandInfo?.bandName || s.artist,
    concept: s.bandInfo?.concept || null,
    bio: s.bandInfo?.bio || null,
    band_photo_url: s.bandPhotoUrl || null,
    members: Array.isArray(s.bandInfo?.members) ? s.bandInfo.members : [],
    nano_banana_main_prompt: s.bandInfo?.nanoBananaMainPrompt || s.nanoBananaPrompt || null
  }));
  if (bandPayloads.length > 0) {
    const { error: bandsErr } = await supabase.from("radio_band_images").upsert(bandPayloads, { onConflict: "song_id" });
    if (bandsErr) {
      throw new Error(`Erro ao enviar radio_band_images: ${bandsErr.message}`);
    }
  }
  const lyricsPayloads = songs.filter((s) => Boolean(s.lyrics && s.lyrics.trim())).map((s) => ({
    song_id: s.id,
    lyrics: s.lyrics,
    language: "pt-BR",
    has_timestamps: /\[\d{1,2}:\d{2}/.test(s.lyrics)
  }));
  if (lyricsPayloads.length > 0) {
    const { error: lyricsErr } = await supabase.from("radio_lyrics").upsert(lyricsPayloads, { onConflict: "song_id" });
    if (lyricsErr) {
      throw new Error(`Erro ao enviar radio_lyrics: ${lyricsErr.message}`);
    }
  }
  return { exportedCount: songs.length };
}
async function upsertSongToSupabase(song) {
  await exportSongsToSupabase([song]);
  return song;
}
async function updateSongLikesInSupabase(id, likes) {
  if (!isSupabaseWriteConfigured()) {
    throw new Error(
      "Para atualizar curtidas no Supabase, defina SUPABASE_SERVICE_ROLE_KEY nas vari\xE1veis de ambiente."
    );
  }
  const supabase = getSupabaseClient();
  const safeLikes = Math.max(0, Math.round(likes));
  const { error } = await supabase.from("radio_songs").update({ likes: safeLikes }).eq("id", id);
  if (error) {
    throw new Error(`Erro ao atualizar curtidas no Supabase: ${error.message}`);
  }
  return findSongInSupabase(id);
}
async function incrementSongPlaysInSupabase(id) {
  if (!isSupabaseWriteConfigured()) {
    throw new Error(
      "Para atualizar reprodu\xE7\xF5es no Supabase, defina SUPABASE_SECRET_KEY ou SUPABASE_SERVICE_ROLE_KEY."
    );
  }
  const supabase = getSupabaseClient();
  const { data: rowData, error: fetchErr } = await supabase.from("radio_songs").select("*").eq("id", id).maybeSingle();
  if (fetchErr) {
    throw new Error(`Erro ao consultar reprodu\xE7\xF5es no Supabase: ${fetchErr.message}`);
  }
  if (!rowData) {
    return { plays: 0, song: null };
  }
  if (Object.prototype.hasOwnProperty.call(rowData, "plays")) {
    const nextPlays = Math.max(0, Number(rowData.plays || 0)) + 1;
    const { error: updateErr } = await supabase.from("radio_songs").update({ plays: nextPlays }).eq("id", id);
    if (!updateErr) {
      const updated = await findSongInSupabase(id);
      return { plays: nextPlays, song: updated };
    }
    if (!isMissingPlaysColumnError(updateErr.message)) {
      throw new Error(`Erro ao atualizar reprodu\xE7\xF5es no Supabase: ${updateErr.message}`);
    }
  }
  const song = await findSongInSupabase(id);
  return {
    plays: song?.plays ?? 0,
    song
  };
}
async function deleteSongFromSupabase(id) {
  if (!isSupabaseWriteConfigured()) {
    throw new Error(
      "Para excluir m\xFAsicas no Supabase, defina SUPABASE_SERVICE_ROLE_KEY nas vari\xE1veis de ambiente."
    );
  }
  const supabase = getSupabaseClient();
  const { error } = await supabase.from("radio_songs").delete().eq("id", id);
  if (error) {
    throw new Error(`Erro ao excluir m\xFAsica no Supabase: ${error.message}`);
  }
  return true;
}

// server/apiApp.ts
var DATA_DIR = path.resolve(process.cwd(), "data");
var UPLOADS_DIR = path.resolve(process.cwd(), "public", "uploads");
var TRACKS_DIR = path.resolve(UPLOADS_DIR, "tracks");
var COVERS_DIR = path.resolve(UPLOADS_DIR, "covers");
var SONGS_FILE = path.resolve(DATA_DIR, "songs.json");
function ensureLocalDirs() {
  try {
    [DATA_DIR, UPLOADS_DIR, TRACKS_DIR, COVERS_DIR].forEach((dir) => {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    });
  } catch (err) {
    console.warn("Skipping local directory creation (likely read-only filesystem):", err);
  }
}
function loadLocalSongs() {
  try {
    if (fs.existsSync(SONGS_FILE)) {
      const data = fs.readFileSync(SONGS_FILE, "utf-8");
      return JSON.parse(data);
    }
  } catch (err) {
    console.error("Error reading songs.json:", err);
  }
  return [];
}
function saveLocalSongs(songs) {
  try {
    ensureLocalDirs();
    fs.writeFileSync(SONGS_FILE, JSON.stringify(songs, null, 2), "utf-8");
  } catch (err) {
    console.error("Error saving songs.json:", err);
  }
}
function getSigningSecret() {
  const secret = process.env.ADMIN_TOKEN_SECRET?.trim() || process.env.BLOB_READ_WRITE_TOKEN?.trim() || process.env.ADMIN_PASSWORD?.trim();
  return secret || null;
}
function createSignedAdminToken() {
  const secret = getSigningSecret();
  if (!secret) throw new Error("Admin signing secret is not configured.");
  const issuedAt = Date.now().toString();
  const sig = crypto2.createHmac("sha256", secret).update(issuedAt).digest("hex");
  return `beto.${issuedAt}.${sig}`;
}
function verifySignedAdminToken(token) {
  if (!token || typeof token !== "string") return false;
  const trimmed = token.replace(/^Bearer\s+/i, "").trim();
  const parts = trimmed.split(".");
  if (parts.length !== 3 || parts[0] !== "beto") return false;
  const [, issuedAt, sig] = parts;
  const ts = Number(issuedAt);
  if (!Number.isFinite(ts)) return false;
  const maxAgeMs = 30 * 24 * 60 * 60 * 1e3;
  if (Date.now() - ts > maxAgeMs) return false;
  const secret = getSigningSecret();
  if (!secret) return false;
  const expectedSig = crypto2.createHmac("sha256", secret).update(issuedAt).digest("hex");
  try {
    return crypto2.timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(expectedSig, "hex"));
  } catch {
    return false;
  }
}
function isValidAdminRequest(req) {
  const xAdminKey = req.headers["x-admin-key"];
  const authHeader = req.headers.authorization;
  const candidate = (typeof xAdminKey === "string" ? xAdminKey : void 0) || (typeof authHeader === "string" ? authHeader : void 0);
  return verifySignedAdminToken(candidate);
}
function getGeminiClient() {
  const geminiApiKey = process.env.GEMINI_API_KEY || "";
  if (!geminiApiKey) return null;
  return new GoogleGenAI({
    apiKey: geminiApiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build"
      }
    }
  });
}
async function callGemini(ai, contents, config) {
  const models = ["gemini-2.5-flash", "gemini-4-hydrogen", "gemini-3.1-flash-lite"];
  let lastErr = null;
  for (const model of models) {
    try {
      const resp = await ai.models.generateContent({
        model,
        contents,
        config
      });
      return resp;
    } catch (e) {
      console.warn(`Model ${model} failed, trying next...`, e);
      lastErr = e;
    }
  }
  throw lastErr || new Error("All Gemini models failed");
}
async function fetchUrlBuffer(url) {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
      }
    });
    if (!res.ok) return null;
    const arrayBuffer = await res.arrayBuffer();
    return Buffer.from(arrayBuffer);
  } catch (err) {
    console.error(`Error fetching ${url}:`, err);
    return null;
  }
}
function extractSunoUUID(url) {
  const match = url.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  return match ? match[0] : null;
}
var uploadMemory = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 }
});
var apiApp = express();
apiApp.use((req, res, next) => {
  if (typeof req.body === "string") {
    try {
      req.body = JSON.parse(req.body);
    } catch {
    }
  }
  if (req.readableEnded || req.body && typeof req.body === "object" && Object.keys(req.body).length > 0) {
    return next();
  }
  return express.json({ limit: "20mb" })(req, res, next);
});
apiApp.use((req, res, next) => {
  if (req.readableEnded) {
    return next();
  }
  return express.urlencoded({ extended: true, limit: "20mb" })(req, res, next);
});
apiApp.get("/api/health", (req, res) => {
  const extCfg = getServerExternalAudioConfig();
  res.json({
    ok: true,
    externalAudioConfigured: isExternalAudioUploadConfigured(),
    externalAudioBaseUrl: extCfg.baseUrl,
    externalAudioListUrl: extCfg.listUrl,
    blobConfigured: isBlobConfigured(),
    supabaseConfigured: isSupabaseConfigured(),
    supabaseWriteConfigured: isSupabaseWriteConfigured(),
    supabaseKeyRole: getSupabaseKeyRole(),
    supabaseKeySources: getSupabaseKeySources()
  });
});
apiApp.get("/api/external-tracks", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const songs = await fetchExternalAudioTracks();
    res.json({
      success: true,
      listUrl: getServerExternalAudioConfig().listUrl,
      total: songs.length,
      songs
    });
  } catch (err) {
    console.error("Error fetching external tracks:", err);
    res.status(502).json({
      error: err?.message || "Erro ao carregar lista de faixas do servidor externo."
    });
  }
});
apiApp.post("/api/admin/verify", (req, res) => {
  const { password } = req.body || {};
  const envPassword = process.env.ADMIN_PASSWORD?.trim();
  if (!envPassword) {
    res.status(503).json({ success: false, error: "ADMIN_PASSWORD n\xE3o configurado no servidor." });
    return;
  }
  const candidate = typeof password === "string" ? password.trim() : "";
  const a = Buffer.from(candidate);
  const b = Buffer.from(envPassword);
  const matches = a.length === b.length && crypto2.timingSafeEqual(a, b);
  if (matches) {
    res.json({
      success: true,
      token: createSignedAdminToken(),
      blobConfigured: isBlobConfigured()
    });
  } else {
    res.status(401).json({ success: false, error: "Senha de acesso incorreta." });
  }
});
apiApp.post("/api/blob/upload", async (req, res) => {
  if (!isBlobConfigured()) {
    res.status(503).json({
      error: "BLOB_READ_WRITE_TOKEN n\xE3o configurado no servidor.",
      code: "BLOB_NOT_CONFIGURED"
    });
    return;
  }
  const body = req.body;
  if (body?.type === "blob.generate-client-token" && !isValidAdminRequest(req)) {
    res.status(401).json({
      error: "Sess\xE3o de criador expirada ou inv\xE1lida. Fa\xE7a login novamente na \xC1rea do Criador."
    });
    return;
  }
  try {
    const jsonResponse = await handleUpload({
      body,
      request: req,
      onBeforeGenerateToken: async (_pathname, clientPayload) => {
        return {
          allowedContentTypes: [
            "audio/mpeg",
            "audio/mp3",
            "audio/wav",
            "audio/wave",
            "audio/x-wav",
            "audio/ogg",
            "audio/mp4",
            "audio/m4a",
            "audio/x-m4a",
            "audio/aac",
            "audio/flac",
            "audio/webm",
            "audio/*",
            "image/jpeg",
            "image/png",
            "image/webp",
            "image/gif",
            "image/*"
          ],
          maximumSizeInBytes: 500 * 1024 * 1024,
          // 500 MB (allows files much larger than 4.5 MB)
          addRandomSuffix: true,
          tokenPayload: clientPayload
        };
      }
    });
    res.status(200).json(jsonResponse);
  } catch (err) {
    console.error("Error in /api/blob/upload:", err);
    res.status(400).json({ error: err?.message || "Falha ao gerar token de upload do Vercel Blob." });
  }
});
apiApp.get("/api/songs", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const externalTracksPromise = fetchExternalAudioTracks().catch((err) => {
      console.warn("External listar.php fetch warning:", err?.message);
      return [];
    });
    let metadataSongs = [];
    let metadataSource = "none";
    if (isSupabaseConfigured()) {
      try {
        const { songs: supabaseSongs } = await importSongsFromSupabase();
        if (supabaseSongs.length > 0) {
          if (isBlobConfigured()) {
            const blobSongs = await listSongsFromBlob();
            const mergedMap = /* @__PURE__ */ new Map();
            for (const bs of blobSongs) mergedMap.set(bs.id, bs);
            for (const ss of supabaseSongs) mergedMap.set(ss.id, ss);
            metadataSongs = Array.from(mergedMap.values()).sort((a, b) => {
              const timeA = a.createdAt ? Date.parse(a.createdAt) : 0;
              const timeB = b.createdAt ? Date.parse(b.createdAt) : 0;
              return timeB - timeA;
            });
            metadataSource = "supabase+vercel-blob";
          } else {
            metadataSongs = supabaseSongs;
            metadataSource = "supabase";
          }
        }
      } catch (supabaseErr) {
        console.warn("Supabase read fallback (tables may not be created yet):", supabaseErr?.message);
      }
    }
    if (metadataSongs.length === 0 && isBlobConfigured()) {
      metadataSongs = await listSongsFromBlob();
      metadataSource = "vercel-blob";
    }
    if (metadataSongs.length === 0) {
      metadataSongs = loadLocalSongs();
      metadataSource = "local-json";
    }
    const externalTracks = await externalTracksPromise;
    const merged = mergeExternalTracksWithMetadata(externalTracks, metadataSongs);
    const source = externalTracks.length > 0 ? `external-list+${metadataSource}` : metadataSource;
    res.json({ songs: merged, source });
  } catch (err) {
    console.error("Error listing songs:", err);
    res.status(500).json({ error: "Erro ao listar m\xFAsicas.", details: err?.message });
  }
});
apiApp.post("/api/songs", async (req, res) => {
  if (!isValidAdminRequest(req)) {
    res.status(401).json({
      error: "Sess\xE3o de criador expirada ou inv\xE1lida. Fa\xE7a login novamente na \xC1rea do Criador."
    });
    return;
  }
  try {
    const body = req.body || {};
    const normalizedAudioUrl = normalizeExternalAudioUrl(body.audioUrl || "");
    const newSong = {
      id: body.id || `track-${Date.now()}`,
      createdAt: body.createdAt || (/* @__PURE__ */ new Date()).toISOString(),
      title: body.title || "Faixa Sem T\xEDtulo",
      artist: body.artist || "Beto's Radio",
      album: body.album || "Est\xFAdio Original",
      audioUrl: normalizedAudioUrl,
      coverUrl: body.coverUrl || "https://images.unsplash.com/photo-1518709268805-4e9042af9f23?w=800&auto=format&fit=crop&q=80",
      stylePrompt: body.stylePrompt || "Indie Chamber Pop / Complex Harmonies",
      mood: body.mood || "Contemplativo & Profundo",
      rhythm: body.rhythm || "Moderato (100 BPM)",
      duration: typeof body.duration === "number" ? body.duration : 180,
      lyrics: body.lyrics || "[\xC1udio Carregado com Sucesso]",
      ...body.bandPhotoUrl ? { bandPhotoUrl: body.bandPhotoUrl } : {},
      ...body.nanoBananaPrompt ? { nanoBananaPrompt: body.nanoBananaPrompt } : {},
      ...body.blobPathname ? { blobPathname: body.blobPathname } : {},
      ...body.fileSize ? { fileSize: body.fileSize } : {},
      ...body.bandInfo ? { bandInfo: body.bandInfo } : {},
      ...body.sourceUrl ? { sourceUrl: body.sourceUrl } : {},
      ...body.sunoId !== void 0 ? { sunoId: body.sunoId } : {},
      ...typeof body.sortOrder === "number" ? { sortOrder: body.sortOrder } : {},
      ...body.playlistName ? { playlistName: String(body.playlistName) } : {},
      likes: typeof body.likes === "number" ? body.likes : 0,
      plays: typeof body.plays === "number" ? body.plays : 0
    };
    const sources = [];
    if (isSupabaseWriteConfigured()) {
      await upsertSongToSupabase(newSong);
      sources.push("supabase");
    } else if (isSupabaseConfigured() && !isBlobConfigured()) {
      res.status(403).json({
        error: `Supabase em modo somente leitura (chave atual: ${getSupabaseKeyRole()}). Defina SUPABASE_SERVICE_ROLE_KEY (ou SUPABASE_SECRET_KEY) v\xE1lida nos Secrets para salvar faixas.`
      });
      return;
    }
    if (isBlobConfigured()) {
      await saveSongMetadataToBlob(newSong);
      sources.push("vercel-blob");
    } else if (!sources.includes("supabase")) {
      if (process.env.VERCEL || process.env.NETLIFY) {
        res.status(503).json({
          error: "Nenhum banco de produ\xE7\xE3o configurado no servidor. Defina SUPABASE_URL e SUPABASE_SECRET_KEY nas Environment Variables da hospedagem."
        });
        return;
      }
      const songs = loadLocalSongs();
      songs.unshift(newSong);
      saveLocalSongs(songs);
      sources.push("local-json");
    }
    res.status(201).json({
      song: newSong,
      source: sources.join("+") || "local-json",
      savedToSupabase: sources.includes("supabase")
    });
  } catch (err) {
    console.error("Error saving song:", err);
    res.status(500).json({ error: err?.message || "Erro ao salvar metadados da m\xFAsica." });
  }
});
apiApp.put("/api/songs/:id", async (req, res) => {
  if (!isValidAdminRequest(req)) {
    res.status(401).json({
      error: "Sess\xE3o de criador expirada ou inv\xE1lida. Fa\xE7a login novamente na \xC1rea do Criador."
    });
    return;
  }
  const { id } = req.params;
  try {
    let existing = null;
    if (isSupabaseConfigured()) {
      try {
        existing = await findSongInSupabase(id);
      } catch (supabaseErr) {
        console.warn("Supabase find fallback:", supabaseErr?.message);
      }
    }
    if (!existing && isBlobConfigured()) {
      existing = await findSongInBlob(id);
    }
    if (!existing) {
      const localSongs = loadLocalSongs();
      existing = localSongs.find((s) => s.id === id) || null;
    }
    if (!existing && !req.body?.audioUrl) {
      res.status(404).json({ error: "M\xFAsica n\xE3o encontrada." });
      return;
    }
    const updatedSong = {
      ...existing || {},
      ...req.body,
      audioUrl: normalizeExternalAudioUrl(req.body?.audioUrl ?? existing?.audioUrl ?? ""),
      id
    };
    let savedToSupabase = false;
    if (isSupabaseWriteConfigured()) {
      await upsertSongToSupabase(updatedSong);
      savedToSupabase = true;
    } else if (isSupabaseConfigured() && !isBlobConfigured()) {
      res.status(403).json({
        error: `Edi\xE7\xE3o bloqueada: Supabase em modo somente leitura (chave atual: ${getSupabaseKeyRole()}). Defina SUPABASE_SECRET_KEY ou SUPABASE_SERVICE_ROLE_KEY nos Secrets.`
      });
      return;
    }
    if (isBlobConfigured()) {
      await saveSongMetadataToBlob(updatedSong);
    } else if (!savedToSupabase) {
      if (process.env.VERCEL || process.env.NETLIFY) {
        res.status(503).json({
          error: "Nenhum banco de escrita configurado no servidor. Defina SUPABASE_URL e SUPABASE_SECRET_KEY nas vari\xE1veis de ambiente."
        });
        return;
      }
      const songs = loadLocalSongs();
      const index = songs.findIndex((s) => s.id === id);
      if (index !== -1) {
        songs[index] = updatedSong;
        saveLocalSongs(songs);
      }
    }
    res.json({ success: true, song: updatedSong, savedToSupabase });
  } catch (err) {
    console.error("Error updating song:", err);
    res.status(500).json({ error: err?.message || "Erro ao atualizar m\xFAsica." });
  }
});
apiApp.post("/api/songs/:id/like", async (req, res) => {
  const { id } = req.params;
  const action = req.body?.action === "unlike" ? "unlike" : "like";
  const delta = action === "unlike" ? -1 : 1;
  try {
    let supabaseExisting = null;
    let blobExisting = null;
    if (isSupabaseConfigured()) {
      try {
        supabaseExisting = await findSongInSupabase(id);
      } catch (supabaseErr) {
        console.warn("Supabase like lookup fallback:", supabaseErr?.message);
      }
    }
    if (isBlobConfigured()) {
      blobExisting = await findSongInBlob(id);
    }
    const localSongs = loadLocalSongs();
    const localIndex = localSongs.findIndex((s) => s.id === id);
    const localExisting = localIndex !== -1 ? localSongs[localIndex] : null;
    let externalExisting = null;
    if (!supabaseExisting && !blobExisting && !localExisting) {
      try {
        const extSongs = await fetchExternalAudioTracks();
        externalExisting = extSongs.find((s) => s.id === id) || null;
      } catch {
      }
    }
    const existing = supabaseExisting || blobExisting || localExisting || externalExisting;
    if (!existing) {
      res.status(404).json({ error: "M\xFAsica n\xE3o encontrada." });
      return;
    }
    const nextLikes = Math.max(0, (existing.likes || 0) + delta);
    let updatedSong = {
      ...existing,
      likes: nextLikes
    };
    if (isSupabaseWriteConfigured()) {
      try {
        if (supabaseExisting) {
          const synced = await updateSongLikesInSupabase(id, nextLikes);
          if (synced) updatedSong = synced;
        } else {
          await upsertSongToSupabase(updatedSong);
        }
      } catch (supabaseErr) {
        console.warn("Supabase like write fallback:", supabaseErr?.message);
      }
    }
    if (isBlobConfigured() && blobExisting) {
      await saveSongMetadataToBlob(updatedSong);
    }
    if (localIndex !== -1) {
      localSongs[localIndex] = updatedSong;
      saveLocalSongs(localSongs);
    }
    res.json({ success: true, likes: nextLikes, song: updatedSong });
  } catch (err) {
    console.error("Error toggling like on song:", err);
    res.status(500).json({ error: "Erro ao atualizar curtida.", details: err?.message });
  }
});
apiApp.post("/api/songs/:id/play", async (req, res) => {
  const { id } = req.params;
  try {
    let supabaseExisting = null;
    let blobExisting = null;
    if (isSupabaseConfigured()) {
      try {
        supabaseExisting = await findSongInSupabase(id);
      } catch (supabaseErr) {
        console.warn("Supabase play lookup fallback:", supabaseErr?.message);
      }
    }
    if (isBlobConfigured()) {
      blobExisting = await findSongInBlob(id);
    }
    const localSongs = loadLocalSongs();
    const localIndex = localSongs.findIndex((s) => s.id === id);
    const localExisting = localIndex !== -1 ? localSongs[localIndex] : null;
    let externalExisting = null;
    if (!supabaseExisting && !blobExisting && !localExisting) {
      try {
        const extSongs = await fetchExternalAudioTracks();
        externalExisting = extSongs.find((s) => s.id === id) || null;
      } catch {
      }
    }
    const existing = supabaseExisting || blobExisting || localExisting || externalExisting;
    if (!existing) {
      res.status(404).json({ error: "M\xFAsica n\xE3o encontrada." });
      return;
    }
    let nextPlays = Math.max(0, (existing.plays || 0) + 1);
    let updatedSong = {
      ...existing,
      plays: nextPlays
    };
    if (isSupabaseWriteConfigured()) {
      try {
        if (supabaseExisting) {
          const synced = await incrementSongPlaysInSupabase(id);
          if (synced.plays > 0) nextPlays = synced.plays;
          if (synced.song) updatedSong = synced.song;
        } else {
          await upsertSongToSupabase(updatedSong);
        }
      } catch (supabaseErr) {
        console.warn("Supabase play write fallback:", supabaseErr?.message);
      }
    }
    if (isBlobConfigured() && blobExisting) {
      await saveSongMetadataToBlob({ ...blobExisting, ...updatedSong, plays: nextPlays });
    }
    if (localIndex !== -1) {
      localSongs[localIndex] = { ...updatedSong, plays: nextPlays };
      saveLocalSongs(localSongs);
    }
    res.json({ success: true, plays: nextPlays, song: { ...updatedSong, plays: nextPlays } });
  } catch (err) {
    console.error("Error incrementing song play count:", err);
    res.status(500).json({ error: "Erro ao atualizar contador de reprodu\xE7\xF5es.", details: err?.message });
  }
});
apiApp.delete("/api/songs/:id", async (req, res) => {
  if (!isValidAdminRequest(req)) {
    res.status(401).json({
      error: "Sess\xE3o de criador expirada ou inv\xE1lida. Fa\xE7a login novamente na \xC1rea do Criador."
    });
    return;
  }
  const { id } = req.params;
  try {
    if (isSupabaseWriteConfigured()) {
      try {
        await deleteSongFromSupabase(id);
      } catch (supabaseErr) {
        console.warn("Supabase delete fallback:", supabaseErr?.message);
      }
    }
    if (isBlobConfigured()) {
      const result = await deleteSongFromBlob(id);
      res.json({ success: true, ...result });
      return;
    }
    const songs = loadLocalSongs();
    const updated = songs.filter((s) => s.id !== id);
    if (updated.length !== songs.length) {
      saveLocalSongs(updated);
    }
    res.json({ success: true, count: updated.length });
  } catch (err) {
    console.error("Error deleting song:", err);
    res.status(500).json({ error: "Erro ao excluir m\xFAsica.", details: err?.message });
  }
});
function escapeHtmlAttr(str) {
  return String(str || "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/'/g, "&#39;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
async function resolveSongByIdForShare(id) {
  if (!id) return null;
  let found = null;
  if (isSupabaseConfigured()) {
    try {
      found = await findSongInSupabase(id);
    } catch {
    }
  }
  if (!found && isBlobConfigured()) {
    try {
      found = await findSongInBlob(id);
    } catch {
    }
  }
  if (!found) {
    const localSongs = loadLocalSongs();
    found = localSongs.find((s) => s.id === id) || null;
  }
  if (!found) {
    try {
      const extSongs = await fetchExternalAudioTracks();
      found = extSongs.find((s) => s.id === id) || null;
    } catch {
    }
  }
  if (found && isSupabaseStorageUrl(found.coverUrl)) {
    return { ...found, coverUrl: "/logo.jpg" };
  }
  return found;
}
function getRequestOrigin(req) {
  const protoHeader = req.headers["x-forwarded-proto"] || req.protocol || "https";
  const proto = protoHeader.split(",")[0].trim();
  const hostHeader = req.headers["x-forwarded-host"] || req.get("host") || "betosradio.com";
  const host = hostHeader.split(",")[0].trim();
  return `${proto}://${host}`;
}
apiApp.get("/api/share", async (req, res) => {
  const trackId = typeof req.query.track === "string" ? req.query.track.trim() : "";
  const origin = getRequestOrigin(req);
  const song = await resolveSongByIdForShare(trackId);
  const title = "Beto's Radio - R\xE1dio com poder IA";
  const description = "Beto's Radio - Transmiss\xE3o musical exclusiva com IA. Desfrute o poder da r\xE1dio IA!";
  let coverUrl = song?.coverUrl || `${origin}/logo.jpg`;
  if (coverUrl.startsWith("data:")) {
    coverUrl = trackId ? `${origin}/api/share-cover?track=${encodeURIComponent(trackId)}` : `${origin}/logo.jpg`;
  } else if (coverUrl.startsWith("/")) {
    coverUrl = `${origin}${coverUrl}`;
  }
  const targetUrl = trackId ? `${origin}/?track=${encodeURIComponent(trackId)}` : `${origin}/`;
  const canonicalShareUrl = trackId ? `${origin}/api/share?track=${encodeURIComponent(trackId)}` : `${origin}/api/share`;
  const html = `<!doctype html>
<html lang="pt-BR">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtmlAttr(title)}</title>
    <meta name="description" content="${escapeHtmlAttr(description)}" />
    <meta property="og:site_name" content="Beto's Radio" />
    <meta property="og:type" content="music.song" />
    <meta property="og:title" content="${escapeHtmlAttr(title)}" />
    <meta property="og:description" content="${escapeHtmlAttr(description)}" />
    <meta property="og:url" content="${escapeHtmlAttr(canonicalShareUrl)}" />
    <meta property="og:image" content="${escapeHtmlAttr(coverUrl)}" />
    <meta property="og:image:secure_url" content="${escapeHtmlAttr(coverUrl)}" />
    <meta property="og:image:width" content="800" />
    <meta property="og:image:height" content="800" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${escapeHtmlAttr(title)}" />
    <meta name="twitter:description" content="${escapeHtmlAttr(description)}" />
    <meta name="twitter:image" content="${escapeHtmlAttr(coverUrl)}" />
    <meta http-equiv="refresh" content="0;url=${escapeHtmlAttr(targetUrl)}" />
    <script>window.location.replace(${JSON.stringify(targetUrl)});</script>
  </head>
  <body style="margin:0;background:#08090d;color:#fff;font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center;padding:24px;">
    <div style="max-width:380px;">
      <img src="${escapeHtmlAttr(coverUrl)}" alt="${escapeHtmlAttr(title)}" style="width:220px;height:220px;object-fit:cover;border-radius:20px;box-shadow:0 20px 50px rgba(0,0,0,.6);margin-bottom:16px;" />
      <h1 style="font-size:18px;margin:0 0 8px;">${escapeHtmlAttr(song?.title || "Beto's Radio")}</h1>
      <p style="font-size:14px;opacity:.7;margin:0 0 18px;">${escapeHtmlAttr(song?.artist || "Est\xFAdio Hi-Fi")}</p>
      <a href="${escapeHtmlAttr(targetUrl)}" style="display:inline-block;padding:12px 24px;border-radius:12px;background:#9333ea;color:#fff;text-decoration:none;font-weight:bold;">Ouvir na R\xE1dio</a>
    </div>
  </body>
</html>`;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=120");
  res.status(200).send(html);
});
apiApp.get("/api/share-cover", async (req, res) => {
  const trackId = typeof req.query.track === "string" ? req.query.track.trim() : "";
  const origin = getRequestOrigin(req);
  const song = await resolveSongByIdForShare(trackId);
  let coverUrl = song?.coverUrl || `${origin}/logo.jpg`;
  if (coverUrl.startsWith("data:")) {
    const match = coverUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
    if (match) {
      try {
        res.setHeader("Content-Type", match[1]);
        res.setHeader("Cache-Control", "public, max-age=3600");
        res.status(200).send(Buffer.from(match[2], "base64"));
        return;
      } catch {
        coverUrl = `${origin}/logo.jpg`;
      }
    } else {
      coverUrl = `${origin}/logo.jpg`;
    }
  } else if (coverUrl.startsWith("/")) {
    coverUrl = `${origin}${coverUrl}`;
  }
  try {
    const imgRes = await fetch(coverUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 BetosRadioShareBot/1.0"
      }
    });
    if (imgRes.ok) {
      const contentType = imgRes.headers.get("content-type") || "image/jpeg";
      const arrayBuf = await imgRes.arrayBuffer();
      res.setHeader("Content-Type", contentType);
      res.setHeader("Cache-Control", "public, max-age=3600");
      res.status(200).send(Buffer.from(arrayBuf));
      return;
    }
  } catch {
  }
  const localLogoPath = path.resolve(process.cwd(), "public", "logo.jpg");
  if (fs.existsSync(localLogoPath)) {
    res.setHeader("Content-Type", "image/jpeg");
    res.status(200).send(fs.readFileSync(localLogoPath));
    return;
  }
  res.status(404).end();
});
apiApp.post("/api/suno/download", async (req, res) => {
  if (!isValidAdminRequest(req)) {
    res.status(401).json({
      error: "Sess\xE3o de criador expirada ou inv\xE1lida. Fa\xE7a login novamente na \xC1rea do Criador."
    });
    return;
  }
  const { url, customTitle, customLyrics, customStyle, mood, rhythm } = req.body || {};
  if (!url || typeof url !== "string") {
    res.status(400).json({ error: "URL da m\xFAsica \xE9 obrigat\xF3ria." });
    return;
  }
  const cleanUrl = url.trim();
  const uuid = extractSunoUUID(cleanUrl);
  const trackId = `suno-${uuid || Date.now()}`;
  let audioUrlToDownload = cleanUrl;
  let coverUrlToDownload = "";
  let scrapedTitle = customTitle || "";
  let scrapedLyrics = customLyrics || "";
  let scrapedTags = customStyle || "";
  if (uuid) {
    audioUrlToDownload = `https://cdn1.suno.ai/${uuid}.mp3`;
    coverUrlToDownload = `https://cdn1.suno.ai/image_large_${uuid}.png`;
    try {
      const pageRes = await fetch(`https://suno.com/song/${uuid}`, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml"
        }
      });
      if (pageRes.ok) {
        const html = await pageRes.text();
        const titleMatch = html.match(/<meta property="og:title" content="([^"]+)"/i) || html.match(/<title>([^<]+)<\/title>/i);
        if (titleMatch && !scrapedTitle) {
          scrapedTitle = titleMatch[1].replace(/ \| Suno.*$/i, "").trim();
        }
        const imageMatch = html.match(/<meta property="og:image" content="([^"]+)"/i);
        if (imageMatch) {
          coverUrlToDownload = imageMatch[1];
        }
        const audioMatch = html.match(/<meta property="og:audio" content="([^"]+)"/i);
        if (audioMatch) {
          audioUrlToDownload = audioMatch[1];
        }
        const descMatch = html.match(/<meta property="og:description" content="([^"]+)"/i);
        if (descMatch && !scrapedLyrics) {
          scrapedLyrics = descMatch[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'");
        }
      }
    } catch (scrapeErr) {
      console.warn("Could not scrape Suno page metadata:", scrapeErr);
    }
  }
  let finalAudioUrl = "";
  let blobPathname;
  let audioSuccess = false;
  const audioBuffer = await fetchUrlBuffer(audioUrlToDownload);
  if (audioBuffer) {
    audioSuccess = true;
    if (isExternalAudioUploadConfigured()) {
      finalAudioUrl = await uploadAudioBufferToExternalServer(
        audioBuffer,
        `${trackId}.mp3`,
        "audio/mpeg"
      );
    } else if (isBlobConfigured()) {
      const uploaded = await uploadBufferToBlob(`tracks/${trackId}.mp3`, audioBuffer, "audio/mpeg");
      finalAudioUrl = uploaded.url;
      blobPathname = uploaded.pathname;
    } else {
      ensureLocalDirs();
      const audioFilename = `${trackId}.mp3`;
      fs.writeFileSync(path.resolve(TRACKS_DIR, audioFilename), audioBuffer);
      finalAudioUrl = `/uploads/tracks/${audioFilename}`;
    }
  } else {
    const fallbackAudioStreams = [
      "https://cdn.pixabay.com/download/audio/2022/01/18/audio_d0a13f69d2.mp3?filename=lofi-study-112191.mp3",
      "https://cdn.pixabay.com/download/audio/2022/05/27/audio_1808fbf07a.mp3?filename=lofi-study-112191.mp3",
      "https://cdn.pixabay.com/download/audio/2021/09/06/audio_8842c89f5d.mp3?filename=chill-lofi-song-8441.mp3"
    ];
    finalAudioUrl = fallbackAudioStreams[Math.floor(Math.random() * fallbackAudioStreams.length)];
  }
  let finalCoverUrl = "";
  if (coverUrlToDownload) {
    const coverBuffer = await fetchUrlBuffer(coverUrlToDownload);
    if (coverBuffer) {
      if (isBlobConfigured()) {
        const uploadedCover = await uploadBufferToBlob(`covers/${trackId}.png`, coverBuffer, "image/png");
        finalCoverUrl = uploadedCover.url;
      } else if (!process.env.VERCEL && !process.env.NETLIFY) {
        ensureLocalDirs();
        const coverFilename = `${trackId}.png`;
        fs.writeFileSync(path.resolve(COVERS_DIR, coverFilename), coverBuffer);
        finalCoverUrl = `/uploads/covers/${coverFilename}`;
      } else {
        finalCoverUrl = coverUrlToDownload;
      }
    }
  }
  if (!finalCoverUrl || finalCoverUrl.includes("suno.ai")) {
    const fallbackImages = [
      "https://images.unsplash.com/photo-1518709268805-4e9042af9f23?w=800&auto=format&fit=crop&q=80",
      "https://images.unsplash.com/photo-1507676184212-d03ab07a01bf?w=800&auto=format&fit=crop&q=80",
      "https://images.unsplash.com/photo-1508700115892-45ecd05ae2ad?w=800&auto=format&fit=crop&q=80"
    ];
    finalCoverUrl = fallbackImages[Math.floor(Math.random() * fallbackImages.length)];
  }
  const finalTitle = scrapedTitle || (uuid ? `Suno Composition #${uuid.substring(0, 8)}` : "Composi\xE7\xE3o Suno AI");
  const newSong = {
    id: trackId,
    title: finalTitle,
    artist: "Suno AI & Studio",
    album: "Suno Transmiss\xE3o Direta",
    audioUrl: finalAudioUrl,
    coverUrl: finalCoverUrl,
    ...blobPathname ? { blobPathname } : {},
    sourceUrl: cleanUrl,
    sunoId: uuid || null,
    stylePrompt: scrapedTags || customStyle || "Contemporary Art-Pop / Intricate Harmonies, Lush Production",
    mood: mood || "Contemplativo & Vibrante",
    rhythm: rhythm || "Andante Moderno (105 BPM)",
    duration: 120,
    lyrics: scrapedLyrics || "[Instrumental / Suno AI Track]\n\nFaixa importada com sucesso do Suno para a Beto's Radio.",
    nanoBananaPrompt: `Cinematic album cover for '${finalTitle}', intricate art-house vinyl sleeve photography, ethereal lighting, high detail --ar 16:9`,
    createdAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  let savedToSupabase = false;
  if (isSupabaseWriteConfigured()) {
    try {
      await upsertSongToSupabase(newSong);
      savedToSupabase = true;
    } catch (supabaseErr) {
      console.warn("Supabase suno download write fallback:", supabaseErr?.message);
    }
  }
  if (isBlobConfigured()) {
    await saveSongMetadataToBlob(newSong);
  } else if (!savedToSupabase) {
    const songs = loadLocalSongs();
    songs.unshift(newSong);
    saveLocalSongs(songs);
  }
  res.status(200).json({
    success: true,
    song: newSong,
    downloadedLocally: audioSuccess,
    message: audioSuccess ? "M\xFAsica e capa salvas com sucesso!" : "Link Suno integrado ao player com streaming otimizado."
  });
});
apiApp.post(
  "/api/audio/external-upload",
  uploadMemory.single("audio"),
  async (req, res) => {
    if (!isValidAdminRequest(req)) {
      res.status(401).json({
        error: "Sess\xE3o de criador expirada ou inv\xE1lida. Fa\xE7a login novamente na \xC1rea do Criador."
      });
      return;
    }
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: "Arquivo de \xE1udio (campo audio) \xE9 obrigat\xF3rio." });
      return;
    }
    if (!isExternalAudioUploadConfigured()) {
      res.status(503).json({
        error: "Upload externo de \xE1udio n\xE3o configurado no servidor (AUDIO_UPLOAD_URL / AUDIO_UPLOAD_SECRET)."
      });
      return;
    }
    try {
      const url = await uploadAudioBufferToExternalServer(
        file.buffer,
        file.originalname || `track-${Date.now()}.mp3`,
        file.mimetype || "audio/mpeg"
      );
      res.json({ success: true, url });
    } catch (err) {
      console.error("Error forwarding audio to external server:", err);
      res.status(502).json({ error: err?.message || "Falha ao enviar \xE1udio para o servidor externo." });
    }
  }
);
apiApp.post(
  "/api/upload",
  uploadMemory.fields([
    { name: "audio", maxCount: 1 },
    { name: "cover", maxCount: 1 },
    { name: "bandPhoto", maxCount: 1 }
  ]),
  async (req, res) => {
    if (!isValidAdminRequest(req)) {
      res.status(401).json({
        error: "Sess\xE3o de criador expirada ou inv\xE1lida. Fa\xE7a login novamente na \xC1rea do Criador."
      });
      return;
    }
    const files = req.files;
    const body = req.body || {};
    const audioFile = files?.audio?.[0];
    const coverFile = files?.cover?.[0];
    const bandPhotoFile = files?.bandPhoto?.[0];
    if (!audioFile) {
      res.status(400).json({ error: "Arquivo de \xE1udio (MP3/WAV) \xE9 obrigat\xF3rio." });
      return;
    }
    const baseName = path.basename(audioFile.originalname, path.extname(audioFile.originalname));
    const finalTitle = body.title && body.title.trim() ? body.title.trim() : baseName;
    const finalArtist = body.artist && body.artist.trim() ? body.artist.trim() : "Artista Beto's Radio";
    const trackId = `local-${Date.now()}`;
    let audioUrl = "";
    let blobPathname;
    let coverUrl = "https://images.unsplash.com/photo-1518709268805-4e9042af9f23?w=800&auto=format&fit=crop&q=80";
    let bandPhotoUrl;
    try {
      if (isExternalAudioUploadConfigured()) {
        audioUrl = await uploadAudioBufferToExternalServer(
          audioFile.buffer,
          audioFile.originalname || `${trackId}.mp3`,
          audioFile.mimetype || "audio/mpeg"
        );
      } else if (isBlobConfigured()) {
        const audioExt = path.extname(audioFile.originalname) || ".mp3";
        const uploadedAudio = await uploadBufferToBlob(
          `tracks/${Date.now()}-${baseName}${audioExt}`,
          audioFile.buffer,
          audioFile.mimetype || "audio/mpeg"
        );
        audioUrl = uploadedAudio.url;
        blobPathname = uploadedAudio.pathname;
      } else {
        ensureLocalDirs();
        const ext = path.extname(audioFile.originalname) || ".mp3";
        const safeName = `${Date.now()}-${Math.random().toString(36).substring(2, 8)}${ext}`;
        fs.writeFileSync(path.resolve(TRACKS_DIR, safeName), audioFile.buffer);
        audioUrl = `/uploads/tracks/${safeName}`;
      }
      const saveImageAsset = async (file, suffix) => {
        const ext = path.extname(file.originalname) || ".jpg";
        const safeName = `${Date.now()}-${suffix}-${Math.random().toString(36).substring(2, 6)}${ext}`;
        if (isBlobConfigured()) {
          const uploaded = await uploadBufferToBlob(
            `covers/${safeName}`,
            file.buffer,
            file.mimetype || "image/jpeg"
          );
          return uploaded.url;
        }
        if (!process.env.VERCEL && !process.env.NETLIFY) {
          ensureLocalDirs();
          fs.writeFileSync(path.resolve(COVERS_DIR, safeName), file.buffer);
          return `/uploads/covers/${safeName}`;
        }
        const mime = file.mimetype || "image/jpeg";
        return `data:${mime};base64,${file.buffer.toString("base64")}`;
      };
      if (coverFile) {
        coverUrl = await saveImageAsset(coverFile, "cover");
      }
      if (bandPhotoFile) {
        bandPhotoUrl = await saveImageAsset(bandPhotoFile, "band");
      }
    } catch (uploadErr) {
      console.error("Error uploading audio/image assets:", uploadErr);
      res.status(502).json({
        error: uploadErr?.message || "Erro ao enviar arquivos de \xE1udio ou imagem."
      });
      return;
    }
    const newSong = {
      id: trackId,
      title: finalTitle,
      artist: finalArtist,
      album: body.album && body.album.trim() ? body.album.trim() : "Est\xFAdio Original",
      audioUrl,
      coverUrl,
      ...blobPathname ? { blobPathname } : {},
      fileSize: audioFile.size,
      ...bandPhotoUrl ? { bandPhotoUrl } : {},
      stylePrompt: body.stylePrompt && body.stylePrompt.trim() ? body.stylePrompt.trim() : "Indie Chamber Pop / Complex Harmony",
      mood: body.mood && body.mood.trim() ? body.mood.trim() : "Contemplativo & Profundo",
      rhythm: body.rhythm && body.rhythm.trim() ? body.rhythm.trim() : "Moderato (100 BPM)",
      duration: Number(body.duration) > 0 ? Math.round(Number(body.duration)) : 120,
      lyrics: body.lyrics && body.lyrics.trim() ? body.lyrics.trim() : "[\xC1udio Carregado com Sucesso]",
      nanoBananaPrompt: body.nanoBananaPrompt && body.nanoBananaPrompt.trim() ? body.nanoBananaPrompt.trim() : `Band portrait in analog vintage format for ${finalTitle} --ar 16:9`,
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    if (isSupabaseConfigured() && !isSupabaseWriteConfigured() && !isBlobConfigured()) {
      res.status(403).json({
        error: `Upload bloqueado: Supabase conectado apenas em leitura (role atual: ${getSupabaseKeyRole()}). Configure SUPABASE_SERVICE_ROLE_KEY (chave service_role) ou SUPABASE_SECRET_KEY nos Secrets.`
      });
      return;
    }
    let savedToSupabase = false;
    if (isSupabaseWriteConfigured()) {
      try {
        await upsertSongToSupabase(newSong);
        savedToSupabase = true;
      } catch (supabaseErr) {
        console.error("Supabase upload write error:", supabaseErr?.message);
        if (!isBlobConfigured()) {
          res.status(500).json({
            error: supabaseErr?.message || "Erro ao gravar faixa nas tabelas do Supabase."
          });
          return;
        }
      }
    }
    if (isBlobConfigured()) {
      await saveSongMetadataToBlob(newSong);
    } else if (!process.env.VERCEL && !process.env.NETLIFY) {
      const songs = loadLocalSongs();
      songs.unshift(newSong);
      saveLocalSongs(songs);
    }
    res.status(201).json({ success: true, song: newSong, savedToSupabase });
  }
);
apiApp.post(
  "/api/upload-asset",
  uploadMemory.single("file"),
  async (req, res) => {
    if (!isValidAdminRequest(req)) {
      res.status(401).json({
        error: "Sess\xE3o de criador expirada ou inv\xE1lida. Fa\xE7a login novamente na \xC1rea do Criador."
      });
      return;
    }
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: "Nenhum arquivo enviado." });
      return;
    }
    const folder = req.body?.folder === "tracks" ? "tracks" : "covers";
    const fallbackExt = folder === "tracks" ? ".mp3" : ".jpg";
    const ext = path.extname(file.originalname) || fallbackExt;
    const safeName = `${Date.now()}-${Math.random().toString(36).substring(2, 8)}${ext}`;
    try {
      if (folder === "tracks") {
        if (isExternalAudioUploadConfigured()) {
          const url = await uploadAudioBufferToExternalServer(
            file.buffer,
            file.originalname || safeName,
            file.mimetype || "audio/mpeg"
          );
          res.json({ url });
          return;
        }
        if (isBlobConfigured()) {
          const uploaded = await uploadBufferToBlob(
            `tracks/${safeName}`,
            file.buffer,
            file.mimetype || "audio/mpeg"
          );
          res.json({ url: uploaded.url });
          return;
        }
        ensureLocalDirs();
        fs.writeFileSync(path.resolve(TRACKS_DIR, safeName), file.buffer);
        res.json({ url: `/uploads/tracks/${safeName}` });
        return;
      }
      if (isBlobConfigured()) {
        const uploaded = await uploadBufferToBlob(
          `covers/${safeName}`,
          file.buffer,
          file.mimetype || "image/jpeg"
        );
        res.json({ url: uploaded.url });
        return;
      }
      if (!process.env.VERCEL && !process.env.NETLIFY) {
        ensureLocalDirs();
        fs.writeFileSync(path.resolve(COVERS_DIR, safeName), file.buffer);
        res.json({ url: `/uploads/covers/${safeName}` });
        return;
      }
      const mime = file.mimetype || "image/jpeg";
      res.json({ url: `data:${mime};base64,${file.buffer.toString("base64")}` });
    } catch (err) {
      console.error("Error uploading asset:", err);
      res.status(500).json({ error: err?.message || "Erro ao enviar arquivo." });
    }
  }
);
apiApp.post("/api/gemini/generate-suno", async (req, res) => {
  const { theme, mood, rhythm, romanticFocus, complexityLevel, customDirectives } = req.body || {};
  const ai = getGeminiClient();
  if (!ai) {
    res.status(503).json({
      error: "GEMINI_API_KEY n\xE3o configurada no servidor. Verifique as configura\xE7\xF5es de Secrets."
    });
    return;
  }
  try {
    const systemPrompt = `Voc\xEA \xE9 um dos mais prestigiados poetas l\xEDricos contempor\xE2neos, arranjador erudito e especialista em engenharia de prompt para o Suno AI (v3.5 e v4) e geradores de imagem como Nano Banana / Midjourney.
Sua miss\xE3o: criar composi\xE7\xF5es musicais originais de alt\xEDssimo valor l\xEDrico e narrativo.

DIRETRIZES FUNDAMENTAIS:
1. Temas Complexos e Inteligentes: Filosofia da mente, f\xEDsica te\xF3rica/qu\xE2ntica, arquitetura brutalista/modernista, existencialismo, neuroci\xEAncia, cosmologia, semi\xF3tica.
2. Romances Inteligentes (Romances com densidade): O amor nunca \xE9 clich\xEA. \xC9 retratado com sofistica\xE7\xE3o afetiva, di\xE1logos de alta voltagem intelectual, met\xE1foras sobre entropia, sinapses, gravidade, paradoxos e intimidade honesta desprovida de cinismo.
3. Arranjos Instrumentais Elaborados: Crie comandos de estilo ricos para o Suno com instrumenta\xE7\xE3o detalhada (ex: viol\xF5es de nylon polirr\xEDtmicos, Mellotron, violoncelo processado com arco, bateria em compasso 7/8 ou 5/4, sintetizadores modulares anal\xF3gicos, timbres aveludados, din\xE2mica de crescendo orquestral).
4. Estrutura L\xEDrica Impec\xE1vel: Use tags estruturais precisas para o Suno: [Intro], [Verse 1], [Pre-Chorus], [Chorus], [Verse 2], [Bridge], [Guitar Solo / Instrumental Break], [Chorus], [Outro]. As letras devem ser ricas em rimas internas, m\xE9trica fluida e profundidade.
5. Prompt Visual para Nano Banana: Crie uma descri\xE7\xE3o cinematogr\xE1fica e detalhada para o Nano Banana criar o retrato dos integrantes da banda ou artista, especificando vestimenta, c\xE2meras anal\xF3gicas (Leica M, Hasselblad), ilumina\xE7\xE3o chiaroscuro, estilo e personalidade de cada membro.`;
    const userPrompt = `Gere uma composi\xE7\xE3o completa com os seguintes par\xE2metros:
- Tema Principal / Conceito: ${theme || "Romance Qu\xE2ntico e Entropia das Rela\xE7\xF5es Modernas"}
- Humor / Clima Emocional: ${mood || "Contemplativo, Melanc\xF3lico e Brilhante"}
- Ritmo e Andamento: ${rhythm || "Andante R\xEDtmico (94 BPM, compasso alternado)"}
- Foco em Romance Inteligente: ${romanticFocus ? "Sim, explorar a conex\xE3o entre intelectos, vulnerabilidade e paix\xE3o l\xFAcida" : "Explorar narrativa filos\xF3fica/existencial profunda"}
- N\xEDvel de Complexidade: ${complexityLevel || "M\xE1ximo / Poesia e Harmonia Avan\xE7ada"}
- Diretivas Adicionais do Usu\xE1rio: ${customDirectives || "Foque em l\xEDrica memor\xE1vel e arranjos v\xEDvidos."}

Retorne exclusivamente um JSON v\xE1lido com a seguinte estrutura.`;
    const response = await callGemini(ai, userPrompt, {
      systemInstruction: systemPrompt,
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING },
          synopsis: { type: Type.STRING },
          stylePrompt: { type: Type.STRING },
          lyrics: { type: Type.STRING },
          mood: { type: Type.STRING },
          rhythm: { type: Type.STRING },
          nanoBananaPrompt: { type: Type.STRING },
          bandInfo: {
            type: Type.OBJECT,
            properties: {
              bandName: { type: Type.STRING },
              concept: { type: Type.STRING },
              members: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    name: { type: Type.STRING },
                    role: { type: Type.STRING },
                    visualDescription: { type: Type.STRING }
                  },
                  required: ["name", "role", "visualDescription"]
                }
              }
            },
            required: ["bandName", "concept", "members"]
          }
        },
        required: ["title", "synopsis", "stylePrompt", "lyrics", "mood", "rhythm", "nanoBananaPrompt", "bandInfo"]
      }
    });
    const text = response.text || "{}";
    const parsed = JSON.parse(text);
    res.json({ success: true, composition: parsed });
  } catch (err) {
    console.error("Error generating Suno composition with Gemini:", err);
    res.status(500).json({
      error: "Falha ao gerar composi\xE7\xE3o via Gemini.",
      details: err?.message || String(err)
    });
  }
});
apiApp.post("/api/gemini/generate-band", async (req, res) => {
  const { bandGenre, bandTheme, aestheticStyle, memberCount } = req.body || {};
  const ai = getGeminiClient();
  if (!ai) {
    res.status(503).json({
      error: "GEMINI_API_KEY n\xE3o configurada no servidor."
    });
    return;
  }
  try {
    const prompt = `Crie a identidade visual e os integrantes de uma banda conceitual fict\xEDcia para gerar imagens fotogr\xE1ficas cinematogr\xE1ficas no Nano Banana / Midjourney.
G\xEAnero da Banda: ${bandGenre || "Baroque Math-Pop & Neo-Soul"}
Tema / Conceito: ${bandTheme || "Romance intelectual, est\xE9tica retrofuturista, cafe\xEDna e f\xEDsica qu\xE2ntica"}
Est\xE9tica Visual: ${aestheticStyle || "Editorial Vogue / Chiaroscuro 1970s Kodachrome Film / Streetwear Elegante"}
N\xFAmero de Integrantes: ${memberCount || "3 a 4"}

Retorne um JSON com:
- bandName
- bio
- nanoBananaMainPrompt: prompt em ingl\xEAs pronto para copiar e colar no Nano Banana para gerar o retrato do grupo
- members: array de { name, instrument, personality, lookDescription, nanoBananaSoloPrompt }`;
    const response = await callGemini(ai, prompt, {
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          bandName: { type: Type.STRING },
          bio: { type: Type.STRING },
          nanoBananaMainPrompt: { type: Type.STRING },
          members: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                name: { type: Type.STRING },
                instrument: { type: Type.STRING },
                personality: { type: Type.STRING },
                lookDescription: { type: Type.STRING },
                nanoBananaSoloPrompt: { type: Type.STRING }
              },
              required: ["name", "instrument", "personality", "lookDescription", "nanoBananaSoloPrompt"]
            }
          }
        },
        required: ["bandName", "bio", "nanoBananaMainPrompt", "members"]
      }
    });
    const parsed = JSON.parse(response.text || "{}");
    res.json({ success: true, band: parsed });
  } catch (err) {
    console.error("Error generating band with Gemini:", err);
    res.status(500).json({ error: "Erro ao gerar integrantes da banda.", details: err?.message });
  }
});
apiApp.get("/api/supabase/status", async (req, res) => {
  if (!isValidAdminRequest(req)) {
    res.status(401).json({ error: "Acesso restrito ao criador." });
    return;
  }
  const configured = isSupabaseConfigured();
  if (!configured) {
    res.json({
      configured: false,
      counts: null
    });
    return;
  }
  try {
    const counts = await getSupabaseTableCounts();
    res.json({
      configured: true,
      counts
    });
  } catch (err) {
    console.error("Error checking Supabase status:", err);
    res.status(500).json({
      configured: true,
      counts: null,
      error: err?.message || "Erro ao consultar tabelas no Supabase."
    });
  }
});
apiApp.get("/api/supabase/inspect", async (req, res) => {
  if (!isValidAdminRequest(req)) {
    res.status(401).json({ error: "Acesso restrito ao criador." });
    return;
  }
  if (!isSupabaseConfigured()) {
    res.status(400).json({ error: "Supabase n\xE3o configurado." });
    return;
  }
  try {
    const info = await inspectSupabaseCatalog();
    res.json({ success: true, ...info });
  } catch (err) {
    console.error("Error inspecting Supabase catalog:", err);
    res.status(500).json({ error: err?.message || "Erro ao inspecionar Supabase." });
  }
});
apiApp.get("/api/supabase/sql", (req, res) => {
  if (!isValidAdminRequest(req)) {
    res.status(401).json({ error: "Acesso restrito ao criador." });
    return;
  }
  try {
    const schemaPath = path.resolve(process.cwd(), "supabase", "schema.sql");
    const sql = fs.existsSync(schemaPath) ? fs.readFileSync(schemaPath, "utf-8") : "-- Arquivo supabase/schema.sql n\xE3o encontrado.";
    res.json({ sql });
  } catch (err) {
    res.status(500).json({ error: "N\xE3o foi poss\xEDvel ler supabase/schema.sql." });
  }
});
apiApp.post("/api/supabase/import", async (req, res) => {
  if (!isValidAdminRequest(req)) {
    res.status(401).json({ error: "Sess\xE3o de criador inv\xE1lida ou expirada." });
    return;
  }
  if (!isSupabaseConfigured()) {
    res.status(503).json({
      error: "Supabase n\xE3o configurado. Defina SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY (ou SUPABASE_ANON_KEY) nos Secrets do ambiente."
    });
    return;
  }
  try {
    const { songs: importedSongs, breakdown } = await importSongsFromSupabase();
    if (isBlobConfigured()) {
      const existingSongs = await listSongsFromBlob();
      const existingById = new Map(existingSongs.map((s) => [s.id, s]));
      let importedCount2 = 0;
      let updatedCount2 = 0;
      for (const song of importedSongs) {
        if (existingById.has(song.id)) {
          updatedCount2++;
        } else {
          importedCount2++;
        }
        await saveSongMetadataToBlob(song);
      }
      const mergedSongs2 = await listSongsFromBlob();
      res.json({
        success: true,
        importedCount: importedCount2,
        updatedCount: updatedCount2,
        totalSongs: mergedSongs2.length,
        breakdown,
        songs: mergedSongs2
      });
      return;
    }
    const currentSongs = loadLocalSongs();
    const mergedMap = /* @__PURE__ */ new Map();
    for (const song of currentSongs) {
      mergedMap.set(song.id, song);
    }
    let importedCount = 0;
    let updatedCount = 0;
    for (const song of importedSongs) {
      if (mergedMap.has(song.id)) {
        updatedCount++;
      } else {
        importedCount++;
      }
      mergedMap.set(song.id, song);
    }
    const mergedSongs = Array.from(mergedMap.values()).sort((a, b) => {
      const timeA = a.createdAt ? Date.parse(a.createdAt) : 0;
      const timeB = b.createdAt ? Date.parse(b.createdAt) : 0;
      return timeB - timeA;
    });
    saveLocalSongs(mergedSongs);
    res.json({
      success: true,
      importedCount,
      updatedCount,
      totalSongs: mergedSongs.length,
      breakdown,
      songs: mergedSongs
    });
  } catch (err) {
    console.error("Error importing from Supabase:", err);
    res.status(500).json({
      error: err?.message || "Erro ao importar dados do Supabase."
    });
  }
});
apiApp.post("/api/supabase/export", async (req, res) => {
  if (!isValidAdminRequest(req)) {
    res.status(401).json({ error: "Sess\xE3o de criador inv\xE1lida ou expirada." });
    return;
  }
  if (!isSupabaseConfigured()) {
    res.status(503).json({
      error: "Supabase n\xE3o configurado. Defina SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY nos Secrets do ambiente."
    });
    return;
  }
  try {
    const currentSongs = isBlobConfigured() ? await listSongsFromBlob() : loadLocalSongs();
    const { exportedCount } = await exportSongsToSupabase(currentSongs);
    const counts = await getSupabaseTableCounts();
    res.json({
      success: true,
      exportedCount,
      counts
    });
  } catch (err) {
    console.error("Error exporting to Supabase:", err);
    res.status(500).json({
      error: err?.message || "Erro ao exportar acervo para o Supabase."
    });
  }
});
apiApp.post("/api/supabase/migrate-remote", async (req, res) => {
  if (!isValidAdminRequest(req)) {
    res.status(401).json({ error: "Sess\xE3o de criador inv\xE1lida ou expirada." });
    return;
  }
  if (!isSupabaseWriteConfigured()) {
    res.status(503).json({
      error: "Supabase write key (SUPABASE_SECRET_KEY / SUPABASE_SERVICE_ROLE_KEY) n\xE3o configurada."
    });
    return;
  }
  const rawSource = typeof req.body?.sourceUrl === "string" ? req.body.sourceUrl.trim() : "";
  if (!rawSource || !/^https?:\/\//i.test(rawSource)) {
    res.status(400).json({ error: "Informe uma URL base v\xE1lida (ex: https://betosradioai.ai.studio)." });
    return;
  }
  const baseUrl = rawSource.replace(/\/+$/, "");
  try {
    const catalogRes = await fetch(`${baseUrl}/api/songs`, { cache: "no-store" });
    if (!catalogRes.ok) {
      res.status(502).json({ error: `Falha ao ler ${baseUrl}/api/songs (HTTP ${catalogRes.status}).` });
      return;
    }
    const catalogJson = await catalogRes.json();
    const remoteSongs = Array.isArray(catalogJson.songs) ? catalogJson.songs : [];
    if (remoteSongs.length === 0) {
      res.json({ success: true, migratedCount: 0, message: "Nenhuma m\xFAsica encontrada na origem." });
      return;
    }
    const guessContentType = (urlPath, kind) => {
      const lower = urlPath.toLowerCase();
      if (kind === "audio") {
        if (lower.endsWith(".wav")) return "audio/wav";
        if (lower.endsWith(".ogg")) return "audio/ogg";
        if (lower.endsWith(".m4a")) return "audio/mp4";
        if (lower.endsWith(".flac")) return "audio/flac";
        return "audio/mpeg";
      }
      if (lower.endsWith(".png")) return "image/png";
      if (lower.endsWith(".webp")) return "image/webp";
      return "image/jpeg";
    };
    const migrateAsset = async (assetUrl, folder, fallbackFilename) => {
      if (!assetUrl) return void 0;
      const cleanRaw = assetUrl.trim();
      const isLegacySupabaseAudio = folder === "tracks" && /supabase\.co\/storage\/v1\/object\//i.test(cleanRaw);
      if (!cleanRaw.startsWith("/") && !isLegacySupabaseAudio) return cleanRaw;
      const fullUrl = cleanRaw.startsWith("/") ? `${baseUrl}${cleanRaw}` : cleanRaw;
      const buf = await fetchUrlBuffer(fullUrl);
      if (!buf) {
        return fullUrl;
      }
      const filename = path.basename(cleanRaw.split("?")[0]) || fallbackFilename;
      const contentType = guessContentType(filename, folder === "tracks" ? "audio" : "image");
      if (folder === "tracks" && isExternalAudioUploadConfigured()) {
        return await uploadAudioBufferToExternalServer(buf, filename, contentType);
      }
      if (isBlobConfigured()) {
        const uploaded = await uploadBufferToBlob(`${folder}/${filename}`, buf, contentType);
        return uploaded.url;
      }
      if (!process.env.VERCEL && !process.env.NETLIFY) {
        ensureLocalDirs();
        const targetDir = folder === "tracks" ? TRACKS_DIR : COVERS_DIR;
        fs.writeFileSync(path.resolve(targetDir, filename), buf);
        return `/uploads/${folder}/${filename}`;
      }
      return fullUrl;
    };
    const migratedSongs = [];
    for (const song of remoteSongs) {
      const migratedAudio = await migrateAsset(song.audioUrl, "tracks", `${song.id}.mp3`);
      const migratedCover = await migrateAsset(song.coverUrl, "covers", `${song.id}-cover.jpeg`);
      const migratedBandPhoto = await migrateAsset(song.bandPhotoUrl, "covers", `${song.id}-band.jpeg`);
      migratedSongs.push({
        ...song,
        audioUrl: migratedAudio || song.audioUrl,
        coverUrl: migratedCover || song.coverUrl,
        ...migratedBandPhoto ? { bandPhotoUrl: migratedBandPhoto } : {}
      });
    }
    await exportSongsToSupabase(migratedSongs);
    const localSongs = loadLocalSongs();
    const mergedMap = /* @__PURE__ */ new Map();
    for (const s of localSongs) mergedMap.set(s.id, s);
    for (const s of migratedSongs) mergedMap.set(s.id, s);
    saveLocalSongs(
      Array.from(mergedMap.values()).sort((a, b) => {
        const tA = a.createdAt ? Date.parse(a.createdAt) : 0;
        const tB = b.createdAt ? Date.parse(b.createdAt) : 0;
        return tB - tA;
      })
    );
    const counts = await getSupabaseTableCounts();
    res.json({
      success: true,
      migratedCount: migratedSongs.length,
      counts,
      songs: migratedSongs.map((s) => ({ id: s.id, title: s.title, audioUrl: s.audioUrl, coverUrl: s.coverUrl }))
    });
  } catch (err) {
    console.error("Error migrating remote catalog to Supabase:", err);
    res.status(500).json({ error: err?.message || "Erro ao migrar cat\xE1logo remoto." });
  }
});

// api/index.ts
var index_default = apiApp;
export {
  index_default as default
};
