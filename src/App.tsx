import React, { useState, useEffect, useRef, useMemo } from 'react';
import { Song, BandInfo } from './types/song';
import { StationHeader } from './components/StationHeader';
import { TopPlayer } from './components/TopPlayer';
import { LyricsDisplay } from './components/LyricsDisplay';
import { PlaylistDrawer } from './components/PlaylistDrawer';
import { CastModal } from './components/CastModal';
import { CreatorLoginModal } from './components/CreatorLoginModal';
import { AdminPanelModal } from './components/AdminPanelModal';
import { useAdmin } from './context/AdminContext';
import { generateAutomaticLyrics } from './utils/lyricGenerator';
import { loadCachedDurations, probeAudioDuration, saveCachedDuration } from './utils/audioDuration';
import { useYouTubeCast } from './hooks/useYouTubeCast';
import {
  getAudioStorageConfig,
  isSupabaseStorageUrl,
  mapExternalListedTracksToSongs,
  mergeExternalTracksWithMetadata,
  resolveAudioUrl,
  resolvePlayableAudioUrl,
  type ExternalTracksListResponse,
} from './config/audioStorage';

function getAbsoluteArtworkUrl(url?: string): string {
  const fallback = `${window.location.origin}/logo.jpg`;
  if (!url) return fallback;
  try {
    return new URL(url, window.location.origin).href;
  } catch {
    return fallback;
  }
}

function inferImageMimeType(url: string): string | undefined {
  const clean = url.split('?')[0].toLowerCase();
  if (clean.endsWith('.png')) return 'image/png';
  if (clean.endsWith('.webp')) return 'image/webp';
  if (clean.endsWith('.jpg') || clean.endsWith('.jpeg')) return 'image/jpeg';
  return undefined;
}

