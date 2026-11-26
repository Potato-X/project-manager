import {
  ConflictException, Injectable, type MessageEvent, NotFoundException, type OnModuleDestroy,
  type OnModuleInit, ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Observable, Subject } from 'rxjs';
import { AiConfigService } from './ai-config.service';
import { type AiEvent, type AnalysisContext, type AnalysisFeedback, type AnalysisTask, isTerminal, type RequirementInput } from './ai.types';
import { RequirementsGraph } from './requirements.graph';
import { AiProviderError } from './responses.client';
import { writeJsonAtomic } from './storage';

interface RunningTask {
  task: AnalysisTask;
  events: Subject<AiEvent>;
  abort: AbortController;
  execution?: Promise<void>;
}

@Injectable()
export class AiTasksService implements OnModuleInit, OnModuleDestroy {
  private readonly tasks = new Map<string, RunningTask>();
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly settings: AiConfigService, private readonly graph: RequirementsGraph) {}

  private get directory() { return resolve(this.settings.dataDirectory, 'tasks'); }

  async onModuleInit() {
    await mkdir(this.directory, { recursive: true });
    for (const filename of await readdir(this.directory)) {
      if (!/^[0-9a-f-]{36}\.json$/i.test(filename)) continue;
      const task = JSON.parse(await readFile(resolve(this.directory, filename), 'utf8')) as AnalysisTask;
      if (task.id !== filename.slice(0, -5) || !task.output || !task.input) {
        throw new Error('Invalid saved AI task.');
      }
      task.revision ??= 1;
      task.feedback ??= [];
      if (!isTerminal(task.status)) {
        task.status = 'failed';
        task.updatedAt = new Date().toISOString();
        task.error = { code: 'SERVER_RESTARTED', message: '服务重启中断了本次分析，请重新发起分析。' };
        await this.persist(task);
      }
      this.tasks.set(task.id, { task, events: new Subject(), abort: new AbortController() });
    }
  }

  create(input: RequirementInput) { return this.enqueue(input); }

  async refine(id: string, message: string) {
    const task = this.snapshot(id);
    if (task.status !== 'completed') {
      throw new ConflictException('请等待本轮分析完成后再补充；失败或停止的分析可以先重试。');
    }
    return this.enqueue(task.input, task, [...task.feedback, { message, createdAt: new Date().toISOString() }]);
  }

  async retry(id: string) {
    const task = this.snapshot(id);
    if (!isTerminal(task.status)) throw new ConflictException('本轮分析仍在执行，请等待完成或先停止分析。');
    return this.enqueue(task.input, task, task.feedback);
  }

  async confirm(id: string, selection: string) {
    const entry = this.find(id);
    if (entry.task.status !== 'completed') throw new ConflictException('只有完整分析完成的方案才能确认。');
    const now = new Date().toISOString();
    const next: AnalysisTask = { ...entry.task, decision: { selection, confirmedAt: now }, updatedAt: now };
    await this.persist(next);
    entry.task = next;
    return this.snapshot(id);
  }

  private contextFor(parent: AnalysisTask, feedback: AnalysisFeedback[]): AnalysisContext {
    let previous: AnalysisTask | undefined = parent;
    const visited = new Set<string>();
    while (previous && previous.status !== 'completed' && !visited.has(previous.id)) {
      visited.add(previous.id);
      previous = previous.parentTaskId ? this.tasks.get(previous.parentTaskId)?.task : undefined;
    }
    return {
      feedback: structuredClone(feedback),
      ...(previous?.status === 'completed' ? {
        previousAnalysis: structuredClone(previous.output), previousDecision: previous.decision?.selection,
      } : {}),
    };
  }

  private async enqueue(input: RequirementInput, parent?: AnalysisTask, feedback: AnalysisFeedback[] = []) {
    const config = this.settings.getRuntimeConfig();
    if ([...this.tasks.values()].filter(value => !isTerminal(value.task.status)).length >= 2) {
      throw new ServiceUnavailableException('已有两个分析任务正在执行，请等待完成后重试。');
    }
    const now = new Date().toISOString();
    const task: AnalysisTask = {
      id: randomUUID(), status: 'queued', stage: null, model: config.model,
      input: { ...input }, output: { requirements: '', solutions: '' }, createdAt: now, updatedAt: now,
      revision: (parent?.revision ?? 0) + 1, feedback: structuredClone(feedback),
      ...(parent ? { parentTaskId: parent.id } : {}),
    };
    const entry: RunningTask = { task, events: new Subject(), abort: new AbortController() };
    this.tasks.set(task.id, entry);
    try { await this.persist(task); } catch (error) { this.tasks.delete(task.id); throw error; }
    entry.execution = this.execute(entry, config, parent ? this.contextFor(parent, feedback) : undefined);
    return this.snapshot(task.id);
  }

  private async execute(entry: RunningTask, config: Parameters<RequirementsGraph['run']>[1], context?: AnalysisContext) {
    const { task, abort } = entry;
    try {
      abort.signal.throwIfAborted();
      task.status = 'running';
      const output = await this.graph.run(task.input, config, abort.signal, async stage => {
        abort.signal.throwIfAborted();
        task.stage = stage;
        task.updatedAt = new Date().toISOString();
        await this.persist(task);
        entry.events.next({ kind: 'stage', stage });
      }, (stage, text) => {
        if (abort.signal.aborted) return;
        task.output[stage] += text;
        task.updatedAt = new Date().toISOString();
        entry.events.next({ kind: 'delta', stage, text });
      }, context);
      abort.signal.throwIfAborted();
      task.output = output;
      task.status = 'completed';
    } catch (error) {
      if (abort.signal.aborted) {
        task.status = 'cancelled';
      } else {
        task.status = 'failed';
        task.error = error instanceof AiProviderError
          ? { code: error.code, message: error.message }
          : { code: 'ANALYSIS_FAILED', message: '需求分析失败，请重试。' };
      }
    }
    task.updatedAt = new Date().toISOString();
    try { await this.persist(task); } catch {
      task.status = 'failed';
      task.error = { code: 'STORAGE_FAILED', message: '分析结果保存失败，请检查服务器存储空间。' };
    }
    entry.events.next({ kind: 'finished', task: this.snapshot(task.id) });
    entry.events.complete();
  }

  private persist(task: AnalysisTask) {
    const snapshot = structuredClone(task);
    const write = this.writes.then(() => writeJsonAtomic(resolve(this.directory, `${task.id}.json`), snapshot));
    this.writes = write.catch(() => undefined);
    return write;
  }

  private find(id: string) {
    const entry = this.tasks.get(id);
    if (!entry) throw new NotFoundException('分析任务不存在。');
    return entry;
  }

  snapshot(id: string) { return structuredClone(this.find(id).task); }

  events(id: string): Observable<MessageEvent> {
    const entry = this.find(id);
    return new Observable(subscriber => {
      const subscription = entry.events.subscribe({
        next: event => {
          subscriber.next({ data: event });
          if (event.kind === 'finished') subscriber.complete();
        },
        error: error => subscriber.error(error),
      });
      subscriber.next({ data: { kind: 'snapshot', task: this.snapshot(id) } satisfies AiEvent });
      if (isTerminal(entry.task.status)) subscriber.complete();
      const heartbeat = setInterval(() => subscriber.next({ data: { kind: 'heartbeat' } }), 15000);
      return () => { clearInterval(heartbeat); subscription.unsubscribe(); };
    });
  }

  async cancel(id: string) {
    const entry = this.find(id);
    if (!isTerminal(entry.task.status)) {
      entry.abort.abort();
      await entry.execution;
    }
    return this.snapshot(id);
  }

  async onModuleDestroy() {
    for (const entry of this.tasks.values()) entry.abort.abort();
    await Promise.allSettled([...this.tasks.values()].map(entry => entry.execution));
    for (const entry of this.tasks.values()) entry.events.complete();
    await this.writes;
  }
}
