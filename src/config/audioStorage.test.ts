import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanTrackTitle,
  getAudioStorageConfig,
  isSupabaseStorageUrl,
  mapExternalListedTracksToSongs,
  mergeExternalTracksWithMetadata,
  resolveAudioUploadResponseUrl,
  resolveAudioUrl,
  resolvePlayableAudioUrl,
} from './audioStorage.ts';

test('getAudioStorageConfig reads centralized VITE_AUDIO_* variables including VITE_AUDIO_LIST_URL', () => {
  const cfg = getAudioStorageConfig({
    VITE_AUDIO_LIST_URL: 'https://cdn.example.com/radio/listar.php',
    VITE_AUDIO_UPLOAD_URL: 'https://cdn.example.com/music/upload.php',
    VITE_AUDIO_UPLOAD_SECRET: 'secret-token-123',
    VITE_AUDIO_BASE_URL: 'https://cdn.example.com/music///',
  });

  assert.equal(cfg.listUrl, 'https://cdn.example.com/radio/listar.php');
  assert.equal(cfg.uploadUrl, 'https://cdn.example.com/music/upload.php');
  assert.equal(cfg.uploadSecret, 'secret-token-123');
  assert.equal(cfg.baseUrl, 'https://cdn.example.com/music');
});

test('resolveAudioUrl rewrites supabase.co and betos-radio-media tracks URLs to external musics directory and preserves external URLs', () => {
  assert.equal(
    resolveAudioUrl(
      'https://rjglyhaknpzfdztooxgh.supabase.co/storage/v1/object/public/betos-radio-media/tracks/1793240965_cerne_de_terra_vermelha.mp3'
    ),
    'https://usafastleilao.com/radio/musicas/1793240965_cerne_de_terra_vermelha.mp3'
  );

  assert.equal(
    resolveAudioUrl('https://xyz.supabase.co/storage/v1/object/sign/bucket/faixa-teste.mp3?token=abc123'),
    'https://usafastleilao.com/radio/musicas/faixa-teste.mp3'
  );

  assert.equal(
    resolveAudioUrl('https://usafastleilao.com/radio/musicas/1793240965_cerne_de_terra_vermelha.mp3'),
    'https://usafastleilao.com/radio/musicas/1793240965_cerne_de_terra_vermelha.mp3'
  );
});

test('cleanTrackTitle strips leading timestamp and date-hash prefixes cleanly', () => {
  assert.equal(cleanTrackTitle('1793240965 cerne de terra vermelha'), 'Cerne de terra vermelha');
  assert.equal(
    cleanTrackTitle('20261028 220059 fcf2c6 hiperespaco carmesim'),
    'Hiperespaco carmesim'
  );
  assert.equal(
    cleanTrackTitle(undefined, '20261028_220059_fcf2c6_hiperespaco_carmesim.mp3'),
    'Hiperespaco carmesim'
  );
  assert.equal(cleanTrackTitle('Raios na Madrugada'), 'Raios na Madrugada');
});

test('mapExternalListedTracksToSongs ignores size_bytes < 1000, cleans display title, and normalizes audio_url', () => {
  const songs = mapExternalListedTracksToSongs({
    success: true,
    base_url: 'https://usafastleilao.com/radio/musicas/',
    tracks: [
      {
        filename: 'empty.mp3',
        title: 'Arquivo Vazio',
        artist: "Beto's Radio",
        audio_url: 'https://usafastleilao.com/radio/musicas/empty.mp3',
        size_bytes: 0,
      },
      {
        filename: 'broken.mp3',
        title: 'Quase Vazio',
        artist: "Beto's Radio",
        audio_url: 'https://usafastleilao.com/radio/musicas/broken.mp3',
        size_bytes: 999,
      },
      {
        filename: '1793240965_cerne_de_terra_vermelha.mp3',
        title: '1793240965 cerne de terra vermelha',
        artist: "Beto's Radio",
        audio_url: 'https://usafastleilao.com/radio/musicas/1793240965_cerne_de_terra_vermelha.mp3',
        size_bytes: 3421000,
      },
    ],
  });

  assert.equal(songs.length, 1);
  assert.equal(songs[0].title, 'Cerne de terra vermelha');
  assert.equal(
    songs[0].audioUrl,
    'https://usafastleilao.com/radio/musicas/1793240965_cerne_de_terra_vermelha.mp3'
  );
  assert.equal(songs[0].fileSize, 3421000);
});

