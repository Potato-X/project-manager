export const API_BASE = (import.meta.env.VITE_API_BASE_URL || '/api').replace(/\/$/, '')

export async function aiRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${API_BASE}/ai${path}`, {
      ...options,
      headers: { 'Content-Type': 'application/json', ...options.headers },
      signal: options.signal ?? AbortSignal.timeout(200000),
    })
  } catch {
    throw new Error('无法连接后台服务，请确认 server 已启动。')
  }
  const body = await response.json().catch(() => null)
  if (!response.ok) {
    const message = body?.message
    throw new Error(Array.isArray(message) ? message.join('；') : (message || `请求失败（${response.status}）`))
  }
  return body as T
}

export interface PublicAiConfig {
  model: string
  baseUrl: string
  hasApiKey: boolean
  presets: { id: string; name: string }[]
}

export interface AnalysisTask {
  id: string
  model: string
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  stage: 'requirements' | 'solutions' | null
  input: { name?: string; type: string; description: string }
  output: { requirements: string; solutions: string }
  revision?: number
  parentTaskId?: string
  feedback?: { message: string; createdAt: string }[]
  decision?: { selection: string; confirmedAt: string }
  error?: { code: string; message: string }
}

export type GenerationScope = 'frontend' | 'backend' | 'fullstack'

export interface GenerationTask {
  id: string
  analysisTaskId: string
  revision: number
  scope: GenerationScope
  selection: string
  confirmedAt: string
  model: string
  status: AnalysisTask['status']
  stage: 'planning' | 'coding' | 'packaging' | null
  projectName: string
  totalFiles: number
  files: { path: string; bytes: number }[]
  currentFile?: string
  progressMessage?: string
  artifact?: { filename: string; bytes: number }
  error?: { code: string; message: string }
}
