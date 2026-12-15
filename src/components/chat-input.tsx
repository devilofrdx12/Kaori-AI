"use client";

import React, { useRef, useState, useEffect, useMemo } from "react";
import { ArrowUp, Mic, Plus, Square, X, AudioLines, Globe, ChevronDown, Check, Upload, Search, BrainCircuit, Sparkles, Network, AlertTriangle } from "lucide-react";
import ModelSelector from "./model-selector";
import {
  DEFAULT_THINKING_CAP,
  THINKING_CAP_OPTIONS,
  getModelOption,
  getThinkingCapSelectedTextClass,
  modelSupportsVision,
  resolveThinkingCapForModel,
  type ChatFeatureMode,
  type ImageDetail,
  type ThinkingCap,
} from "./types";

const FEATURE_OPTIONS = [
  { id: "web" as const, label: "Web Search", description: "Fast, current answers", icon: Search },
  { id: "deep" as const, label: "Deep Research", description: "Multi-source cited synthesis", icon: BrainCircuit },
  { id: "thinking" as const, label: "Reasoning summary", description: "Show a concise rationale · works with your selected model", icon: Sparkles },
  { id: "council" as const, label: "Model Council", description: "3 models cross-review, then synthesize", icon: Network },
];

const NATIVE_UPLOAD_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
]);
const CONVERTIBLE_IMAGE_MIME_TYPES = new Set([
  "image/bmp",
  "image/avif",
  "image/x-icon",
  "image/vnd.microsoft.icon",
]);
const MAX_DIRECT_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_RASTER_INPUT_BYTES = 20 * 1024 * 1024;
const ACCEPTED_FILE_INPUT =
  "image/png,image/jpeg,image/webp,image/gif,image/bmp,image/avif,application/pdf";

const VOICE_LANGUAGES = [
  { value: "en-US", label: "English" },
  { value: "ja-JP", label: "Japanese" },
  { value: "ta-IN", label: "Tamil" },
  { value: "te-IN", label: "Telugu" },
  { value: "ml-IN", label: "Malayalam" },
  { value: "hi-IN", label: "Hindi" },
  { value: "zh-CN", label: "Chinese" },
  { value: "ro-RO", label: "Romanian" },
];

