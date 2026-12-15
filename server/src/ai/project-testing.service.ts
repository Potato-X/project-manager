import { Injectable } from '@nestjs/common';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AiConfigService } from './ai-config.service';
import { type ProjectFile, type TestPlan, type TestReport } from './generation.types';
import { parseObject, projectPath, TEST_PLAN_FILE, TEST_REPORT_FILE } from './project-files';
import { AiProviderError } from './responses.client';
import { projectProcess } from './project-process';

export function readTestPlan(files: ProjectFile[]): TestPlan {
  const pkg = files.find(file => file.path === 'package.json');
  const manifestPackage = pkg ? parseObject(pkg.content) : {};
  const scripts = manifestPackage.scripts as Record<string, string> | undefined;
  const dependencies = manifestPackage.devDependencies as Record<string, string> | undefined;
  if (!scripts?.test || dependencies?.['@playwright/test'] !== '1.56.1' || !files.some(file => /^playwright\.config\.[cm]?[jt]s$/.test(file.path))) {
    throw new AiProviderError('INVALID_TEST_PLAN', '项目需包含 npm test、@playwright/test 1.56.1 和根 Playwright 配置。');
  }
  const manifest = files.find(file => file.path === TEST_PLAN_FILE);
  if (!manifest) throw new AiProviderError('INVALID_TEST_PLAN', '项目缺少逐项测试计划，请重新生成。');
  const value = parseObject(manifest.content);
  if (!Array.isArray(value.cases) || !value.cases.length || value.cases.length > 30 ||
      !Array.isArray(value.uncovered) || !value.uncovered.every(item => typeof item === 'string' && item.length < 1000)) {
    throw new AiProviderError('INVALID_TEST_PLAN', '测试计划必须包含 1–30 项功能验收及未覆盖范围。');
  }
  const seen = new Set<string>();
  const paths = new Set<string>();
  for (const item of value.cases) {
    if (!item || typeof item !== 'object' || !['id', 'requirement', 'description', 'file'].every(key => typeof item[key] === 'string' && item[key].trim() && item[key].length <= 1000) ||
        !/^[a-zA-Z0-9_-]{1,60}$/.test(item.id) || seen.has(item.id) || paths.has(item.file) ||
        !/^tests\/[a-zA-Z0-9/_-]+\.spec\.[cm]?[jt]s$/.test(item.file) || !files.some(file => file.path === item.file)) {
      throw new AiProviderError('INVALID_TEST_PLAN', '测试项需要唯一编号、需求、说明和独立存在的 tests/*.spec.ts/js 脚本。');
    }
    projectPath(item.file); seen.add(item.id); paths.add(item.file);
  }
  return value as unknown as TestPlan;
}

export function testReportMarkdown(report: TestReport, baseCommit?: string) {
  const escape = (value: string) => value.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
  const labels = { passed: '通过', failed: '失败', blocked: '未执行 / 受阻' };
  return `# 项目测试报告\n\n- 执行时间：${report.checkedAt}\n- 总体状态：${labels[report.status]}\n- 运行环境：${escape(report.runner)}\n- 基线提交：${baseCommit || '首版创建'}\n- 构建：${labels[report.build.status]}；${escape(report.build.message)}\n\n## 需求与测试覆盖\n\n| 编号 | 需求 / 验收点 | 测试内容 | 测试脚本 | 状态 | 耗时 ms | 结果说明 |\n| --- | --- | --- | --- | --- | --- | --- |\n${report.cases.map(item => `| ${escape(item.id)} | ${escape(item.requirement)} | ${escape(item.description)} | ${escape(item.file)} | ${labels[item.status]} | ${item.durationMs} | ${escape(item.message)} |`).join('\n')}\n\n## 未覆盖及限制\n\n${report.uncovered.length ? report.uncovered.map(item => '- ' + escape(item)).join('\n') : '- 测试计划未声明额外未覆盖项；不代表已证明所有需求均被覆盖。'}\n\n- 覆盖范围指上表列出的功能验收点，不等同于行、分支或百分比代码覆盖率。\n- 只有实际执行成功的脚本才标为通过；受阻、跳过、零测试和失败不计为通过。\n- 本地复测：npm install，然后 npm run build、npm test。\n`;
}

