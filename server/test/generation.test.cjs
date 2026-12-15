const assert = require('node:assert/strict');
const { describe, it, before, after } = require('node:test');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { mkdtemp, mkdir, readFile, writeFile, readdir, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { inflateRawSync } = require('node:zlib');
const { createApp } = require('../dist/app.factory');
const { parsePlan, parseFile, projectPath, validateProject } = require('../dist/ai/project-files');
const { iterationPlan } = require('../dist/ai/project.graph');
const { ProjectTestingService, readTestPlan, testReportMarkdown } = require('../dist/ai/project-testing.service');
const { projectProcess } = require('../dist/ai/project-process');

const testingFiles = {
  'SPROUT_TEST_PLAN.json': JSON.stringify({ cases: [{ id: 'R1', requirement: '新增任务', description: '输入任务并保存', file: 'tests/create.spec.ts' }], uncovered: ['状态筛选尚未自动覆盖'] }),
  'tests/create.spec.ts': "import { test, expect } from '@playwright/test';\ntest('create task', async ({ page }) => { await page.goto('/'); await page.getByPlaceholder('新增任务').fill('需求验收'); await page.getByRole('button', { name: '添加任务' }).click(); await expect(page.getByRole('listitem')).toHaveText('需求验收'); });\n",
  'playwright.config.ts': "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ use:{baseURL:'http://127.0.0.1:5173'},webServer:{command:'npm run dev',url:'http://127.0.0.1:5173'} });\n",
};
const testPackage = pkg => JSON.stringify({ ...pkg, scripts: { ...pkg.scripts, test: 'playwright test' }, devDependencies: { ...pkg.devDependencies, '@playwright/test': '1.56.1' } });

const projectFiles = {
  ...testingFiles,
  'package.json': JSON.stringify({ name: 'team-tasks', type: 'module', scripts: { dev: 'vite', build: 'vite build' }, dependencies: { vue: '^3.5.0' }, devDependencies: { vite: '^8.0.0' } }),
  'index.html': '<!doctype html><html lang="zh-CN"><meta charset="UTF-8"><title>任务管理</title><div id="app"></div><script type="module" src="/src/main.js"></script></html>',
  'src/main.js': "import { createApp } from 'vue';\nimport App from './app.js';\nimport './style.css';\ncreateApp(App).mount('#app');\n",
  'src/app.js': "import { h, ref } from 'vue';\nexport default { setup() { const title = ref(''); const tasks = ref(JSON.parse(localStorage.getItem('tasks') || '[]')); function add(){ if(!title.value.trim())return; tasks.value.push(title.value.trim());localStorage.setItem('tasks',JSON.stringify(tasks.value));title.value='';} return () => h('main',[h('h1','团队任务管理'),h('input',{value:title.value,onInput:e=>title.value=e.target.value,placeholder:'新增任务'}),h('button',{onClick:add},'添加任务'),h('ul',tasks.value.map(t=>h('li',t)))]); } };\n",
  'src/style.css': 'body { background:#f4f8f2; color:#34543c; font:16px system-ui; } main { max-width:640px; margin:60px auto; padding:32px; background:white; border-radius:20px; } button,input { padding:12px; }',
  'README.md': '# 团队任务管理\n\nnpm install\nnpm run dev\nnpm run build\n\n任务存于浏览器本地。未在服务器执行依赖安装或构建。\n',
};
projectFiles['package.json'] = testPackage(JSON.parse(projectFiles['package.json']));
const plan = { name: 'team-tasks', summary: '实现新增任务与列表展示并补齐功能验收', architecture: 'Vue 3 + Vite，共享组件和本地存储。', files: Object.keys(projectFiles).map(path => ({ path, purpose: `完整实现 ${path}` })) };

const backendFiles = {
  ...testingFiles,
  'package.json': JSON.stringify({ name: 'team-tasks-api', scripts: { dev: 'nest start --watch', build: 'tsc -p tsconfig.json' }, dependencies: { '@nestjs/common': '^11.0.0', '@nestjs/core': '^11.0.0', '@nestjs/platform-express': '^11.0.0', 'reflect-metadata': '^0.2.2', rxjs: '^7.8.2', 'class-validator': '^0.14.2', 'class-transformer': '^0.5.1' }, devDependencies: { typescript: '^5.9.3', '@types/node': '^24.0.0', '@nestjs/cli': '^11.0.0' } }),
  'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'commonjs', target: 'ES2022', outDir: 'dist', experimentalDecorators: true, emitDecoratorMetadata: true, skipLibCheck: true }, include: ['src/**/*.ts'] }),
  '.env.example': 'PORT=3000\n',
  'src/main.ts': "import 'reflect-metadata';\nimport { NestFactory } from '@nestjs/core';\nimport { ValidationPipe } from '@nestjs/common';\nimport { AppModule } from './app.module';\nasync function main() { const app = await NestFactory.create(AppModule); app.setGlobalPrefix('api'); app.useGlobalPipes(new ValidationPipe({transform:true,whitelist:true})); await app.listen(Number(process.env.PORT || 3000), '127.0.0.1'); }\nvoid main();\n",
  'src/app.module.ts': "import { Module } from '@nestjs/common';\nimport { TasksController } from './tasks.controller';\nimport { TasksService } from './tasks.service';\n@Module({controllers:[TasksController],providers:[TasksService]}) export class AppModule {}\n",
  'src/tasks.controller.ts': "import { Controller, Get, Post, Body } from '@nestjs/common';\nimport { TasksService } from './tasks.service';\nimport { CreateTaskDto } from './task.dto';\n@Controller('tasks') export class TasksController { constructor(private readonly tasks:TasksService) {} @Get() list() { return this.tasks.list(); } @Post() create(@Body() input:CreateTaskDto) { return this.tasks.create(input.title); } }\n",
  'src/task.dto.ts': "import { IsString, Length } from 'class-validator';\nexport class CreateTaskDto { @IsString() @Length(1,80) title!:string; }\n",
  'src/tasks.service.ts': "import { Injectable } from '@nestjs/common';\nimport { readFile, writeFile } from 'node:fs/promises';\n@Injectable() export class TasksService { private file='tasks.json'; async list():Promise<{id:number;title:string}[]> { try { return JSON.parse(await readFile(this.file,'utf8')); } catch(error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; } } async create(title:string) { const tasks=await this.list(); const task={id:Date.now(),title}; tasks.push(task); await writeFile(this.file,JSON.stringify(tasks)); return task; } }\n",
  'API.md': '# 任务 API\n\nGET /api/tasks 返回任务数组。POST /api/tasks 接收 {"title":"任务"}，返回新增任务。\n',
  'README.md': '# 后端示例\n\nnpm install\nnpm run dev\nnpm run build\n\n数据保存在 tasks.json。配置见 .env.example，接口见 API.md。未在服务器运行构建。\n',
};
backendFiles['package.json'] = testPackage(JSON.parse(backendFiles['package.json']));
const fullstackFiles = {
  ...testingFiles,
  'package.json': JSON.stringify({ name: 'team-tasks-fullstack', private: true, workspaces: ['frontend', 'backend'], scripts: { dev: 'concurrently "npm run dev -w frontend" "npm run dev -w backend"', build: 'npm run build --workspaces' }, devDependencies: { concurrently: '^9.0.0' } }),
  ...Object.fromEntries(Object.entries(projectFiles).filter(([path]) => path !== 'README.md').map(([path, content]) => [`frontend/${path}`, content])),
  ...Object.fromEntries(Object.entries(backendFiles).filter(([path]) => !['README.md', 'API.md'].includes(path)).map(([path, content]) => [`backend/${path}`, content])),
  'README.md': '# 全栈示例\n\nnpm install\nnpm run dev\nnpm run build\n\nfrontend 为前端，backend 为后端，API.md 定义接口。未在服务器运行构建。\n',
  'API.md': backendFiles['API.md'],
};
fullstackFiles['package.json'] = testPackage(JSON.parse(fullstackFiles['package.json']));
const scopeFiles = { frontend: projectFiles, backend: backendFiles, fullstack: fullstackFiles };
const scopePlan = scope => ({ ...plan, files: Object.keys(scopeFiles[scope]).map(path => ({ path, purpose: `完整实现 ${path}` })) });
const largeProjectFiles = {
  ...fullstackFiles,
  ...Object.fromEntries(Array.from({ length: 230 }, (_, index) => [
    `backend/src/modules/${'feature-'.repeat(16)}${index}.ts`, `export const feature${index} = ${index};\n`,
  ])),
};
const largeProjectPlan = { ...plan, files: Object.keys(largeProjectFiles).map(path => ({ path, purpose: '业务模块' })) };

function unzip(buffer) {
  const files = {};
  let offset = 0;
  while (buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8);
    const length = buffer.readUInt32LE(offset + 18);
    const nameLength = buffer.readUInt16LE(offset + 26);
    const extraLength = buffer.readUInt16LE(offset + 28);
    const name = buffer.subarray(offset + 30, offset + 30 + nameLength).toString('utf8');
    const start = offset + 30 + nameLength + extraLength;
    assert.equal(method, 8);
    files[name] = inflateRawSync(buffer.subarray(start, start + length)).toString('utf8');
    offset = start + length;
  }
  assert.equal(buffer.readUInt32LE(offset), 0x02014b50);
  return files;
}

