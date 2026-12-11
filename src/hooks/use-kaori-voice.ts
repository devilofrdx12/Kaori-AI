"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Emotion } from "@/animation/ExpressionController";
import { sanitizeTextForSpeech, splitTextForSpeechChunks } from "@/app/api/lib/tts-sanitize";

type SpeakOptions = {
  voice?: string;
  expressive?: boolean;
};

type CachedVoiceChunk = {
  buffer: ArrayBuffer;
  contentType: string;
  emotion: Emotion;
};

type CachedVoiceEntry = {
  text: string;
  chunks: CachedVoiceChunk[];
};

const MAX_VOICE_CACHE_ENTRIES = 10;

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
  const cacheRef = useRef<Map<string, CachedVoiceEntry>>(new Map());

  const clearError = useCallback(() => setError(null), []);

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

    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }

    stopPlaybackNodes();
    setPlayingMessageId(null);
    setLoadingMessageId(null);
    setSpeakingEmotion("idle");
  }, [stopPlaybackNodes]);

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
        body: JSON.stringify({
          text,
          voice: options.voice || "Kaori",
          expressive: Boolean(options.expressive),
          isContinuation,
        }),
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
        throw new Error(errPayload.error || `TTS request failed (${res.status})`);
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
      signal?: AbortSignal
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

            source.onended = () => {
              stopPlaybackNodes();
              resolve();
            };
            source.start(0);
          });
          return;
        } catch {
          // Fall back to direct HTMLAudioElement below
        }
      }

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
        audio.onended = () => {
          stopPlaybackNodes();
          resolve();
        };
        audio.onerror = () => {
          stopPlaybackNodes();
          reject(new Error("Browser could not decode the TTS audio stream."));
        };
        audio.play().catch((err) => {
          stopPlaybackNodes();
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
      unlockAudio();
      activeIdRef.current = messageId;
      setError(null);

      const controller = new AbortController();
      abortRef.current = controller;

      const cached = cacheRef.current.get(messageId);
      if (cached && cached.text === text) {
        // Refresh LRU order and replay every chunk seamlessly without hitting /api/tts again
        cacheRef.current.delete(messageId);
        cacheRef.current.set(messageId, cached);
        try {
          for (const chunk of cached.chunks) {
            if (controller.signal.aborted || activeIdRef.current !== messageId) return;
            setSpeakingEmotion(chunk.emotion);
            await playAudioBuffer(messageId, chunk.buffer, chunk.contentType, controller.signal);
          }
          if (activeIdRef.current === messageId) {
            stop();
          }
          return;
        } catch (err) {
          if ((err as Error).name === "AbortError") return;
          cacheRef.current.delete(messageId);
        }
      }

      const sanitized = sanitizeTextForSpeech(text);
      // Short sentence-boundary chunks reduce provider truncation risk. Keep all
      // chunks in the queue so a long reply is never silently cut off.
      const speechChunks = splitTextForSpeechChunks(sanitized || text, 850, 12);
      if (speechChunks.length === 0) {
        stop();
        return;
      }

      setLoadingMessageId(messageId);

      type SafeFetchOutcome =
        | { ok: true; chunk: CachedVoiceChunk }
        | { ok: false; err: unknown };

      const startChunkFetch = (chunkText: string, isContinuation: boolean): Promise<SafeFetchOutcome> =>
        fetchTtsAudio(chunkText, options, isContinuation, controller.signal).then(
          (chunk) => ({ ok: true as const, chunk }),
          (err) => ({ ok: false as const, err })
        );

      try {
        const fetchedChunks: CachedVoiceChunk[] = [];
        let skippedChunk = false;
        let pendingFetch: Promise<SafeFetchOutcome> | null = startChunkFetch(speechChunks[0], false);

        for (let i = 0; i < speechChunks.length; i++) {
          if (controller.signal.aborted || activeIdRef.current !== messageId || !pendingFetch) return;
          if (i > 0) setLoadingMessageId(messageId);

          let outcome = await pendingFetch;
          if (!outcome.ok) {
            // Continuations are cheap and occasionally fail transiently. Retry
            // the individual section once instead of ending the whole message.
            outcome = await startChunkFetch(speechChunks[i], true);
          }
          if (!outcome.ok) {
            skippedChunk = true;
            setError("A short part of this message could not be voiced; continuing with the rest.");
            pendingFetch =
              i + 1 < speechChunks.length
                ? startChunkFetch(speechChunks[i + 1], true)
                : null;
            continue;
          }
          if (controller.signal.aborted || activeIdRef.current !== messageId) return;

          const currentChunk = outcome.chunk;
          fetchedChunks.push(currentChunk);

          // Pre-fetch next chunk while current audio plays for gapless multi-paragraph playback
          pendingFetch =
            i + 1 < speechChunks.length
              ? startChunkFetch(speechChunks[i + 1], true)
              : null;

          setSpeakingEmotion(currentChunk.emotion);
          await playAudioBuffer(messageId, currentChunk.buffer, currentChunk.contentType, controller.signal);
        }

        if (controller.signal.aborted || activeIdRef.current !== messageId) return;

        // A partial queue must not replace a previously complete cached entry;
        // otherwise replay would silently omit the failed section.
        if (!skippedChunk) {
          if (cacheRef.current.size >= MAX_VOICE_CACHE_ENTRIES) {
            const oldestKey = cacheRef.current.keys().next().value;
            if (oldestKey) cacheRef.current.delete(oldestKey);
          }
          cacheRef.current.set(messageId, { text, chunks: fetchedChunks });
        }

        if (activeIdRef.current === messageId) {
          stop();
        }
      } catch (err) {
        if ((err as Error).name === "AbortError") return;
        const msg =
          (err as Error).name === "NotAllowedError"
            ? "Browser blocked autoplay — click Listen on the message to start Kaori's voice."
            : err instanceof Error
            ? err.message
            : "Unable to play Kaori's voice";
        setError(msg);
        stop();
      }
    },
    [fetchTtsAudio, playAudioBuffer, stop, unlockAudio]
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