export default function ChatInput({
  onSend,
  disabled,
  onStop,
  model,
  onModelChange,
  thinkingCap = DEFAULT_THINKING_CAP,
  onThinkingCapChange,
  placeholder,
}: {
  onSend: (text: string, files?: File[] | null, imageDetail?: ImageDetail, featureMode?: ChatFeatureMode, thinkingCap?: ThinkingCap) => void;
  disabled?: boolean;
  onStop?: () => void;
  model: string;
  onModelChange: (id: string) => void;
  thinkingCap?: ThinkingCap;
  onThinkingCapChange?: (cap: ThinkingCap) => void;
  placeholder?: string;
}) {
  const [value, setValue] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [imageDetail, setImageDetail] = useState<ImageDetail>("balanced");
  const [featureMode, setFeatureMode] = useState<ChatFeatureMode>("auto");
  const [showFeatureMenu, setShowFeatureMenu] = useState(false);
  const [showThinkingCapMenu, setShowThinkingCapMenu] = useState(false);
  const [listening, setListening] = useState(false);
  const [voiceMode, setVoiceMode] = useState(false);
  const [voiceLang, setVoiceLang] = useState("en-US");
  const [showLangMenu, setShowLangMenu] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [isJerking, setIsJerking] = useState(false);
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const singleVoiceRef = useRef<any>(null);
  const voiceRecognitionRef = useRef<any>(null);
  const jerkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const langMenuRef = useRef<HTMLDivElement>(null);
  const featureMenuRef = useRef<HTMLDivElement>(null);
  const thinkingCapMenuRef = useRef<HTMLDivElement>(null);

  const selectedModelOption = useMemo(() => getModelOption(model), [model]);
  const supportedThinkingCaps = selectedModelOption?.thinkingCaps ?? [];
  const activeThinkingCap =
    resolveThinkingCapForModel(model, thinkingCap) ?? DEFAULT_THINKING_CAP;
  const hasImagesAttached = files.some((f) => f.type.startsWith("image/"));
  const councilImageConflict = featureMode === "council" && hasImagesAttached;

  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (langMenuRef.current && !langMenuRef.current.contains(e.target as Node)) {
        setShowLangMenu(false);
      }
      if (featureMenuRef.current && !featureMenuRef.current.contains(e.target as Node)) {
        setShowFeatureMenu(false);
      }
      if (thinkingCapMenuRef.current && !thinkingCapMenuRef.current.contains(e.target as Node)) {
        setShowThinkingCapMenu(false);
      }
    };
    document.addEventListener("mousedown", handleOutsideClick);
    return () => document.removeEventListener("mousedown", handleOutsideClick);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const saved = localStorage.getItem("kaori_voice_lang");
      if (saved) {
        setVoiceLang(saved);
      } else if (navigator.language) {
        setVoiceLang(navigator.language);
      }
    }, 0);

    return () => window.clearTimeout(timer);
  }, []);

  const handleVoiceLangChange = (lang: string) => {
    setVoiceLang(lang);
    localStorage.setItem("kaori_voice_lang", lang);
  };
  const filePreviews = useMemo(
    () =>
      files.map((file) => ({
        file,
        isImage: file.type.startsWith("image/"),
        url: file.type.startsWith("image/") ? URL.createObjectURL(file) : null,
      })),
    [files]
  );

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;

    // Save current height before measuring
    const currentHeight = el.style.height || "54px";

    // Disable transition temporarily to prevent glitching during measurement
    el.style.transition = "none";

    // Shrink to measure true scrollHeight
    el.style.height = "0px";
    const scrollHeight = el.scrollHeight;

    // Calculate target height with a 2px buffer for subpixel descender safety
    const targetHeight = Math.min(scrollHeight + 2, 180) + "px";

    // Restore previous height and force a layout reflow
    el.style.height = currentHeight;
    void el.offsetHeight; // The magic line that forces the browser to acknowledge the starting state

    // Re-enable the CSS transition and trigger the animation to the new height
    el.style.transition = "";
    el.style.height = targetHeight;
    el.style.overflowY = scrollHeight > 180 ? "auto" : "hidden";
  }, [value]);

  useEffect(() => {
    // Auto focus on mount and when not disabled (desktop only to prevent mobile keyboard pop)
    const isMobile = typeof window !== "undefined" && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
    if (!isMobile && textareaRef.current && !disabled) {
      textareaRef.current.focus();
    }
  }, [disabled]);

  useEffect(() => {
    return () => filePreviews.forEach((p) => { if (p.url) URL.revokeObjectURL(p.url); });
  }, [filePreviews]);

  useEffect(() => {
    return () => {
      if (jerkTimerRef.current) {
        clearTimeout(jerkTimerRef.current);
      }
      if (singleVoiceRef.current) {
        singleVoiceRef.current.onresult = null;
        singleVoiceRef.current.onerror = null;
        singleVoiceRef.current.onend = null;
        try { singleVoiceRef.current.abort(); } catch {}
        singleVoiceRef.current = null;
      }
      if (voiceRecognitionRef.current) {
        voiceRecognitionRef.current.onresult = null;
        voiceRecognitionRef.current.onerror = null;
        voiceRecognitionRef.current.onend = null;
        try { voiceRecognitionRef.current.abort(); } catch {}
        voiceRecognitionRef.current = null;
      }
    };
  }, []);

  const handleSend = () => {
    const text = value.trim();
    if (!text && !files.length) return;
    if (councilImageConflict) {
      setAttachmentNotice("Model Council does not support image uploads. Remove images or switch off Model Council.");
      return;
    }
    onSend(
      text,
      files.length ? files : null,
      imageDetail,
      featureMode,
      supportedThinkingCaps.length > 0 ? activeThinkingCap : undefined
    );
    setValue("");
    setFiles([]);
    setAttachmentNotice(null);
    setTimeout(() => {
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
      }
    }, 0);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      const isMobile = typeof window !== "undefined" && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
      if (!isMobile) {
        e.preventDefault();
        if (!disabled) handleSend();
      }
    }
  };

  const ensureVisionModel = (incomingFiles: File[]) => {
    const hasImage = incomingFiles.some((f) => f.type.startsWith("image/"));
    if (hasImage && !modelSupportsVision(model)) {
      onModelChange("gemini-4-hydrogen");
    }
  };

  const attachIncomingFiles = (incoming: File[]) => {
    if (!incoming.length) return;
    const accepted: File[] = [];
    const errors: string[] = [];

    for (const file of incoming) {
      const mime = (file.type || "").toLowerCase();
      const isSupportedMime =
        NATIVE_UPLOAD_MIME_TYPES.has(mime) || CONVERTIBLE_IMAGE_MIME_TYPES.has(mime);
      if (!isSupportedMime) {
        errors.push(`Unsupported file "${file.name || "upload"}". Use PNG, JPEG, WebP, GIF, or PDF.`);
        continue;
      }
      if (mime.startsWith("image/") && featureMode === "council") {
        errors.push("Model Council does not support image uploads. Turn off Model Council or attach a PDF.");
        continue;
      }
      const isDirectFormat = mime === "application/pdf" || mime === "image/gif";
      const maxAllowed = isDirectFormat ? MAX_DIRECT_UPLOAD_BYTES : MAX_RASTER_INPUT_BYTES;
      if (file.size <= 0) {
        errors.push(`"${file.name}" is empty.`);
        continue;
      }
      if (file.size > maxAllowed) {
        errors.push(
          isDirectFormat
            ? `"${file.name}" exceeds the 5 MB upload limit.`
            : `"${file.name}" exceeds the 20 MB image limit.`
        );
        continue;
      }
      accepted.push(file);
    }

    if (accepted.length > 0) {
      const combinedCount = files.length + accepted.length;
      if (combinedCount > 3) {
        errors.push("Up to 3 attachments are allowed per message.");
      }
      const roomLeft = Math.max(0, 3 - files.length);
      const nextSlice = accepted.slice(0, roomLeft);
      if (nextSlice.length > 0) {
        ensureVisionModel(nextSlice);
        setFiles((prev) => [...prev, ...nextSlice].slice(0, 3));
      }
    }

    setAttachmentNotice(errors.length > 0 ? errors[0] : null);
  };

  const handleFiles = (e: React.ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(e.target.files || []);
    attachIncomingFiles(selected);
    if (fileRef.current) fileRef.current.value = "";
  };

  const removeFile = (idx: number) => {
    setFiles((prev) => prev.filter((_, i) => i !== idx));
    setAttachmentNotice(null);
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    // Physical weight impact for pasting paragraphs
    const text = e.clipboardData?.getData("text");
    if (text && text.length > 30) {
      setIsJerking(true);
      if (jerkTimerRef.current) clearTimeout(jerkTimerRef.current);
      jerkTimerRef.current = setTimeout(() => setIsJerking(false), 80); // 80ms heavy impact down
    }

    const items = e.clipboardData?.items;
    if (!items) return;
    const pastedFiles: File[] = [];
    for (let i = 0; i < items.length; i++) {
      if (items[i].kind === "file") {
        const file = items[i].getAsFile();
        if (file) pastedFiles.push(file);
      }
    }
    if (pastedFiles.length > 0) {
      attachIncomingFiles(pastedFiles);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const droppedFiles = Array.from(e.dataTransfer.files);
    if (droppedFiles.length > 0) {
      attachIncomingFiles(droppedFiles);
    }
  };

  const startVoice = () => {
    const SpeechRecognition = (window as any).webkitSpeechRecognition || (window as any).SpeechRecognition;
    if (!SpeechRecognition) return;
    if (singleVoiceRef.current) {
      singleVoiceRef.current.onend = null;
      try { singleVoiceRef.current.abort(); } catch {}
    }
    const recognition = new SpeechRecognition();
    recognition.lang = voiceLang;
    recognition.continuous = false;
    recognition.interimResults = false;
    singleVoiceRef.current = recognition;
    setListening(true);
    recognition.onresult = (event: any) => {
      const transcript = event.results?.[0]?.[0]?.transcript || "";
      setValue((prev: string) => (prev ? `${prev} ${transcript}` : transcript));
    };
    recognition.onerror = () => {
      setListening(false);
      if (singleVoiceRef.current === recognition) singleVoiceRef.current = null;
    };
    recognition.onend = () => {
      setListening(false);
      if (singleVoiceRef.current === recognition) singleVoiceRef.current = null;
    };
    recognition.start();
  };

  const toggleVoiceMode = () => {
    const SpeechRecognition = (window as any).webkitSpeechRecognition || (window as any).SpeechRecognition;
    if (!SpeechRecognition) return;

    if (voiceMode) {
      // Stop voice mode
      if (voiceRecognitionRef.current) {
        voiceRecognitionRef.current.onend = null; // prevent auto-restart
        voiceRecognitionRef.current.abort();
        voiceRecognitionRef.current = null;
      }
      setVoiceMode(false);
      return;
    }

    // Start continuous voice mode
    const recognition = new SpeechRecognition();
    recognition.lang = voiceLang;
    recognition.continuous = true;
    recognition.interimResults = false;
    voiceRecognitionRef.current = recognition;
    setVoiceMode(true);

    recognition.onresult = (event: any) => {
      let transcript = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        if (event.results[i].isFinal) {
          transcript += event.results[i][0].transcript;
        }
      }
      if (transcript) {
        setValue((prev: string) => (prev ? `${prev} ${transcript}` : transcript));
      }
    };

    recognition.onerror = (e: any) => {
      if (e.error !== "no-speech") {
        setVoiceMode(false);
        voiceRecognitionRef.current = null;
      }
    };

    recognition.onend = () => {
      // Auto-restart if voice mode is still active
      if (voiceRecognitionRef.current) {
        try {
          voiceRecognitionRef.current.start();
        } catch {
          setVoiceMode(false);
          voiceRecognitionRef.current = null;
        }
      }
    };

    recognition.start();
  };

  return (
    <div className="shrink-0 px-3 sm:px-4 pb-6 sm:pb-8 pt-2 w-full">
      <div className="max-w-3xl mx-auto">
        {/* Input Container */}
        <div
          className={`flex flex-col glass-panel rounded-[1.5rem] relative z-10 chat-input-box transition-all duration-300 ${isDragging ? "ring-2 ring-primary ring-offset-2 ring-offset-transparent bg-primary/5" : ""} ${isJerking ? "jerk-impact" : ""}`}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {/* File previews */}
          {filePreviews.length > 0 && (
            <div className="pt-4 sm:pt-5 px-4 sm:px-5 pb-1">
              {filePreviews.some((preview) => preview.isImage) && (
                <div className="mb-3 flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-1 rounded-xl bg-black/[0.035] dark:bg-white/[0.04] p-1 w-fit" aria-label="Image analysis detail">
                    {(["fast", "balanced", "high"] as ImageDetail[]).map((detail) => (
                      <button
                        key={detail}
                        type="button"
                        onClick={() => setImageDetail(detail)}
                        aria-pressed={imageDetail === detail}
                        className={`rounded-lg px-2.5 py-1.5 text-[11px] capitalize transition-colors ${
                          imageDetail === detail
                            ? "bg-white dark:bg-white/10 text-primary shadow-sm"
                            : "text-secondary hover:text-on-surface"
                        }`}
                        title={detail === "high" ? "Preserves small text and document detail" : `${detail} image analysis`}
                      >
                        {detail}
                      </button>
                    ))}
                  </div>

                  {/* Vision Mode Indicator Pill — or Council conflict warning */}
                  {councilImageConflict ? (
                    <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-500/15 border border-amber-500/30 text-[11px] text-amber-800 dark:text-amber-200 select-none">
                      <AlertTriangle size={12} className="shrink-0" />
                      <span className="font-medium">Model Council cannot inspect images</span>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-black/[0.035] dark:bg-white/[0.04] text-[11px] text-secondary select-none">
                      <Sparkles size={12} className="text-primary shrink-0 animate-pulse" />
                      <span className="font-medium text-on-surface/80">Vision Active</span>
                      <span className="hidden sm:inline text-[10px] text-secondary/60">· OCR & Reasoning</span>
                    </div>
                  )}
                </div>
              )}
              <div className="flex flex-wrap gap-3">
              {filePreviews.map((preview, i) => (
                <div key={i} className="relative group animate-fade-in">
                  {preview.isImage ? (
                    /* eslint-disable-next-line @next/next/no-img-element -- Blob preview URLs cannot be optimized by next/image. */
                    <img
                      src={preview.url!}
                      alt=""
                      className="w-14 h-14 sm:w-20 sm:h-20 object-cover rounded-xl border border-black/5 dark:border-white/10 shadow-sm"
                    />
                  ) : (
                    <div className="w-14 h-14 sm:w-20 sm:h-20 bg-neutral-100 dark:bg-white/5 rounded-xl border border-black/5 dark:border-white/10 shadow-sm flex flex-col items-center justify-center p-2 text-center overflow-hidden">
                      <span className="text-[10px] sm:text-xs font-medium text-neutral-600 dark:text-neutral-300 truncate w-full">{preview.file.name}</span>
                      <span className="text-[9px] sm:text-[10px] text-neutral-400 dark:text-neutral-500 mt-1 uppercase">{preview.file.name.split('.').pop()}</span>
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => removeFile(i)}
                    aria-label={`Remove ${preview.file.name}`}
                    className="absolute -top-2 -right-2 w-6 h-6 rounded-full bg-neutral-800/85 hover:bg-neutral-900 text-white grid place-items-center opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 focus-visible:opacity-100 transition-all active:scale-90 backdrop-blur-md shadow-sm"
                    title="Remove file"
                  >
                    <X size={14} />
                  </button>
                </div>
              ))}
              </div>
            </div>
          )}

          {attachmentNotice && (
            <div
              role="status"
              className="mx-4 mt-3 flex items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-200"
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <AlertTriangle size={13} className="shrink-0" />
                <span className="truncate">{attachmentNotice}</span>
              </div>
              <button
                type="button"
                onClick={() => setAttachmentNotice(null)}
                aria-label="Dismiss attachment warning"
                className="shrink-0 rounded p-0.5 hover:bg-amber-500/20"
              >
                <X size={12} />
              </button>
            </div>
          )}

          <input
            ref={fileRef}
            type="file"
            title="Upload image or PDF"
            placeholder="Upload image or PDF"
            aria-label="Upload image or PDF"
            accept={featureMode === "council" ? "application/pdf" : ACCEPTED_FILE_INPUT}
            multiple
            onChange={handleFiles}
            className="hidden"
          />

          {/* Textarea */}
          <textarea
            ref={textareaRef}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={isDragging ? "Drop images here..." : (placeholder || "Reply to Kaori")}
            rows={1}
            className={`w-full resize-none bg-transparent text-[15px] text-on-surface placeholder:text-secondary outline-none px-3.5 sm:px-5 pb-1.5 sm:pb-2 min-h-[44px] sm:min-h-[54px] max-h-[180px] leading-relaxed font-body disabled:cursor-not-allowed disabled:opacity-70 caret-[hsl(var(--primary))] transition-[height] duration-500 ease-[cubic-bezier(0.2,1.2,0.4,1)] will-change-[height] ${filePreviews.length > 0 || attachmentNotice ? "pt-2" : "pt-3 sm:pt-5"}`}
            disabled={disabled}
          />

          {/* Bottom Toolbar */}
          <div className="flex items-center justify-between gap-1 sm:gap-2 px-2 sm:px-3 pb-2 sm:pb-3 w-full">
            {/* Left: attach + model */}
            <div className="flex items-center gap-0.5 sm:gap-1 min-w-0 flex-1">
              <div ref={featureMenuRef} className={`relative shrink-0 ${showFeatureMenu ? "z-40" : "z-20"}`}>
                <button
                  type="button"
                  onClick={() => setShowFeatureMenu((open) => !open)}
                  aria-expanded={showFeatureMenu}
                  aria-haspopup="menu"
                  className={`h-9 w-9 sm:h-10 sm:w-10 grid place-items-center rounded-[1.25rem] hover-lift active-press ${showFeatureMenu || featureMode !== "auto" ? "text-primary bg-primary/10" : "text-secondary hover:text-on-surface hover:bg-white/60 dark:hover:bg-white/10"}`}
                  title="Add files or choose a feature"
                >
                  <Plus size={20} strokeWidth={1.5} className={`transition-transform ${showFeatureMenu ? "rotate-45" : ""}`} />
                </button>

                {showFeatureMenu ? (
                  <div role="menu" className="absolute bottom-full left-0 mb-2 w-64 rounded-2xl border border-white/70 dark:border-white/10 bg-white/95 dark:bg-neutral-950/95 p-1.5 shadow-2xl backdrop-blur-xl animate-fade-in">
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        fileRef.current?.click();
                        setShowFeatureMenu(false);
                      }}
                      className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm text-on-surface hover:bg-black/[0.04] dark:hover:bg-white/[0.07]"
                    >
                      <Upload size={17} className="text-secondary" />
                      <span>
                        <span className="block font-medium">Upload</span>
                        <span className="block text-xs text-secondary">
                          {featureMode === "council" ? "PDF only in Council mode" : "PNG, JPEG, WebP, GIF, or PDF"}
                        </span>
                      </span>
                    </button>
                    <div className="my-1 h-px bg-black/[0.06] dark:bg-white/10" />
                    {FEATURE_OPTIONS.map((option) => {
                      const Icon = option.icon;
                      const selected = featureMode === option.id;
                      const blockedByImages = option.id === "council" && hasImagesAttached;
                      return (
                        <button
                          key={option.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={selected}
                          disabled={blockedByImages}
                          onClick={() => {
                            if (blockedByImages) return;
                            const nextMode = selected ? "auto" : option.id;
                            setFeatureMode(nextMode);
                            setAttachmentNotice(null);
                            setShowFeatureMenu(false);
                          }}
                          title={blockedByImages ? "Remove attached images to use Model Council" : undefined}
                          className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm transition-colors ${
                            blockedByImages
                              ? "opacity-45 cursor-not-allowed text-secondary"
                              : selected
                              ? "bg-primary/10 text-primary"
                              : "text-on-surface hover:bg-black/[0.04] dark:hover:bg-white/[0.07]"
                          }`}
                        >
                          <Icon size={17} />
                          <span className="min-w-0 flex-1">
                            <span className="block font-medium">{option.label}</span>
                            <span className="block text-xs text-secondary">
                              {blockedByImages ? "Remove images to enable" : option.description}
                            </span>
                          </span>
                          {selected ? <Check size={15} /> : null}
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>

              {featureMode !== "auto" ? (
                <button
                  type="button"
                  onClick={() => {
                    setFeatureMode("auto");
                    setAttachmentNotice(null);
                  }}
                  className="hidden sm:flex h-8 items-center gap-1.5 rounded-full bg-primary/10 px-2.5 text-xs font-medium text-primary hover:bg-primary/15"
                  title="Turn off feature mode"
                >
                  {FEATURE_OPTIONS.find((option) => option.id === featureMode)?.label}
                  <X size={12} />
                </button>
              ) : null}

              <div className="relative min-w-0 flex-1 sm:flex-initial max-w-[145px] sm:max-w-none">
                <ModelSelector
                  model={model}
                  onChange={onModelChange}
                  direction="up"
                  minimal
                />
              </div>

              {supportedThinkingCaps.length > 0 && (
                <div ref={thinkingCapMenuRef} className={`relative shrink-0 ml-0.5 ${showThinkingCapMenu ? "z-40" : "z-20"}`}>
                  <button
                    type="button"
                    onClick={() => setShowThinkingCapMenu((open) => !open)}
                    aria-expanded={showThinkingCapMenu}
                    aria-haspopup="menu"
                    aria-label="Thinking cap"
                    title="Switch thinking cap depth"
                    className="flex min-w-0 items-center gap-1 sm:gap-1.5 px-1.5 sm:px-2.5 py-1 sm:py-1.5 rounded-lg text-[11px] sm:text-xs font-medium border border-white/55 dark:border-white/10 bg-white/45 dark:bg-white/[0.05] backdrop-blur-md hover:bg-white/70 dark:hover:bg-white/10 text-secondary transition-all duration-200 active:scale-95"
                  >
                    <BrainCircuit
                      size={13}
                      className={`shrink-0 ${
                        activeThinkingCap === "xhigh"
                          ? "text-violet-500 dark:text-violet-400 drop-shadow-[0_0_6px_rgba(139,92,246,0.5)]"
                          : activeThinkingCap === "high"
                          ? "text-primary"
                          : "text-secondary"
                      }`}
                    />
                    <span className="hidden sm:inline text-secondary font-normal">Cap:</span>
                    <span className={getThinkingCapSelectedTextClass(activeThinkingCap)}>
                      {THINKING_CAP_OPTIONS.find((c) => c.id === activeThinkingCap)?.label ?? "Low"}
                    </span>
                    <ChevronDown size={11} className={`shrink-0 transition-transform ${showThinkingCapMenu ? "rotate-180" : ""}`} />
                  </button>

                  {showThinkingCapMenu && (
                    <div
                      role="menu"
                      aria-label="Thinking cap options"
                      className="absolute bottom-full left-0 mb-2 w-60 rounded-2xl border border-white/65 dark:border-white/10 bg-white/75 dark:bg-neutral-950/75 p-1.5 shadow-2xl backdrop-blur-2xl backdrop-saturate-150 animate-fade-in"
                    >
                      <div className="px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-secondary">
                        Thinking Cap
                      </div>
                      {THINKING_CAP_OPTIONS.filter((opt) => supportedThinkingCaps.includes(opt.id)).map((opt) => {
                        const selected = activeThinkingCap === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            role="menuitemradio"
                            aria-checked={selected}
                            onClick={() => {
                              onThinkingCapChange?.(opt.id);
                              setShowThinkingCapMenu(false);
                            }}
                            className={`flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-xs transition-colors ${
                              selected
                                ? "bg-white/75 dark:bg-white/10 shadow-sm"
                                : "text-on-surface hover:bg-white/45 dark:hover:bg-white/[0.06]"
                            }`}
                          >
                            <span className="min-w-0 flex-1">
                              <span
                                className={`block text-[13px] ${
                                  selected
                                    ? getThinkingCapSelectedTextClass(opt.id)
                                    : "font-medium text-on-surface"
                                }`}
                              >
                                {opt.label}
                              </span>
                              <span className="block text-[11px] text-secondary">{opt.description}</span>
                            </span>
                            {selected ? (
                              <Check
                                size={14}
                                className={`shrink-0 ${
                                  opt.id === "xhigh"
                                    ? "text-violet-500 dark:text-violet-400 drop-shadow-[0_0_6px_rgba(139,92,246,0.5)]"
                                    : opt.id === "high"
                                    ? "text-primary"
                                    : "text-on-surface"
                                }`}
                              />
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Right: voice + send */}
            <div className="flex items-center gap-0.5 sm:gap-1 shrink-0 ml-auto">
              <div ref={langMenuRef} className={`relative hidden sm:block mr-1 ${showLangMenu ? "z-40" : "z-20"}`}>
                <button
                  type="button"
                  onClick={() => setShowLangMenu(!showLangMenu)}
                  className="flex min-w-0 items-center gap-1.5 px-2 py-1.5 rounded-lg text-xs font-medium text-secondary hover:text-on-surface hover:bg-white/55 dark:hover:bg-white/10 transition-all duration-200 active:scale-95"
                  title="Voice Language"
                >
                  <Globe size={13} className="text-secondary shrink-0" />
                  <span className="truncate w-14 text-left">
                    {VOICE_LANGUAGES.find((l) => l.value === voiceLang)?.label || "Auto"}
                  </span>
                  <ChevronDown size={11} className={`shrink-0 transition-transform ${showLangMenu ? "rotate-180" : ""}`} />
                </button>

                {showLangMenu && (
                  <div className="absolute bottom-full right-0 mb-2 w-36 max-h-[16rem] rounded-2xl border border-white/70 dark:border-white/10 bg-white/90 dark:bg-neutral-950/92 backdrop-blur-md backdrop-saturate-150 shadow-2xl overflow-y-auto animate-fade-in p-1">
                    {VOICE_LANGUAGES.map((lang) => (
                      <button
                        key={lang.value}
                        onClick={() => {
                          handleVoiceLangChange(lang.value);
                          setShowLangMenu(false);
                        }}
                        className={`w-full text-left px-3 py-2 text-xs font-medium rounded-xl flex items-center justify-between hover:bg-white/65 dark:hover:bg-white/10 transition-colors ${
                          voiceLang === lang.value ? "text-primary bg-[hsl(var(--primary)/0.08)]" : "text-on-surface"
                        }`}
                      >
                        {lang.label}
                        {voiceLang === lang.value && <Check size={12} className="text-primary" />}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={startVoice}
                className={`h-9 w-9 sm:h-10 sm:w-10 shrink-0 grid place-items-center rounded-[1.25rem] hover-lift active-press ${listening
                    ? "text-red-400 bg-red-400/10 animate-pulse"
                    : "text-secondary hover:text-on-surface hover:bg-white/60 dark:hover:bg-white/10"
                  }`}
                title="Voice input"
              >
                <Mic size={18} strokeWidth={1.5} />
              </button>
              <button
                type="button"
                onClick={toggleVoiceMode}
                className={`h-9 w-9 sm:h-10 sm:w-10 shrink-0 grid place-items-center rounded-[1.25rem] hover-lift active-press ${voiceMode
                    ? "text-green-400 bg-green-400/10 animate-pulse"
                    : "text-secondary hover:text-on-surface hover:bg-white/60 dark:hover:bg-white/10"
                  }`}
                title={voiceMode ? "Stop voice mode" : "Voice mode (continuous)"}
              >
                <AudioLines size={18} strokeWidth={1.5} />
              </button>

              <div className="w-px h-5 sm:h-6 bg-white/40 dark:bg-white/10 mx-0.5 sm:mx-1" />

              {disabled ? (
                <button
                  type="button"
                  onClick={onStop}
                  className="h-9 w-9 sm:h-10 sm:w-10 shrink-0 grid place-items-center rounded-[1.25rem] bg-white/55 dark:bg-white/10 text-secondary hover-lift active-press"
                  title="Stop generating"
                >
                  <Square size={14} className="fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleSend}
                  disabled={disabled || councilImageConflict || (!value.trim() && !files.length)}
                  className={`h-9 w-9 sm:h-10 sm:w-10 shrink-0 grid place-items-center rounded-[1.25rem] transition-all duration-300 ${(!value.trim() && !files.length) || disabled || councilImageConflict
                      ? "bg-neutral-200 dark:bg-white/5 text-secondary/50 cursor-not-allowed"
                      : "bg-primary text-white shadow-sm hover-lift active-press animate-breathe"
                    }`}
                  title="Send message"
                >
                  <ArrowUp size={18} strokeWidth={(!value.trim() && !files.length) || disabled || councilImageConflict ? 2 : 2.5} />
                </button>
              )}
            </div>
          </div>
        </div>

        <p className="text-[11px] text-center text-secondary mt-3 sm:mt-4 font-light tracking-wide px-3">
          Kaori can make mistakes. Please verify important information.
        </p>
      </div>
    </div>
  );
}