describe('Project output validation', () => {
  it('requires backend and fullstack structure and validates every workspace without a fixed file-count limit', () => {
    for (const scope of ['backend', 'fullstack']) {
      const files = Object.entries(scopeFiles[scope]).map(([path, content]) => ({ path, content }));
      assert.deepEqual(parsePlan(JSON.stringify(scopePlan(scope)), scope), scopePlan(scope));
      validateProject(files, scope);
      assert.throws(() => parsePlan(JSON.stringify(plan), scope), /缺少/);
      const entry = scope === 'backend' ? 'src/main.ts' : 'backend/src/main.ts';
      assert.throws(() => validateProject(files.filter(file => file.path !== entry), scope), /缺少/);
      const manifest = scope === 'backend' ? 'package.json' : 'backend/package.json';
      assert.throws(() => validateProject(files.map(file => file.path === manifest ? { ...file, content: JSON.stringify({ scripts: { dev:'x',build:'x',postinstall:'x' } }) } : file), scope), /安装脚本/);
      assert.throws(() => validateProject(files.map(file => file.path === manifest ? { ...file, content: JSON.stringify({ scripts: { dev:'x',build:'x' } }) } : file), scope), /运行依赖/);
    }
    const fullstack = Object.entries(fullstackFiles).map(([path, content]) => ({ path, content }));
    assert.throws(() => validateProject(fullstack.filter(file => file.path !== 'frontend/src/main.js'), 'fullstack'), /缺失/);
    for (const scope of ['frontend', 'backend', 'fullstack']) {
      const expanded = { ...scopePlan(scope), files: [...scopePlan(scope).files, ...Array.from({ length: 100 }, (_, i) => ({ path: `src/extra-${i}.ts`, purpose: '业务模块' }))] };
      assert.ok(expanded.files.length > 64);
      assert.equal(parsePlan(JSON.stringify(expanded), scope).files.length, expanded.files.length);
    }
  });
  it('reports invalid project names, architecture and file lists separately from project size', () => {
    for (const [update, expected] of [
      [{ name: 'Bad Name' }, /项目名无效/],
      [{ architecture: '' }, /架构说明/],
      [{ files: null }, /文件清单/],
      [{ files: [] }, /至少包含 3 个文件/],
    ]) {
      assert.throws(() => parsePlan(JSON.stringify({ ...plan, ...update })), error => {
        assert.match(error.message, expected); assert.ok(!/最多|超出.*规模/.test(error.message)); return true;
      });
    }
    const oversized = Object.entries(projectFiles).map(([path, content]) => ({ path, content }));
    oversized.push({ path: 'src/oversized.txt', content: 'x'.repeat(1_000_001) });
    assert.throws(() => validateProject(oversized), /源码总大小超过 1 MB/);
  });
  it('keeps a large Git baseline when adding new files in an iteration', () => {
    const previous = Object.entries(largeProjectFiles).map(([path, content]) => ({ path, content }));
    const change = { ...plan, files: [{ path: 'backend/src/added.ts', purpose: '新增模块', action: 'write' }] };
    const { plan: next, keep } = iterationPlan(JSON.stringify(change), previous, 'fullstack', plan.name);
    assert.equal(next.files.length, previous.length + 1);
    assert.equal(keep.size, previous.length); assert.ok(!keep.has('backend/src/added.ts'));
  });
  it('uses the saved project name for iterations regardless of the model name while retaining validation', () => {
    for (const scope of ['frontend', 'backend', 'fullstack']) {
      const previous = Object.entries(scopeFiles[scope]).map(([path, content]) => ({ path, content }));
      for (const name of [undefined, null, 42, '', '社区居民管理', 'Bad_Name', '../outside', 'con', 'x'.repeat(61), 'another-project']) {
        const change = { name, architecture: '保留现有架构', summary: '保留现有功能', files: [] };
        const parsed = iterationPlan(JSON.stringify(change), previous, scope, plan.name);
        assert.equal(parsed.plan.name, plan.name);
        assert.equal(parsed.keep.size, previous.length);
        assert.equal(parsed.plan.files.length, previous.length);
      }
      const change = { architecture: '沿用已有架构', files: [] };
      for (const name of ['../outside', 'con', 'Bad_Name']) {
        assert.throws(() => iterationPlan(JSON.stringify(change), previous, scope, name));
      }
      assert.throws(() => iterationPlan(JSON.stringify({ ...change, architecture: '' }), previous, scope, plan.name), /架构说明/);
      assert.throws(() => iterationPlan(JSON.stringify({ ...change, files: [{ path: '../outside', purpose: 'bad', action: 'write' }] }), previous, scope, plan.name));
      assert.throws(() => parsePlan(JSON.stringify({ ...scopePlan(scope), name: '社区居民管理' }), scope), /项目名无效/);
    }
  });
  it('rejects traversal, Windows aliases, credential files and conflicting paths', () => {
    for (const path of ['../outside', 'src/../../outside', '/tmp/x', 'C:/x', 'src\\x', 'con.txt', 'aux/x', 'src/file.', '.git/config', '.env', '.env.local', '.npmrc', 'node_modules/a', 'src//x', 'SPROUT_REQUIREMENTS.md']) {
      assert.throws(() => projectPath(path), error => error.code === 'INVALID_PROJECT', path);
    }
    assert.equal(projectPath('src/页面.vue'), 'src/页面.vue');
    for (const paths of [['src/a', 'src/A'], ['src', 'src/a'], ['src/a', 'src']]) {
      assert.throws(() => parsePlan(JSON.stringify({ ...plan, files: [...plan.files, ...paths.map(path => ({ path, purpose: 'test' }))] })));
    }
    assert.throws(() => parsePlan(JSON.stringify({ ...plan, name: 'con' })));
  });
  it('requires complete file data, scripts, valid JSON and all relative imports', () => {
    assert.deepEqual(parsePlan('```json\n' + JSON.stringify(plan) + '\n```'), plan);
    assert.throws(() => parseFile('{"path":"other","content":"x"}', 'expected'));
    assert.throws(() => parseFile('{"path":"x","content":""}', 'x'));
    assert.throws(() => parseFile('incomplete JSON', 'x'));
    const files = Object.entries(projectFiles).map(([path, content]) => ({ path, content }));
    validateProject(files);
    validateProject([...files, { path: 'src/data.json', content: '[{"name":"任务"}]' }]);
    assert.throws(() => validateProject([...files, { path: 'src/data.json', content: '{ invalid' }]));
    assert.throws(() => validateProject(files.filter(file => file.path !== 'src/app.js')));
    assert.throws(() => validateProject(files.map(file => file.path === 'package.json' ? { ...file, content: '{"scripts":{"dev":"vite"}}' } : file)));
    assert.throws(() => validateProject(files.map(file => file.path === 'index.html' ? { ...file, content: '<script type="module" src="/src/missing.js"></script>' } : file)));
  });
  it('accepts prose and fenced JSON while preserving code escapes and rejecting truncated or ambiguous objects', () => {
    assert.deepEqual(parsePlan('文件规划如下：\n```json\n' + JSON.stringify(plan) + '\n```\n以上为项目文件清单。'), plan);
    const file = { path: 'src/example.js', content: 'const x = { label: "你好", slash: "\\\\", value: "}" };\n// ``` braces { }\n' };
    assert.deepEqual(parseFile('完整文件：\n```json\n' + JSON.stringify(file) + '\n```\n完成。', file.path), file);
    for (const text of ['说明：{"files":[{"path":"package.json"}', JSON.stringify(plan) + JSON.stringify(plan), JSON.stringify([plan]), '{"path":"src/x.js","content":"bad\njson"}']) {
      assert.throws(() => parsePlan(text), error => error.code === 'INVALID_PROJECT_JSON');
    }
    const files = Object.entries(projectFiles).map(([path, content]) => ({ path, content }));
    assert.throws(() => validateProject(files.map(file => file.path === 'package.json' ? { ...file, content: '说明：' + file.content } : file)));
  });
  it('decodes one gateway serialization layer and a separate reasoning wrapper without changing source text',()=>{
    assert.deepEqual(parsePlan(JSON.stringify(JSON.stringify(plan))),plan);
    assert.deepEqual(parsePlan('<think>示例 {"not":"the plan"}</think>\n'+JSON.stringify(plan)),plan);
    const file={path:'src/wrapped.js',content:'const thought="<think>literal source</think>";\nconst path="C:\\\\test";\n'};
    assert.deepEqual(parseFile(JSON.stringify(JSON.stringify(file)),file.path),file);
    assert.deepEqual(parseFile('<analysis>Choose { a plan }</analysis>\n'+JSON.stringify(file),file.path),file);
    assert.throws(()=>parsePlan('<think>unfinished '+JSON.stringify(plan)),error=>error.code==='INVALID_PROJECT_JSON');
    const files=Object.entries(projectFiles).map(([path,content])=>({path,content}));
    assert.throws(()=>validateProject(files.map(file=>file.path==='package.json'?{...file,content:JSON.stringify(file.content)}:file)));
  });
});

