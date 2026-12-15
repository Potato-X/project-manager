import {
  ConflictException, Injectable, type MessageEvent, NotFoundException,
  type OnModuleDestroy, type OnModuleInit, ServiceUnavailableException, StreamableFile,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Observable, Subject } from 'rxjs';
import { AiConfigService } from './ai-config.service';
import { AiTasksService } from './ai-tasks.service';
import { type AiRuntimeConfig, type AnalysisTask, isTerminal } from './ai.types';
import { GENERATION_SCOPES, type GenerationEvent, type GenerationRecovery, type GenerationScope, type GenerationTask, type ProjectFile, type SavedGeneration } from './generation.types';
import { parsePlan, projectPath, REQUIREMENTS_FILE, TEST_REPORT_FILE, validateProject } from './project-files';
import { prepareBackendHandoff } from './project-handoff';
import { ProjectRepositoryService } from './project-repository.service';
import { ProjectTestingService, testReportMarkdown } from './project-testing.service';
import { PROJECT_SCOPES } from './project-scope';
import { ProjectGraph } from './project.graph';
import { projectZip } from './project-zip';
import { AiProviderError } from './responses.client';
import { writeJsonAtomic, writeTextAtomic } from './storage';
import { fileBuffer } from './project-assets';
import { restoredFiles } from './project-scheduling';

interface Entry extends SavedGeneration {
  events: Subject<GenerationEvent>;
  abort: AbortController;
  execution?: Promise<void>;
  writes?: Promise<void>;
  lastProgressWrite?: number;
  measuredStage?: GenerationTask['stage'];
  stageStarted?: number;
}

@Injectable()
export class GenerationService implements OnModuleInit, OnModuleDestroy {
  private readonly entries = new Map<string, Entry>();
  private readonly locks = new Set<string>();
  private readonly deletedProjects = new Set<string>();
  private reservations = 0;
  constructor(
    private readonly settings: AiConfigService,
    private readonly analyses: AiTasksService,
    private readonly graph: ProjectGraph,
    private readonly repositories: ProjectRepositoryService,
    private readonly testing: ProjectTestingService,
  ) {}
  private get directory() { return resolve(this.settings.dataDirectory, 'generations'); }
  private get deletionsDirectory() { return resolve(this.settings.dataDirectory, 'project-deletions'); }
  private projectDirectory(id: string) { return resolve(this.settings.dataDirectory, 'projects', id); }