@Injectable()
export class ProjectTestingService {
  constructor(private readonly settings: AiConfigService) {}
  async run(root: string, files: ProjectFile[], signal: AbortSignal, progress: (message: string) => Promise<void>): Promise<TestReport> {
    const plan = readTestPlan(files);
    const report: TestReport = {
      status: 'blocked', checkedAt: new Date().toISOString(), runner: 'Docker · Playwright · 逐项独立执行',
      build: { status: 'blocked', message: '尚未执行构建。' },
      cases: plan.cases.map(item => ({ ...item, status: 'blocked', durationMs: 0, message: '尚未执行。' })),
      uncovered: plan.uncovered, reportPath: TEST_REPORT_FILE,
    };
    const config = resolve(this.settings.dataDirectory, 'docker-client');
    await mkdir(config, { recursive: true });
    const docker = (args: string[], timeoutMs = 30000, input?: string, cleanup = false) => projectProcess('docker', ['--config', config, ...args], {
      timeoutMs, input, signal: cleanup ? undefined : signal,
    });
    const blocked = (message: string) => {
      report.build = { status: 'blocked', message };
      for (const item of report.cases) item.message = message;
      return report;
    };
    try {
      const available = await docker(['info', '--format', '{{.ServerVersion}}'], 8000);
      if (available.code !== 0) return blocked('Docker 引擎不可用，请启动 Docker Desktop（Linux containers）后重试测试。');
    } catch { signal.throwIfAborted(); return blocked('无法连接 Docker，测试未执行。请安装并启动 Docker Desktop。'); }
    const name = `sprout-test-${randomUUID()}`;
    try {
      await progress('正在准备独立测试容器…');
      const created = await docker(['create', '--name', name, '--network', 'bridge', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '2g', '--cpus', '2', '--pids-limit', '256', '--read-only', '--tmpfs', '/tmp:rw,nosuid,size=512m', '--mount', 'type=volume,target=/work', '-w', '/work', '-e', 'CI=1', '-e', 'npm_config_cache=/tmp/npm-cache', 'mcr.microsoft.com/playwright:v1.56.1-noble', 'node', '-e', 'setInterval(()=>{},1000)'], 180000);
      if (created.code !== 0) return blocked('测试容器或 Playwright 镜像不可用，请预先拉取 mcr.microsoft.com/playwright:v1.56.1-noble。');
      const started = await docker(['start', name]);
      if (started.code !== 0) return blocked('无法启动隔离测试容器。');
      const copied = await docker(['cp', `${root}/.`, `${name}:/work`], 30000);
      if (copied.code !== 0) return blocked('项目未能复制到测试容器。');
      await progress('正在安装测试依赖，随后关闭容器外部网络…');
      const installed = await docker(['exec', name, 'npm', 'install', '--ignore-scripts', '--no-audit', '--no-fund'], 240000);
      if (installed.code !== 0) return blocked('依赖安装失败或超时，构建及功能测试均未执行。');
      const disconnected = await docker(['network', 'disconnect', 'bridge', name]);
      if (disconnected.code !== 0) return blocked('无法隔离容器外部网络，未执行项目代码。');
      const rebuilt = await docker(['exec', name, 'npm', 'rebuild', '--offline'], 120000);
      if (rebuilt.code !== 0) return blocked('原生依赖重建失败或缺少离线构建资源，构建与功能测试未执行；请查看后端 BACKEND_SETUP.md 的驱动安装步骤。');
      await progress('正在构建项目…');
      const build = await docker(['exec', name, 'npm', 'run', 'build', '--ignore-scripts'], 120000);
      report.build = { status: build.code === 0 ? 'passed' : 'failed', message: build.code === 0 ? 'npm run build 成功。' : build.output.slice(-3000) || '构建失败或超时。' };
      for (const item of report.cases) {
        signal.throwIfAborted();
        await progress(`逐项测试 ${item.id}：${item.description}`);
        const start = Date.now();
        const result = await docker(['exec', name, 'node', 'node_modules/@playwright/test/cli.js', 'test', item.file, '--workers=1', '--reporter=json'], 120000);
        item.durationMs = Date.now() - start;
        let actual = false;
        try {
          const output = result.output;
          const json = JSON.parse(output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1));
          actual = json.stats?.expected > 0 && json.stats?.unexpected === 0 && json.stats?.skipped === 0 && json.stats?.flaky === 0;
        } catch { /* Zero or unreadable test results cannot count as passed. */ }
        item.status = result.code === 0 && actual ? 'passed' : 'failed';
        item.message = item.status === 'passed' ? 'Playwright 实际执行通过。' : result.output.slice(-3000) || '执行失败、零测试、跳过或结果不可读取。';
      }
      report.status = report.build.status === 'passed' && report.cases.every(item => item.status === 'passed') ? 'passed' : 'failed';
      return report;
    } catch {
      signal.throwIfAborted();
      report.status = report.build.status === 'failed' || report.cases.some(item => item.status === 'failed') ? 'failed' : 'blocked';
      report.uncovered.push('测试容器运行中断，未执行项目需重新测试。');
      return report;
    } finally { await docker(['rm', '-f', '-v', name], 15000, undefined, true).catch(() => undefined); }
  }
}
