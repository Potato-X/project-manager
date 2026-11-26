export interface AiSettings {
  model: string;
  baseUrl: string;
  apiKey: string;
}

export interface AiRuntimeConfig extends AiSettings {
  timeoutMs: number;
  maxOutputTokens: number;
}

export interface RequirementInput {
  name?: string;
  type: 'web' | 'admin' | 'mobile' | 'other';
  description: string;
}

export type AnalysisStage = 'requirements' | 'solutions';
export type TaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface AnalysisFeedback {
  message: string;
  createdAt: string;
}

export interface AnalysisContext {
  feedback: AnalysisFeedback[];
  previousAnalysis?: { requirements: string; solutions: string };
  previousDecision?: string;
}

export interface AnalysisTask {
  id: string;
  status: TaskStatus;
  stage: AnalysisStage | null;
  model: string;
  input: RequirementInput;
  output: { requirements: string; solutions: string };
  createdAt: string;
  updatedAt: string;
  revision: number;
  parentTaskId?: string;
  feedback: AnalysisFeedback[];
  decision?: { selection: string; confirmedAt: string };
  error?: { code: string; message: string };
}

export type AiEvent =
  | { kind: 'snapshot'; task: AnalysisTask }
  | { kind: 'stage'; stage: AnalysisStage }
  | { kind: 'delta'; stage: AnalysisStage; text: string }
  | { kind: 'finished'; task: AnalysisTask }
  | { kind: 'heartbeat' };

export const isTerminal = (status: TaskStatus) =>
  status === 'completed' || status === 'failed' || status === 'cancelled';