  async onModuleInit() {
    await mkdir(this.directory, { recursive: true });
    await mkdir(this.deletionsDirectory, { recursive: true });
    for (const filename of await readdir(this.deletionsDirectory)) {
      if (!/^[0-9a-f-]{36}\.json$/i.test(filename)) continue;
      const ids = JSON.parse(await readFile(resolve(this.deletionsDirectory, filename), 'utf8')) as string[];
      await this.finishDeletion(filename.slice(0, -5), ids);
    }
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
        const published = entry.task.projectId ? await this.repositories.get(entry.task.projectId).catch(error => {
          if (error instanceof NotFoundException) return null;
          throw error;
        }) : null;
        const version = published?.versions.find(item => item.generationId === entry.task.id);
        entry.task.status = version ? 'completed' : 'failed';
        entry.task.updatedAt = new Date().toISOString();
        if (version) {
          const archive = await readFile(resolve(this.projectDirectory(entry.task.id), 'project.zip'));
          entry.task.commit = version.commit;
          entry.task.tests = version.tests;
          entry.task.artifact = { filename: `${entry.task.projectName}${entry.task.scope === 'frontend' ? '' : `-${entry.task.scope}`}.zip`, bytes: archive.length };
          delete entry.task.error;
        } else entry.task.error = { code: 'SERVER_RESTARTED', message: '服务重启中断了项目生成，已保存的文件可以通过“继续创建”恢复。' };
        await this.persist(entry);
      }
      this.entries.set(entry.task.id, entry);
    }
  }

  latest(analysisId: string, scope?: GenerationScope): GenerationTask | null {
    const analysis = this.analyses.snapshot(analysisId);
    const matches = [...this.entries.values()].filter(entry => !this.deletedProjects.has(entry.task.projectId || '') && this.matches(entry.task, analysis) && (!scope || entry.task.scope === scope))
      .sort((a, b) => (a.task.resumedAt || a.task.createdAt).localeCompare(b.task.resumedAt || b.task.createdAt));
    return matches.length ? this.snapshot(matches.at(-1)!.task.id) : null;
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
    if (this.reservations + [...this.entries.values()].filter(entry => !isTerminal(entry.task.status)).length >= 2) {
      throw new ServiceUnavailableException('已有两个项目正在生成，请稍后重试。');
    }
    const config = this.settings.getRuntimeConfig();
    const now = new Date().toISOString();
    const task: GenerationTask = {
      id: randomUUID(), projectId: randomUUID(), analysisTaskId: source.id, revision: source.revision, scope,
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

  private async execute(entry: Entry, config: AiRuntimeConfig, recovery?: GenerationRecovery) {
    const { task, source, abort } = entry;
    task.metrics ??= { requests: [], templateFiles: [], stageDurationMs: {} };
    entry.measuredStage = undefined; entry.stageStarted = undefined;
    try {
      abort.signal.throwIfAborted();
      task.status = 'running';
      const codeComplete = recovery?.checkpoint && recovery.checkpoint.phase !== 'coding';
      task.stage = codeComplete ? 'testing' : recovery?.checkpoint ? 'coding' : 'planning';
      await this.progress(entry);
      let bytes = (recovery?.files ?? []).filter(file => !file.encoding).reduce((total, file) => total + Buffer.byteLength(file.content), 0);
      // Saved tasks from older versions do not have iteration.projectName.
      const iteration = entry.iteration ? { ...entry.iteration, projectName: task.projectName } : undefined;
      const result = codeComplete ? { plan: recovery.checkpoint!.plan, files: recovery.files } : entry.verificationOnly && entry.iteration ? {
        plan: { name: task.projectName, architecture: '复测现有功能', summary: '复测现有功能与构建并更新测试报告', files: entry.iteration.files.map(file => ({ path: file.path, purpose: '复测当前版本文件' })) }, files: entry.iteration.files,
      } : await this.graph.run(source, config, abort.signal, {
        plan: async (plan, kept) => {
          abort.signal.throwIfAborted();
          delete task.progressMessage;
          task.projectName = entry.iteration ? task.projectName : plan.name;
          task.totalFiles = plan.files.length + 2;
          entry.checkpoint = { plan, kept, phase: 'coding', hashes: {
            ...Object.fromEntries((recovery?.files ?? []).map(file => [file.path, createHash('sha256').update(fileBuffer(file)).digest('hex')])),
            ...entry.checkpoint?.hashes,
          } };
          await this.progress(entry);
        },
        writing: async path => {
          abort.signal.throwIfAborted();
          delete task.progressMessage;
          task.stage = 'coding';
          task.currentFiles = [...new Set([...(task.currentFiles ?? []), path])];
          task.currentFile = task.currentFiles[0];
          await this.progress(entry, false);
        },
        file: async file => {
          abort.signal.throwIfAborted();
          delete task.progressMessage;
          if (!file.encoding) bytes += Buffer.byteLength(file.content);
          if (bytes > PROJECT_SCOPES[task.scope].maxBytes) throw new AiProviderError('OUTPUT_TOO_LARGE', `${PROJECT_SCOPES[task.scope].label}源码总大小超过 ${PROJECT_SCOPES[task.scope].maxBytes / 1_000_000} MB，文件数量不限，但仍需控制源码总大小。`);
          await this.saveFile(task, file);
          task.currentFiles = task.currentFiles?.filter(path => path !== file.path);
          task.currentFile = task.currentFiles?.[0];
          await this.progress(entry);
        },
        retry: async message => {
          abort.signal.throwIfAborted();
          task.progressMessage = message;
          await this.progress(entry, false);
        },
        measure: metric => { task.metrics!.requests.push(metric); },
        template: path => { if (!task.metrics!.templateFiles.includes(path)) task.metrics!.templateFiles.push(path); },
      }, task.scope, iteration, recovery);
      if (!codeComplete && entry.verificationOnly) {
        entry.checkpoint = { plan: result.plan, kept: [], phase: 'coding', hashes: {} };
        task.totalFiles = result.files.length + 2;
        for (const file of result.files) await this.saveFile(task, file);
      } else if (!codeComplete) {
        // Normalize installation settings and derive the operator guide from the
        // complete source before tests, ZIP packaging and the single Git commit.
        const prepared = prepareBackendHandoff(result.files, task.scope);
        for (const file of prepared) {
          if (result.files.find(previous => previous.path === file.path)?.content !== file.content) {
            await this.saveFile(task, file);
          }
        }
        result.files = prepared;
        task.totalFiles = result.files.length + 2;
      }
      if (!codeComplete) entry.checkpoint!.phase = 'testing';
      abort.signal.throwIfAborted();
      task.stage = 'testing';
      delete task.currentFile;
      await this.progress(entry);
      if (recovery?.checkpoint?.phase !== 'packaging' || !task.tests) {
        task.tests = await this.testing.run(this.sourceRoot(task), result.files, abort.signal, async message => {
          task.progressMessage = message; await this.progress(entry);
        });
      }
      await this.saveFile(task, { path: TEST_REPORT_FILE, content: testReportMarkdown(task.tests, task.baseCommit) });
      const requirements: ProjectFile = {
        path: REQUIREMENTS_FILE,
        content: `# ${source.input.name || task.projectName}\n\n## 生成范围\n\n${PROJECT_SCOPES[task.scope].label}\n\n## 原始需求\n\n${source.input.description}\n\n## 需求拆解（第 ${source.revision} 版）\n\n${source.output.requirements}\n\n## 已确认选择\n\n${source.decision!.selection}\n\n## 技术方案\n\n${source.output.solutions}\n\n## 补充记录\n\n${source.feedback.map((item, i) => `${i + 1}. ${item.message}`).join('\n') || '无'}\n\n## 本次迭代\n\n${task.changeRequest || '首次创建'}\n\n基线提交：${task.baseCommit || '无'}。历史功能变更记录见本地托管 Git 仓库。\n\n## 验证结果\n\n实际构建、逐项功能测试和未覆盖范围见 SPROUT_TEST_REPORT.md。\n`,
      };
      if (entry.iteration?.requirements) {
        requirements.content = entry.iteration.requirements;
        if (!entry.verificationOnly) requirements.content += `\n## 需求更新（${task.createdAt}）\n\n${task.changeRequest}\n\n基线提交：${task.baseCommit}。\n`;
      }
      await this.saveFile(task, requirements);
      const files = [...result.files, requirements, { path: TEST_REPORT_FILE, content: testReportMarkdown(task.tests, task.baseCommit) }];
      task.stage = 'packaging';
      entry.checkpoint!.phase = 'packaging';
      await this.progress(entry);
      const zip = projectZip(task.projectName, files);
      const archive = resolve(this.projectDirectory(task.id), 'project.zip');
      await writeFile(`${archive}.tmp`, zip);
      abort.signal.throwIfAborted();
      await rename(`${archive}.tmp`, archive);
      task.stage = 'committing';
      await this.progress(entry);
      abort.signal.throwIfAborted();
      const project = await this.repositories.publish(task, this.sourceRoot(task), files,
        result.plan.summary || task.changeRequest || `创建${source.input.name || task.projectName}：${source.input.description}`);
      task.commit = project.head;
      task.artifact = { filename: `${task.projectName}${task.scope === 'frontend' ? '' : `-${task.scope}`}.zip`, bytes: zip.length };
      task.status = 'completed';
    } catch (error) {
      task.status = abort.signal.aborted ? 'cancelled' : 'failed';
      delete task.artifact;
      if (!abort.signal.aborted) task.error = error instanceof AiProviderError
        ? { code: error.code, message: error.message }
        : { code: 'GENERATION_FAILED', message: error instanceof ConflictException ? String(error.message) : '项目生成或保存失败，请重试并检查服务器存储空间。' };
    }
    delete task.progressMessage;
    delete task.currentFiles;
    this.recordStage(entry, true);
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
    if (![REQUIREMENTS_FILE, TEST_REPORT_FILE].includes(file.path)) projectPath(file.path);
    const root = this.sourceRoot(task);
    const filename = resolve(root, file.path);
    if (!filename.startsWith(`${root}\\`) && !filename.startsWith(`${root}/`)) throw new Error('Invalid output path');
    const content = fileBuffer(file);
    await writeTextAtomic(filename, content);
    const checkpoint = this.find(task.id).checkpoint;
    if (checkpoint) checkpoint.hashes[file.path] = createHash('sha256').update(content).digest('hex');
    task.files = [...task.files.filter(item => item.path !== file.path), { path: file.path, bytes: content.length, ...(file.encoding ? { encoding: file.encoding } : {}) }];
  }
  private sourceRoot(task: GenerationTask) { return resolve(this.projectDirectory(task.id), task.projectName); }

  private recordStage(entry: Entry, finished = false) {
    const now = performance.now();
    if (entry.measuredStage && entry.stageStarted !== undefined && entry.task.metrics) {
      const durations = entry.task.metrics.stageDurationMs;
      durations[entry.measuredStage] = (durations[entry.measuredStage] ?? 0) + Math.round(now - entry.stageStarted);
    }
    entry.stageStarted = finished ? undefined : now;
    entry.measuredStage = finished ? undefined : entry.task.stage;
  }

  private async progress(entry: Entry, durable = true) {
    const stageChanged = entry.measuredStage !== entry.task.stage;
    this.recordStage(entry);
    entry.task.updatedAt = new Date().toISOString();
    // File completion always flushes its checkpoint. Cosmetic updates coalesce.
    if (durable || stageChanged || performance.now() - (entry.lastProgressWrite ?? 0) >= 1000) await this.persist(entry);
    entry.events.next({ kind: 'progress', task: this.snapshot(entry.task.id) });
  }

  private persist(entry: Entry) {
    entry.lastProgressWrite = performance.now();
    // The frozen analysis and Git baseline are immutable; clone only mutable state.
    const snapshot: SavedGeneration = { ...structuredClone({ task: entry.task, checkpoint: entry.checkpoint }),
      source: entry.source, iteration: entry.iteration, verificationOnly: entry.verificationOnly };
    const write = (entry.writes ?? Promise.resolve()).then(() => writeJsonAtomic(resolve(this.directory, entry.task.id + '.json'), snapshot));
    entry.writes = write.catch(() => undefined);
    return write;
  }

  private find(id: string) {
    const entry = this.entries.get(id);
    if (!entry || this.deletedProjects.has(entry.task.projectId || '')) throw new NotFoundException('项目生成任务不存在。');
    return entry;
  }
  snapshot(id: string) {
    const task = structuredClone(this.find(id).task);
    task.canResume = task.status === 'failed' || task.status === 'cancelled';
    return task;
  }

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
  private async recovery(entry: Entry): Promise<GenerationRecovery> {
    const { task } = entry;
    const files: ProjectFile[] = [];
    for (const item of task.files) {
      if ([REQUIREMENTS_FILE, TEST_REPORT_FILE].includes(item.path)) continue;
      projectPath(item.path);
      let bytes: Buffer;
      try { bytes = await readFile(resolve(this.sourceRoot(task), item.path)); }
      catch { throw new ConflictException(`已保存文件 ${item.path} 无法读取，请恢复文件后继续，或选择重新生成。`); }
      const hash = createHash('sha256').update(bytes).digest('hex');
      if (bytes.length !== item.bytes || (entry.checkpoint?.hashes[item.path] && entry.checkpoint.hashes[item.path] !== hash)) {
        throw new ConflictException(`已保存文件 ${item.path} 已被修改，请恢复原文件后继续，或选择重新生成。`);
      }
      files.push({ path: item.path, content: bytes.toString(item.encoding === 'base64' ? 'base64' : 'utf8'), ...(item.encoding ? { encoding: item.encoding } : {}) });
    }
    if (!entry.checkpoint && files.length && ['testing', 'packaging', 'committing'].includes(task.stage || '')) {
      validateProject(files, task.scope);
      entry.checkpoint = {
        plan: { name: task.projectName, architecture: '恢复已保存的完整项目', summary: task.changeRequest, files: files.map(file => ({path:file.path, purpose:'沿用已完成文件'})) },
        kept: [], phase: 'testing', hashes: {},
      };
    }
    if (entry.checkpoint?.phase === 'coding') {
      // Extra handoff files may have been saved just before the process stopped.
      const plan = parsePlan(JSON.stringify(entry.checkpoint.plan), task.scope, task.projectName);
      const byPath = new Map(files.map(file => [file.path, file]));
      let completed: ProjectFile[];
      try { completed = restoredFiles(plan, plan.files.flatMap(target => byPath.has(target.path) ? [byPath.get(target.path)!] : [])); }
      catch (error) { throw new ConflictException(error instanceof AiProviderError ? error.message : '已保存文件与断点不一致。'); }
      return { checkpoint: { ...structuredClone(entry.checkpoint), plan }, files: completed, projectName: task.projectName, nextFile: task.currentFile };
    }
    return { checkpoint: entry.checkpoint ? structuredClone(entry.checkpoint) : undefined, files, projectName: task.projectName, nextFile: task.currentFile };
  }
  async resume(id: string) {
    const entry = this.find(id);
    const { task } = entry;
    if (!isTerminal(task.status)) return this.snapshot(id);
    if (task.status === 'completed') throw new ConflictException('项目已生成完成，无需继续创建。');
    const lock = task.projectId || task.id;
    if (this.locks.has(lock)) throw new ConflictException('正在恢复此任务，请稍后查看进度。');
    if ([...this.entries.values()].some(other => other !== entry && !isTerminal(other.task.status) &&
      (other.task.projectId === task.projectId || (!entry.iteration && other.task.analysisTaskId === task.analysisTaskId)))) {
      throw new ConflictException('此项目已有任务在执行，请先停止或等待完成。');
    }
    if (this.reservations + [...this.entries.values()].filter(other => !isTerminal(other.task.status)).length >= 2) {
      throw new ServiceUnavailableException('已有两个项目任务在执行，请稍后继续。');
    }
    this.locks.add(lock); this.reservations++;
    try {
      await entry.execution;
      if (!entry.iteration && !this.matches(task, this.analyses.snapshot(task.analysisTaskId))) throw new ConflictException('技术方案已变更，请使用当前方案重新生成。');
      if (entry.iteration) {
        const project = await this.repositories.get(entry.iteration.projectId);
        if (project.head !== task.baseCommit && !project.versions.some(version => version.generationId === id)) {
          throw new ConflictException('项目版本已变化，请基于最新版本重新提交迭代。');
        }
      }
      if (task.projectId) {
        const project = await this.repositories.get(task.projectId).catch(error => { if (error instanceof NotFoundException) return null; throw error; });
        const version = project?.versions.find(version => version.generationId === id);
        if (version) {
          const archive = await readFile(resolve(this.projectDirectory(id), 'project.zip'));
          task.commit = version.commit; task.tests = version.tests; task.status = 'completed';
          task.artifact = { filename: `${task.projectName}${task.scope === 'frontend' ? '' : `-${task.scope}`}.zip`, bytes: archive.length };
          delete task.error;
          await this.persist(entry);
          return this.snapshot(id);
        }
      }
      const config = entry.verificationOnly ? { model: 'test-only' } as AiRuntimeConfig : this.settings.getRuntimeConfig();
      const recovery = await this.recovery(entry);
      task.projectId ??= randomUUID();
      task.model = config.model;
      task.status = 'queued'; task.resumedAt = new Date().toISOString(); task.updatedAt = task.resumedAt;
      delete task.error; delete task.artifact; delete task.currentFiles;
      task.progressMessage = `已保留 ${recovery.files.length} 个文件，正在恢复未完成步骤…`;
      entry.abort = new AbortController(); entry.events = new Subject();
      try { await this.persist(entry); } catch (error) { task.status = 'failed'; throw error; }
      entry.execution = this.execute(entry, config, recovery);
      return this.snapshot(id);
    } finally { this.locks.delete(lock); this.reservations--; }
  }
  retry(id: string) {
    const entry = this.find(id);
    const task = this.snapshot(id);
    if (task.status !== 'failed' && task.status !== 'cancelled') throw new ConflictException('仅失败或停止的生成任务可以重试。');
    if (entry.iteration) return this.iterate(entry.iteration.projectId, entry.iteration.request, entry.iteration.baseCommit, entry.verificationOnly);
    if (!this.matches(task, this.analyses.snapshot(task.analysisTaskId))) {
      throw new ConflictException('已确认的方案发生了变化，请按当前方案重新生成。');
    }
    return this.create(task.analysisTaskId, task.scope);
  }

  async projects() { return (await this.repositories.list()).filter(project => !this.deletedProjects.has(project.id)); }
  async project(id: string) {
    if (this.deletedProjects.has(id)) throw new NotFoundException('项目已删除。');
    const project = await this.repositories.get(id);
    const latest = [...this.entries.values()].filter(entry => entry.task.projectId === id)
      .sort((a, b) => (b.task.resumedAt || b.task.createdAt).localeCompare(a.task.resumedAt || a.task.createdAt))[0];
    return { ...project, requirements: await this.repositories.requirements(id, project.head), latestTask: latest ? this.snapshot(latest.task.id) : null };
  }
  async deleteProject(id: string) {
    if (this.locks.has(id) || [...this.entries.values()].some(entry => entry.task.projectId === id && !isTerminal(entry.task.status))) {
      throw new ConflictException('此项目仍有任务在执行，请先停止任务再删除。');
    }
    this.locks.add(id);
    try {
      let ids: string[];
      if (this.deletedProjects.has(id)) {
        ids = JSON.parse(await readFile(resolve(this.deletionsDirectory, `${id}.json`), 'utf8')) as string[];
      } else {
        const project = await this.repositories.get(id);
        const entries = [...this.entries.values()].filter(entry => entry.task.projectId === id);
        await Promise.allSettled(entries.map(entry => entry.execution));
        await Promise.all(entries.map(entry => entry.writes));
        ids = [...new Set([...project.versions.map(version => version.generationId), ...entries.map(entry => entry.task.id)])];
        await writeJsonAtomic(resolve(this.deletionsDirectory, `${id}.json`), ids);
        this.deletedProjects.add(id);
      }
      await this.finishDeletion(id, ids);
    } finally { this.locks.delete(id); }
  }
  private async finishDeletion(id: string, ids: string[]) {
    if (!Array.isArray(ids) || ids.some(value => typeof value !== 'string' || !/^[a-f0-9-]{36}$/i.test(value))) throw new Error('Invalid project deletion record');
    for (const generationId of ids) {
      await rm(this.projectDirectory(generationId), { recursive: true, force: true, maxRetries: 3 });
      await rm(resolve(this.directory, `${generationId}.json`), { force: true });
      this.entries.get(generationId)?.events.complete();
      this.entries.delete(generationId);
    }
    await this.repositories.remove(id);
    await rm(resolve(this.deletionsDirectory, `${id}.json`), { force: true });
    this.deletedProjects.delete(id);
  }
  async iterate(id: string, request: string, baseCommit: string, verificationOnly = false) {
    if (this.deletedProjects.has(id)) throw new NotFoundException('项目已删除。');
    if (this.locks.has(id) || [...this.entries.values()].some(entry => entry.task.projectId === id && !isTerminal(entry.task.status))) {
      throw new ConflictException('此项目已有任务在执行，请等待完成或先停止。');
    }
    if (this.reservations + [...this.entries.values()].filter(entry => !isTerminal(entry.task.status)).length >= 2) throw new ServiceUnavailableException('已有两个项目任务在执行，请稍后重试。');
    this.locks.add(id);
    this.reservations++;
    try {
      const project = await this.repositories.get(id);
      const iteration = await this.repositories.context(id, request, baseCommit);
      const source = structuredClone(this.find(project.generationId).source);
      const config = verificationOnly ? { model: 'test-only' } as AiRuntimeConfig : this.settings.getRuntimeConfig();
      const now = new Date().toISOString();
      const task: GenerationTask = {
        id: randomUUID(), projectId: id, baseCommit, changeRequest: request, analysisTaskId: source.id,
        revision: source.revision, scope: project.scope, selection: source.decision!.selection,
        confirmedAt: source.decision!.confirmedAt, model: config.model, status: 'queued', stage: null,
        projectName: project.name, totalFiles: 0, files: [], createdAt: now, updatedAt: now,
      };
      const entry: Entry = { task, source, iteration, verificationOnly, events: new Subject(), abort: new AbortController() };
      this.entries.set(task.id, entry);
      try { await this.persist(entry); } catch (error) { this.entries.delete(task.id); throw error; }
      entry.execution = this.execute(entry, config);
      return this.snapshot(task.id);
    } finally { this.locks.delete(id); this.reservations--; }
  }
  async report(id: string) {
    const task = this.snapshot(id);
    if (!task.tests) throw new NotFoundException('此版本尚无测试报告。');
    return { report: task.tests, markdown: await readFile(resolve(this.sourceRoot(task), TEST_REPORT_FILE), 'utf8') };
  }
  async manage(id: string) {
    const entry = this.find(id);
    const { task } = entry;
    if (task.status !== 'completed') throw new ConflictException('请先完成项目生成。');
    if (task.projectId && task.commit) return this.project(task.projectId);
    if (this.locks.has(id)) throw new ConflictException('项目正在纳入管理，请稍后刷新。');
    this.locks.add(id);
    try {
      const files: ProjectFile[] = [];
      for (const item of task.files) {
        if (![REQUIREMENTS_FILE, TEST_REPORT_FILE].includes(item.path)) projectPath(item.path);
        files.push({ path: item.path, content: await readFile(resolve(this.sourceRoot(task), item.path), 'utf8') });
      }
      task.projectId ??= randomUUID();
      const project = await this.repositories.publish(task, this.sourceRoot(task), files, `纳入管理：${task.projectName}`);
      task.commit = project.head;
      await this.persist(entry);
      return this.project(project.id);
    } finally { this.locks.delete(id); }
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
    await Promise.all([...this.entries.values()].map(entry => entry.writes));
  }
}
