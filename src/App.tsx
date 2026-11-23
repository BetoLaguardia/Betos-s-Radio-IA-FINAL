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
  const lastCountedSongIdRef = useRef<string | null>(null);
  const castModeRef = useRef<string>('none');
  const isSwitchingTrackRef = useRef<boolean>(false);
  const desiredPlayingRef = useRef<boolean>(false);
  const consecutiveErrorsRef = useRef<number>(0);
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

  // Fetch songs from server (Supabase / Vercel Blob / local JSON)
  const fetchSongs = async (preserveCurrentTrack = false) => {
    try {
      const res = await fetch('/api/songs', { cache: 'no-store' });
      const data = await res.json();
      if (Array.isArray(data.songs)) {
        const cached = loadCachedDurations();
        const nextSongs = (data.songs as Song[]).map((song) =>
          song.audioUrl && cached[song.audioUrl]
            ? { ...song, duration: cached[song.audioUrl] }
            : song
        );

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
      console.error('Failed to load songs from backend:', err);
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

  // Probe real audio durations in background so every playlist item shows its true length
  useEffect(() => {
    if (songs.length === 0) return;

    const urlsToProbe = Array.from(
      new Set(
        songs
          .map((s) => s.audioUrl)
          .filter(
            (url): url is string =>
              Boolean(url) && !resolvedDurations[url] && !probedUrlsRef.current.has(url)
          )
      )
    );

    if (urlsToProbe.length === 0) return;

    let cancelled = false;
    const queue = [...urlsToProbe];

    const worker = async () => {
      while (!cancelled && queue.length > 0) {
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
      }
    };

    const concurrency = Math.min(3, queue.length);
    for (let i = 0; i < concurrency; i++) {
      void worker();
    }

    return () => {
      cancelled = true;
    };
  }, [songs, resolvedDurations]);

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

  // Handle initial/deep-link Audio source setup without overriding synchronous click/ended playback
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

    if (currentSong?.audioUrl) {
      syncMediaSessionMetadata(currentSong);
      if (audio.getAttribute('data-loaded-url') !== currentSong.audioUrl) {
        audio.setAttribute('data-loaded-url', currentSong.audioUrl);
        audio.src = currentSong.audioUrl;
        setCurrentTime(0);
        setDuration(resolvedDurations[currentSong.audioUrl] ?? currentSong.duration ?? 0);
        if (desiredPlayingRef.current && castModeRef.current !== 'chromecast') {
          isSwitchingTrackRef.current = true;
          audio
            .play()
            .then(() => {
              isSwitchingTrackRef.current = false;
              setIsPlaying(true);
            })
            .catch((err) => {
              isSwitchingTrackRef.current = false;
              if (err?.name === 'AbortError') return;
              console.log('Audio autoplay prevented:', err);
              desiredPlayingRef.current = false;
              setIsPlaying(false);
            });
        }
      }
    } else {
      desiredPlayingRef.current = false;
      isSwitchingTrackRef.current = false;
      syncMediaSessionMetadata(null);
      audio.pause();
      audio.removeAttribute('data-loaded-url');
      audio.removeAttribute('src');
      audio.load();
      setCurrentTime(0);
      setDuration(0);
      setIsPlaying(false);
    }
  }, [currentSong?.id, currentSong?.audioUrl]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.volume = isMuted ? 0 : volume;
  }, [volume, isMuted]);

  const syncMediaSessionMetadata = (song: Song | null) => {
    if (typeof document !== 'undefined') {
      document.title = song
        ? `${song.title} • ${song.artist} — Beto's Radio`
        : "Beto's Radio - Som Retrô-Futurista & Hi-Fi";
      const ogTitle = document.querySelector('meta[property="og:title"]');
      const ogDescription = document.querySelector('meta[property="og:description"]');
      const ogImage = document.querySelector('meta[property="og:image"]');
      const twitterImage = document.querySelector('meta[name="twitter:image"]');
      const resolvedCover = getAbsoluteArtworkUrl(song?.coverUrl || '/logo.jpg');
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
      ms.metadata = null;
      ms.playbackState = 'none';
      return;
    }

    const buildMetadata = (coverSrc: string) => {
      const artworkType = inferImageMimeType(coverSrc);
      const proxyCover = `${window.location.origin}/api/share-cover?track=${encodeURIComponent(song.id)}`;
      const stationLogo = `${window.location.origin}/logo.jpg`;

      const artwork: MediaImage[] = [
        { src: coverSrc, sizes: '512x512', ...(artworkType ? { type: artworkType } : {}) },
        { src: coverSrc, sizes: '256x256', ...(artworkType ? { type: artworkType } : {}) },
        { src: proxyCover, sizes: '192x192', type: 'image/jpeg' },
        { src: proxyCover, sizes: '128x128', type: 'image/jpeg' },
        { src: stationLogo, sizes: '96x96', type: 'image/jpeg' },
      ];

      ms.metadata = new MediaMetadata({
        title: song.title || "Beto's Radio",
        artist: song.artist || "Beto's Radio",
        album: song.album || "Beto's Radio • 104.2 FM",
        artwork,
      });
    };

    const resolvedUrl = song.coverUrl?.startsWith('data:')
      ? `${window.location.origin}/api/share-cover?track=${encodeURIComponent(song.id)}`
      : getAbsoluteArtworkUrl(song.coverUrl || '/logo.jpg');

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
    if (!dur || !Number.isFinite(dur) || Number.isNaN(dur) || dur <= 0) return;
    try {
      ms.setPositionState({
        duration: dur,
        playbackRate: 1,
        position: Math.min(Math.max(0, Number.isFinite(pos) ? pos : 0), dur),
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
      const t = audioRef.current.currentTime;
      setCurrentTime(t);
      const now = Date.now();
      if (now - lastMediaSessionPosUpdateRef.current >= 1000) {
        lastMediaSessionPosUpdateRef.current = now;
        const d =
          audioRef.current.duration && Number.isFinite(audioRef.current.duration)
            ? audioRef.current.duration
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

    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      navigator.mediaSession.playbackState = 'playing';
    }

    if (audio.getAttribute('data-loaded-url') !== targetSong.audioUrl) {
      audio.setAttribute('data-loaded-url', targetSong.audioUrl);
      audio.src = targetSong.audioUrl;
    } else {
      audio.currentTime = 0;
    }

    const playPromise = audio.play();
    if (playPromise && typeof playPromise.then === 'function') {
      playPromise
        .then(() => {
          isSwitchingTrackRef.current = false;
          consecutiveErrorsRef.current = 0;
          setIsPlaying(true);
          syncMediaSessionMetadata(targetSong);
          if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
            navigator.mediaSession.playbackState = 'playing';
          }
        })
        .catch((err) => {
          isSwitchingTrackRef.current = false;
          if (err?.name === 'AbortError') return;
          console.warn('Audio playback blocked/failed:', err);
          desiredPlayingRef.current = false;
          setIsPlaying(false);
          if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
            navigator.mediaSession.playbackState = 'paused';
          }
        });
    } else {
      isSwitchingTrackRef.current = false;
    }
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
      desiredPlayingRef.current = false;
      isSwitchingTrackRef.current = false;
      audio.pause();
      setIsPlaying(false);
    } else {
      desiredPlayingRef.current = true;
      if (audio.getAttribute('data-loaded-url') !== currentSongRef.current.audioUrl) {
        audio.setAttribute('data-loaded-url', currentSongRef.current.audioUrl);
        audio.src = currentSongRef.current.audioUrl;
      }
      syncMediaSessionMetadata(currentSongRef.current);
      setIsPlaying(true);
      audio
        .play()
        .then(() => {
          consecutiveErrorsRef.current = 0;
          setIsPlaying(true);
          if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
            navigator.mediaSession.playbackState = 'playing';
          }
        })
        .catch((err) => {
          if (err?.name === 'AbortError') return;
          console.warn('Playback error:', err);
          desiredPlayingRef.current = false;
          setIsPlaying(false);
        });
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
        audioRef.current.play().catch(() => {});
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
      audioRef.current
        .play()
        .then(() => {
          isSwitchingTrackRef.current = false;
          setIsPlaying(true);
        })
        .catch(() => {
          isSwitchingTrackRef.current = false;
        });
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
    const ms = navigator.mediaSession;

    // Register track-level actions (play/pause/previous/next/seekto/stop) without seekbackward/seekforward
    // so iOS Safari and Android lock screens prioritize Previous Track and Next Track buttons alongside Pause.
    const actions: Array<[MediaSessionAction, MediaSessionActionHandler]> = [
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
          syncMediaSessionMetadata(currentSongRef.current);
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
      [
        'stop',
        () => {
          const audio = audioRef.current;
          if (audio) {
            audio.pause();
            audio.currentTime = 0;
          }
          setCurrentTime(0);
          setIsPlaying(false);
        },
      ],
    ];

    for (const [action, handler] of actions) {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // Ignore unsupported actions
      }
    }

    return () => {
      for (const [action] of actions) {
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
        onEnded={handleSongEnded}
        onPlay={() => {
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
          isSwitchingTrackRef.current = false;
          desiredPlayingRef.current = true;
          consecutiveErrorsRef.current = 0;
          setIsPlaying(true);
          void recordSongPlay(currentSongRef.current?.id);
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
          if (isSwitchingTrackRef.current || audioRef.current?.ended) return;
          desiredPlayingRef.current = false;
          setIsPlaying(false);
          if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
            navigator.mediaSession.playbackState = currentSongRef.current ? 'paused' : 'none';
          }
        }}
        onError={() => {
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
