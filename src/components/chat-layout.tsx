"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";

import Sidebar from "./sidebar";
import ChatHeader from "./chat-header";
import EmptyChatState from "./empty-chat-state";
import ActiveChatArea from "./active-chat-area";
import AnimatedAvatar from "./animated-avatar";
import SettingsModal from "./settings-modal";
import ProjectsWorkspace from "./projects-workspace";
import { PomodoroProvider, usePomodoro } from "./pomodoro-context";
import {
  ChatMessage,
  DEFAULT_MODEL,
  DEFAULT_THINKING_CAP,
  MODEL_OPTIONS,
  THINKING_CAP_OPTIONS,
  getModelOption,
  resolveThinkingCapForModel,
  type ChatFeatureMode,
  type ImageDetail,
  type ThinkingCap,
} from "./types";
import { ChatThread } from "./chat-types";
import type { Project } from "@/lib/workspace-api";
import { me, logout as apiLogout, AuthUser } from "./auth";
import { Play, Pause, RotateCcw } from "lucide-react";
import { useNetworkStatus } from "@/hooks/use-network-status";
import { useKaoriVoice } from "@/hooks/use-kaori-voice";
import type { Emotion as AvatarEmotion } from "@/animation/ExpressionController";
import NetworkStatusBanner from "./network-status-banner";
import {
  listChats,
  createChat,
  renameChat,
  deleteChat,
  fetchChat,
  buildChatTitle,
  toggleStarChat,
} from "@/lib/chat-api";

function subscribeSettings(callback: () => void) {
  window.addEventListener("kaori_settings_changed", callback);
  window.addEventListener("storage", callback);
  return () => {
    window.removeEventListener("kaori_settings_changed", callback);
    window.removeEventListener("storage", callback);
  };
}

function getStoredModelSnapshot(): string {
  try {
    const storedModel = localStorage.getItem("kaori_model");
    if (storedModel && MODEL_OPTIONS.some((option) => option.id === storedModel)) {
      return storedModel;
    }
  } catch {
    // Ignore storage access errors
  }
  return DEFAULT_MODEL;
}

function getStoredThinkingCapSnapshot(): ThinkingCap {
  try {
    const storedCap = localStorage.getItem("kaori_thinking_cap");
    if (storedCap && THINKING_CAP_OPTIONS.some((option) => option.id === storedCap)) {
      return storedCap as ThinkingCap;
    }
  } catch {
    // Ignore storage access errors
  }
  return DEFAULT_THINKING_CAP;
}

function getServerModelSnapshot(): string {
  return DEFAULT_MODEL;
}

function getServerThinkingCapSnapshot(): ThinkingCap {
  return DEFAULT_THINKING_CAP;
}

