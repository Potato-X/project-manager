export const API_BASE = (import.meta.env.VITE_API_BASE_URL || '/api').replace(/\/$/, '')

export async function aiRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  let response: Response
  const headers = new Headers(options.headers)
  if (!(options.body instanceof FormData) && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  try {
    response = await fetch(`${API_BASE}/ai${path}`, {
      ...options,
      headers,
      signal: options.signal ?? AbortSignal.timeout(200000),
    })
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') throw new Error('请求已取消。')
    if (cause instanceof DOMException && cause.name === 'TimeoutError') throw new Error('请求超时，请稍后重试。')
    throw new Error('无法连接后台服务，请确认 server 已启动。')
  }
  const body = await response.json().catch(() => null)
  if (!response.ok) {
    const message = body?.message
    throw new Error(Array.isArray(message) ? message.join('；') : (message || `请求失败（${response.status}）`))
  }
  return body as T
}

export interface ImportedRequirementDocument {
  filename: string
  format: 'pdf' | 'md' | 'docx' | 'doc' | 'txt'
  text: string
  characters: number
  pages?: number
  warnings: string[]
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
  stage: 'planning' | 'coding' | 'testing' | 'committing' | 'packaging' | null
  projectId?: string
  baseCommit?: string
  changeRequest?: string
  commit?: string
  tests?: TestReport
  projectName: string
  totalFiles: number
  files: { path: string; bytes: number }[]
  currentFile?: string
  currentFiles?: string[]
  progressMessage?: string
  canResume?: boolean
  resumedAt?: string
  artifact?: { filename: string; bytes: number }
  error?: { code: string; message: string }
}

export interface TestReport {
  status: 'passed' | 'failed' | 'blocked'
  checkedAt: string
  runner: string
  build: { status: 'passed' | 'failed' | 'blocked'; message: string }
  cases: { id: string; requirement: string; description: string; file: string; status: 'passed' | 'failed' | 'blocked'; message: string; durationMs: number }[]
  uncovered: string[]
  reportPath: string
}
export interface ManagedProject {
  id: string
  name: string
  scope: GenerationScope
  analysisTaskId: string
  head: string
  generationId: string
  updatedAt: string
  versions: { generationId: string; commit: string; summary: string; createdAt: string; tests?: TestReport }[]
  latestTask?: GenerationTask | null
  requirements?: string
}
