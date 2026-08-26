const BASE_URL = import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:4100';
const AUTH_TOKEN = import.meta.env.VITE_API_AUTH_TOKEN as string | undefined;

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(AUTH_TOKEN ? { Authorization: `Bearer ${AUTH_TOKEN}` } : {}),
      ...init?.headers,
    },
  });
  if (!res.ok) {
    throw new Error(`${init?.method ?? 'GET'} ${path} failed: ${res.status} ${await res.text()}`);
  }
  return res.json() as Promise<T>;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  techStack?: string;
  createdAt: string;
  currentLoop: number;
  currentStage: string;
}

export const api = {
  health: () => request<{ status: string }>('/health'),
  listProjects: () => request<Project[]>('/api/projects'),
};
