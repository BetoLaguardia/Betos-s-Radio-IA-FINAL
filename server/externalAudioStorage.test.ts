import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchExternalAudioTracks,
  getServerExternalAudioConfig,
  isExternalAudioUploadConfigured,
  parseExternalUploadJson,
  uploadAudioBufferToExternalServer,
} from './externalAudioStorage.ts';

test('server external audio config falls back from AUDIO_* to VITE_AUDIO_* vars', () => {
  const cfg = getServerExternalAudioConfig({
    VITE_AUDIO_LIST_URL: 'https://usafastleilao.com/radio/listar.php',
    VITE_AUDIO_UPLOAD_URL: 'https://usafastleilao.com/radio/musicas/upload.php',
    VITE_AUDIO_UPLOAD_SECRET: 'test-secret',
    VITE_AUDIO_BASE_URL: 'https://usafastleilao.com/radio/musicas/',
  });

  assert.equal(cfg.listUrl, 'https://usafastleilao.com/radio/listar.php');
  assert.equal(cfg.uploadUrl, 'https://usafastleilao.com/radio/musicas/upload.php');
  assert.equal(cfg.uploadSecret, 'test-secret');
  assert.equal(cfg.baseUrl, 'https://usafastleilao.com/radio/musicas');
  assert.equal(isExternalAudioUploadConfigured({
    VITE_AUDIO_UPLOAD_URL: 'https://usafastleilao.com/radio/musicas/upload.php',
    VITE_AUDIO_UPLOAD_SECRET: 'test-secret',
  }), true);
  assert.equal(isExternalAudioUploadConfigured({ AUDIO_UPLOAD_SECRET: '' }), false);
});

test('fetchExternalAudioTracks fetches GET AUDIO_LIST_URL, ignores size_bytes < 1000, and cleans numeric prefixes', async () => {
  let calledUrl = '';
  let calledMethod = '';

  const fakeFetch: typeof fetch = async (input, init) => {
    calledUrl = String(input);
    calledMethod = init?.method || 'GET';
    return new Response(
      JSON.stringify({
        success: true,
        base_url: 'https://usafastleilao.com/radio/musicas/',
        tracks: [
          {
            filename: 'tiny.mp3',
            title: 'Arquivo Vazio',
            artist: "Beto's Radio",
            audio_url: 'https://usafastleilao.com/radio/musicas/tiny.mp3',
            size_bytes: 512,
          },
          {
            filename: '1793240965_cerne_de_terra_vermelha.mp3',
            title: '1793240965 cerne de terra vermelha',
            artist: "Beto's Radio",
            audio_url: 'https://usafastleilao.com/radio/musicas/1793240965_cerne_de_terra_vermelha.mp3',
            size_bytes: 2048000,
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const songs = await fetchExternalAudioTracks({
    fetchImpl: fakeFetch,
    env: {
      AUDIO_LIST_URL: 'https://usafastleilao.com/radio/listar.php',
      AUDIO_BASE_URL: 'https://usafastleilao.com/radio/musicas/',
    },
  });

  assert.equal(calledUrl, 'https://usafastleilao.com/radio/listar.php');
  assert.equal(calledMethod, 'GET');
  assert.equal(songs.length, 1);
  assert.equal(songs[0].title, 'Cerne de terra vermelha');
  assert.equal(
    songs[0].audioUrl,
    'https://usafastleilao.com/radio/musicas/1793240965_cerne_de_terra_vermelha.mp3'
  );
});

test('parseExternalUploadJson validates HTTP status and JSON payload', () => {
  const url = parseExternalUploadJson(
    JSON.stringify({ success: true, url: 'https://usafastleilao.com/radio/musicas/track-9.mp3' }),
    200,
    'https://usafastleilao.com/radio/musicas'
  );
  assert.equal(url, 'https://usafastleilao.com/radio/musicas/track-9.mp3');

  assert.throws(
    () => parseExternalUploadJson('<html>500</html>', 500, 'https://usafastleilao.com/radio/musicas'),
    /Resposta não-JSON/
  );
});

test('uploadAudioBufferToExternalServer sends POST multipart/form-data field audio with X-Upload-Secret', async () => {
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;

  const fakeFetch: typeof fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedInit = init;
    return new Response(
      JSON.stringify({
        success: true,
        url: 'https://usafastleilao.com/radio/musicas/uploaded-track.mp3',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const resultUrl = await uploadAudioBufferToExternalServer(
    Buffer.from('ID3-mock-mp3-data'),
    'minha-musica.mp3',
    'audio/mpeg',
    {
      fetchImpl: fakeFetch,
      env: {
        AUDIO_UPLOAD_URL: 'https://usafastleilao.com/radio/musicas/upload.php',
        AUDIO_UPLOAD_SECRET: 'unit-test-secret',
        AUDIO_BASE_URL: 'https://usafastleilao.com/radio/musicas',
      },
    }
  );

  assert.equal(capturedUrl, 'https://usafastleilao.com/radio/musicas/upload.php');
  assert.equal(capturedInit?.method, 'POST');
  assert.equal((capturedInit?.headers as Record<string, string>)['X-Upload-Secret'], 'unit-test-secret');
  assert.ok(capturedInit?.body instanceof FormData);
  const uploadedEntry = (capturedInit.body as FormData).get('audio');
  assert.ok(uploadedEntry instanceof File);
  assert.equal(uploadedEntry.name, 'minha-musica.mp3');
  assert.equal(resultUrl, 'https://usafastleilao.com/radio/musicas/uploaded-track.mp3');
});
