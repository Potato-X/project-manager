import { type AnalysisTask, type TaskStatus } from './ai.types';

export const GENERATION_SCOPES = ['frontend', 'backend', 'fullstack'] as const;
export type GenerationScope = typeof GENERATION_SCOPES[number];

export interface ProjectFile { path: string; content: string }
export interface ProjectPlan {
  name: string;
  architecture: string;
  files: { path: string; purpose: string }[];
}
export type GenerationStage = 'planning' | 'coding' | 'packaging';
export interface GenerationTask {
  id: string;
  analysisTaskId: string;
  revision: number;
  scope: GenerationScope;
  selection: string;
  confirmedAt: string;
  model: string;
  status: TaskStatus;
  stage: GenerationStage | null;
  projectName: string;
  totalFiles: number;
  files: { path: string; bytes: number }[];
  currentFile?: string;
  progressMessage?: string;
  artifact?: { filename: string; bytes: number };
  error?: { code: string; message: string };
  createdAt: string;
  updatedAt: string;
}
export interface SavedGeneration { task: GenerationTask; source: AnalysisTask }
export type GenerationEvent =
  | { kind: 'snapshot' | 'progress' | 'finished'; task: GenerationTask }
  | { kind: 'heartbeat' };
