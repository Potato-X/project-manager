import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { AiConfigService } from './ai-config.service';
import { type GenerationTask, type IterationContext, type ManagedProject, type ProjectFile } from './generation.types';
import { projectPath, REQUIREMENTS_FILE, TEST_REPORT_FILE } from './project-files';
import { projectProcess } from './project-process';
import { writeJsonAtomic } from './storage';
import { isImageAsset } from './project-assets';

@Injectable()
export class ProjectRepositoryService {
  constructor(private readonly settings: AiConfigService) {}
  private get directory() { return resolve(this.settings.dataDirectory, 'managed-projects'); }
  private repository(id: string) { return resolve(this.directory, `${id}.git`); }
  private filename(id: string) { return resolve(this.directory, `${id}.json`); }
  private async git(id: string, args: string[], options: Parameters<typeof projectProcess>[2] = {}, raw = false) {
    const result = await projectProcess('git', ['--git-dir', this.repository(id), '-c', 'core.hooksPath=', '-c', 'core.autocrlf=false', '-c', 'core.longpaths=true', ...args], options);
    if (result.code !== 0) throw new ConflictException('Git 操作未完成，请检查本地 Git、仓库状态或存储空间。');
    return raw ? result.output : result.output.trim();
  }
  async list(): Promise<ManagedProject[]> {
    await mkdir(this.directory, { recursive: true });
    const names = (await readdir(this.directory)).filter(name => /^[a-f0-9-]{36}\.json$/i.test(name));
    const projects = await Promise.all(names.map(name => readFile(resolve(this.directory, name), 'utf8').then(text => JSON.parse(text) as ManagedProject)));
    return projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  async get(id: string): Promise<ManagedProject> {
    try { return JSON.parse(await readFile(this.filename(id), 'utf8')) as ManagedProject; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new NotFoundException('托管项目不存在。'); throw error; }
  }
  async context(id: string, request: string, expectedHead: string): Promise<IterationContext> {
    const project = await this.get(id);
    const head = await this.git(id, ['rev-parse', 'refs/heads/main']);
    if (head !== expectedHead || project.head !== head) throw new ConflictException('项目版本已变化，请刷新后基于最新提交继续迭代。');
    const tree = await this.git(id, ['ls-tree', '-r', '--name-only', '-z', head]);
    const files: ProjectFile[] = [];
    for (const path of tree.split('\0').filter(Boolean)) {
      if ([REQUIREMENTS_FILE, TEST_REPORT_FILE].includes(path)) continue;
      projectPath(path);
      const binary = isImageAsset(path) && !/\.svg$/i.test(path);
      const content = await this.git(id, ['show', `${head}:${path}`], binary ? { encoding: 'base64' } : {}, true);
      files.push({ path, content, ...(binary ? { encoding: 'base64' as const } : {}) });
    }
    const history = await this.git(id, ['log', '-8', '--format=%h %s%n%b', '--stat', head]);
    return { projectId: id, projectName: project.name, baseCommit: head, request, requirements: await this.requirements(id, head), history: history.slice(0, 16000), files };
  }
  async requirements(id: string, head: string) {
    const exists = await this.git(id, ['ls-tree', '--name-only', head, '--', REQUIREMENTS_FILE]);
    return exists ? this.git(id, ['show', `${head}:${REQUIREMENTS_FILE}`], {}, true) : '';
  }
  async remove(id: string) {
    if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Invalid project ID');
    await rm(this.repository(id), { recursive: true, force: true, maxRetries: 3 });
    await rm(this.filename(id), { force: true });
  }
  async publish(task: GenerationTask, root: string, files: ProjectFile[], summary: string): Promise<ManagedProject> {
    const id = task.projectId!;
    await mkdir(this.directory, { recursive: true });
    let project: ManagedProject | undefined;
    try { project = await this.get(id); } catch (error) { if (!(error instanceof NotFoundException)) throw error; }
    if (project?.versions.some(version => version.generationId === task.id)) return project;
    if (project && project.head !== task.baseCommit) throw new ConflictException('项目已出现新提交，本次结果未覆盖现有版本。');
    if (!project) {
      const initialized = await projectProcess('git', ['init', '--bare', this.repository(id)]);
      if (initialized.code) throw new ConflictException('无法初始化项目 Git 仓库，请确认 Git 已安装。');
      await this.git(id, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    }
    const index = resolve(this.directory, `${task.id}.index`);
    const env = { GIT_INDEX_FILE: index, GIT_AUTHOR_NAME: 'Sprout AI', GIT_AUTHOR_EMAIL: 'sprout@localhost', GIT_COMMITTER_NAME: 'Sprout AI', GIT_COMMITTER_EMAIL: 'sprout@localhost' };
    try {
      await this.git(id, ['read-tree', '--empty'], { env });
      // Stream literal paths over stdin so large projects do not exceed the
      // Windows command-line length limit; only the delivered files are staged.
      await this.git(id, ['--work-tree', root, 'add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], {
        env, cwd: root, input: files.map(file => file.path).join('\0') + '\0',
      });
      const tree = await this.git(id, ['write-tree'], { env });
      const title = summary.replace(/[\r\n\x00-\x1f]/g, ' ').trim().slice(0, 100) || '完成项目功能与测试';
      const message = `${task.model === 'test-only' ? 'test' : task.baseCommit ? 'feat' : 'feat(init)'}: ${title}\n\n${task.changeRequest || task.selection}\n\nTests: ${task.tests?.status || 'blocked'}\nGeneration-ID: ${task.id}\n`;
      const commit = await this.git(id, ['commit-tree', tree, ...(project ? ['-p', project.head] : [])], { env, input: message });
      await this.git(id, ['update-ref', 'refs/heads/main', commit, project?.head || '0'.repeat(40)]);
      const now = new Date().toISOString();
      const next: ManagedProject = {
        id, name: task.projectName, scope: task.scope, analysisTaskId: task.analysisTaskId,
        generationId: task.id, head: commit, updatedAt: now,
        versions: [...(project?.versions || []), { generationId: task.id, commit, summary: title, createdAt: now, tests: task.tests }],
      };
      try { await writeJsonAtomic(this.filename(id), next); }
      catch (error) {
        await this.git(id, project ? ['update-ref', 'refs/heads/main', project.head, commit] : ['update-ref', '-d', 'refs/heads/main', commit]);
        throw error;
      }
      return next;
    } finally { await rm(index, { force: true }); }
  }
}
