export type Project = {
  id: string;
  name: string;
  description: string;
  instructions: string;
  chatCount: number;
  createdAt: string;
  updatedAt: string;
};

export type Memory = {
  id: string;
  content: string;
  tags: string[];
  category: string;
  scope: string;
  status: string;
  projectId?: string | null;
  sourceType: string;
  sourceConversationId?: string | null;
  expiresAt?: string | null;
  createdAt: string;
  updatedAt: string;
};

export type MemorySettings = {
  enabled: boolean;
  readEnabled: boolean;
  suggestionsEnabled: boolean;
  autoSavePreferences: boolean;
};

const HEADERS = { "X-Requested-With": "XMLHttpRequest" };

async function silentRefresh(): Promise<boolean> {
  try {
    const res = await fetch("/api/auth/refresh", {
      method: "POST",
      credentials: "include",
      headers: HEADERS,
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
  let response = await fetch(url, { ...init, credentials: "include", cache: "no-store" });
  if (response.status === 401) {
    const refreshed = await silentRefresh();
    if (refreshed) {
      response = await fetch(url, { ...init, credentials: "include", cache: "no-store" });
    }
  }
  const text = await response.text();
  let data: Record<string, unknown> | null = null;
  if (text.trim()) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch (err) {
      if (!response.ok) {
        throw new Error(`Request failed (${response.status}): ${text.slice(0, 100)}`);
      }
      throw new Error(
        `Failed to parse API response (${response.status}): ${
          err instanceof Error ? err.message : "Invalid JSON"
        }`
      );
    }
  }
  if (!response.ok) {
    const errMsg =
      data && typeof data === "object" && typeof data.error === "string"
        ? data.error
        : `Request failed (${response.status})`;
    throw new Error(errMsg);
  }
  return data as T;
}

export const listProjects = () => request<Project[]>("/api/projects", { headers: HEADERS });

export const createProject = (fields: Pick<Project, "name" | "description" | "instructions">) =>
  request<Project>("/api/projects", {
    method: "POST",
    headers: { ...HEADERS, "Content-Type": "application/json" },
    body: JSON.stringify(fields),
  });

export const updateProject = (id: string, fields: Pick<Project, "name" | "description" | "instructions">) =>
  request<Project>(`/api/projects/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { ...HEADERS, "Content-Type": "application/json" },
    body: JSON.stringify(fields),
  });

export const deleteProject = (id: string) =>
  request<{ success: true }>(`/api/projects/${encodeURIComponent(id)}`, { method: "DELETE", headers: HEADERS });

export const listMemories = () => request<Memory[]>("/api/memories", { headers: HEADERS });

export const createMemory = (content: string, tags: string[]) =>
  request<Memory>("/api/memories", {
    method: "POST",
    headers: { ...HEADERS, "Content-Type": "application/json" },
    body: JSON.stringify({ content, tags }),
  });

export const updateMemory = (id: string, content: string, tags: string[]) =>
  request<Memory>(`/api/memories/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { ...HEADERS, "Content-Type": "application/json" },
    body: JSON.stringify({ content, tags }),
  });

export const deleteMemory = (id: string) =>
  request<{ success: true }>(`/api/memories/${encodeURIComponent(id)}`, { method: "DELETE", headers: HEADERS });

export const updateMemoryStatus = (id: string, status: Memory["status"]) =>
  request<{ success: true; status: string }>(`/api/memories/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { ...HEADERS, "Content-Type": "application/json" },
    body: JSON.stringify({ status }),
  });

export const getMemorySettings = () =>
  request<MemorySettings>("/api/memory-settings", { headers: HEADERS });

export const saveMemorySettings = (settings: Partial<MemorySettings>) =>
  request<MemorySettings>("/api/memory-settings", {
    method: "PATCH",
    headers: { ...HEADERS, "Content-Type": "application/json" },
    body: JSON.stringify(settings),
  });