function getTimeGreeting() {
  const hour = new Date().getHours();
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

function getInitialSidebarOpen() {
  // Always return true for initial hydration to match SSR
  return true;
}



function MiniPomodoroTimer() {
  const { running, secondsLeft, mode, toggleRunning, switchMode } = usePomodoro();
  if (!running && secondsLeft === (mode === "focus" ? 25 * 60 : 5 * 60)) return null;

  const mins = Math.floor(secondsLeft / 60);
  const secs = secondsLeft % 60;
  const timeStr = `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;

  return (
    <div className="absolute top-16 sm:top-4 left-1/2 -translate-x-1/2 z-50 glass-panel rounded-full px-4 py-2 flex items-center gap-3 animate-fade-in transition-all scale-90 sm:scale-100 origin-top">
      <div className="flex items-center gap-2">
        <span className="text-lg">{mode === "focus" ? "🧠" : "☕"}</span>
        <span className="font-mono font-medium text-neutral-800 dark:text-neutral-200">{timeStr}</span>
      </div>
      <div className="w-px h-4 bg-neutral-200 dark:bg-neutral-700" />
      <button onClick={toggleRunning} className="text-neutral-500 hover:text-primary transition-colors">
        {running ? <Pause size={16} /> : <Play size={16} />}
      </button>
      <button
        onClick={() => switchMode(mode === "focus" ? "break" : "focus")}
        className="text-neutral-500 hover:text-primary transition-colors"
        title="Skip"
      >
        <RotateCcw size={14} />
      </button>
    </div>
  );
}

function ChatLayoutInner() {
  const router = useRouter();
  const [user, setUser] = useState<AuthUser | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(getInitialSidebarOpen);
  const model = useSyncExternalStore(subscribeSettings, getStoredModelSnapshot, getServerModelSnapshot);
  const thinkingCap = useSyncExternalStore(
    subscribeSettings,
    getStoredThinkingCapSnapshot,
    getServerThinkingCapSnapshot
  );
  const [pendingPrompt, setPendingPrompt] = useState<{ text: string; files?: File[] | null; imageDetail?: ImageDetail; featureMode?: ChatFeatureMode; thinkingCap?: ThinkingCap; messageId?: string } | null>(null);
  const [avatarState, setAvatarState] = useState<{ emotion: AvatarEmotion; speaking: boolean }>({ emotion: "idle", speaking: false });
  const voicePlayer = useKaoriVoice();

  const [chats, setChats] = useState<ChatThread[]>([]);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const pendingNewChatRef = useRef<Promise<string | null> | null>(null);
  const [showAvatar, setShowAvatar] = useState(true);
  const [showSettings, setShowSettings] = useState(false);
  const [activeTab, setActiveTab] = useState("chats");
  const [greeting] = useState(getTimeGreeting);
  const networkStatus = useNetworkStatus({
    onReconnect: () => {
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("online"));
      }
    },
  });

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (!params.has("success") && !params.has("error")) return;

    const timeoutId = window.setTimeout(() => setShowSettings(true), 0);
    return () => window.clearTimeout(timeoutId);
  }, []);

  // Normalize unknown stored model and adjust mobile sidebar after mount
  useEffect(() => {
    if (typeof window !== "undefined") {
      try {
        const storedModel = localStorage.getItem("kaori_model");
        if (storedModel && !MODEL_OPTIONS.some((option) => option.id === storedModel)) {
          localStorage.setItem("kaori_model", DEFAULT_MODEL);
          const defaultOption = getModelOption(DEFAULT_MODEL);
          if (defaultOption) {
            localStorage.setItem("kaori_provider", defaultOption.provider);
          }
          window.dispatchEvent(new Event("kaori_settings_changed"));
        }
      } catch {
        // Ignore storage errors
      }

      // Fix hydration mismatch for sidebar by checking window size after initial render
      if (window.innerWidth < 1024) {
        setTimeout(() => setSidebarOpen(false), 0);
      }
    }
  }, []);

  const handleModelChange = (nextModel: string) => {
    if (typeof window !== "undefined") {
      try {
        localStorage.setItem("kaori_model", nextModel);
        const matched = getModelOption(nextModel);
        if (matched) {
          localStorage.setItem("kaori_provider", matched.provider);
        }
        window.dispatchEvent(new Event("kaori_settings_changed"));
      } catch {
        // Ignore storage errors
      }
    }
  };

  const handleThinkingCapChange = (nextCap: ThinkingCap) => {
    if (typeof window !== "undefined") {
      try {
        localStorage.setItem("kaori_thinking_cap", nextCap);
        window.dispatchEvent(new Event("kaori_settings_changed"));
      } catch {
        // Ignore storage errors
      }
    }
  };

  const handleToggleSpeak = (id: string, text: string) => {
    void voicePlayer.playMessage(id, text, { expressive: true });
  };

  // Init: check auth + load chats
  useEffect(() => {
    (async () => {
      try {
        const u = await me();
        setUser(u);
        if (!u) {
          router.replace("/login");
          return;
        }

        const data = await listChats();
        if (Array.isArray(data) && data.length) {
          const safeChats = data.map((c) => ({
            id: c.id,
            title: c.title || "New chat",
            messages: [],
            isStarred: c.isStarred,
            projectId: c.projectId,
            createdAt: c.createdAt,
            updatedAt: c.updatedAt,
          }));
          setChats(safeChats);

          // Check if the most recent chat is already empty
          const full = await fetchChat(safeChats[0].id);
          const hasMessages = full.messages && full.messages.length > 0;

          if (!hasMessages) {
            // Re-use the existing empty chat at the top
            setActiveChatId(safeChats[0].id);
            setChats((prev) =>
              prev.map((c) =>
                c.id === safeChats[0].id ? { ...c, messages: [] } : c
              )
            );
          } else {
            // The top chat has messages, so spawn a fresh one for the new session
            handleNewChat();
          }
        } else {
          await handleNewChat();
        }
      } catch (err) {
        console.error("Init error:", err);
        await handleNewChat();
      }
    })();
  }, [router]);



  const activeChat = activeChatId ? chats.find((c) => c.id === activeChatId) : null;
  const isEmpty = !activeChat || activeChat.messages.length === 0;

  const updateChat = (id: string, updater: (c: ChatThread) => ChatThread) => {
    setChats((prev) => prev.map((c) => (c.id === id ? updater(c) : c)));
  };

  // ── NEW CHAT ──
  function handleNewChat(projectId: string | null = null): Promise<string | null> {
    if (window.innerWidth < 1024) setSidebarOpen(false);

    // Optimistic UI: Immediately render an empty placeholder chat
    const tempId = `temp-${Date.now()}`;
    const thread: ChatThread = {
      id: tempId,
      title: "New chat",
      messages: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      projectId,
    };

    setChats((prev) => [thread, ...prev]);
    setActiveChatId(thread.id);

    // Run the actual API creation in the background and track its promise
    const creationPromise = createChat(undefined, projectId)
      .then((newChat) => {
        // Swap the temporary local ID with the real database ID
        setChats((prev) => prev.map(c => c.id === tempId ? { ...c, id: newChat.id, title: newChat.title } : c));
        setActiveChatId((current) => current === tempId ? newChat.id : current);
        return newChat.id;
      })
      .catch((err) => {
        console.error("Create chat error:", err);
        // Revert if the server failed
        setChats((prev) => prev.filter(c => c.id !== tempId));
        setActiveChatId((current) => current === tempId ? null : current);
        return null;
      })
      .finally(() => {
        if (pendingNewChatRef.current === creationPromise) {
          pendingNewChatRef.current = null;
        }
      });

    pendingNewChatRef.current = creationPromise;
    return creationPromise;
  }

  function handleStartProjectChat(project: Project) {
    handleNewChat(project.id);
    setActiveTab("chats");
  }

  async function handleOpenProjectChat(chatId: string) {
    setActiveTab("chats");
    await handleSelectChat(chatId);
  }

  // ── SELECT CHAT ──
  async function handleSelectChat(id: string) {
    setActiveChatId(id);
    if (window.innerWidth < 1024) setSidebarOpen(false);

    const existing = chats.find((c) => c.id === id);
    if (existing && existing.messages.length > 0) return;

    try {
      const full = await fetchChat(id);
      updateChat(id, (c) => ({ ...c, messages: full.messages || [] }));
    } catch (err) {
      console.error("Load chat error:", err);
    }
  }

  // ── RENAME CHAT ──
  async function handleRenameChat(id: string, title: string) {
    updateChat(id, (c) => ({ ...c, title }));
    try {
      await renameChat(id, title);
    } catch (err) {
      console.error("Rename error:", err);
    }
  }

  // ── DELETE CHAT ──
  async function handleDeleteChat(id: string) {
    const remaining = chats.filter((c) => c.id !== id);
    setChats(remaining);
    if (activeChatId === id) {
      if (remaining.length) {
        await handleSelectChat(remaining[0].id);
      } else {
        await handleNewChat();
      }
    }
    try {
      await deleteChat(id);
    } catch (err) {
      console.error("Delete error:", err);
    }
  }

  // ── STAR CHAT ──
  async function handleToggleStarChat(id: string, isStarred: boolean) {
    updateChat(id, (c) => ({ ...c, isStarred }));
    try {
      await toggleStarChat(id, isStarred);
    } catch (err) {
      console.error("Star chat error:", err);
      // Revert on error
      updateChat(id, (c) => ({ ...c, isStarred: !isStarred }));
    }
  }

  // ── LOGOUT ──
  async function handleLogout() {
    await apiLogout();
    router.replace("/login");
  }

  // ── SEND INITIAL MESSAGE ──
  async function handleSendInitial(
    text: string,
    files?: File[] | null,
    imageDetail?: ImageDetail,
    featureMode?: ChatFeatureMode,
    messageThinkingCap?: ThinkingCap
  ) {
    if (!text && !files?.length) return;
    const resolvedThinkingCap = resolveThinkingCapForModel(model, messageThinkingCap ?? thinkingCap);

    let targetChatId = activeChatId;
    const shouldRename = !activeChat || activeChat.messages.length === 0;
    if (!targetChatId || targetChatId.startsWith("temp-")) {
      const pendingPromise = pendingNewChatRef.current;
      const resolvedId = pendingPromise ? await pendingPromise.catch(() => null) : null;
      if (resolvedId && !resolvedId.startsWith("temp-")) {
        targetChatId = resolvedId;
      } else {
        targetChatId = await handleNewChat(activeChat?.projectId ?? null);
      }
      if (!targetChatId || targetChatId.startsWith("temp-")) {
        console.warn("Unable to initialize the new chat on the server. Please try again.");
        return;
      }
    }

    const messageId = crypto.randomUUID();
    const mappedFiles = files ? files.map(f => ({
      url: URL.createObjectURL(f),
      name: f.name,
      type: f.type,
      size: f.size
    })) : undefined;

    const userMsg: ChatMessage = {
      id: messageId,
      role: "user",
      content: text,
      files: mappedFiles,
      featureMode,
      thinkingCap: resolvedThinkingCap,
      timestamp: new Date().toISOString(),
    };
    updateChat(targetChatId, (c) => ({
      ...c,
      messages: [...c.messages, userMsg],
      updatedAt: new Date().toISOString(),
    }));

    if (shouldRename) {
      const title = buildChatTitle(text || files?.[0]?.name || "New chat");
      handleRenameChat(targetChatId, title);
    }

    setPendingPrompt({ text, files, imageDetail, featureMode, thinkingCap: resolvedThinkingCap, messageId });
  }

  return (
    <div className="h-dvh w-full flex overflow-hidden bg-[hsl(var(--background))] relative">
      <MiniPomodoroTimer />
      {/* Floating Avatar */}
      {showAvatar && (
        <div className="hidden lg:block fixed bottom-0 right-0 2xl:right-6 w-[260px] 2xl:w-[320px] h-[480px] 2xl:h-[580px] z-[25] pointer-events-none opacity-95 transition-all duration-700 ease-[cubic-bezier(0.34,1.56,0.64,1)] will-change-transform animate-fade-in">
          <AnimatedAvatar
            emotion={voicePlayer.isSpeaking ? voicePlayer.speakingEmotion : avatarState.emotion}
            speaking={voicePlayer.isSpeaking || avatarState.speaking}
            audioLevel={voicePlayer.isSpeaking ? voicePlayer.audioLevel : 0}
          />
        </div>
      )}

      {/* Sidebar */}
      <Sidebar
        chats={chats}
        activeChatId={activeChatId || ""}
        onSelectChat={handleSelectChat}
        onNewChat={() => handleNewChat()}
        onRenameChat={handleRenameChat}
        onDeleteChat={handleDeleteChat}
        onToggleStarChat={handleToggleStarChat}
        open={sidebarOpen}
        onToggle={() => setSidebarOpen((p) => !p)}
        user={user}
        onLogout={handleLogout}
        onOpenSettings={() => setShowSettings(true)}
        activeTab={activeTab}
        onTabChange={setActiveTab}
      />

      <SettingsModal isOpen={showSettings} onClose={() => setShowSettings(false)} />

      {/* Main chat area wrapper to prevent margin overflow */}
      <div className="flex h-full w-full p-2 sm:p-4 lg:py-4 lg:pr-4">
        <main
          className={`flex-1 relative z-10 w-full h-full flex flex-col min-w-0 min-h-0 overflow-hidden glass-panel rounded-[1.25rem] sm:rounded-[2rem] transition-all will-change-transform transform-gpu duration-500 ease-[cubic-bezier(0.34,1.56,0.64,1)] ${sidebarOpen ? "lg:ml-[320px]" : "lg:ml-4"}`}
        >
          <ChatHeader
            onToggleSidebar={() => setSidebarOpen((p) => !p)}
            sidebarOpen={sidebarOpen}
            showAvatar={showAvatar}
            onToggleAvatar={() => setShowAvatar((prev) => !prev)}
          />

          <div className="px-3 sm:px-6 pt-2 shrink-0">
            <NetworkStatusBanner
              phase={networkStatus.phase}
              elapsed={networkStatus.elapsed}
              maxWaitSeconds={networkStatus.maxWaitSeconds}
              onCancel={() => {
                networkStatus.cancel();
                if (typeof window !== "undefined") {
                  window.dispatchEvent(new CustomEvent("kaori_cancel_network_wait"));
                }
              }}
              onRetry={() => void networkStatus.reconnectNow()}
            />
            {voicePlayer.error && (
              <div
                role="status"
                className="mt-2 flex items-center justify-between gap-3 rounded-2xl border border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-900 dark:text-amber-200 backdrop-blur-xl animate-fade-in"
              >
                <span className="truncate">{voicePlayer.error}</span>
                <button
                  type="button"
                  onClick={voicePlayer.clearError}
                  className="shrink-0 font-medium underline underline-offset-2 hover:opacity-80 cursor-pointer"
                >
                  Dismiss
                </button>
              </div>
            )}
          </div>

          {activeTab === "chats" ? (
            <>
              {isEmpty ? (
                <EmptyChatState
                  greeting={greeting}
                  userName={user?.name?.split(" ")[0] || ""}
                  onSend={handleSendInitial}
                  model={model}
                  setModel={handleModelChange}
                  thinkingCap={thinkingCap}
                  onThinkingCapChange={handleThinkingCapChange}
                />
              ) : (
                <ActiveChatArea
                  activeChat={activeChat!}
                  model={model}
                  setModel={handleModelChange}
                  thinkingCap={thinkingCap}
                  onThinkingCapChange={handleThinkingCapChange}
                  updateChat={updateChat}
                  onAvatarStateChange={(emotion, speaking) => setAvatarState({ emotion, speaking })}
                  pendingPrompt={pendingPrompt}
                  clearPendingPrompt={() => setPendingPrompt(null)}
                  playingMessageId={voicePlayer.playingMessageId}
                  loadingMessageId={voicePlayer.loadingMessageId}
                  onToggleSpeak={handleToggleSpeak}
                />
              )}
            </>
          ) : activeTab === "projects" ? (
            <ProjectsWorkspace
              onStartChat={handleStartProjectChat}
              onOpenChat={(chatId) => void handleOpenProjectChat(chatId)}
              projectChats={chats}
            />
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center text-center animate-fade-in p-8">
              <div className="w-16 h-16 rounded-2xl bg-neutral-100 dark:bg-neutral-800 flex items-center justify-center mb-6">
                {activeTab === 'projects' ? <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-neutral-400"><polyline points="21 8 21 21 3 21 3 8" /><rect x="1" y="3" width="22" height="5" /><line x1="10" y1="12" x2="14" y2="12" /></svg> :
                  activeTab === 'artifacts' ? <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-neutral-400"><rect x="4" y="4" width="16" height="16" rx="2" ry="2" /><rect x="9" y="9" width="6" height="6" /><line x1="9" y1="1" x2="9" y2="4" /><line x1="15" y1="1" x2="15" y2="4" /><line x1="9" y1="20" x2="9" y2="23" /><line x1="15" y1="20" x2="15" y2="23" /><line x1="20" y1="9" x2="23" y2="9" /><line x1="20" y1="14" x2="23" y2="14" /><line x1="1" y1="9" x2="4" y2="9" /><line x1="1" y1="14" x2="4" y2="14" /></svg> :
                    activeTab === 'code' ? <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-neutral-400"><polyline points="16 18 22 12 16 6" /><polyline points="8 6 2 12 8 18" /></svg> : null}
              </div>
              <h2 className="text-2xl font-semibold text-neutral-800 dark:text-neutral-200 mb-2 capitalize">
                {activeTab} Workspace
              </h2>
              <p className="text-neutral-500 max-w-sm">
                This feature is scheduled for Phase 6 of the Kaori AI Godmode plan. Coming soon!
              </p>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}

export default function ChatLayout() {
  return (
    <PomodoroProvider>
      <ChatLayoutInner />
    </PomodoroProvider>
  );
}
