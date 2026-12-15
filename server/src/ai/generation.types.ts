import { type AnalysisTask, type TaskStatus } from './ai.types';

export const GENERATION_SCOPES = ['frontend', 'backend', 'fullstack'] as const;
export type GenerationScope = typeof GENERATION_SCOPES[number];

export interface ProjectFile { path: string; content: string; encoding?: 'base64' }
export interface ProjectPlan {
  name: string;
  architecture: string;
  summary?: string;
  files: { path: string; purpose: string; dependsOn?: string[]; template?: 'auto' | 'none' }[];
}
export interface GenerationCheckpoint {
  plan: ProjectPlan;
  kept: string[];
  phase: 'coding' | 'testing' | 'packaging';
  hashes: Record<string, string>;
}
export interface GenerationRecovery {
  checkpoint?: GenerationCheckpoint;
  files: ProjectFile[];
  projectName?: string;
  nextFile?: string;
}
export interface TestCase { id: string; requirement: string; description: string; file: string }
export interface TestPlan { cases: TestCase[]; uncovered: string[] }
export interface TestResult extends TestCase { status: 'passed' | 'failed' | 'blocked'; message: string; durationMs: number }
export interface TestReport {
  status: 'passed' | 'failed' | 'blocked'; checkedAt: string; runner: string;
  build: { status: 'passed' | 'failed' | 'blocked'; message: string };
  cases: TestResult[]; uncovered: string[]; reportPath: string;
}
export interface IterationContext {
  projectId: string; projectName: string; baseCommit: string; request: string; history: string; files: ProjectFile[];
  requirements?: string;
}
export interface ProjectVersion {
  generationId: string; commit: string; summary: string; createdAt: string; tests?: TestReport;
}
export interface ManagedProject {
  id: string; name: string; scope: GenerationScope; analysisTaskId: string;
  head: string; generationId: string; versions: ProjectVersion[]; updatedAt: string;
}
export type GenerationStage = 'planning' | 'coding' | 'testing' | 'committing' | 'packaging';
export interface GenerationRequestMetric {
  label: string; attempt: number; durationMs: number; firstTokenMs?: number;
  inputCharacters: number; outputCharacters: number;
  outcome: 'success' | 'failed' | 'cancelled'; code?: string;
}
export interface GenerationMetrics {
  requests: GenerationRequestMetric[];
  templateFiles: string[];
  stageDurationMs: Partial<Record<GenerationStage, number>>;
}
export interface GenerationTask {
  id: string;
  analysisTaskId: string;
  revision: number;
  scope: GenerationScope;
  projectId?: string;
  baseCommit?: string;
  changeRequest?: string;
  commit?: string;
  tests?: TestReport;
  selection: string;
  confirmedAt: string;
  model: string;
  status: TaskStatus;
  stage: GenerationStage | null;
  projectName: string;
  totalFiles: number;
  files: { path: string; bytes: number; encoding?: 'base64' }[];
  currentFile?: string;
  currentFiles?: string[];
  metrics?: GenerationMetrics;
  progressMessage?: string;
  canResume?: boolean;
  resumedAt?: string;
  artifact?: { filename: string; bytes: number };
  error?: { code: string; message: string };
  createdAt: string;
  updatedAt: string;
}
export interface SavedGeneration { task: GenerationTask; source: AnalysisTask; iteration?: IterationContext; verificationOnly?: boolean; checkpoint?: GenerationCheckpoint }
export type GenerationEvent =
  | { kind: 'snapshot' | 'progress' | 'finished'; task: GenerationTask }
  | { kind: 'heartbeat' };
