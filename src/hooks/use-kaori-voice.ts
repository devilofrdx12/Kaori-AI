"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Emotion } from "@/animation/ExpressionController";
import { sanitizeTextForSpeech, splitTextForSpeechChunks } from "@/app/api/lib/tts-sanitize";
import {
  buildTtsRequestBody,
  computePrefetchDelayMs,
  formatTtsErrorMessage,
  isAbortError,
  parseRetryAfterSec,
  shouldAbortTtsQueue,
  shouldRetryTtsError,
  sleepWithAbort,
  TRANSIENT_RETRY_DELAY_MS,
  TtsRequestError,
  VOICE_SPEECH_CHUNK_CHARS,
  VOICE_SPEECH_MAX_CHUNKS,
} from "./use-kaori-voice-helpers";
import {
  type CachedVoiceChunk,
  computeVoiceCacheKey,
  deleteCachedVoiceEntry,
  getCachedVoiceEntry,
  getL1CacheEntry,
  setCachedVoiceEntry,
  setL1CacheEntry,
  touchCachedVoiceEntry,
} from "@/lib/voice-cache";

export { TtsRequestError };

type SpeakOptions = {
  voice?: string;
  expressive?: boolean;
};

type CachedVoiceEntry = {
  text: string;
  chunks: CachedVoiceChunk[];
};

const MAX_L1_VOICE_CACHE_ENTRIES = 10;

const VALID_EMOTIONS = new Set<Emotion>([
  "idle",
  "happy",
  "shy",
  "caring",
  "excited",
  "thinking",
  "sad",
]);

function parseEmotionHeader(value: string | null): Emotion {
  if (value && VALID_EMOTIONS.has(value as Emotion)) {
    return value as Emotion;
  }
  return "happy";
}

function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === "undefined") return null;
  return (
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext ||
    null
  );
}