function shuffleSongs<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export default function App() {
  const { isAdmin, getAuthHeaders } = useAdmin();
  const [songs, setSongs] = useState<Song[]>([]);
  const [currentSongIndex, setCurrentSongIndex] = useState<number | null>(null);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [duration, setDuration] = useState<number>(0);
  const [volume, setVolume] = useState<number>(0.85);
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [isShuffle, setIsShuffle] = useState<boolean>(false);
  const [isRepeat, setIsRepeat] = useState<boolean>(false);
  const [isRadioMode, setIsRadioMode] = useState<boolean>(true);

  // Like & Share state
  const [likedSongIds, setLikedSongIds] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem('betos_radio_liked_songs');
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });
  const [sharedSongId, setSharedSongId] = useState<string | null>(null);

  // Modals
  const [isCastModalOpen, setIsCastModalOpen] = useState<boolean>(false);
  const [isCreatorLoginOpen, setIsCreatorLoginOpen] = useState<boolean>(false);
  const [isAdminPanelOpen, setIsAdminPanelOpen] = useState<boolean>(false);
  const [songToEditInAdmin, setSongToEditInAdmin] = useState<Song | null>(null);

  // Audio element reference & current track id tracker for background sync
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const currentSongIdRef = useRef<string | null>(null);
  const sessionOrderRef = useRef<string[]>([]);
  const initialDeepLinkHandledRef = useRef<boolean>(false);
  const probedUrlsRef = useRef<Set<string>>(new Set());
  const [resolvedDurations, setResolvedDurations] = useState<Record<string, number>>(() =>
    loadCachedDurations()
  );

  const songsRef = useRef<Song[]>(songs);
  songsRef.current = songs;
  const currentSongIndexRef = useRef<number | null>(currentSongIndex);
  currentSongIndexRef.current = currentSongIndex;
  const isShuffleRef = useRef<boolean>(isShuffle);
  isShuffleRef.current = isShuffle;
  const isRepeatRef = useRef<boolean>(isRepeat);
  isRepeatRef.current = isRepeat;

  const currentSong = currentSongIndex !== null ? songs[currentSongIndex] || null : null;
  currentSongIdRef.current = currentSong?.id ?? null;

  const currentSongRef = useRef<Song | null>(currentSong);
  currentSongRef.current = currentSong;
  const durationRef = useRef<number>(duration);
  durationRef.current = duration;
  const lastMediaSessionPosUpdateRef = useRef<number>(0);
  const lastMediaMetadataKeyRef = useRef<string | null>(null);
  const actionHandlersRegisteredRef = useRef<boolean>(false);
  const handlersBoundWhilePlayingRef = useRef<boolean>(false);
  const lastCountedSongIdRef = useRef<string | null>(null);
  const castModeRef = useRef<string>('none');
  const isSwitchingTrackRef = useRef<boolean>(false);
  const desiredPlayingRef = useRef<boolean>(false);
  const consecutiveErrorsRef = useRef<number>(0);
  const playAttemptIdRef = useRef<number>(0);
  const playbackWatchdogRef = useRef<number | null>(null);
  const prefetchedNextUrlRef = useRef<string | null>(null);
  const volumeRef = useRef<number>(volume);
  volumeRef.current = volume;
  const isMutedRef = useRef<boolean>(isMuted);
  isMutedRef.current = isMuted;
  const cachedShareCoverRef = useRef<{ songId: string; file: File } | null>(null);
  const handlePlayPauseRef = useRef<() => void>(() => {});
  const handleNextRef = useRef<() => void>(() => {});
  const handlePrevRef = useRef<() => void>(() => {});
  const handleSeekRef = useRef<(time: number) => void>(() => {});

  const recordSongPlay = async (songId?: string | null) => {
    if (!songId) return;
    if (lastCountedSongIdRef.current === songId) return;
    lastCountedSongIdRef.current = songId;

    // Optimistic increment
    setSongs((prev) =>
      prev.map((s) => (s.id === songId ? { ...s, plays: (s.plays || 0) + 1 } : s))
    );

    try {
      const res = await fetch(`/api/songs/${encodeURIComponent(songId)}/play`, {
        method: 'POST',
      });
      if (res.ok) {
        const data = await res.json();
        if (typeof data.plays === 'number') {
          setSongs((prev) =>
            prev.map((s) => (s.id === songId ? { ...s, plays: data.plays } : s))
          );
        }
      }
    } catch (err) {
      console.warn('Failed to persist play count:', err);
    }
  };

  // Fetch songs directly from VITE_AUDIO_LIST_URL (listar.php) and merge safe DB metadata
  const fetchSongs = async (preserveCurrentTrack = false) => {
    try {
      const { listUrl, baseUrl } = getAudioStorageConfig();

      const externalFetch = fetch(listUrl, { cache: 'no-store' })
        .then(async (r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return (await r.json()) as ExternalTracksListResponse;
        })
        .catch(async () => {
          const proxyRes = await fetch('/api/external-tracks', { cache: 'no-store' });
          if (!proxyRes.ok) return null;
          const proxyJson = await proxyRes.json();
          return Array.isArray(proxyJson.songs) ? (proxyJson.songs as Song[]) : null;
        });

      const metadataFetch = fetch('/api/songs', { cache: 'no-store' })
        .then(async (r) => {
          if (!r.ok) return [] as Song[];
          const json = await r.json();
          return Array.isArray(json.songs) ? (json.songs as Song[]) : [];
        })
        .catch(() => [] as Song[]);

      const [externalRaw, metadataSongs] = await Promise.all([externalFetch, metadataFetch]);

      let externalSongs: Song[] = [];
      if (Array.isArray(externalRaw)) {
        externalSongs = externalRaw;
      } else if (externalRaw && typeof externalRaw === 'object') {
        externalSongs = mapExternalListedTracksToSongs(externalRaw, baseUrl);
      }

      const mergedSongs = mergeExternalTracksWithMetadata(externalSongs, metadataSongs);

      if (mergedSongs.length > 0 || songsRef.current.length === 0) {
        const cached = loadCachedDurations();
        const nextSongs = mergedSongs.map((song) => {
          const playableUrl = resolveAudioUrl(song.audioUrl, baseUrl);
          const safeCoverUrl =
            song.coverUrl && !isSupabaseStorageUrl(song.coverUrl) ? song.coverUrl : '/logo.jpg';
          return {
            ...song,
            audioUrl: playableUrl,
            coverUrl: safeCoverUrl,
            ...(playableUrl && cached[playableUrl] ? { duration: cached[playableUrl] } : {}),
          };
        });

        let orderedSongs: Song[];
        if (sessionOrderRef.current.length === 0) {
          orderedSongs = shuffleSongs(nextSongs);
          sessionOrderRef.current = orderedSongs.map((s) => s.id);
        } else {
          const orderMap = new Map(sessionOrderRef.current.map((id, idx) => [id, idx]));
          const knownSongs: Song[] = [];
          const newSongs: Song[] = [];
          for (const song of nextSongs) {
            if (orderMap.has(song.id)) {
              knownSongs.push(song);
            } else {
              newSongs.push(song);
            }
          }
          knownSongs.sort((a, b) => (orderMap.get(a.id) ?? 0) - (orderMap.get(b.id) ?? 0));
          orderedSongs = [...newSongs, ...knownSongs];
          sessionOrderRef.current = orderedSongs.map((s) => s.id);
        }

        setSongs(orderedSongs);

        // Support deep-linked shared track (?track=<id>) on initial load
        if (!initialDeepLinkHandledRef.current) {
          initialDeepLinkHandledRef.current = true;
          const params = new URLSearchParams(window.location.search);
          const sharedTrackId = params.get('track');
          if (sharedTrackId) {
            const idx = orderedSongs.findIndex((s) => s.id === sharedTrackId);
            if (idx !== -1) {
              setCurrentSongIndex(idx);
              return;
            }
          }
        }

        if (preserveCurrentTrack && currentSongIdRef.current) {
          const preservedIdx = orderedSongs.findIndex((s) => s.id === currentSongIdRef.current);
          if (preservedIdx !== -1) {
            setCurrentSongIndex(preservedIdx);
          } else {
            setCurrentSongIndex(null);
          }
        }
      }
    } catch (err) {
      console.error('Failed to load songs from external server:', err);
    }
  };

  useEffect(() => {
    fetchSongs(false);

    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        fetchSongs(true);
      }
    }, 15000);

    const handleFocusOrVisible = () => {
      if (document.visibilityState === 'visible') {
        fetchSongs(true);
      }
    };

    window.addEventListener('focus', handleFocusOrVisible);
    document.addEventListener('visibilitychange', handleFocusOrVisible);

    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener('focus', handleFocusOrVisible);
      document.removeEventListener('visibilitychange', handleFocusOrVisible);
    };
  }, []);

  const effectiveLyrics = useMemo(() => {
    if (!currentSong) return '';
    const raw = currentSong.lyrics;
    const isPlaceholder = !raw || 
      raw.includes('[Áudio Carregado Localmente]') || 
      raw.includes('[Instrumental / Suno AI Track]') ||
      raw.includes('[Áudio Carregado Diretamente]') ||
      raw.trim().length < 20;

    if (isPlaceholder) {
      return generateAutomaticLyrics(currentSong.title || '', currentSong.artist || '', currentSong.stylePrompt || '');
    }
    return raw;
  }, [currentSong]);

  // Probe real audio durations sequentially at low priority so it never starves active song playback
  useEffect(() => {
    if (songs.length === 0) return;

    const cached = loadCachedDurations();
    const urlsToProbe = Array.from(
      new Set(
        songs
          .map((s) => s.audioUrl)
          .filter(
            (url): url is string =>
              Boolean(url) && !cached[url] && !probedUrlsRef.current.has(url)
          )
      )
    );

    if (urlsToProbe.length === 0) return;

    let cancelled = false;
    const queue = [...urlsToProbe];

    const runSequential = async () => {
      // Wait briefly so initial page load & immediate user clicks get full network/decoder priority
      await new Promise((r) => window.setTimeout(r, 2500));

      while (!cancelled && queue.length > 0) {
        // Yield while active track is still buffering/starting
        while (
          !cancelled &&
          desiredPlayingRef.current &&
          audioRef.current &&
          (isSwitchingTrackRef.current || audioRef.current.readyState < 3)
        ) {
          await new Promise((r) => window.setTimeout(r, 500));
        }
        if (cancelled) break;

        const url = queue.shift();
        if (!url) break;
        probedUrlsRef.current.add(url);
        const measured = await probeAudioDuration(url);
        if (cancelled || !measured || measured <= 0) continue;

        saveCachedDuration(url, measured);
        setResolvedDurations((prev) => (prev[url] === measured ? prev : { ...prev, [url]: measured }));
        setSongs((prev) =>
          prev.map((s) => (s.audioUrl === url ? { ...s, duration: measured } : s))
        );

        await new Promise((r) => window.setTimeout(r, 250));
      }
    };

    void runSequential();

    return () => {
      cancelled = true;
    };
  }, [songs.length]);

  // Smooth frame-accurate time tracking while playing for teleprompter & countdown
  useEffect(() => {
    if (!isPlaying) return;
    let rafId = 0;

    const tick = () => {
      if (audioRef.current) {
        setCurrentTime(audioRef.current.currentTime);
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isPlaying, currentSong?.id]);

  const setAudioSourceNormalized = (
    audio: HTMLAudioElement,
    rawUrl?: string | null
  ): string => {
    const normalizedUrl = resolveAudioUrl(rawUrl);
    if (!normalizedUrl) {
      audio.removeAttribute('data-loaded-url');
      audio.removeAttribute('src');
      audio.load();
      return '';
    }
    if (
      audio.getAttribute('data-loaded-url') !== normalizedUrl ||
      audio.getAttribute('src') !== normalizedUrl
    ) {
      audio.setAttribute('data-loaded-url', normalizedUrl);
      audio.src = normalizedUrl;
      audio.load();
    }
    return normalizedUrl;
  };

  // Handle initial/deep-link Audio source setup without overriding synchronous click/ended playback
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

    if (currentSong?.audioUrl) {
      syncMediaSessionMetadata(currentSong);
      const prevLoaded = audio.getAttribute('data-loaded-url');
      const playableUrl = setAudioSourceNormalized(audio, currentSong.audioUrl);
      if (playableUrl && prevLoaded !== playableUrl) {
        setCurrentTime(0);
        setDuration(resolvedDurations[playableUrl] ?? currentSong.duration ?? 0);
        if (desiredPlayingRef.current && castModeRef.current !== 'chromecast') {
          isSwitchingTrackRef.current = true;
          attemptAudioPlay(audio);
        }
      }
    } else {
      desiredPlayingRef.current = false;
      isSwitchingTrackRef.current = false;
      syncMediaSessionMetadata(null);
      audio.pause();
      setAudioSourceNormalized(audio, null);
      setCurrentTime(0);
      setDuration(0);
      setIsPlaying(false);
    }
  }, [currentSong?.id, currentSong?.audioUrl]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.muted = isMuted;
    audio.volume = isMuted ? 0 : volume;
  }, [volume, isMuted]);

  const registerMediaSessionActionHandlers = (force = false) => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    if (actionHandlersRegisteredRef.current && !force) return;
    const ms = navigator.mediaSession;

    const clearActions: MediaSessionAction[] = ['seekbackward', 'seekforward', 'stop'];
    for (const act of clearActions) {
      try {
        ms.setActionHandler(act, null);
      } catch {
        // ignore
      }
    }

    const activeActions: Array<[MediaSessionAction, MediaSessionActionHandler]> = [
      [
        'play',
        () => {
          if (castModeRef.current === 'chromecast') {
            handlePlayPauseRef.current();
            return;
          }
          const audio = audioRef.current;
          if (!currentSongRef.current || !audio || audio.paused) {
            handlePlayPauseRef.current();
            return;
          }
          setIsPlaying(true);
          ms.playbackState = 'playing';
        },
      ],
      [
        'pause',
        () => {
          if (castModeRef.current === 'chromecast') {
            handlePlayPauseRef.current();
            return;
          }
          desiredPlayingRef.current = false;
          isSwitchingTrackRef.current = false;
          const audio = audioRef.current;
          if (audio && !audio.paused) audio.pause();
          setIsPlaying(false);
          ms.playbackState = currentSongRef.current ? 'paused' : 'none';
        },
      ],
      ['previoustrack', () => handlePrevRef.current()],
      ['nexttrack', () => handleNextRef.current()],
      [
        'seekto',
        (details) => {
          if (typeof details.seekTime !== 'number') return;
          const audio = audioRef.current as any;
          if (details.fastSeek && audio && typeof audio.fastSeek === 'function') {
            audio.fastSeek(details.seekTime);
            setCurrentTime(details.seekTime);
            updateMediaSessionPosition(details.seekTime, durationRef.current);
          } else {
            handleSeekRef.current(details.seekTime);
          }
        },
      ],
    ];

    for (const [action, handler] of activeActions) {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // Ignore unsupported actions
      }
    }
    actionHandlersRegisteredRef.current = true;
  };

  const syncMediaSessionMetadata = (song: Song | null) => {
    if (typeof document !== 'undefined') {
      document.title = song
        ? `${song.title} • ${song.artist} — Beto's Radio`
        : "Beto's Radio - Som Retrô-Futurista & Hi-Fi";
      const ogTitle = document.querySelector('meta[property="og:title"]');
      const ogDescription = document.querySelector('meta[property="og:description"]');
      const ogImage = document.querySelector('meta[property="og:image"]');
      const twitterImage = document.querySelector('meta[name="twitter:image"]');
      const rawCover =
        song?.coverUrl && !isSupabaseStorageUrl(song.coverUrl) ? song.coverUrl : '/logo.jpg';
      const resolvedCover = getAbsoluteArtworkUrl(rawCover);
      if (ogTitle) {
        ogTitle.setAttribute('content', "Beto's Radio - Rádio com poder IA");
      }
      if (ogDescription) {
        ogDescription.setAttribute(
          'content',
          "Beto's Radio - Transmissão musical exclusiva com IA. Desfrute o poder da rádio IA!"
        );
      }
      if (ogImage) ogImage.setAttribute('content', resolvedCover);
      if (twitterImage) twitterImage.setAttribute('content', resolvedCover);
    }

    if (
      typeof navigator === 'undefined' ||
      !('mediaSession' in navigator) ||
      typeof MediaMetadata === 'undefined'
    ) {
      return;
    }

    const ms = navigator.mediaSession;
    if (!song) {
      lastMediaMetadataKeyRef.current = null;
      ms.metadata = null;
      ms.playbackState = 'none';
      return;
    }

    registerMediaSessionActionHandlers();

    const safeCover =
      song.coverUrl && !isSupabaseStorageUrl(song.coverUrl) ? song.coverUrl : '/logo.jpg';
    const resolvedUrl = safeCover.startsWith('data:')
      ? `${window.location.origin}/api/share-cover?track=${encodeURIComponent(song.id)}`
      : getAbsoluteArtworkUrl(safeCover);

    const metadataKey = `${song.id}|${song.title || ''}|${song.artist || ''}|${song.album || ''}|${resolvedUrl}`;
    if (lastMediaMetadataKeyRef.current === metadataKey && ms.metadata) {
      return;
    }

    const buildMetadata = (coverSrc: string) => {
      const artworkType = inferImageMimeType(coverSrc);
      const proxyCover = `${window.location.origin}/api/share-cover?track=${encodeURIComponent(song.id)}`;
      const stationLogo = `${window.location.origin}/logo.jpg`;

      const artwork: MediaImage[] = [
        { src: coverSrc, sizes: '512x512', ...(artworkType ? { type: artworkType } : {}) },
        { src: coverSrc, sizes: '256x256', ...(artworkType ? { type: artworkType } : {}) },
        { src: proxyCover, sizes: '192x192' },
        { src: stationLogo, sizes: '96x96', type: 'image/jpeg' },
      ];

      ms.metadata = new MediaMetadata({
        title: song.title || "Beto's Radio",
        artist: song.artist || "Beto's Radio",
        album: song.album || "Beto's Radio • 104.2 FM",
        artwork,
      });
      lastMediaMetadataKeyRef.current = metadataKey;
    };

    buildMetadata(resolvedUrl);

    // If external cover fails to load/decode, automatically swap lock-screen artwork to same-origin proxy or station logo
    if (typeof Image !== 'undefined' && resolvedUrl !== `${window.location.origin}/logo.jpg`) {
      const probe = new Image();
      probe.onerror = () => {
        if (currentSongIdRef.current !== song.id) return;
        const proxyCover = `${window.location.origin}/api/share-cover?track=${encodeURIComponent(song.id)}`;
        const proxyProbe = new Image();
        proxyProbe.onload = () => {
          if (currentSongIdRef.current === song.id) buildMetadata(proxyCover);
        };
        proxyProbe.onerror = () => {
          if (currentSongIdRef.current === song.id) buildMetadata(`${window.location.origin}/logo.jpg`);
        };
        proxyProbe.src = proxyCover;
      };
      probe.src = resolvedUrl;
    }
  };

  const updateMediaSessionPosition = (pos: number, dur: number) => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    if (typeof ms.setPositionState !== 'function') return;
    const audioDur =
      audioRef.current && Number.isFinite(audioRef.current.duration) && audioRef.current.duration > 0
        ? audioRef.current.duration
        : null;
    const trackFallbackDur =
      currentSongRef.current?.duration && Number.isFinite(currentSongRef.current.duration) && currentSongRef.current.duration > 0
        ? currentSongRef.current.duration
        : dur;
    const realAudioDur = audioDur ?? trackFallbackDur;
    if (!realAudioDur || !Number.isFinite(realAudioDur) || Number.isNaN(realAudioDur) || realAudioDur <= 0) return;
    try {
      ms.setPositionState({
        duration: realAudioDur,
        playbackRate: audioRef.current?.paused ? 0 : audioRef.current?.playbackRate || 1,
        position: Math.min(Math.max(0, Number.isFinite(pos) ? pos : 0), realAudioDur),
      });
    } catch {
      // Ignore transient invalid position values on some browsers
    }
  };

  const applyRealAudioDuration = (rawDuration: number) => {
    if (!rawDuration || isNaN(rawDuration) || rawDuration === Infinity || rawDuration <= 0) return;
    setDuration(rawDuration);
    if (audioRef.current) {
      updateMediaSessionPosition(audioRef.current.currentTime || 0, rawDuration);
    }
    if (currentSong?.audioUrl) {
      const rounded = Math.round(rawDuration);
      saveCachedDuration(currentSong.audioUrl, rounded);
      setResolvedDurations((prev) =>
        prev[currentSong.audioUrl] === rounded ? prev : { ...prev, [currentSong.audioUrl]: rounded }
      );
      setSongs((prev) =>
        prev.map((s) =>
          s.audioUrl === currentSong.audioUrl && s.duration !== rounded
            ? { ...s, duration: rounded }
            : s
        )
      );
    }
  };

  // Audio Event Handlers
  const handleTimeUpdate = () => {
    if (audioRef.current) {
      const audio = audioRef.current;
      if (audio.ended && desiredPlayingRef.current && !isSwitchingTrackRef.current) {
        handleSongEnded();
        return;
      }

      const t = audio.currentTime;
      setCurrentTime(t);

      // Warm up next track metadata/connection in background without CORS fetch errors
      if (t > 4 && audio.readyState >= 3 && songsRef.current.length > 1 && currentSongIndexRef.current !== null) {
        const nextIdx = (currentSongIndexRef.current + 1) % songsRef.current.length;
        const nextUrl = songsRef.current[nextIdx]?.audioUrl;
        if (nextUrl && prefetchedNextUrlRef.current !== nextUrl) {
          prefetchedNextUrlRef.current = nextUrl;
          void probeAudioDuration(nextUrl).then((measured) => {
            if (measured && measured > 0) {
              saveCachedDuration(nextUrl, measured);
            }
          });
        }
      }

      const now = Date.now();
      if (now - lastMediaSessionPosUpdateRef.current >= 1000) {
        lastMediaSessionPosUpdateRef.current = now;
        const d =
          audio.duration && Number.isFinite(audio.duration)
            ? audio.duration
            : durationRef.current;
        updateMediaSessionPosition(t, d);
      }
    }
  };

  const handleLoadedMetadata = () => {
    if (audioRef.current) {
      const d = audioRef.current.duration;
      if (d && !isNaN(d) && d !== Infinity) {
        applyRealAudioDuration(d);
      } else if (currentSong) {
        setDuration(resolvedDurations[currentSong.audioUrl] ?? currentSong.duration ?? 0);
      }
    }
  };

  const handleDurationChange = () => {
    if (audioRef.current) {
      const d = audioRef.current.duration;
      if (d && !isNaN(d) && d !== Infinity) {
        applyRealAudioDuration(d);
      }
    }
  };

  const cast = useYouTubeCast({
    audioRef,
    songs,
    currentSong,
    currentSongIndex,
    onSelectSongIndex: (idx) => {
      setCurrentSongIndex(idx);
    },
    onSyncPlayState: (playing) => {
      setIsPlaying(playing);
    },
    onSyncTime: (time) => {
      setCurrentTime(time);
    },
    onSyncDuration: (dur) => {
      if (dur > 0) setDuration(dur);
    },
    onSongStartedOnCast: (songId) => {
      void recordSongPlay(songId);
    },
    onOpenCastModal: () => {
      setIsCastModalOpen(true);
    },
  });
  castModeRef.current = cast.castMode;

  const ensureAudioOutputSettings = (audio: HTMLAudioElement) => {
    audio.muted = isMutedRef.current;
    audio.volume = isMutedRef.current ? 0 : volumeRef.current;
  };

  const clearPlaybackWatchdog = () => {
    if (playbackWatchdogRef.current !== null) {
      window.clearTimeout(playbackWatchdogRef.current);
      playbackWatchdogRef.current = null;
    }
  };

  const attemptAudioPlay = (audio: HTMLAudioElement) => {
    clearPlaybackWatchdog();
    ensureAudioOutputSettings(audio);
    const attemptId = ++playAttemptIdRef.current;

    playbackWatchdogRef.current = window.setTimeout(() => {
      if (attemptId !== playAttemptIdRef.current) return;
      if (!desiredPlayingRef.current || castModeRef.current === 'chromecast') return;
      if (audio.paused && !audio.error) {
        ensureAudioOutputSettings(audio);
        audio.play().catch(() => {});
      }
    }, 900);

    try {
      const playPromise = audio.play();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise
          .then(() => {
            if (attemptId !== playAttemptIdRef.current) return;
            clearPlaybackWatchdog();
            isSwitchingTrackRef.current = false;
            consecutiveErrorsRef.current = 0;
            ensureAudioOutputSettings(audio);
            setIsPlaying(true);
            if (currentSongRef.current) {
              syncMediaSessionMetadata(currentSongRef.current);
            }
            if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
              navigator.mediaSession.playbackState = 'playing';
            }
          })
          .catch((err) => {
            if (attemptId !== playAttemptIdRef.current) return;
            clearPlaybackWatchdog();
            isSwitchingTrackRef.current = false;

            if (err?.name === 'AbortError') {
              // Transient abort while swapping src/buffering: keep desiredPlayingRef=true so onCanPlay/watchdog resumes
              if (desiredPlayingRef.current && audio.readyState >= 2 && audio.paused) {
                window.setTimeout(() => {
                  if (attemptId === playAttemptIdRef.current && desiredPlayingRef.current && audio.paused) {
                    attemptAudioPlay(audio);
                  }
                }, 200);
              }
              return;
            }

            if (err?.name === 'NotAllowedError') {
              console.warn('Audio autoplay prevented:', err);
              desiredPlayingRef.current = false;
              setIsPlaying(false);
              if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
                navigator.mediaSession.playbackState = currentSongRef.current ? 'paused' : 'none';
              }
              return;
            }

            console.error("[Beto's Radio] Erro ao executar audio.play():", {
              src: audio.getAttribute('src') || audio.currentSrc,
              loadedUrl: audio.getAttribute('data-loaded-url'),
              error: err,
            });
            if (desiredPlayingRef.current && songsRef.current.length > 1 && consecutiveErrorsRef.current < 3) {
              consecutiveErrorsRef.current += 1;
              handleNextRef.current();
            } else {
              desiredPlayingRef.current = false;
              setIsPlaying(false);
              if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
                navigator.mediaSession.playbackState = 'paused';
              }
            }
          });
      } else {
        clearPlaybackWatchdog();
        isSwitchingTrackRef.current = false;
      }
    } catch (err) {
      clearPlaybackWatchdog();
      isSwitchingTrackRef.current = false;
      console.error("[Beto's Radio] Exceção síncrona em audio.play():", err);
    }
  };

  const startPlaybackAtIndex = (idx: number) => {
    const list = songsRef.current;
    if (idx < 0 || idx >= list.length) return;
    const targetSong = list[idx];
    if (!targetSong?.audioUrl) return;

    if (idx === currentSongIndexRef.current) {
      lastCountedSongIdRef.current = null;
    }

    currentSongIndexRef.current = idx;
    currentSongRef.current = targetSong;
    currentSongIdRef.current = targetSong.id;
    setCurrentSongIndex(idx);
    setCurrentTime(0);
    setDuration(resolvedDurations[targetSong.audioUrl] ?? targetSong.duration ?? 0);

    syncMediaSessionMetadata(targetSong);

    if (castModeRef.current === 'chromecast') {
      desiredPlayingRef.current = true;
      setIsPlaying(true);
      cast.castSelectSong(targetSong);
      return;
    }

    const audio = audioRef.current;
    if (!audio) return;

    isSwitchingTrackRef.current = true;
    desiredPlayingRef.current = true;
    setIsPlaying(true);
    ensureAudioOutputSettings(audio);

    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      navigator.mediaSession.playbackState = 'playing';
    }

    const prevLoaded = audio.getAttribute('data-loaded-url');
    const playableUrl = setAudioSourceNormalized(audio, targetSong.audioUrl);
    if (!playableUrl) {
      console.error("[Beto's Radio] URL de áudio inválida para reprodução:", targetSong.title);
      return;
    }
    if (prevLoaded === playableUrl) {
      audio.currentTime = 0;
    }

    attemptAudioPlay(audio);
  };

  const handlePlayPause = () => {
    if (cast.castMode === 'chromecast') {
      if (!currentSongRef.current && songsRef.current.length > 0) {
        startPlaybackAtIndex(0);
        return;
      }
      if (cast.castPlayPause()) return;
    }

    const audio = audioRef.current;
    if (!audio) return;

    if (!currentSongRef.current) {
      if (songsRef.current.length > 0) {
        startPlaybackAtIndex(0);
      }
      return;
    }

    if (!audio.paused) {
      clearPlaybackWatchdog();
      playAttemptIdRef.current += 1;
      desiredPlayingRef.current = false;
      isSwitchingTrackRef.current = false;
      audio.pause();
      setIsPlaying(false);
    } else {
      desiredPlayingRef.current = true;
      ensureAudioOutputSettings(audio);
      const prevLoaded = audio.getAttribute('data-loaded-url');
      const playableUrl = setAudioSourceNormalized(audio, currentSongRef.current.audioUrl);
      if (!playableUrl) {
        console.error("[Beto's Radio] URL de áudio inválida ao retomar:", currentSongRef.current.title);
        return;
      }
      if (prevLoaded !== playableUrl) {
        isSwitchingTrackRef.current = true;
      }
      syncMediaSessionMetadata(currentSongRef.current);
      setIsPlaying(true);
      attemptAudioPlay(audio);
    }
  };

  const handleNext = () => {
    const list = songsRef.current;
    if (list.length === 0) return;
    const curIdx = currentSongIndexRef.current;
    if (curIdx === null) {
      const startIdx = isShuffleRef.current ? Math.floor(Math.random() * list.length) : 0;
      startPlaybackAtIndex(startIdx);
      return;
    }
    let nextIdx: number;
    if (isShuffleRef.current && list.length > 1) {
      do {
        nextIdx = Math.floor(Math.random() * list.length);
      } while (nextIdx === curIdx);
    } else {
      nextIdx = (curIdx + 1) % list.length;
    }
    if (nextIdx === curIdx) lastCountedSongIdRef.current = null;
    startPlaybackAtIndex(nextIdx);
  };

  const handlePrev = () => {
    const list = songsRef.current;
    if (list.length === 0) return;
    const curIdx = currentSongIndexRef.current;
    if (curIdx === null) {
      startPlaybackAtIndex(0);
      return;
    }
    if (cast.castMode === 'chromecast') {
      if (currentTime > 3) {
        cast.castSeek(0);
        return;
      }
      const prevIdx = (curIdx - 1 + list.length) % list.length;
      startPlaybackAtIndex(prevIdx);
      return;
    }

    const actualTime = audioRef.current ? audioRef.current.currentTime : currentTime;
    if (actualTime > 3 && audioRef.current) {
      audioRef.current.currentTime = 0;
      setCurrentTime(0);
      updateMediaSessionPosition(0, durationRef.current);
      if (audioRef.current.paused) {
        attemptAudioPlay(audioRef.current);
      }
      return;
    }
    const prevIdx = (curIdx - 1 + list.length) % list.length;
    startPlaybackAtIndex(prevIdx);
  };

  const handleSongEnded = () => {
    lastCountedSongIdRef.current = null;
    if (isRepeatRef.current && audioRef.current && currentSongRef.current?.audioUrl) {
      isSwitchingTrackRef.current = true;
      desiredPlayingRef.current = true;
      audioRef.current.currentTime = 0;
      setCurrentTime(0);
      setIsPlaying(true);
      attemptAudioPlay(audioRef.current);
    } else {
      handleNext();
    }
  };

  const handleSeek = (time: number) => {
    if (!currentSongRef.current) return;
    if (cast.castMode === 'chromecast' && cast.castSeek(time)) {
      return;
    }
    if (audioRef.current) {
      audioRef.current.currentTime = time;
      setCurrentTime(time);
      const d =
        audioRef.current.duration && Number.isFinite(audioRef.current.duration)
          ? audioRef.current.duration
          : durationRef.current;
      updateMediaSessionPosition(time, d);
    }
  };

  handlePlayPauseRef.current = handlePlayPause;
  handleNextRef.current = handleNext;
  handlePrevRef.current = handlePrev;
  handleSeekRef.current = handleSeek;

  // Media Session API: show player + album cover on mobile lock screens and handle lock-screen controls
  useEffect(() => {
    syncMediaSessionMetadata(currentSong);
  }, [
    currentSong?.id,
    currentSong?.title,
    currentSong?.artist,
    currentSong?.album,
    currentSong?.coverUrl,
  ]);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    navigator.mediaSession.playbackState = !currentSong
      ? 'none'
      : isPlaying
        ? 'playing'
        : 'paused';

    if (currentSong && audioRef.current) {
      const d =
        audioRef.current.duration && Number.isFinite(audioRef.current.duration)
          ? audioRef.current.duration
          : durationRef.current;
      updateMediaSessionPosition(audioRef.current.currentTime || 0, d);
    }
  }, [isPlaying, currentSong?.id]);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    registerMediaSessionActionHandlers(true);
    const ms = navigator.mediaSession;
    const actions: MediaSessionAction[] = ['play', 'pause', 'previoustrack', 'nexttrack', 'seekto'];

    return () => {
      actionHandlersRegisteredRef.current = false;
      for (const action of actions) {
        try {
          ms.setActionHandler(action, null);
        } catch {
          // ignore
        }
      }
    };
  }, []);

  const handleSelectSong = (song: Song) => {
    const idx = songsRef.current.findIndex((s) => s.id === song.id);
    if (idx !== -1) {
      startPlaybackAtIndex(idx);
    }
  };

  const handleDeleteSong = async (id: string) => {
    if (!isAdmin) {
      setIsCreatorLoginOpen(true);
      return;
    }
    try {
      await fetch(`/api/songs/${id}`, {
        method: 'DELETE',
        headers: getAuthHeaders(),
      });
      const updated = songs.filter((s) => s.id !== id);
      sessionOrderRef.current = sessionOrderRef.current.filter((itemId) => itemId !== id);
      setSongs(updated);
      if (currentSong?.id === id) {
        setCurrentSongIndex(null);
        setIsPlaying(false);
      }
    } catch (err) {
      console.error('Failed to delete song:', err);
    }
  };

  const handleSongAdded = (newSong: Song, playNow: boolean) => {
    const nextList = [newSong, ...songsRef.current];
    sessionOrderRef.current = [
      newSong.id,
      ...sessionOrderRef.current.filter((id) => id !== newSong.id),
    ];
    songsRef.current = nextList;
    setSongs(nextList);
    if (playNow) {
      startPlaybackAtIndex(0);
    }
  };

  const handleToggleLike = async (songId: string) => {
    const alreadyLiked = likedSongIds.includes(songId);
    const action = alreadyLiked ? 'unlike' : 'like';
    const delta = alreadyLiked ? -1 : 1;

    const nextLikedIds = alreadyLiked
      ? likedSongIds.filter((id) => id !== songId)
      : [...likedSongIds, songId];

    setLikedSongIds(nextLikedIds);
    try {
      localStorage.setItem('betos_radio_liked_songs', JSON.stringify(nextLikedIds));
    } catch {
      // ignore storage errors
    }

    // Optimistic UI update
    setSongs((prev) =>
      prev.map((s) => (s.id === songId ? { ...s, likes: Math.max(0, (s.likes || 0) + delta) } : s))
    );

    try {
      const res = await fetch(`/api/songs/${encodeURIComponent(songId)}/like`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      if (res.ok) {
        const data = await res.json();
        if (typeof data.likes === 'number') {
          setSongs((prev) =>
            prev.map((s) => (s.id === songId ? { ...s, likes: data.likes } : s))
          );
        }
      }
    } catch (err) {
      console.error('Failed to persist like:', err);
    }
  };

  // Pre-cache active song's album cover File in background so navigator.share never awaits fetch inside click gesture
  useEffect(() => {
    const song = currentSong;
    if (!song?.id) {
      cachedShareCoverRef.current = null;
      return;
    }
    let cancelled = false;
    fetch(`/api/share-cover?track=${encodeURIComponent(song.id)}`)
      .then((res) => (res.ok ? res.blob() : null))
      .then((blob) => {
        if (cancelled || !blob || blob.size === 0) return;
        const mime = blob.type && blob.type.startsWith('image/') ? blob.type : 'image/jpeg';
        const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg';
        const safeSlug =
          (song.title || 'capa')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 40) || 'musica';
        cachedShareCoverRef.current = {
          songId: song.id,
          file: new File([blob], `${safeSlug}.${ext}`, { type: mime }),
        };
      })
      .catch(() => {
        // ignore background cover prefetch error
      });
    return () => {
      cancelled = true;
    };
  }, [currentSong?.id]);

  const copyShareTextFallback = async (textToCopy: string): Promise<boolean> => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(textToCopy);
        return true;
      }
    } catch {
      // fall through to execCommand fallback
    }

    try {
      const textarea = document.createElement('textarea');
      textarea.value = textToCopy;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.top = '-9999px';
      textarea.style.left = '-9999px';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(textarea);
      return ok;
    } catch {
      return false;
    }
  };

  const handleShareSong = async (song: Song) => {
    const shareUrl = `${window.location.origin}/api/share?track=${encodeURIComponent(song.id)}`;
    const shareTitle = "Beto's Radio - Rádio com poder IA";
    const shareText =
      "Beto's Radio - Rádio com poder IA - Beto's Radio - Transmissão musical exclusiva com IA. Desfrute o poder da rádio IA!";

    const markShared = () => {
      setSharedSongId(song.id);
      setTimeout(() => setSharedSongId((prev) => (prev === song.id ? null : prev)), 2200);
    };

    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      const preCachedFile =
        cachedShareCoverRef.current?.songId === song.id ? cachedShareCoverRef.current.file : null;
      const canAttachFile =
        Boolean(preCachedFile) &&
        typeof navigator.canShare === 'function' &&
        navigator.canShare({ files: [preCachedFile!] });

      try {
        if (canAttachFile && preCachedFile) {
          await navigator.share({
            title: shareTitle,
            text: `${shareText}\n${shareUrl}`,
            url: shareUrl,
            files: [preCachedFile],
          });
        } else {
          // Call navigator.share synchronously (no network fetch before it) so user gesture is never lost on Android/iOS
          await navigator.share({
            title: shareTitle,
            text: shareText,
            url: shareUrl,
          });
        }
        markShared();
        return;
      } catch (err: any) {
        if (err?.name === 'AbortError') return;
        // If sharing with attached file was rejected by a specific target, fall back cleanly to clipboard copy
      }
    }

    const copied = await copyShareTextFallback(`${shareText}\n${shareUrl}`);
    if (copied) {
      markShared();
    }
  };

  // Save LRC synced lyrics directly to Supabase/backend (Creator mode)
  const handleSaveSyncedLyrics = async (songId: string, syncedLrcLyrics: string) => {
    const res = await fetch(`/api/songs/${encodeURIComponent(songId)}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
      },
      body: JSON.stringify({ lyrics: syncedLrcLyrics }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'Falha ao salvar letra sincronizada.');
    }
    const data = await res.json();
    if (data.song) {
      setSongs((prev) => prev.map((s) => (s.id === songId ? data.song : s)));
    } else {
      setSongs((prev) =>
        prev.map((s) => (s.id === songId ? { ...s, lyrics: syncedLrcLyrics } : s))
      );
    }
  };

  // Creator Area handler
  const handleOpenCreatorArea = () => {
    if (isAdmin) {
      setIsAdminPanelOpen(true);
    } else {
      setIsCreatorLoginOpen(true);
    }
  };

  return (
    <div className="min-h-screen bg-[#08090d] text-white flex flex-col justify-between selection:bg-purple-500 selection:text-white">
      {/* Hidden audio element */}
      <audio
        ref={audioRef}
        onTimeUpdate={handleTimeUpdate}
        onLoadedMetadata={handleLoadedMetadata}
        onDurationChange={handleDurationChange}
        onCanPlay={() => {
          const audio = audioRef.current;
          if (!audio) return;
          ensureAudioOutputSettings(audio);
          if (desiredPlayingRef.current && audio.paused && castModeRef.current !== 'chromecast') {
            attemptAudioPlay(audio);
          }
        }}
        onStalled={() => {
          const audio = audioRef.current;
          if (!audio) return;
          if (desiredPlayingRef.current && audio.paused && castModeRef.current !== 'chromecast') {
            attemptAudioPlay(audio);
          }
        }}
        onEnded={handleSongEnded}
        onPlay={() => {
          if (audioRef.current) {
            ensureAudioOutputSettings(audioRef.current);
          }
          setIsPlaying(true);
          syncMediaSessionMetadata(currentSongRef.current);
          if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
            navigator.mediaSession.playbackState = 'playing';
          }
          if (audioRef.current) {
            const d =
              audioRef.current.duration && Number.isFinite(audioRef.current.duration)
                ? audioRef.current.duration
                : durationRef.current;
            updateMediaSessionPosition(audioRef.current.currentTime || 0, d);
          }
        }}
        onPlaying={() => {
          clearPlaybackWatchdog();
          isSwitchingTrackRef.current = false;
          desiredPlayingRef.current = true;
          consecutiveErrorsRef.current = 0;
          if (audioRef.current) {
            ensureAudioOutputSettings(audioRef.current);
          }
          setIsPlaying(true);
          void recordSongPlay(currentSongRef.current?.id);
          if (!handlersBoundWhilePlayingRef.current) {
            handlersBoundWhilePlayingRef.current = true;
            registerMediaSessionActionHandlers(true);
          }
          syncMediaSessionMetadata(currentSongRef.current);
          if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
            navigator.mediaSession.playbackState = 'playing';
          }
          if (audioRef.current) {
            const d =
              audioRef.current.duration && Number.isFinite(audioRef.current.duration)
                ? audioRef.current.duration
                : durationRef.current;
            updateMediaSessionPosition(audioRef.current.currentTime || 0, d);
          }
        }}
        onPause={() => {
          // Ignore transient pause events emitted while replacing audio.src or when track ends naturally
          if (
            isSwitchingTrackRef.current ||
            audioRef.current?.ended ||
            (desiredPlayingRef.current && audioRef.current && audioRef.current.readyState === 0)
          ) {
            return;
          }
          clearPlaybackWatchdog();
          desiredPlayingRef.current = false;
          setIsPlaying(false);
          if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
            navigator.mediaSession.playbackState = currentSongRef.current ? 'paused' : 'none';
          }
        }}
        onError={(e) => {
          const audio = e.currentTarget;
          const mediaErr = audio.error;
          console.error("[Beto's Radio] Erro ao carregar/reproduzir arquivo de áudio:", {
            src: audio.getAttribute('src') || audio.currentSrc,
            loadedUrl: audio.getAttribute('data-loaded-url'),
            code: mediaErr?.code ?? null,
            message: mediaErr?.message || 'Arquivo inexistente ou formato inválido',
          });
          clearPlaybackWatchdog();
          isSwitchingTrackRef.current = false;
          if (desiredPlayingRef.current && songsRef.current.length > 1 && consecutiveErrorsRef.current < 3) {
            consecutiveErrorsRef.current += 1;
            handleNext();
          } else {
            desiredPlayingRef.current = false;
            setIsPlaying(false);
          }
        }}
        preload="auto"
        playsInline
        {...({ 'x-webkit-airplay': 'allow' } as Record<string, string>)}
      />

      {/* Main Container */}
      <div className="w-full max-w-7xl mx-auto px-4 sm:px-6 py-6 md:py-8 flex-1 flex flex-col">
        {/* Top Header Bar (Only Cast and Área do Criador buttons) */}
        <StationHeader
          onOpenCast={cast.handleCastButtonClick}
          onPrepareCast={cast.prepareCast}
          onOpenCreatorArea={handleOpenCreatorArea}
          isCreatorMode={isAdmin}
          isCastActive={cast.isCastActive}
          connectedDeviceName={cast.connectedDeviceName}
          trackCount={songs.length}
        />

        {/* Top Hero Audio Player */}
        <div className="mb-6">
          <TopPlayer
            currentSong={currentSong}
            isPlaying={isPlaying}
            currentTime={currentTime}
            duration={duration}
            volume={volume}
            isMuted={isMuted}
            isShuffle={isShuffle}
            isRepeat={isRepeat}
            isRadioMode={isRadioMode}
            isCastActive={cast.isCastActive}
            connectedDeviceName={cast.connectedDeviceName}
            onPlayPause={handlePlayPause}
            onPrev={handlePrev}
            onNext={handleNext}
            onSeek={handleSeek}
            onVolumeChange={(val) => {
              setVolume(val);
              setIsMuted(false);
            }}
            onToggleMute={() => setIsMuted(!isMuted)}
            onToggleShuffle={() => setIsShuffle(!isShuffle)}
            onToggleRepeat={() => setIsRepeat(!isRepeat)}
            onToggleRadioMode={() => setIsRadioMode(!isRadioMode)}
            onOpenCast={cast.handleCastButtonClick}
            onPrepareCast={cast.prepareCast}
            onDisconnectCast={cast.handleDisconnectCast}
            onOpenComposer={handleOpenCreatorArea}
            onOpenBandModal={handleOpenCreatorArea}
            isLiked={currentSong ? likedSongIds.includes(currentSong.id) : false}
            isShared={currentSong ? sharedSongId === currentSong.id : false}
            onToggleLike={() => currentSong && handleToggleLike(currentSong.id)}
            onShare={() => currentSong && handleShareSong(currentSong)}
            audioRef={audioRef}
          />
        </div>

        {/* Lower Split: Synchronized Lyrics Teleprompter & Station Playlist */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start flex-1">
          {/* Synchronized Lyrics Teleprompter */}
          <div className="lg:col-span-7 h-full">
            <LyricsDisplay
              lyrics={effectiveLyrics}
              currentTime={currentTime}
              duration={duration}
              isPlaying={isPlaying}
              onSeek={handleSeek}
              title={currentSong?.title}
              artist={currentSong?.artist}
              hasSong={Boolean(currentSong)}
              songId={currentSong?.id}
              isAdmin={isAdmin}
              onSaveSyncedLyrics={handleSaveSyncedLyrics}
            />
          </div>

          {/* Station Playlist & Media Manager */}
          <div className="lg:col-span-5 h-full">
            <PlaylistDrawer
              songs={songs}
              currentSong={currentSong}
              isPlaying={isPlaying}
              currentTime={currentTime}
              activeDuration={duration}
              likedSongIds={likedSongIds}
              sharedSongId={sharedSongId}
              onSelectSong={handleSelectSong}
              onDeleteSong={handleDeleteSong}
              onEditSong={(song) => {
                setSongToEditInAdmin(song);
                if (isAdmin) {
                  setIsAdminPanelOpen(true);
                } else {
                  setIsCreatorLoginOpen(true);
                }
              }}
              onToggleLike={handleToggleLike}
              onShareSong={handleShareSong}
              onRefreshSongs={() => fetchSongs(true)}
              onOpenSunoDownloader={handleOpenCreatorArea}
              onOpenGeminiComposer={handleOpenCreatorArea}
            />
          </div>
        </div>
      </div>

      {/* Footer */}
      <footer className="w-full border-t border-white/5 py-4 px-6 text-center text-xs font-mono-code text-white/40">
        <div className="max-w-7xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-2">
          <span>Rádio AI Studio • Transmissão Automatizada & Inteligência Artificial</span>
          <span className="text-purple-400/80">
            {isAdmin ? '🔒 Modo Criador Ativo' : '🎧 Modo Público (Ouvinte)'} • Gemini 4 Engine
          </span>
        </div>
      </footer>

      {/* Modals */}
      <CastModal
        isOpen={isCastModalOpen}
        onClose={() => {
          setIsCastModalOpen(false);
          cast.clearCastMessages();
        }}
        currentSong={currentSong}
        isPlaying={isPlaying}
        isCastActive={cast.isCastActive}
        castMode={cast.castMode}
        castAvailable={cast.castAvailable}
        castSdkState={cast.castSdkState}
        connectedDeviceName={cast.connectedDeviceName}
        remotePlaybackAvailable={cast.remotePlaybackAvailable}
        audioOutputsCount={cast.audioOutputsCount}
        canSelectAudioOutput={cast.canSelectAudioOutput}
        castVolume={cast.castVolume}
        isCastMuted={cast.isCastMuted}
        isSearching={cast.isSearching}
        isInIframe={cast.isInIframe}
        statusMessage={cast.statusMessage}
        errorMessage={cast.errorMessage}
        onLaunchNativeCast={() => cast.launchNativeCastChooser(false)}
        onSelectAudioOutput={cast.handleSelectAudioOutput}
        onDisconnectCast={cast.handleDisconnectCast}
        onPlayPause={handlePlayPause}
        onPrev={handlePrev}
        onNext={handleNext}
        onCastVolumeChange={cast.handleCastVolumeChange}
        onCastToggleMute={cast.handleCastToggleMute}
      />

      <CreatorLoginModal
        isOpen={isCreatorLoginOpen}
        onClose={() => setIsCreatorLoginOpen(false)}
        onSuccess={() => {
          setIsAdminPanelOpen(true);
        }}
      />

      <AdminPanelModal
        isOpen={isAdminPanelOpen}
        onClose={() => {
          setIsAdminPanelOpen(false);
          setSongToEditInAdmin(null);
        }}
        songs={songs}
        onSongAdded={handleSongAdded}
        onSongUpdated={(updated) => {
          setSongs((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        }}
        initialEditSong={songToEditInAdmin}
        onClearInitialEdit={() => setSongToEditInAdmin(null)}
        onCatalogReplaced={(updatedSongs) => {
          const shuffled = shuffleSongs(updatedSongs);
          sessionOrderRef.current = shuffled.map((s) => s.id);
          setSongs(shuffled);
          setCurrentSongIndex(null);
          setIsPlaying(false);
        }}
        onRefreshSongs={() => fetchSongs(true)}
        onDeleteSong={handleDeleteSong}
        onSelectSong={handleSelectSong}
        currentSong={currentSong}
      />
    </div>
  );
}