test('mergeExternalTracksWithMetadata enriches matched tracks and strips blocked supabase.co/storage URLs', () => {
  const externalSongs = mapExternalListedTracksToSongs({
    success: true,
    tracks: [
      {
        filename: 'raios.mp3',
        title: 'Raios na Madrugada',
        artist: "Beto's Radio",
        audio_url: 'https://usafastleilao.com/radio/musicas/raios.mp3',
        size_bytes: 2500000,
      },
      {
        filename: '1793240965_cerne_de_terra_vermelha.mp3',
        title: '1793240965 cerne de terra vermelha',
        artist: "Beto's Radio",
        audio_url: 'https://usafastleilao.com/radio/musicas/1793240965_cerne_de_terra_vermelha.mp3',
        size_bytes: 3100000,
      },
    ],
  });

  const dbSongs = [
    {
      id: 'db-raios',
      title: 'Raios na Madrugada',
      artist: 'Beto Studio',
      album: 'Álbum 1',
      audioUrl: 'https://abc.supabase.co/storage/v1/object/public/betos-radio-media/raios.mp3',
      coverUrl: 'https://abc.supabase.co/storage/v1/object/public/betos-radio-media/raios.png',
      stylePrompt: 'Rock',
      mood: 'Noite',
      rhythm: '110 BPM',
      duration: 185,
      lyrics: 'Letra oficial...',
      likes: 12,
      plays: 48,
    },
    {
      id: 'db-orphan-blocked',
      title: 'Faixa Antiga Bloqueada',
      artist: 'Beto',
      album: 'Old',
      audioUrl: 'https://abc.supabase.co/storage/v1/object/public/betos-radio-media/old.mp3',
      coverUrl: 'https://abc.supabase.co/storage/v1/object/public/betos-radio-media/old.png',
      stylePrompt: 'Pop',
      mood: 'Calmo',
      rhythm: '90 BPM',
      duration: 120,
      lyrics: '...',
    },
  ];

  const merged = mergeExternalTracksWithMetadata(externalSongs, dbSongs);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].id, 'db-raios');
  assert.equal(merged[0].audioUrl, 'https://usafastleilao.com/radio/musicas/raios.mp3');
  assert.equal(merged[0].coverUrl, '/logo.jpg');
  assert.equal(merged[0].plays, 48);
  assert.equal(merged[1].title, 'Cerne de terra vermelha');
});

test('resolveAudioUploadResponseUrl handles full external URL and relative path against VITE_AUDIO_BASE_URL', () => {
  const direct = resolveAudioUploadResponseUrl(
    { success: true, url: 'https://usafastleilao.com/radio/musicas/faixa-01.mp3' },
    'https://usafastleilao.com/radio/musicas'
  );
  assert.equal(direct, 'https://usafastleilao.com/radio/musicas/faixa-01.mp3');

  const relative = resolveAudioUploadResponseUrl(
    { success: true, url: 'faixa-02.mp3' },
    'https://usafastleilao.com/radio/musicas/'
  );
  assert.equal(relative, 'https://usafastleilao.com/radio/musicas/faixa-02.mp3');
});

test('resolveAudioUploadResponseUrl rejects failed or malformed upload responses', () => {
  assert.throws(
    () => resolveAudioUploadResponseUrl({ success: false, error: 'Unauthorized' }),
    /Unauthorized/
  );
  assert.throws(
    () => resolveAudioUploadResponseUrl({ success: true, url: '' }),
    /não retornou a URL/
  );
});

test('resolvePlayableAudioUrl plays external URLs directly without Supabase Storage signing', () => {
  assert.equal(
    resolvePlayableAudioUrl('https://usafastleilao.com/radio/musicas/song.mp3'),
    'https://usafastleilao.com/radio/musicas/song.mp3'
  );
  assert.equal(
    resolvePlayableAudioUrl('song-rel.mp3', 'https://usafastleilao.com/radio/musicas'),
    'https://usafastleilao.com/radio/musicas/song-rel.mp3'
  );
  assert.equal(
    resolvePlayableAudioUrl('/uploads/tracks/local.mp3'),
    '/uploads/tracks/local.mp3'
  );
});

test('isSupabaseStorageUrl distinguishes legacy Supabase Storage links from external URLs', () => {
  assert.equal(
    isSupabaseStorageUrl('https://abc.supabase.co/storage/v1/object/public/betos-radio-media/tracks/a.mp3'),
    true
  );
  assert.equal(
    isSupabaseStorageUrl('https://usafastleilao.com/radio/musicas/a.mp3'),
    false
  );
});