export function useKaoriVoice() {
  const [playingMessageId, setPlayingMessageId] = useState<string | null>(null);
  const [loadingMessageId, setLoadingMessageId] = useState<string | null>(null);
  const [speakingEmotion, setSpeakingEmotion] = useState<Emotion>("idle");
  const [audioLevel, setAudioLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const sharedCtxRef = useRef<AudioContext | null>(null);
  const bufferSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const frameRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const activeIdRef = useRef<string | null>(null);
  const prefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cacheRef = useRef<Map<string, CachedVoiceEntry>>(new Map());

  const clearError = useCallback(() => setError(null), []);

  const clearPrefetchTimer = useCallback(() => {
    if (prefetchTimerRef.current !== null) {
      clearTimeout(prefetchTimerRef.current);
      prefetchTimerRef.current = null;
    }
  }, []);

  /**
   * Call synchronously inside a user click (Listen) so Chrome/Edge/Safari allow
   * async TTS playback once the WAV response arrives.
   */
  const unlockAudio = useCallback(() => {
    const AudioContextCtor = getAudioContextCtor();
    if (!AudioContextCtor) return;
    try {
      if (!sharedCtxRef.current || sharedCtxRef.current.state === "closed") {
        sharedCtxRef.current = new AudioContextCtor();
      }
      const ctx = sharedCtxRef.current;
      if (ctx.state === "suspended") {
        void ctx.resume().catch(() => {});
      }
      const buffer = ctx.createBuffer(1, 1, 22050);
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(ctx.destination);
      src.start(0);
    } catch {
      // Ignore if AudioContext is restricted before gesture
    }
  }, []);

  const stopPlaybackNodes = useCallback(() => {
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    if (bufferSourceRef.current) {
      try {
        bufferSourceRef.current.onended = null;
        bufferSourceRef.current.stop();
        bufferSourceRef.current.disconnect();
      } catch {}
      bufferSourceRef.current = null;
    }
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.onended = null;
      audioRef.current.onerror = null;
      audioRef.current.onloadedmetadata = null;
      audioRef.current = null;
    }
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
    setAudioLevel(0);
  }, []);

  const stop = useCallback(() => {
    activeIdRef.current = null;
    clearPrefetchTimer();

    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }

    stopPlaybackNodes();
    setPlayingMessageId(null);
    setLoadingMessageId(null);
    setSpeakingEmotion("idle");
  }, [clearPrefetchTimer, stopPlaybackNodes]);

  useEffect(() => {
    return () => {
      stop();
      if (sharedCtxRef.current && sharedCtxRef.current.state !== "closed") {
        void sharedCtxRef.current.close().catch(() => {});
        sharedCtxRef.current = null;
      }
    };
  }, [stop]);

  const fetchTtsAudio = useCallback(
    async (text: string, options: SpeakOptions, isContinuation: boolean, signal: AbortSignal) => {
      const requestInit: RequestInit = {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
        },
        body: JSON.stringify(buildTtsRequestBody(text, options, isContinuation)),
        signal,
      };

      let res = await fetch("/api/tts", requestInit);
      if (res.status === 401) {
        const refreshRes = await fetch("/api/auth/refresh", {
          method: "POST",
          credentials: "include",
          headers: { "X-Requested-With": "XMLHttpRequest" },
          signal,
        }).catch(() => null);
        if (refreshRes?.ok) {
          res = await fetch("/api/tts", requestInit);
        }
      }

      if (!res.ok) {
        const errPayload = await res.json().catch(() => ({}));
        const message =
          errPayload && typeof errPayload.error === "string" && errPayload.error.trim()
            ? errPayload.error.trim()
            : `TTS request failed (${res.status})`;
        const retryAfterSec = parseRetryAfterSec(errPayload, res.headers.get("retry-after"));
        throw new TtsRequestError(message, res.status, retryAfterSec);
      }

      const contentType = res.headers.get("content-type") || "audio/wav";
      const emotion = parseEmotionHeader(res.headers.get("x-kaori-emotion"));
      const buffer = await res.arrayBuffer();
      return { buffer, contentType, emotion };
    },
    []
  );

  const playAudioBuffer = useCallback(
    async (
      messageId: string,
      arrayBuffer: ArrayBuffer,
      contentType: string,
      signal?: AbortSignal,
      onSchedulePrefetch?: (durationSec: number | null, elapsedMs?: number) => void
    ): Promise<void> => {
      if (signal?.aborted) return;

      const ctx = sharedCtxRef.current;
      if (ctx && ctx.state === "suspended") {
        await ctx.resume().catch(() => {});
      }

      if (ctx && ctx.state === "running") {
        try {
          const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
          if (signal?.aborted) return;

          await new Promise<void>((resolve) => {
            const analyser = ctx.createAnalyser();
            analyser.fftSize = 256;

            const source = ctx.createBufferSource();
            source.buffer = decoded;
            source.connect(analyser);
            analyser.connect(ctx.destination);
            bufferSourceRef.current = source;

            const bins = new Uint8Array(analyser.frequencyBinCount);
            setLoadingMessageId(null);
            setPlayingMessageId(messageId);

            const tick = () => {
              if (activeIdRef.current !== messageId) return;
              analyser.getByteFrequencyData(bins);
              let sum = 0;
              for (let i = 0; i < bins.length; i++) sum += bins[i];
              const avg = sum / bins.length / 255;
              setAudioLevel(Math.min(1, avg * 2.4));
              frameRef.current = requestAnimationFrame(tick);
            };
            frameRef.current = requestAnimationFrame(tick);

            let settled = false;
            const cleanupAndResolve = () => {
              if (settled) return;
              settled = true;
              signal?.removeEventListener("abort", onAbort);
              stopPlaybackNodes();
              resolve();
            };

            const onAbort = () => {
              cleanupAndResolve();
            };
            signal?.addEventListener("abort", onAbort, { once: true });

            source.onended = cleanupAndResolve;
            onSchedulePrefetch?.(
              Number.isFinite(decoded.duration) && decoded.duration > 0 ? decoded.duration : null,
              0
            );
            source.start(0);
          });
          return;
        } catch {
          if (signal?.aborted) return;
          // Fall back to direct HTMLAudioElement below
        }
      }

      if (signal?.aborted) return;

      const blob = new Blob([arrayBuffer], { type: contentType });
      const objectUrl = URL.createObjectURL(blob);
      objectUrlRef.current = objectUrl;

      const audio = new Audio(objectUrl);
      audioRef.current = audio;

      setLoadingMessageId(null);
      setPlayingMessageId(messageId);

      const startTime = performance.now();
      const tickFallback = () => {
        if (activeIdRef.current !== messageId) return;
        const elapsed = (performance.now() - startTime) / 1000;
        const pulse = 0.28 + 0.22 * Math.abs(Math.sin(elapsed * 9.5));
        setAudioLevel(pulse);
        frameRef.current = requestAnimationFrame(tickFallback);
      };
      frameRef.current = requestAnimationFrame(tickFallback);

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let playbackStartedAtMs: number | null = null;

        const cleanup = () => {
          signal?.removeEventListener("abort", onAbort);
          stopPlaybackNodes();
        };

        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };

        signal?.addEventListener("abort", onAbort, { once: true });

        audio.onloadedmetadata = () => {
          if (settled || playbackStartedAtMs === null) return;
          if (Number.isFinite(audio.duration) && audio.duration > 0) {
            onSchedulePrefetch?.(
              audio.duration,
              Math.max(0, performance.now() - playbackStartedAtMs)
            );
          }
        };

        audio.onended = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };

        audio.onerror = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error("Browser could not decode the TTS audio stream."));
        };

        audio
          .play()
          .then(() => {
            if (settled || signal?.aborted) return;
            playbackStartedAtMs = performance.now();
            const durationSec =
              Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : null;
            onSchedulePrefetch?.(durationSec, 0);
          })
          .catch((err) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
          });
      });
    },
    [stopPlaybackNodes]
  );

  const playMessage = useCallback(
    async (messageId: string, text: string, options: SpeakOptions = {}) => {
      if (!text.trim()) return;

      if (activeIdRef.current === messageId) {
        stop();
        return;
      }

      stop();

      const sanitized = sanitizeTextForSpeech(text);
      if (!sanitized) {
        stop();
        return;
      }

      const speechChunks = splitTextForSpeechChunks(
        sanitized,
        VOICE_SPEECH_CHUNK_CHARS,
        VOICE_SPEECH_MAX_CHUNKS
      );
      if (speechChunks.length === 0) {
        stop();
        return;
      }

      unlockAudio();
      activeIdRef.current = messageId;
      setError(null);

      const controller = new AbortController();
      abortRef.current = controller;

      const cacheKey = computeVoiceCacheKey(sanitized, options.voice, options.expressive);

      const playCachedChunks = async (chunks: CachedVoiceChunk[]): Promise<boolean> => {
        try {
          for (const chunk of chunks) {
            if (controller.signal.aborted || activeIdRef.current !== messageId) return true;
            setSpeakingEmotion(chunk.emotion);
            await playAudioBuffer(messageId, chunk.buffer, chunk.contentType, controller.signal);
          }
          if (activeIdRef.current === messageId) {
            stop();
          }
          return true;
        } catch (err) {
          if (isAbortError(err)) return true;
          if (err instanceof Error && err.name === "NotAllowedError") {
            throw err;
          }
          return false;
        }
      };

      try {
        let skipL2Lookup = false;
        const l1Cached = getL1CacheEntry(cacheRef.current, cacheKey);
        if (l1Cached && l1Cached.text === sanitized) {
          void touchCachedVoiceEntry(cacheKey);
          const handled = await playCachedChunks(l1Cached.chunks);
          if (handled) return;
          cacheRef.current.delete(cacheKey);
          await deleteCachedVoiceEntry(cacheKey);
          if (controller.signal.aborted || activeIdRef.current !== messageId) return;
          skipL2Lookup = true;
        }

        setLoadingMessageId(messageId);

        const l2Entry = skipL2Lookup ? null : await getCachedVoiceEntry(cacheKey);
        if (controller.signal.aborted || activeIdRef.current !== messageId) return;

        if (l2Entry && l2Entry.chunks.length > 0) {
          setL1CacheEntry(
            cacheRef.current,
            cacheKey,
            { text: sanitized, chunks: l2Entry.chunks },
            MAX_L1_VOICE_CACHE_ENTRIES
          );
          const handled = await playCachedChunks(l2Entry.chunks);
          if (handled) return;
          cacheRef.current.delete(cacheKey);
          await deleteCachedVoiceEntry(cacheKey);
          if (controller.signal.aborted || activeIdRef.current !== messageId) return;
          setLoadingMessageId(messageId);
        }

        type SafeFetchOutcome =
          | { ok: true; chunk: CachedVoiceChunk }
          | { ok: false; err: unknown };

        const startChunkFetch = (chunkIndex: number): Promise<SafeFetchOutcome> =>
          fetchTtsAudio(
            speechChunks[chunkIndex],
            options,
            chunkIndex > 0,
            controller.signal
          ).then(
            (chunk) => ({ ok: true as const, chunk }),
            (err) => ({ ok: false as const, err })
          );

        const fetchedChunks: CachedVoiceChunk[] = [];
        let skippedChunk = false;
        let consecutiveFailures = 0;
        const pendingFetchRef: {
          current: { index: number; promise: Promise<SafeFetchOutcome> } | null;
        } = { current: null };

        for (let i = 0; i < speechChunks.length; i++) {
          if (controller.signal.aborted || activeIdRef.current !== messageId) return;

          setLoadingMessageId(messageId);
          let outcome: SafeFetchOutcome;
          if (pendingFetchRef.current && pendingFetchRef.current.index === i) {
            outcome = await pendingFetchRef.current.promise;
            pendingFetchRef.current = null;
          } else {
            outcome = await startChunkFetch(i);
          }

          if (controller.signal.aborted || activeIdRef.current !== messageId) return;

          if (!outcome.ok && shouldRetryTtsError(outcome.err)) {
            await sleepWithAbort(TRANSIENT_RETRY_DELAY_MS, controller.signal);
            if (controller.signal.aborted || activeIdRef.current !== messageId) return;
            outcome = await startChunkFetch(i);
            if (controller.signal.aborted || activeIdRef.current !== messageId) return;
          }

          if (!outcome.ok) {
            if (isAbortError(outcome.err)) return;

            consecutiveFailures += 1;
            if (shouldAbortTtsQueue(outcome.err, { chunkIndex: i, consecutiveFailures })) {
              clearPrefetchTimer();
              setError(formatTtsErrorMessage(outcome.err));
              stop();
              return;
            }

            skippedChunk = true;
            setError("A short part of this message could not be voiced; continuing with the rest.");
            pendingFetchRef.current = null;
            continue;
          }

          consecutiveFailures = 0;
          const currentChunk = outcome.chunk;
          fetchedChunks.push(currentChunk);

          let prefetchStartedForNext = false;
          const scheduleNextPrefetch = (durationSec: number | null, elapsedMs = 0) => {
            if (prefetchStartedForNext) return;
            if (i + 1 >= speechChunks.length) return;
            if (controller.signal.aborted || activeIdRef.current !== messageId) return;

            const delayMs = Math.max(0, computePrefetchDelayMs(durationSec) - elapsedMs);
            clearPrefetchTimer();
            if (delayMs === 0) {
              prefetchStartedForNext = true;
              pendingFetchRef.current = {
                index: i + 1,
                promise: startChunkFetch(i + 1),
              };
              return;
            }

            prefetchTimerRef.current = setTimeout(() => {
              prefetchTimerRef.current = null;
              if (prefetchStartedForNext) return;
              if (controller.signal.aborted || activeIdRef.current !== messageId) return;
              prefetchStartedForNext = true;
              pendingFetchRef.current = {
                index: i + 1,
                promise: startChunkFetch(i + 1),
              };
            }, delayMs);
          };

          setSpeakingEmotion(currentChunk.emotion);
          try {
            await playAudioBuffer(
              messageId,
              currentChunk.buffer,
              currentChunk.contentType,
              controller.signal,
              i + 1 < speechChunks.length ? scheduleNextPrefetch : undefined
            );
          } finally {
            clearPrefetchTimer();
          }
        }

        if (controller.signal.aborted || activeIdRef.current !== messageId) return;

        // A partial queue must not replace a previously complete cached entry;
        // otherwise replay would silently omit the failed section.
        if (!skippedChunk && fetchedChunks.length > 0) {
          setL1CacheEntry(
            cacheRef.current,
            cacheKey,
            { text: sanitized, chunks: fetchedChunks },
            MAX_L1_VOICE_CACHE_ENTRIES
          );
          void setCachedVoiceEntry(cacheKey, fetchedChunks, { messageId });
        }

        if (activeIdRef.current === messageId) {
          stop();
        }
      } catch (err) {
        if (isAbortError(err)) return;
        setError(formatTtsErrorMessage(err));
        stop();
      }
    },
    [clearPrefetchTimer, fetchTtsAudio, playAudioBuffer, stop, unlockAudio]
  );

  return {
    playingMessageId,
    loadingMessageId,
    isSpeaking: playingMessageId !== null,
    speakingEmotion,
    audioLevel,
    error,
    clearError,
    playMessage,
    stop,
  };
}