describe('Confirmed solution to project files, streaming progress and ZIP download', () => {
  let app, provider, directory, base, providerUrl;
  const calls = [];
  const secret = 'sk-generation-test-secret';
  const fixtures = new Map();
  let failOnce = true;
  const attempts = new Map();
  const failingFiles = new Set();
  const pausedFiles = new Set();
  const pausedTargets = new Map();
  const resumeTarget = scope => scope === 'fullstack' ? 'backend/src/tasks.service.ts' : scope === 'backend' ? 'src/tasks.service.ts' : 'src/app.js';

  async function seed(marker = '', confirmed = true) {
    const now = new Date().toISOString();
    const source = {
      id: randomUUID(), status: 'completed', stage: 'solutions', model: 'gpt-6.1-sol', revision: 2,
      input: { name: '团队任务管理', type: 'web', description: `为小型团队创建任务管理网站，支持新增、查看列表和筛选状态。${marker}` },
      output: { requirements: '## 子需求\nR1 新增任务，R2 搜索。', solutions: '## 方案 A\nVue 3 + Vite\n## 方案 B\nReact + Vite' },
      feedback: [{ message: '首版不做登录。', createdAt: now }], createdAt: now, updatedAt: now,
      ...(confirmed ? { decision: { selection: `选择方案 A，使用 Vue 3 + Vite。${marker}`, confirmedAt: now } } : {}),
    };
    fixtures.set(source.id, source);
    await writeFile(join(directory, 'tasks', `${source.id}.json`), JSON.stringify(source));
    return source;
  }
  async function boot() {
    app = await createApp({ logger: false });
    app.get(ProjectTestingService).run = async (_root, files) => {
      const plan = readTestPlan(files);
      return { status:'blocked', checkedAt:new Date().toISOString(), runner:'test fixture: unavailable engine', build:{status:'blocked',message:'Docker unavailable in fixture'}, cases:plan.cases.map(item=>({...item,status:'blocked',message:'not run',durationMs:0})), uncovered:plan.uncovered, reportPath:'SPROUT_TEST_REPORT.md' };
    };
    await app.listen(0, '127.0.0.1'); base = `${await app.getUrl()}/api/ai`;
  }
  async function request(path, method = 'GET', body) {
    const response = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(5000) });
    return { status: response.status, body: await response.json().catch(() => null) };
  }
  async function wait(id, predicate = t => ['completed', 'failed', 'cancelled'].includes(t.status), timeoutMs = 7000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) { const { body } = await request(`/generations/${id}`); if (predicate(body)) return body; await delay(10); }
    assert.fail('Generation never reached expected state');
  }
  async function fresh(marker = '', confirmed = true) { await app.close(); const source = await seed(marker, confirmed); await boot(); return source; }

  before(async () => {
    directory = await mkdtemp(join(tmpdir(), 'sprout-generation-test-'));
    await mkdir(join(directory, 'tasks'));
    provider = createServer(async (req, res) => {
      let raw = ''; for await (const part of req) raw += part;
      const body = JSON.parse(raw); calls.push(body);
      const input = JSON.parse(body.input);
      const attemptKey = `${input.project.description}:${input.generationScope}:${input.target?.path || 'plan'}`;
      const attempt = (attempts.get(attemptKey) || 0) + 1; attempts.set(attemptKey, attempt);
      if (input.target?.path === resumeTarget(input.generationScope) && failingFiles.has(input.project.description)) {
        res.writeHead(504, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'gateway_timeout', message: secret } }));
        return;
      }
      if ((input.target?.path === resumeTarget(input.generationScope) && pausedFiles.has(input.project.description)) ||
          (input.target && pausedTargets.get(input.project.description) === input.target.path)) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': waiting\n\n'); return;
      }
      if (input.project.description.includes('RETRY_ONCE') && failOnce && input.target) { failOnce = false; res.writeHead(429); res.end(secret); return; }
      if (input.project.description.includes('COMPATIBLE_PLAN') && !input.target) {
        const planText=body.text?.format.type==='json_object'?JSON.stringify(scopePlan(input.generationScope)):'文件规划说明，但不是 JSON';
        if(body.stream){res.writeHead(200,{'Content-Type':'text/event-stream'});res.end(`data: ${JSON.stringify({type:'response.output_text.delta',delta:planText})}\n\ndata: {"type":"response.completed"}\n\n`);}
        else {res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({status:'completed',output:[{type:'message',phase:'final_answer',content:[{type:'output_text',text:planText}]}]}));}
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (input.project.description.includes('SLOW') || input.iteration?.request.includes('SLOW_ITERATION')) { res.write(': waiting\n\n'); return; }
      const scope = input.generationScope || 'frontend';
      const large = input.project.description.includes('LARGE_PROJECT');
      const files = large ? largeProjectFiles : scopeFiles[scope];
      let output = input.target ? JSON.stringify({ path: input.target.path, content: files[input.target.path] }) : JSON.stringify(large ? largeProjectPlan : scopePlan(scope));
      if (input.iteration) output = input.target
        ? JSON.stringify({ path: input.target.path, content: scopeFiles[scope][input.target.path] + '\n// Iteration feature\n' })
        : JSON.stringify({ ...scopePlan(scope), summary:'增加新增任务校验与回归测试', files: [{ path:scope==='fullstack'?'frontend/src/app.js':scope==='backend'?'src/tasks.service.ts':'src/app.js',purpose:'改进新增任务体验',action:'write' }] });
      if (!input.target && input.project.description.includes('PARALLEL_RECOVERY')) {
        const value = JSON.parse(output);
        const dependencies = {
          'package.json': [], 'src/app.js': ['package.json'], 'src/style.css': ['package.json'],
          'src/main.js': ['src/app.js', 'src/style.css'], 'index.html': ['src/main.js'],
          'SPROUT_TEST_PLAN.json': ['src/app.js'], 'tests/create.spec.ts': ['SPROUT_TEST_PLAN.json'],
          'playwright.config.ts': ['package.json'],
        };
        value.files = value.files.map(file => ({ ...file, template: 'none',
          dependsOn: file.path === 'README.md' ? value.files.map(f => f.path).filter(path => path !== file.path) : dependencies[file.path] }));
        output = JSON.stringify(value);
      }
      if (!input.target && (input.recovery || input.iteration?.request.includes('PROJECT_NAME_'))) {
        const value = JSON.parse(output);
        if (input.iteration?.request.includes('PROJECT_NAME_OMITTED')) delete value.name;
        else value.name = input.iteration?.request.includes('PROJECT_NAME_DIFFERENT') ? 'another-project' : '社区居民管理';
        output = JSON.stringify(value);
      }
      if (input.project.description.includes('BAD_PATH') && !input.target) output = JSON.stringify({ ...plan, files: [{ path: '../escape.txt', purpose: 'bad' }, ...plan.files] });
      if (input.project.description.includes('WRAPPED_JSON')) output = `以下是完整数据：\n\`\`\`json\n${output}\n\`\`\`\n生成完毕。`;
      if (input.project.description.includes('BAD_JSON_ALWAYS') && !input.target) output = '{"files": [';
      if (input.project.description.includes('MALFORMED_PLAN_ONCE') && !input.target && attempt === 1) output = '{"files": [';
      if (input.project.description.includes('TRUNCATE_FILE_ONCE') && input.target?.path === 'src/app.js' && attempt === 1) {
        res.end(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '{"path":"src/app.js","content":"partial' })}\n\ndata: {"type":"response.incomplete"}\n\n`);
        return;
      }
      await delay(12);
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: output })}\n\n`);
      await delay(8);
      res.end('data: {"type":"response.completed"}\n\n');
    });
    provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
    providerUrl = `http://127.0.0.1:${provider.address().port}/v1`;
    Object.assign(process.env, { NODE_ENV: 'test', AI_DATA_DIR: directory, OPENAI_API_KEY: secret, AI_BASE_URL: providerUrl, LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false' });
    await boot();
  });
  after(async () => {
    if (app) await app.close();
    if (provider) { provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve)); }
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it('requires explicit confirmation and validates IDs', async () => {
    const source = await fresh('', false);
    assert.equal((await request(`/tasks/${source.id}/generate`, 'POST')).status, 409);
    assert.equal((await request(`/tasks/${source.id}/generation`)).body, null);
    assert.equal((await request('/generations/invalid')).status, 400);
    assert.equal((await request(`/generations/${randomUUID()}`)).status, 404);
    for (const scope of ['invalid', '', null, ['frontend']]) {
      assert.equal((await request(`/tasks/${source.id}/generate`, 'POST', { scope })).status, 400);
    }
    assert.equal((await request(`/tasks/${source.id}/generation?scope=invalid`)).status, 400);
  });
  it('generates from the frozen confirmed analysis, persists files and offers a complete UTF-8 ZIP', async () => {
    const source = await fresh();
    const offset = calls.length;
    const [one, two] = await Promise.all([request(`/tasks/${source.id}/generate`, 'POST'), request(`/tasks/${source.id}/generate`, 'POST')]);
    assert.equal(one.status, 202); assert.equal(one.body.id, two.body.id);
    const id = one.body.id;
    assert.equal((await request(`/generations/${id}/download`)).status, 409);
    const stream = await fetch(`${base}/generations/${id}/events`);
    const events = await stream.text();
    const done = await wait(id);
    assert.equal(done.status, 'completed');
    assert.equal(done.scope, 'frontend');
    assert.equal(done.totalFiles, plan.files.length + 2);
    assert.equal(done.files.length, done.totalFiles);
    assert.equal(done.selection, source.decision.selection);
    assert.match(events, /"kind":"progress"/);
    assert.match(events, /"kind":"finished"/);
    assert.equal(calls.length - offset, plan.files.length + 1);
    for (const call of calls.slice(offset)) {
      const input = JSON.parse(call.input);
      assert.equal(input.selectedSolution, source.decision.selection);
      assert.deepEqual(input.feedback, source.feedback);
      assert.equal(input.requirements, source.output.requirements);
      assert.ok(!call.input.includes(secret));
    }
    const response = await fetch(`${base}/generations/${id}/download`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /application\/zip/);
    assert.match(response.headers.get('content-disposition'), /team-tasks\.zip/);
    const archive = Buffer.from(await response.arrayBuffer());
    const unpacked = unzip(archive);
    for (const [path, content] of Object.entries(projectFiles)) {
      assert.equal(unpacked[`team-tasks/${path}`], content);
      assert.equal(await readFile(join(directory, 'projects', id, 'team-tasks', path), 'utf8'), content);
    }
    assert.match(unpacked['team-tasks/SPROUT_REQUIREMENTS.md'], /首版不做登录/);
    assert.match(unpacked['team-tasks/SPROUT_TEST_REPORT.md'], /未执行 \/ 受阻/);
    assert.equal(done.tests.status, 'blocked');
    assert.match(done.commit, /^[a-f0-9]{40}$/);
    assert.equal(archive.length, done.artifact.bytes);
    assert.equal((await request(`/tasks/${source.id}/generate`, 'POST')).body.id, id);
    const latest = await request(`/tasks/${source.id}/generation`);
    assert.equal(latest.body.id, id);
    const snapshot = await (await fetch(`${base}/generations/${id}/events`)).text();
    assert.match(snapshot, /"status":"completed"/);
    for (const name of await readdir(join(directory, 'generations'))) assert.ok(!(await readFile(join(directory, 'generations', name), 'utf8')).includes(secret));
  });
  it('manages Git versions, iterates only changed files and retests without model calls', async () => {
    const analysis = await fresh('MANAGED');
    const initial = await wait((await request(`/tasks/${analysis.id}/generate`, 'POST')).body.id);
    assert.equal(initial.status, 'completed');
    const project = (await request(`/projects/${initial.projectId}`)).body;
    assert.equal(project.head, initial.commit);
    assert.equal(project.versions.length, 1);
    assert.equal(project.versions[0].summary,plan.summary);
    assert.ok((await request('/projects')).body.some(item => item.id === project.id));
    assert.equal((await request(`/generations/${initial.id}/manage`, 'POST')).body.id, project.id);
    assert.equal((await request(`/projects/${project.id}/iterate`, 'POST', {request:'新增任务交互校验',baseCommit:'x'})).status, 400);
    assert.equal((await request(`/projects/${project.id}/iterate`, 'POST', {request:'新增任务交互校验',baseCommit:'0'.repeat(40)})).status, 409);
    const offset = calls.length;
    const responses = await Promise.all([1,2].map(() => request(`/projects/${project.id}/iterate`, 'POST', {request:'增加新增任务的校验',baseCommit:project.head})));
    assert.deepEqual(responses.map(item=>item.status).sort(), [202,409]);
    const task = await wait(responses.find(item=>item.status===202).body.id);
    assert.equal(task.status, 'completed', JSON.stringify(task.error));
    assert.equal(task.projectId, project.id);
    assert.equal(task.baseCommit, initial.commit);
    const inputs = calls.slice(offset).map(call=>JSON.parse(call.input));
    assert.equal(inputs.length, 2, 'only plan and modified file use the model');
    assert.equal(inputs[0].iteration.baseCommit, initial.commit);
    assert.match(inputs[0].iteration.requirements, /首版不做登录/);
    assert.match(inputs[0].iteration.history, /feat\(init\)/);
    assert.ok(inputs[0].iteration.files.some(file=>file.path==='tests/create.spec.ts'));
    const zip = unzip(Buffer.from(await (await fetch(`${base}/generations/${task.id}/download`)).arrayBuffer()));
    assert.equal(zip['team-tasks/src/main.js'], projectFiles['src/main.js']);
    assert.match(zip['team-tasks/src/app.js'], /Iteration feature/);
    assert.match(zip['team-tasks/SPROUT_REQUIREMENTS.md'], /增加新增任务的校验/);
    const nextProject=(await request(`/projects/${project.id}`)).body;
    assert.equal(nextProject.versions.length, 2);
    assert.equal(nextProject.versions[1].summary,'增加新增任务校验与回归测试');
    const count = await projectProcess('git', ['--git-dir', join(directory,'managed-projects',`${project.id}.git`),'rev-list','--count','main']);
    assert.equal(count.output.trim(), '2', 'one consolidated commit per iteration');
    assert.equal((await request(`/projects/${project.id}/iterate`, 'POST', {request:'旧页面上的迭代请求',baseCommit:initial.commit})).status, 409);
    const report = (await request(`/generations/${task.id}/test-report`)).body;
    assert.equal(report.report.status, 'blocked');
    assert.match(report.markdown, /需求与测试覆盖/);
    const modelCalls = calls.length;
    const retest = await wait((await request(`/projects/${project.id}/test`, 'POST', {baseCommit:task.commit})).body.id);
    assert.equal(retest.status, 'completed', JSON.stringify(retest.error));
    assert.equal(calls.length, modelCalls);
    const retestedRequirements = (await request(`/projects/${project.id}`)).body.requirements;
    assert.equal(retestedRequirements, nextProject.requirements, 'retesting preserves the project requirements');
    assert.equal((await request(`/projects/${project.id}`)).body.versions.length, 3);
    const active = (await request(`/projects/${project.id}/iterate`, 'POST', {request:'SLOW_ITERATION 等待取消',baseCommit:retest.commit})).body;
    assert.equal((await request(`/generations/${active.id}/cancel`, 'POST')).body.status,'cancelled');
    assert.equal((await request(`/projects/${project.id}`)).body.head,retest.commit);
    const retried = (await request(`/generations/${active.id}/retry`,'POST')).body;
    assert.equal(retried.baseCommit,retest.commit);
    await request(`/generations/${retried.id}/cancel`,'POST');
    await app.close(); await boot();
    assert.equal((await request(`/projects/${project.id}`)).body.head,retest.commit);
    assert.equal((await fetch(`${base}/generations/${initial.id}/download`)).status,200);
  });

  it('keeps the project name, archive root and Git history across model naming mistakes in every scope', async () => {
    const source = await fresh('PROJECT_NAME_ITERATIONS');
    for (const scope of ['frontend', 'backend', 'fullstack']) {
      const initial = await wait((await request(`/tasks/${source.id}/generate`, 'POST', { scope })).body.id);
      assert.equal(initial.status, 'completed', JSON.stringify(initial.error));
      let head = initial.commit;
      for (const [index, variant] of ['INVALID', 'OMITTED', 'DIFFERENT'].entries()) {
        const offset = calls.length;
        const created = await request(`/projects/${initial.projectId}/iterate`, 'POST', { request: `PROJECT_NAME_${variant} 增加输入校验`, baseCommit: head });
        assert.equal(created.status, 202);
        const done = await wait(created.body.id);
        assert.equal(done.status, 'completed', JSON.stringify(done.error));
        assert.equal(done.projectId, initial.projectId); assert.equal(done.projectName, initial.projectName);
        assert.equal(done.baseCommit, head);
        const modelCalls = calls.slice(offset);
        assert.equal(modelCalls.length, 2, 'only the plan and one changed file should use the model');
        for (const call of modelCalls) assert.equal(JSON.parse(call.input).iteration.projectName, initial.projectName);
        assert.ok(!modelCalls[0].text.format.schema.required.includes('name'));
        assert.ok(!Object.hasOwn(modelCalls[0].text.format.schema.properties, 'name'));
        const saved = JSON.parse(await readFile(join(directory, 'generations', `${done.id}.json`), 'utf8'));
        assert.equal(saved.checkpoint.plan.name, initial.projectName);
        const archive = unzip(Buffer.from(await (await fetch(`${base}/generations/${done.id}/download`)).arrayBuffer()));
        assert.ok(Object.keys(archive).every(path => path.startsWith(`${initial.projectName}/`)));
        const retained = scope === 'fullstack' ? 'backend/src/main.ts' : scope === 'backend' ? 'src/main.ts' : 'src/main.js';
        assert.equal(archive[`${initial.projectName}/${retained}`], scopeFiles[scope][retained]);
        const project = (await request(`/projects/${initial.projectId}`)).body;
        assert.equal(project.name, initial.projectName); assert.equal(project.versions.length, index + 2);
        const parent = await projectProcess('git', ['--git-dir', join(directory, 'managed-projects', `${initial.projectId}.git`), 'rev-parse', `${done.commit}^`]);
        assert.equal(parent.output.trim(), head);
        head = done.commit;
      }
    }
  });

  it('resumes a historical iteration name failure without a checkpoint or a saved iteration name', async () => {
    const source = await fresh('HISTORICAL_ITERATION_NAME');
    const initial = await wait((await request(`/tasks/${source.id}/generate`, 'POST', { scope: 'fullstack' })).body.id);
    assert.equal(initial.status, 'completed', JSON.stringify(initial.error));
    const saved = JSON.parse(await readFile(join(directory, 'generations', `${initial.id}.json`), 'utf8'));
    const requestText = 'PROJECT_NAME_INVALID 增加任务输入校验';
    const repository = app.get(require('../dist/ai/project-repository.service').ProjectRepositoryService);
    saved.iteration = await repository.context(initial.projectId, requestText, initial.commit);
    delete saved.iteration.projectName;
    delete saved.checkpoint;
    saved.task = { ...saved.task, id: randomUUID(), status: 'failed', stage: 'planning', baseCommit: initial.commit,
      changeRequest: requestText, files: [], totalFiles: 0, commit: undefined, artifact: undefined, tests: undefined,
      error: { code: 'INVALID_PROJECT', message: '项目文件规划：规划中的项目名无效。' },
      createdAt: new Date(Date.now() + 1).toISOString(), updatedAt: new Date().toISOString() };
    await app.close();
    await writeFile(join(directory, 'generations', `${saved.task.id}.json`), JSON.stringify(saved));
    await boot();
    assert.equal((await request(`/generations/${saved.task.id}`)).body.canResume, true);
    const offset = calls.length;
    const resumed = await request(`/generations/${saved.task.id}/resume`, 'POST');
    assert.equal(resumed.status, 202); assert.equal(resumed.body.id, saved.task.id);
    const done = await wait(saved.task.id);
    assert.equal(done.status, 'completed', JSON.stringify(done.error));
    assert.equal(done.projectName, initial.projectName); assert.equal(done.projectId, initial.projectId);
    assert.equal(done.baseCommit, initial.commit); assert.equal(done.changeRequest, requestText);
    assert.equal(JSON.parse(calls[offset].input).iteration.projectName, initial.projectName);
    const project = (await request(`/projects/${initial.projectId}`)).body;
    assert.equal(project.versions.length, 2); assert.equal(project.head, done.commit);
  });

  it('adopts an older completed generation into project management', async () => {
    const source = await fresh('LEGACY');
    const done = await wait((await request(`/tasks/${source.id}/generate`, 'POST')).body.id);
    await app.close();
    const filename = join(directory,'generations',`${done.id}.json`);
    const saved = JSON.parse(await readFile(filename,'utf8'));
    delete saved.task.projectId; delete saved.task.commit; delete saved.task.tests;
    await writeFile(filename,JSON.stringify(saved));
    await boot();
    const adopted = await request(`/generations/${done.id}/manage`,'POST');
    assert.equal(adopted.status,200);
    assert.match(adopted.body.head,/^[a-f0-9]{40}$/);
    assert.equal(adopted.body.versions.length,1);
    assert.equal((await request(`/generations/${done.id}/manage`,'POST')).body.head,adopted.body.head);
  });

  it('keeps cumulative requirements in one project and deletes every version and cancelled attempt', async () => {
    const source = await fresh('DELETE_PROJECT');
    const initial = await wait((await request(`/tasks/${source.id}/generate`, 'POST')).body.id);
    const id = initial.projectId;
    const sibling = await wait((await request(`/tasks/${source.id}/generate`, 'POST', {scope:'backend'})).body.id);
    const first = await wait((await request(`/projects/${id}/iterate`, 'POST', {request:'增加任务状态筛选功能',baseCommit:initial.commit})).body.id);
    assert.equal(first.status, 'completed', JSON.stringify(first.error));
    const offset = calls.length;
    const second = await wait((await request(`/projects/${id}/iterate`, 'POST', {request:'增加任务截止日期提醒',baseCommit:first.commit})).body.id);
    assert.equal(second.status, 'completed', JSON.stringify(second.error));
    assert.equal(second.projectId, id);
    assert.match(JSON.parse(calls[offset].input).iteration.requirements, /增加任务状态筛选功能/);
    const project = (await request(`/projects/${id}`)).body;
    assert.equal(project.versions.length, 3);
    assert.match(project.requirements, /增加任务状态筛选功能/);
    assert.match(project.requirements, /增加任务截止日期提醒/);
    const zip = unzip(Buffer.from(await (await fetch(`${base}/generations/${second.id}/download`)).arrayBuffer()));
    assert.equal(zip['team-tasks/SPROUT_REQUIREMENTS.md'], project.requirements);
    const active = (await request(`/projects/${id}/iterate`, 'POST', {request:'SLOW_ITERATION 删除前停止',baseCommit:second.commit})).body;
    assert.equal((await request(`/projects/${id}`, 'DELETE')).status, 409);
    assert.equal((await request(`/projects/${id}`)).body.head, second.commit);
    await request(`/generations/${active.id}/cancel`, 'POST');
    assert.equal((await request('/projects/invalid', 'DELETE')).status, 400);
    assert.equal((await request(`/projects/${randomUUID()}`, 'DELETE')).status, 404);
    assert.equal((await request(`/projects/${id}`, 'DELETE')).status, 204);
    assert.equal((await request(`/projects/${id}`)).status, 404);
    assert.ok(!(await request('/projects')).body.some(project => project.id === id));
    for (const task of [initial, first, second, active]) {
      for (const suffix of ['', '/download', '/test-report', '/events']) assert.equal((await request(`/generations/${task.id}${suffix}`)).status, 404);
      for (const action of ['manage', 'retry']) assert.equal((await request(`/generations/${task.id}/${action}`, 'POST')).status, 404);
      await assert.rejects(readFile(join(directory, 'generations', `${task.id}.json`)), {code:'ENOENT'});
      await assert.rejects(readdir(join(directory, 'projects', task.id)), {code:'ENOENT'});
    }
    await assert.rejects(readdir(join(directory, 'managed-projects', `${id}.git`)), {code:'ENOENT'});
    await assert.rejects(readFile(join(directory, 'managed-projects', `${id}.json`)), {code:'ENOENT'});
    assert.equal((await request(`/tasks/${source.id}/generation?scope=frontend`)).body, null);
    assert.equal((await request(`/projects/${sibling.projectId}`)).status, 200);
    assert.equal((await request(`/tasks/${source.id}`)).status, 200);
    assert.equal((await request(`/projects/${id}`, 'DELETE')).status, 404);
    await app.close(); await boot();
    assert.equal((await request(`/projects/${id}`)).status, 404);
    assert.equal((await request(`/generations/${initial.id}`)).status, 404);
    assert.equal((await request(`/projects/${sibling.projectId}`)).status, 200);
  });

  it('finishes an interrupted deletion before restoring generation tasks on restart', async () => {
    const source = await fresh('INTERRUPTED_DELETE');
    const initial = await wait((await request(`/tasks/${source.id}/generate`, 'POST')).body.id);
    assert.equal(initial.status, 'completed');
    await app.close();
    await writeFile(join(directory, 'project-deletions', `${initial.projectId}.json`), JSON.stringify([initial.id]));
    await boot();
    assert.equal((await request(`/projects/${initial.projectId}`)).status, 404);
    assert.equal((await request(`/generations/${initial.id}`)).status, 404);
    assert.equal((await request(`/tasks/${source.id}/generation`)).body, null);
    await assert.rejects(readdir(join(directory, 'projects', initial.id)), {code:'ENOENT'});
    await assert.rejects(readFile(join(directory, 'project-deletions', `${initial.projectId}.json`)), {code:'ENOENT'});
  });

  it('generates distinct backend and fullstack artifacts, freezes scope and restores each after restart', async () => {
    const source = await fresh('SCOPES');
    const ids = {};
    for (const scope of ['frontend', 'backend', 'fullstack']) {
      assert.equal((await request(`/tasks/${source.id}/generation?scope=${scope}`)).body, null);
      const offset = calls.length;
      const created = await request(`/tasks/${source.id}/generate`, 'POST', { scope });
      assert.equal(created.status, 202);
      const done = await wait(created.body.id);
      assert.equal(done.status, 'completed', JSON.stringify(done.error));
      assert.equal(done.scope, scope);
      ids[scope] = done.id;
      assert.equal((await request(`/tasks/${source.id}/generate`, 'POST', { scope })).body.id, done.id);
      assert.ok(calls.slice(offset).every(call => JSON.parse(call.input).generationScope === scope));
      const profileLabels = { frontend: '前端项目', backend: '后端项目', fullstack: '全栈项目' };
      assert.ok(calls.slice(offset).every(call => call.instructions.includes(`当前交付范围：${profileLabels[scope]}`)));
      const download = await fetch(`${base}/generations/${done.id}/download`);
      assert.equal(download.status, 200);
      const files = unzip(Buffer.from(await download.arrayBuffer()));
      for (const [path, content] of Object.entries(scopeFiles[scope])) {
        if (scope !== 'frontend' && path === 'README.md') assert.ok(files[`team-tasks/${path}`].startsWith(content.trimEnd()));
        else assert.equal(files[`team-tasks/${path}`], content);
      }
      const setupPath = scope === 'backend' ? 'BACKEND_SETUP.md' : 'backend/BACKEND_SETUP.md';
      if (scope === 'frontend') assert.equal(files[`team-tasks/${setupPath}`], undefined);
      else {
        assert.match(files[`team-tasks/${setupPath}`], /pnpm install/);
        assert.match(files[`team-tasks/${setupPath}`], /数据库连接在哪里/);
        assert.ok(files['team-tasks/README.md'].includes(setupPath));
        assert.ok(files['team-tasks/pnpm-workspace.yaml']);
        assert.equal(done.files.length, done.totalFiles);
        const stored = await projectProcess('git', ['--git-dir', join(directory, 'managed-projects', `${done.projectId}.git`), 'show', `${done.commit}:${setupPath}`]);
        assert.equal(stored.code, 0); assert.match(stored.output, /后端安装与数据库/);
      }
      assert.match(files['team-tasks/SPROUT_REQUIREMENTS.md'], new RegExp(profileLabels[scope]));
      if (scope !== 'frontend') assert.match(download.headers.get('content-disposition'), new RegExp(`-${scope}\\.zip`));
      if (scope !== 'frontend') {
        const next=await wait((await request(`/projects/${done.projectId}/iterate`,'POST',{request:'增加任务创建校验并保留其他功能',baseCommit:done.commit})).body.id);
        assert.equal(next.status,'completed',JSON.stringify(next.error));
        assert.equal(next.scope,scope);
        const archive=unzip(Buffer.from(await (await fetch(`${base}/generations/${next.id}/download`)).arrayBuffer()));
        const retained=scope==='backend'?'src/main.ts':'backend/src/main.ts';
        assert.equal(archive[`team-tasks/${retained}`],scopeFiles[scope][retained]);
        assert.match(archive['team-tasks/SPROUT_TEST_REPORT.md'],/未执行 \/ 受阻/);
        assert.match(archive['team-tasks/' + setupPath],/后端安装与数据库/);
        assert.equal(next.files.length, next.totalFiles);
        ids[scope]=next.id;
      }
    }
    await app.close(); await boot();
    for (const scope of ['frontend', 'backend', 'fullstack']) {
      const saved = (await request(`/tasks/${source.id}/generation?scope=${scope}`)).body;
      assert.equal(saved.id, ids[scope]); assert.equal(saved.scope, scope);
    }
    assert.equal((await request(`/tasks/${source.id}/generation`)).body.scope, 'fullstack');
  });
  it('retains backend scope through cancellation and retry and rejects a scope change while running', async () => {
    const source = await fresh('SLOW_SCOPED');
    const created = (await request(`/tasks/${source.id}/generate`, 'POST', { scope:'backend' })).body;
    assert.equal(created.scope, 'backend');
    assert.equal((await request(`/tasks/${source.id}/generate`, 'POST', { scope:'fullstack' })).status, 409);
    await request(`/generations/${created.id}/cancel`, 'POST');
    const retried = (await request(`/generations/${created.id}/retry`, 'POST', { scope:'frontend' })).body;
    assert.equal(retried.scope, 'backend');
    assert.notEqual(retried.id, created.id);
    await request(`/generations/${retried.id}/cancel`, 'POST');
  });
  it('rejects traversal before writing anything and only retries failed tasks', async () => {
    const source = await fresh('BAD_PATH');
    const created = (await request(`/tasks/${source.id}/generate`, 'POST')).body;
    const failed = await wait(created.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error.code, 'INVALID_PROJECT');
    assert.deepEqual(failed.files, []);
    assert.equal((await request(`/generations/${failed.id}/download`)).status, 409);
    const retry = await request(`/generations/${failed.id}/retry`, 'POST');
    assert.equal(retry.status, 202); assert.notEqual(retry.body.id, failed.id);
    await wait(retry.body.id);
  });
  it('completes wrapped JSON and automatically recovers malformed planning or a truncated current file', async () => {
    for (const marker of ['WRAPPED_JSON', 'MALFORMED_PLAN_ONCE', 'TRUNCATE_FILE_ONCE']) {
      const source = await fresh(marker);
      const offset = calls.length;
      const created = (await request(`/tasks/${source.id}/generate`, 'POST')).body;
      const events = await (await fetch(`${base}/generations/${created.id}/events`)).text();
      const done = await wait(created.id);
      assert.equal(done.status, 'completed', JSON.stringify(done.error));
      const currentCalls = calls.slice(offset);
      assert.equal(currentCalls.length, plan.files.length + (marker === 'WRAPPED_JSON' ? 1 : 2));
      assert.ok(currentCalls.every(call => call.text?.format?.type === 'json_schema'));
      if (marker !== 'WRAPPED_JSON') assert.match(events, /正在自动重试/);
      if (marker === 'TRUNCATE_FILE_ONCE') {
        const fileCalls = currentCalls.filter(call => JSON.parse(call.input).target?.path === 'src/app.js');
        assert.equal(fileCalls.length, 2);
        assert.equal(fileCalls[1].max_output_tokens, Math.min(32768, fileCalls[0].max_output_tokens * 2));
        assert.equal(currentCalls.filter(call => JSON.parse(call.input).target?.path === 'package.json').length, 1);
      }
      assert.equal(done.progressMessage, undefined);
      const download = await fetch(`${base}/generations/${done.id}/download`);
      assert.equal(download.status, 200);
      assert.equal(unzip(Buffer.from(await download.arrayBuffer()))['team-tasks/src/app.js'], projectFiles['src/app.js']);
    }
  });
  it('reports the failing planning step after a bounded number of attempts', async () => {
    const source = await fresh('BAD_JSON_ALWAYS');
    const offset = calls.length;
    const created = (await request(`/tasks/${source.id}/generate`, 'POST')).body;
    const failed = await wait(created.id);
    assert.equal(failed.error.code, 'INVALID_PROJECT_JSON');
    assert.match(failed.error.message, /项目文件规划连续 3 次/);
    assert.equal(calls.length - offset, 3);
    assert.deepEqual(failed.files, []);
    assert.equal((await request(`/generations/${failed.id}/download`)).status, 409);
  });
  it('recovers fullstack planning via complete JSON mode and delivers tested files and a versioned ZIP',async()=>{
    const source=await fresh('COMPATIBLE_PLAN');
    const offset=calls.length;
    const created=(await request(`/tasks/${source.id}/generate`,'POST',{scope:'fullstack'})).body;
    const events=await(await fetch(`${base}/generations/${created.id}/events`)).text();
    const done=await wait(created.id);
    assert.equal(done.status,'completed',JSON.stringify(done.error));
    assert.equal(done.scope,'fullstack');
    assert.match(events,/切换完整响应/);assert.match(events,/JSON 兼容模式/);
    const planning=calls.slice(offset).filter(call=>!JSON.parse(call.input).target);
    assert.deepEqual(planning.map(call=>call.stream),[true,false,false]);
    assert.deepEqual(planning.map(call=>call.text.format.type),['json_schema','json_schema','json_object']);
    assert.ok(planning.every(call=>JSON.parse(call.input).selectedSolution===source.decision.selection));
    const download=await fetch(`${base}/generations/${done.id}/download`);
    assert.equal(download.status,200);
    const archive=unzip(Buffer.from(await download.arrayBuffer()));
    for (const [path, content] of Object.entries(fullstackFiles)) {
      if (path === 'README.md') assert.ok(archive[`team-tasks/${path}`].startsWith(content.trimEnd()));
      else assert.equal(archive[`team-tasks/${path}`], content);
    }
    assert.match(archive['team-tasks/backend/BACKEND_SETUP.md'], /数据库连接在哪里/);
    assert.match(archive['team-tasks/SPROUT_TEST_REPORT.md'],/未执行 \/ 受阻/);
    assert.equal((await request(`/projects/${done.projectId}`)).body.head,done.commit);
  });
  it('generates a large fullstack project across restart and resume, then packages and commits all files', async () => {
    const source = await fresh('LARGE_PROJECT');
    const target = largeProjectPlan.files[110].path;
    pausedTargets.set(source.input.description, target);
    const created = (await request(`/tasks/${source.id}/generate`, 'POST', { scope: 'fullstack' })).body;
    const active = await wait(created.id, task => task.currentFile === target && task.files.length === 110, 30000);
    assert.ok(active.totalFiles > 64);
    assert.equal((await request(`/generations/${created.id}/cancel`, 'POST')).body.status, 'cancelled');
    await app.close(); await boot();
    pausedTargets.delete(source.input.description);
    const offset = calls.length;
    const resumed = await request(`/generations/${created.id}/resume`, 'POST');
    assert.equal(resumed.status, 202); assert.equal(resumed.body.id, created.id);
    const done = await wait(created.id, undefined, 30000);
    assert.equal(done.status, 'completed', JSON.stringify(done.error));
    assert.equal(done.files.length, largeProjectPlan.files.length + 4);
    const resumedCalls = calls.slice(offset).map(call => JSON.parse(call.input));
    assert.equal(resumedCalls[0].target.path, target);
    assert.ok(resumedCalls.every(input => input.target && !active.files.some(file => file.path === input.target.path)));
    // The previous Git add argument list would exceed the Windows 32K limit.
    assert.ok(Object.keys(largeProjectFiles).join(' ').length > 32767);
    const project = (await request(`/projects/${done.projectId}`)).body;
    assert.equal(project.versions.length, 1); assert.equal(project.head, done.commit);
    const response = await fetch(`${base}/generations/${done.id}/download`);
    assert.equal(response.status, 200);
    const archive = unzip(Buffer.from(await response.arrayBuffer()));
    assert.equal(Object.keys(archive).length, done.files.length);
    assert.equal(archive[`${done.projectName}/${target}`], largeProjectFiles[target]);
    assert.equal(archive[`${done.projectName}/${largeProjectPlan.files.at(-1).path}`], largeProjectFiles[largeProjectPlan.files.at(-1).path]);
  });
  it('retains the confirmed context on retry and invalidates it when the user changes the decision', async () => {
    const source = await fresh('RETRY_ONCE');
    const created = (await request(`/tasks/${source.id}/generate`, 'POST')).body;
    const failed = await wait(created.id);
    assert.equal(failed.error.code, 'RATE_LIMITED');
    const retried = (await request(`/generations/${failed.id}/retry`, 'POST')).body;
    const done = await wait(retried.id);
    assert.equal(done.status, 'completed');
    assert.equal(done.selection, source.decision.selection);
    assert.equal((await request(`/generations/${done.id}/retry`, 'POST')).status, 409);
    await request(`/tasks/${source.id}/decision`, 'POST', { selection: '改用方案 B，React。' });
    assert.equal((await request(`/tasks/${source.id}/generation`)).body, null);
    assert.equal((await request(`/generations/${failed.id}/retry`, 'POST')).status, 409);
    assert.equal((await fetch(`${base}/generations/${done.id}/download`)).status, 200);
  });
  it('persists parallel completions, restarts and resumes gaps without regenerating saved files', async () => {
    const source = await fresh('PARALLEL_RECOVERY');
    pausedTargets.set(source.input.description, 'src/app.js');
    const created = (await request('/tasks/' + source.id + '/generate', 'POST')).body;
    await wait(created.id, task => task.currentFiles?.includes('src/app.js') && task.files.some(file => file.path === 'src/style.css'));
    const stopped = (await request('/generations/' + created.id + '/cancel', 'POST')).body;
    assert.equal(stopped.status, 'cancelled');
    assert.ok(stopped.files.some(file => file.path === 'src/style.css'));
    assert.ok(!stopped.files.some(file => file.path === 'src/app.js'));
    const checkpoint = JSON.parse(await readFile(join(directory, 'generations', created.id + '.json'), 'utf8'));
    assert.equal(Object.keys(checkpoint.checkpoint.hashes).length, stopped.files.length);
    await app.close(); await boot();
    pausedTargets.delete(source.input.description);
    const offset = calls.length;
    assert.equal((await request('/generations/' + created.id + '/resume', 'POST')).status, 202);
    const done = await wait(created.id);
    assert.equal(done.status, 'completed', JSON.stringify(done.error));
    const resumed = calls.slice(offset).map(call => JSON.parse(call.input));
    assert.ok(resumed.every(input => input.target && !stopped.files.some(file => file.path === input.target.path)));
    assert.ok(done.metrics.requests.some(metric => metric.outcome === 'cancelled'));
    assert.ok(done.metrics.stageDurationMs.coding > 0);
    assert.ok(done.metrics.requests.every(metric => metric.inputCharacters > 0));
    assert.equal((await request('/projects/' + done.projectId)).body.versions.length, 1);
  });
  it('resumes the same failed task from its saved plan, without rewriting completed fullstack files', async () => {
    const source = await fresh('CHECKPOINT_FAILURE');
    failingFiles.add(source.input.description);
    const created = (await request(`/tasks/${source.id}/generate`, 'POST', { scope: 'fullstack' })).body;
    const failed = await wait(created.id);
    assert.equal(failed.status, 'failed'); assert.equal(failed.canResume, true);
    assert.ok(failed.files.length > 0); assert.equal(failed.currentFile, resumeTarget('fullstack'));
    const saved = JSON.parse(await readFile(join(directory, 'generations', `${failed.id}.json`), 'utf8'));
    assert.equal(saved.checkpoint.phase, 'coding'); assert.ok(saved.checkpoint.plan.files.length);
    assert.equal(Object.keys(saved.checkpoint.hashes).length, failed.files.length);
    assert.ok(!JSON.stringify(saved).includes(secret));
    const offset = calls.length;
    failingFiles.delete(source.input.description);
    const resumed = await request(`/generations/${failed.id}/resume`, 'POST');
    assert.equal(resumed.status, 202); assert.equal(resumed.body.id, failed.id);
    const done = await wait(failed.id);
    assert.equal(done.status, 'completed', JSON.stringify(done.error));
    assert.equal(done.projectId, failed.projectId); assert.equal(done.scope, 'fullstack');
    assert.equal(done.canResume, false); assert.ok(done.resumedAt);
    const resumedCalls = calls.slice(offset).map(call => JSON.parse(call.input));
    assert.ok(resumedCalls.every(input => input.target));
    assert.equal(resumedCalls[0].target.path, failed.currentFile);
    assert.ok(resumedCalls.every(input => !failed.files.some(file => file.path === input.target.path)));
    assert.equal((await request(`/projects/${done.projectId}`)).body.versions.length, 1);
    assert.equal((await request(`/generations/${done.id}/resume`, 'POST')).status, 409);
    assert.equal((await fetch(`${base}/generations/${done.id}/download`)).status, 200);
  });
  it('restores a checkpoint after restart, rejects changed files and serializes duplicate resume requests', async () => {
    const source = await fresh('CHECKPOINT_RESTART');
    pausedFiles.add(source.input.description);
    const created = (await request(`/tasks/${source.id}/generate`, 'POST')).body;
    await wait(created.id, task => task.currentFile === resumeTarget('frontend') && task.files.length > 0);
    const stopped = (await request(`/generations/${created.id}/cancel`, 'POST')).body;
    const file = join(directory, 'projects', created.id, stopped.projectName, stopped.files[0].path);
    const original = await readFile(file, 'utf8');
    // Same byte count must still fail the checkpoint hash check.
    await writeFile(file, original.replace('cases', 'Cases'));
    assert.equal((await request(`/generations/${created.id}/resume`, 'POST')).status, 409);
    await writeFile(file, original);
    await app.close();
    const filename = join(directory, 'generations', `${created.id}.json`);
    const saved = JSON.parse(await readFile(filename, 'utf8')); saved.task.status = 'running';
    await writeFile(filename, JSON.stringify(saved)); await boot();
    assert.equal((await request(`/generations/${created.id}`)).body.error.code, 'SERVER_RESTARTED');
    const offset = calls.length;
    const responses = await Promise.all([request(`/generations/${created.id}/resume`, 'POST'), request(`/generations/${created.id}/resume`, 'POST')]);
    assert.ok(responses.some(response => response.status === 202));
    assert.ok(responses.every(response => [202, 409].includes(response.status)));
    await wait(created.id, task => task.currentFile === resumeTarget('frontend'));
    await delay(50);
    assert.equal(calls.slice(offset).length, 1, 'only one execution may restart');
    assert.equal((await request(`/generations/${created.id}/cancel`, 'POST')).body.status, 'cancelled');
    pausedFiles.delete(source.input.description);
    await request(`/generations/${created.id}/resume`, 'POST');
    assert.equal((await wait(created.id)).status, 'completed');
  });
  it('recovers legacy partial tasks without checkpoints while preserving saved files and the project name', async () => {
    const source = await fresh('LEGACY_CHECKPOINT');
    pausedFiles.add(source.input.description);
    const created = (await request(`/tasks/${source.id}/generate`, 'POST')).body;
    await wait(created.id, task => task.currentFile === resumeTarget('frontend') && task.files.length > 0);
    const stopped = (await request(`/generations/${created.id}/cancel`, 'POST')).body;
    await app.close();
    const filename = join(directory, 'generations', `${created.id}.json`);
    const saved = JSON.parse(await readFile(filename, 'utf8')); delete saved.checkpoint;
    delete saved.task.projectId;
    await writeFile(filename, JSON.stringify(saved));
    await boot(); pausedFiles.delete(source.input.description);
    const offset = calls.length;
    assert.equal((await request(`/generations/${created.id}/resume`, 'POST')).status, 202);
    const done = await wait(created.id); assert.equal(done.status, 'completed', JSON.stringify(done.error));
    assert.equal(done.projectName, stopped.projectName); assert.ok(done.projectId);
    const requests = calls.slice(offset).map(call => JSON.parse(call.input));
    assert.equal(requests.filter(input => !input.target).length, 1, 'legacy records need one replacement plan');
    assert.equal(requests.find(input => input.target).target.path, stopped.currentFile);
    assert.ok(requests.filter(input => input.target).every(input => !stopped.files.some(file => file.path === input.target.path)));
    for (const file of stopped.files) assert.equal(await readFile(join(directory, 'projects', done.id, done.projectName, file.path), 'utf8'), projectFiles[file.path]);
  });
  it('resumes iteration coding and packaging without changing Git baseline or repeating tests', async () => {
    const source = await fresh('ITERATION_CHECKPOINT');
    const created = (await request(`/tasks/${source.id}/generate`, 'POST')).body;
    const initial = await wait(created.id); assert.equal(initial.status, 'completed');
    pausedFiles.add(source.input.description);
    const iterated = (await request(`/projects/${initial.projectId}/iterate`, 'POST', { request: '增加任务输入校验', baseCommit: initial.commit })).body;
    await wait(iterated.id, task => task.currentFile === resumeTarget('frontend') && task.files.length > 0);
    await request(`/generations/${iterated.id}/cancel`, 'POST');
    pausedFiles.delete(source.input.description);
    const repository = app.get(require('../dist/ai/project-repository.service').ProjectRepositoryService);
    const publish = repository.publish.bind(repository);
    repository.publish = async () => { throw new Error('simulated publication failure'); };
    await request(`/generations/${iterated.id}/resume`, 'POST');
    const failed = await wait(iterated.id); assert.equal(failed.status, 'failed');
    assert.equal(failed.stage, 'committing'); assert.ok(failed.tests);
    repository.publish = publish;
    const testing = app.get(ProjectTestingService); const runTests = testing.run;
    testing.run = async () => { assert.fail('packaging recovery must reuse completed test results'); };
    const offset = calls.length;
    await request(`/generations/${iterated.id}/resume`, 'POST');
    const done = await wait(iterated.id);
    testing.run = runTests;
    assert.equal(done.status, 'completed', JSON.stringify(done.error));
    assert.equal(done.baseCommit, initial.commit); assert.equal(done.changeRequest, '增加任务输入校验');
    assert.equal(calls.length, offset, 'packaging recovery must not invoke the model');
    const project = (await request(`/projects/${initial.projectId}`)).body;
    assert.equal(project.versions.length, 2); assert.equal(project.head, done.commit);
    assert.match(project.requirements, /增加任务输入校验/);
  });
  it('continues without a subscriber and cancels upstream requests while enforcing concurrency', async () => {
    await app.close();
    const sources = await Promise.all([seed('SLOW1'), seed('SLOW2'), seed('SLOW3')]); await boot();
    const [first, second] = await Promise.all(sources.slice(0, 2).map(source => request(`/tasks/${source.id}/generate`, 'POST')));
    assert.equal((await request(`/tasks/${sources[2].id}/generate`, 'POST')).status, 503);
    const controller = new AbortController();
    const stream = await fetch(`${base}/generations/${first.body.id}/events`, { signal: controller.signal });
    const reader = stream.body.getReader(); await reader.read(); controller.abort();
    assert.equal((await request(`/generations/${first.body.id}`)).body.status, 'running');
    assert.equal((await request(`/generations/${first.body.id}/retry`, 'POST')).status, 409);
    for (const item of [first, second]) assert.equal((await request(`/generations/${item.body.id}/cancel`, 'POST')).body.status, 'cancelled');
  });
  it('restores downloads and latest retry after restart and marks interrupted generation as failed', async () => {
    const source = await fresh();
    const created = (await request(`/tasks/${source.id}/generate`, 'POST')).body;
    const done = await wait(created.id);
    assert.equal(done.status, 'completed', JSON.stringify(done.error));
    await app.close();
    const saved = JSON.parse(await readFile(join(directory, 'generations', `${done.id}.json`), 'utf8'));
    // Legacy records had no scope. Preserve their completed artifacts on migration.
    delete saved.task.scope;
    // Recover a Git publication if the process exited before its final task write.
    saved.task.status='running';delete saved.task.commit;delete saved.task.artifact;
    await writeFile(join(directory, 'generations', `${done.id}.json`), JSON.stringify(saved));
    const interrupted = structuredClone(saved);
    interrupted.task.id = randomUUID(); interrupted.task.status = 'running';
    interrupted.task.createdAt = new Date(Date.now() + 1000).toISOString();
    delete interrupted.task.artifact;
    await writeFile(join(directory, 'generations', `${interrupted.task.id}.json`), JSON.stringify(interrupted));
    await boot();
    assert.equal((await request(`/generations/${done.id}`)).body.status, 'completed');
    assert.equal((await request(`/generations/${done.id}`)).body.scope, 'frontend');
    assert.equal((await request(`/generations/${done.id}`)).body.commit, done.commit);
    assert.equal((await fetch(`${base}/generations/${done.id}/download`)).status, 200);
    const latest = (await request(`/tasks/${source.id}/generation`)).body;
    assert.equal(latest.id, interrupted.task.id);
    assert.equal(latest.error.code, 'SERVER_RESTARTED');
  });
});
