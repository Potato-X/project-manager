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

const projectFiles = {
  'package.json': JSON.stringify({ name: 'team-tasks', type: 'module', scripts: { dev: 'vite', build: 'vite build' }, dependencies: { vue: '^3.5.0' }, devDependencies: { vite: '^8.0.0' } }),
  'index.html': '<!doctype html><html lang="zh-CN"><meta charset="UTF-8"><title>任务管理</title><div id="app"></div><script type="module" src="/src/main.js"></script></html>',
  'src/main.js': "import { createApp } from 'vue';\nimport App from './app.js';\nimport './style.css';\ncreateApp(App).mount('#app');\n",
  'src/app.js': "import { h, ref } from 'vue';\nexport default { setup() { const title = ref(''); const tasks = ref(JSON.parse(localStorage.getItem('tasks') || '[]')); function add(){ if(!title.value.trim())return; tasks.value.push(title.value.trim());localStorage.setItem('tasks',JSON.stringify(tasks.value));title.value='';} return () => h('main',[h('h1','团队任务管理'),h('input',{value:title.value,onInput:e=>title.value=e.target.value,placeholder:'新增任务'}),h('button',{onClick:add},'添加任务'),h('ul',tasks.value.map(t=>h('li',t)))]); } };\n",
  'src/style.css': 'body { background:#f4f8f2; color:#34543c; font:16px system-ui; } main { max-width:640px; margin:60px auto; padding:32px; background:white; border-radius:20px; } button,input { padding:12px; }',
  'README.md': '# 团队任务管理\n\nnpm install\nnpm run dev\nnpm run build\n\n任务存于浏览器本地。未在服务器执行依赖安装或构建。\n',
};
const plan = { name: 'team-tasks', architecture: 'Vue 3 + Vite，共享组件和本地存储。', files: Object.keys(projectFiles).map(path => ({ path, purpose: `完整实现 ${path}` })) };

const backendFiles = {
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
const fullstackFiles = {
  'package.json': JSON.stringify({ name: 'team-tasks-fullstack', private: true, workspaces: ['frontend', 'backend'], scripts: { dev: 'concurrently "npm run dev -w frontend" "npm run dev -w backend"', build: 'npm run build --workspaces' }, devDependencies: { concurrently: '^9.0.0' } }),
  ...Object.fromEntries(Object.entries(projectFiles).filter(([path]) => path !== 'README.md').map(([path, content]) => [`frontend/${path}`, content])),
  ...Object.fromEntries(Object.entries(backendFiles).filter(([path]) => !['README.md', 'API.md'].includes(path)).map(([path, content]) => [`backend/${path}`, content])),
  'README.md': '# 全栈示例\n\nnpm install\nnpm run dev\nnpm run build\n\nfrontend 为前端，backend 为后端，API.md 定义接口。未在服务器运行构建。\n',
  'API.md': backendFiles['API.md'],
};
const scopeFiles = { frontend: projectFiles, backend: backendFiles, fullstack: fullstackFiles };
const scopePlan = scope => ({ ...plan, files: Object.keys(scopeFiles[scope]).map(path => ({ path, purpose: `完整实现 ${path}` })) });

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
  it('requires backend and fullstack structure, validates every workspace, and permits scoped file limits', () => {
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
    const expanded = { ...scopePlan('fullstack'), files: [...scopePlan('fullstack').files, ...Array.from({ length: 28 }, (_, i) => ({ path: `backend/src/extra-${i}.ts`, purpose: '业务模块' }))] };
    assert.ok(expanded.files.length > 32);
    parsePlan(JSON.stringify(expanded), 'fullstack');
    assert.throws(() => parsePlan(JSON.stringify(expanded), 'frontend'), /最多 24/);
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
});

describe('Confirmed solution to project files, streaming progress and ZIP download', () => {
  let app, provider, directory, base, providerUrl;
  const calls = [];
  const secret = 'sk-generation-test-secret';
  const fixtures = new Map();
  let failOnce = true;
  const attempts = new Map();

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
  async function boot() { app = await createApp({ logger: false }); await app.listen(0, '127.0.0.1'); base = `${await app.getUrl()}/api/ai`; }
  async function request(path, method = 'GET', body) {
    const response = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(5000) });
    return { status: response.status, body: await response.json().catch(() => null) };
  }
  async function wait(id, predicate = t => ['completed', 'failed', 'cancelled'].includes(t.status)) {
    const end = Date.now() + 7000;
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
      if (input.project.description.includes('RETRY_ONCE') && failOnce && input.target) { failOnce = false; res.writeHead(429); res.end(secret); return; }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (input.project.description.includes('SLOW')) { res.write(': waiting\n\n'); return; }
      const scope = input.generationScope || 'frontend';
      let output = input.target ? JSON.stringify({ path: input.target.path, content: scopeFiles[scope][input.target.path] }) : JSON.stringify(scopePlan(scope));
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
    assert.equal(done.totalFiles, plan.files.length + 1);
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
    assert.equal(archive.length, done.artifact.bytes);
    assert.equal((await request(`/tasks/${source.id}/generate`, 'POST')).body.id, id);
    const latest = await request(`/tasks/${source.id}/generation`);
    assert.equal(latest.body.id, id);
    const snapshot = await (await fetch(`${base}/generations/${id}/events`)).text();
    assert.match(snapshot, /"status":"completed"/);
    for (const name of await readdir(join(directory, 'generations'))) assert.ok(!(await readFile(join(directory, 'generations', name), 'utf8')).includes(secret));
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
      for (const [path, content] of Object.entries(scopeFiles[scope])) assert.equal(files[`team-tasks/${path}`], content);
      assert.match(files['team-tasks/SPROUT_REQUIREMENTS.md'], new RegExp(profileLabels[scope]));
      if (scope !== 'frontend') assert.match(download.headers.get('content-disposition'), new RegExp(`-${scope}\\.zip`));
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
    await writeFile(join(directory, 'generations', `${done.id}.json`), JSON.stringify(saved));
    const interrupted = structuredClone(saved);
    interrupted.task.id = randomUUID(); interrupted.task.status = 'running';
    interrupted.task.createdAt = new Date(Date.now() + 1000).toISOString();
    delete interrupted.task.artifact;
    await writeFile(join(directory, 'generations', `${interrupted.task.id}.json`), JSON.stringify(interrupted));
    await boot();
    assert.equal((await request(`/generations/${done.id}`)).body.status, 'completed');
    assert.equal((await request(`/generations/${done.id}`)).body.scope, 'frontend');
    assert.equal((await fetch(`${base}/generations/${done.id}/download`)).status, 200);
    const latest = (await request(`/tasks/${source.id}/generation`)).body;
    assert.equal(latest.id, interrupted.task.id);
    assert.equal(latest.error.code, 'SERVER_RESTARTED');
  });
});
