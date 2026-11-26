import {
  ConflictException, Injectable, type MessageEvent, NotFoundException,
  type OnModuleDestroy, type OnModuleInit, ServiceUnavailableException, StreamableFile,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { Observable, Subject } from 'rxjs';
import { AiConfigService } from './ai-config.service';
import { AiTasksService } from './ai-tasks.service';
import { type AiRuntimeConfig, type AnalysisTask, isTerminal } from './ai.types';
import { GENERATION_SCOPES, type GenerationEvent, type GenerationScope, type GenerationTask, type ProjectFile, type SavedGeneration } from './generation.types';
import { REQUIREMENTS_FILE } from './project-files';
import { PROJECT_SCOPES } from './project-scope';
import { ProjectGraph } from './project.graph';
import { projectZip } from './project-zip';
import { AiProviderError } from './responses.client';
import { writeJsonAtomic } from './storage';

interface Entry extends SavedGeneration {
  events: Subject<GenerationEvent>;
  abort: AbortController;
  execution?: Promise<void>;
}

@Injectable()
export class GenerationService implements OnModuleInit, OnModuleDestroy {
  private readonly entries = new Map<string, Entry>();
  private writes: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly settings: AiConfigService,
    private readonly analyses: AiTasksService,
    private readonly graph: ProjectGraph,
  ) {}
  private get directory() { return resolve(this.settings.dataDirectory, 'generations'); }
  private projectDirectory(id: string) { return resolve(this.settings.dataDirectory, 'projects', id); }

  async onModuleInit() {
    await mkdir(this.directory, { recursive: true });
    for (const filename of await readdir(this.directory)) {
      if (!/^[0-9a-f-]{36}\.json$/i.test(filename)) continue;
      const saved = JSON.parse(await readFile(resolve(this.directory, filename), 'utf8')) as SavedGeneration;
      if (saved.task?.id !== filename.slice(0, -5) || !saved.source?.decision || !Array.isArray(saved.task.files)) {
        throw new Error('Invalid saved generation task.');
      }
      saved.task.scope ??= 'frontend';
      if (!GENERATION_SCOPES.includes(saved.task.scope)) throw new Error('Invalid saved generation scope.');
      const entry: Entry = { ...saved, events: new Subject(), abort: new AbortController() };
      if (!isTerminal(entry.task.status)) {
        entry.task.status = 'failed';
        entry.task.updatedAt = new Date().toISOString();
        entry.task.error = { code: 'SERVER_RESTARTED', message: '服务重启中断了项目生成，可以重试。' };
        await this.persist(entry);
      }
      this.entries.set(entry.task.id, entry);
    }
  }

  latest(analysisId: string, scope?: GenerationScope): GenerationTask | null {
    const analysis = this.analyses.snapshot(analysisId);
    const matches = [...this.entries.values()].filter(entry => this.matches(entry.task, analysis) && (!scope || entry.task.scope === scope))
      .sort((a, b) => a.task.createdAt.localeCompare(b.task.createdAt));
    return matches.length ? structuredClone(matches.at(-1)!.task) : null;
  }

  private matches(task: GenerationTask, analysis: AnalysisTask) {
    return task.analysisTaskId === analysis.id && task.confirmedAt === analysis.decision?.confirmedAt &&
      task.selection === analysis.decision?.selection;
  }

  async create(analysisId: string, scope: GenerationScope = 'frontend') {
    const source = this.analyses.snapshot(analysisId);
    if (source.status !== 'completed' || !source.decision) {
      throw new ConflictException('请先完成需求分析并确认技术方案，再生成项目。');
    }
    const previous = this.latest(analysisId, scope);
    if (previous && (previous.status === 'completed' || !isTerminal(previous.status))) return previous;
    if ([...this.entries.values()].some(entry => entry.task.analysisTaskId === analysisId && !isTerminal(entry.task.status))) {
      throw new ConflictException('此版本还有生成任务在执行，请先停止或等待完成。');
    }
    if ([...this.entries.values()].filter(entry => !isTerminal(entry.task.status)).length >= 2) {
      throw new ServiceUnavailableException('已有两个项目正在生成，请稍后重试。');
    }
    const config = this.settings.getRuntimeConfig();
    const now = new Date().toISOString();
    const task: GenerationTask = {
      id: randomUUID(), analysisTaskId: source.id, revision: source.revision, scope,
      selection: source.decision.selection, confirmedAt: source.decision.confirmedAt,
      model: config.model, status: 'queued', stage: null, projectName: '', totalFiles: 0,
      files: [], createdAt: now, updatedAt: now,
    };
    const entry: Entry = { task, source, events: new Subject(), abort: new AbortController() };
    this.entries.set(task.id, entry);
    try { await this.persist(entry); } catch (error) { this.entries.delete(task.id); throw error; }
    entry.execution = this.execute(entry, config);
    return this.snapshot(task.id);
  }

  private async execute(entry: Entry, config: AiRuntimeConfig) {
    const { task, source, abort } = entry;
    try {
      abort.signal.throwIfAborted();
      task.status = 'running';
      task.stage = 'planning';
      await this.progress(entry);
      let bytes = 0;
      const result = await this.graph.run(source, config, abort.signal, {
        plan: async plan => {
          abort.signal.throwIfAborted();
          delete task.progressMessage;
          task.projectName = plan.name;
          task.totalFiles = plan.files.length + 1;
          await this.progress(entry);
        },
        writing: async path => {
          abort.signal.throwIfAborted();
          delete task.progressMessage;
          task.stage = 'coding';
          task.currentFile = path;
          await this.progress(entry);
        },
        file: async file => {
          abort.signal.throwIfAborted();
          delete task.progressMessage;
          bytes += Buffer.byteLength(file.content);
          if (bytes > PROJECT_SCOPES[task.scope].maxBytes) throw new AiProviderError('OUTPUT_TOO_LARGE', '生成项目过大，请缩小首版需求后重试。');
          await this.saveFile(task, file);
          await this.progress(entry);
        },
        retry: async message => {
          abort.signal.throwIfAborted();
          task.progressMessage = message;
          await this.progress(entry);
        },
      }, task.scope);
      abort.signal.throwIfAborted();
      task.stage = 'packaging';
      delete task.currentFile;
      await this.progress(entry);
      const requirements: ProjectFile = {
        path: REQUIREMENTS_FILE,
        content: `# ${source.input.name || task.projectName}\n\n## 生成范围\n\n${PROJECT_SCOPES[task.scope].label}\n\n## 原始需求\n\n${source.input.description}\n\n## 需求拆解（第 ${source.revision} 版）\n\n${source.output.requirements}\n\n## 已确认选择\n\n${source.decision!.selection}\n\n## 技术方案\n\n${source.output.solutions}\n\n## 补充记录\n\n${source.feedback.map((item, i) => `${i + 1}. ${item.message}`).join('\n') || '无'}\n\n生成器完成了文件结构与本地引用检查，未在服务器安装依赖或执行构建。请按照 README 在本地验证。\n`,
      };
      await this.saveFile(task, requirements);
      const zip = projectZip(task.projectName, [...result.files, requirements]);
      const archive = resolve(this.projectDirectory(task.id), 'project.zip');
      await writeFile(`${archive}.tmp`, zip, { flag: 'wx' });
      abort.signal.throwIfAborted();
      await rename(`${archive}.tmp`, archive);
      task.artifact = { filename: `${task.projectName}${task.scope === 'frontend' ? '' : `-${task.scope}`}.zip`, bytes: zip.length };
      task.status = 'completed';
    } catch (error) {
      task.status = abort.signal.aborted ? 'cancelled' : 'failed';
      delete task.artifact;
      if (!abort.signal.aborted) task.error = error instanceof AiProviderError
        ? { code: error.code, message: error.message }
        : { code: 'GENERATION_FAILED', message: '项目生成或保存失败，请重试并检查服务器存储空间。' };
    }
    delete task.progressMessage;
    task.updatedAt = new Date().toISOString();
    try { await this.persist(entry); } catch {
      task.status = 'failed';
      delete task.artifact;
      task.error = { code: 'STORAGE_FAILED', message: '生成结果保存失败，请检查服务器存储空间后重试。' };
    }
    entry.events.next({ kind: 'finished', task: this.snapshot(task.id) });
    entry.events.complete();
  }

  private async saveFile(task: GenerationTask, file: ProjectFile) {
    const root = resolve(this.projectDirectory(task.id), task.projectName);
    const filename = resolve(root, file.path);
    if (!filename.startsWith(`${root}\\`) && !filename.startsWith(`${root}/`)) throw new Error('Invalid output path');
    await mkdir(dirname(filename), { recursive: true });
    await writeFile(filename, file.content, { encoding: 'utf8', flag: 'wx' });
    task.files.push({ path: file.path, bytes: Buffer.byteLength(file.content) });
  }

  private async progress(entry: Entry) {
    entry.task.updatedAt = new Date().toISOString();
    await this.persist(entry);
    entry.events.next({ kind: 'progress', task: this.snapshot(entry.task.id) });
  }
  private persist(entry: Entry) {
    const snapshot: SavedGeneration = structuredClone({ task: entry.task, source: entry.source });
    const write = this.writes.then(() => writeJsonAtomic(resolve(this.directory, `${entry.task.id}.json`), snapshot));
    this.writes = write.catch(() => undefined);
    return write;
  }
  private find(id: string) {
    const entry = this.entries.get(id);
    if (!entry) throw new NotFoundException('项目生成任务不存在。');
    return entry;
  }
  snapshot(id: string) { return structuredClone(this.find(id).task); }

  events(id: string): Observable<MessageEvent> {
    const entry = this.find(id);
    return new Observable(subscriber => {
      const subscription = entry.events.subscribe(event => {
        subscriber.next({ data: event });
        if (event.kind === 'finished') subscriber.complete();
      });
      subscriber.next({ data: { kind: 'snapshot', task: this.snapshot(id) } satisfies GenerationEvent });
      if (isTerminal(entry.task.status)) subscriber.complete();
      const heartbeat = setInterval(() => subscriber.next({ data: { kind: 'heartbeat' } }), 15000);
      return () => { clearInterval(heartbeat); subscription.unsubscribe(); };
    });
  }
  async cancel(id: string) {
    const entry = this.find(id);
    if (!isTerminal(entry.task.status)) { entry.abort.abort(); await entry.execution; }
    return this.snapshot(id);
  }
  retry(id: string) {
    const task = this.snapshot(id);
    if (task.status !== 'failed' && task.status !== 'cancelled') throw new ConflictException('仅失败或停止的生成任务可以重试。');
    if (!this.matches(task, this.analyses.snapshot(task.analysisTaskId))) {
      throw new ConflictException('已确认的方案发生了变化，请按当前方案重新生成。');
    }
    return this.create(task.analysisTaskId, task.scope);
  }
  async download(id: string) {
    const task = this.snapshot(id);
    if (task.status !== 'completed' || !task.artifact) throw new ConflictException('项目尚未生成完成，请等待完成后下载。');
    let buffer: Buffer;
    try { buffer = await readFile(resolve(this.projectDirectory(task.id), 'project.zip')); } catch {
      throw new NotFoundException('项目压缩包不存在，请检查服务器文件。');
    }
    return new StreamableFile(buffer, {
      type: 'application/zip', length: buffer.length,
      disposition: `attachment; filename="${task.artifact.filename}"`,
    });
  }
  async onModuleDestroy() {
    for (const entry of this.entries.values()) entry.abort.abort();
    await Promise.allSettled([...this.entries.values()].map(entry => entry.execution));
    for (const entry of this.entries.values()) entry.events.complete();
    await this.writes;
  }
}
