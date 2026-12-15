const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { Logger } = require('@nestjs/common');
const { Subject } = require('rxjs');
const { ProjectGraph } = require('../dist/ai/project.graph');
const { parsePlan, parseFile } = require('../dist/ai/project-files');
const { writingContext } = require('../dist/ai/project-context');
const { nextFileBatch, restoredFiles } = require('../dist/ai/project-scheduling');
const { templateFile } = require('../dist/ai/project-templates');
const { generateProjectData, FILE_SCHEMA } = require('../dist/ai/project-output');
const { GenerationService } = require('../dist/ai/generation.service');
const storage = require('../dist/ai/storage');

Logger.overrideLogger(false);
const config = { model: 'local-test', apiKey: 'private-test-key', maxOutputTokens: 8192, timeoutMs: 1000 };
const source = { input: { name: 'example', type: 'web', description: 'test' }, output: { requirements: 'requirements', solutions: 'Vite + React' }, feedback: [], decision: { selection: 'React' } };
const contents = {
  'package.json': JSON.stringify({ type: 'module', scripts: { dev: 'vite', build: 'vite build' }, dependencies: { react: '^19.0.0' }, devDependencies: { vite: '^8.0.0', typescript: '^5.9.3' } }),
  'tsconfig.json': 'model should not generate this',
  'src/types.ts': 'export interface Item { title: string }\n',
  ...Object.fromEntries(['a', 'b', 'c', 'd'].map(name => ['src/' + name + '.ts', "import type { Item } from './types';\nexport const " + name + ": Item = { title: '" + name + "' };\n"])),
  'src/main.ts': "import { a } from './a';\nimport { b } from './b';\nimport { c } from './c';\nimport { d } from './d';\nconsole.log(a,b,c,d);\n",
  'index.html': '<div id="app"></div><script type="module" src="/src/main.ts"></script>',
  'README.md': '# Example\nnpm install\nnpm run dev\n',
};
function dependencyPlan() {
  return {
    name: 'example', architecture: 'React + Vite, shared Item type; independent modules a/b/c/d.',
    files: Object.keys(contents).map(path => ({
      path, purpose: path, template: path === 'tsconfig.json' ? 'auto' : 'none',
      dependsOn: path === 'package.json' ? [] :
        path === 'src/main.ts' ? ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'] :
        path === 'index.html' ? ['src/main.ts'] :
        path === 'README.md' ? Object.keys(contents).filter(p => p !== path) :
        /^src\/[abcd]\.ts$/.test(path) ? ['src/types.ts', 'tsconfig.json'] : ['package.json'],
    })),
  };
}
const callbacks = overrides => ({ plan: async () => {}, writing: async () => {}, file: async () => {}, ...overrides });

describe('Generation performance and dependency correctness', () => {
  it('keeps late direct imports ahead of unrelated sources and reduces repeated input', () => {
    const unrelated = Array.from({ length: 60 }, (_, i) => ({ path: 'src/unrelated-' + i + '.ts', content: 'export const unrelated' + i + ' = 1;\n' + ' '.repeat(5000) }));
    const dependency = { path: 'src/deep/api.ts', content: 'export interface Response { id: string }\n' };
    const styles = { path: 'src/deep/theme.css', content: 'body { color: green; }' };
    const target = { path: 'src/target.ts', content: "import type { Response } from './deep/api';\nimport './deep/theme.css';\n" };
    const all = [...unrelated, dependency, styles, target];
    const context = writingContext(all, [], all.map(f => f.path), target.path);
    assert.equal(context[0].path, dependency.path);
    assert.equal(context[0].content, dependency.content);
    assert.equal(context.find(f => f.path === styles.path).content, styles.content);
    assert.ok(context.find(f => f.path === unrelated[0].path).summary.includes('export const'));
    assert.ok(!context.some(f => f.path === target.path));
    assert.ok(context.reduce((n, f) => n + f.content.length + (f.summary?.length || 0), 0) <= 56000);
    const files = Array.from({ length: 80 }, (_, i) => ({ path: 'src/file-' + i + '.ts', content: 'x'.repeat(5000) }));
    const paths = files.map(f => f.path);
    let before = 0, after = 0;
    for (let i = 0; i < files.length; i++) {
      before += Math.min(180000, i * 5000);
      after += writingContext([], files.slice(0, i), paths, paths[i]).reduce((n, f) => n + f.content.length + (f.summary?.length || 0), 0);
    }
    assert.ok(after < before / 2, JSON.stringify({ before, after }));
  });

  it('rejects missing or cyclic dependencies and retains serial historical plans', () => {
    const plan = dependencyPlan();
    const parsed = parsePlan(JSON.stringify(plan));
    assert.deepEqual(nextFileBatch(parsed, []).map(f => f.path), ['package.json']);
    const historical = { ...plan, files: plan.files.map(({ path, purpose }) => ({ path, purpose })) };
    assert.equal(nextFileBatch(historical, []).length, 1);
    const missing = structuredClone(plan); missing.files[0].dependsOn = ['missing.ts'];
    assert.throws(() => parsePlan(JSON.stringify(missing)), /不存在/);
    const cyclic = structuredClone(plan); cyclic.files[0].dependsOn = ['README.md'];
    assert.throws(() => parsePlan(JSON.stringify(cyclic)), /循环/);
    const saved = [contents['package.json'], contents['src/types.ts']].map((content, i) => ({ path: i ? 'src/types.ts' : 'package.json', content }));
    assert.deepEqual(restoredFiles(parsed, saved).map(f => f.path), ['package.json', 'src/types.ts']);
    assert.throws(() => restoredFiles(historical, saved), /中间步骤/);
    assert.throws(() => restoredFiles(parsed, [saved[1]]), /依赖/);
  });

  it('runs independent files concurrently, respects dependencies and bypasses the model for templates', async () => {
    const plan = dependencyPlan();
    const saved = new Map(), requested = [], templated = [], metrics = [];
    let active = 0, peak = 0;
    const graph = new ProjectGraph({ generate: async (_config, prompt, onDelta, signal) => {
      const input = JSON.parse(prompt.input);
      if (!input.target) return JSON.stringify(plan);
      const target = input.target;
      for (const dep of target.dependsOn) assert.ok(saved.has(dep), 'dependency must be saved before ' + target.path);
      assert.ok(!signal.aborted);
      requested.push(target.path); active++; peak = Math.max(peak, active);
      await delay(15);
      active--;
      const text = JSON.stringify({ path: target.path, content: contents[target.path] }); onDelta(text);
      return text;
    } });
    const result = await graph.run(source, config, new AbortController().signal, callbacks({
      file: async file => saved.set(file.path, file), template: path => templated.push(path), measure: metric => metrics.push(metric),
    }));
    assert.equal(peak, 3);
    assert.deepEqual(result.files.map(f => f.path), plan.files.map(f => f.path));
    assert.deepEqual(templated, ['tsconfig.json']);
    assert.ok(!requested.includes('tsconfig.json'));
    const tsconfig = JSON.parse(saved.get('tsconfig.json').content);
    assert.equal(tsconfig.compilerOptions.moduleResolution, 'Bundler');
    assert.equal(tsconfig.compilerOptions.jsx, 'react-jsx');
    assert.equal(metrics.length, plan.files.length);
    assert.ok(metrics.every(m => m.outcome === 'success' && m.inputCharacters > 0 && m.durationMs >= 0));
    assert.ok(metrics.some(m => m.firstTokenMs !== undefined));
    assert.ok(!JSON.stringify(metrics).includes(config.apiKey));
  });

  it('drains aborted siblings, preserves completed files and resumes a non-prefix checkpoint', async () => {
    const plan = dependencyPlan(), saved = new Map();
    let active = 0, interrupted = false;
    const graph = new ProjectGraph({ generate: async (_config, prompt, _onDelta, signal) => {
      const input = JSON.parse(prompt.input);
      if (!input.target) return JSON.stringify(plan);
      const path = input.target.path;
      if (/^src\/[abc]\.ts$/.test(path)) {
        active++;
        try {
          if (path === 'src/a.ts') {
            while (!saved.has('src/b.ts')) await delay(2);
            throw new Error('simulated model failure');
          }
          if (path === 'src/c.ts') {
            await new Promise((resolve, reject) => {
              if (signal.aborted) return reject(signal.reason);
              signal.addEventListener('abort', () => { interrupted = true; reject(signal.reason); }, { once: true });
            });
          }
        } finally { active--; }
      }
      return JSON.stringify({ path, content: contents[path] });
    } });
    await assert.rejects(graph.run(source, config, new AbortController().signal, callbacks({ file: async file => saved.set(file.path, file) })), /simulated model failure/);
    assert.equal(active, 0); assert.equal(interrupted, true);
    assert.ok(saved.has('src/b.ts')); assert.ok(!saved.has('src/a.ts'));
    const restored = [...saved.values()];
    const requested = [];
    const resume = new ProjectGraph({ generate: async (_config, prompt) => {
      const { target } = JSON.parse(prompt.input); assert.ok(target, 'checkpoint must skip planning');
      requested.push(target.path); return JSON.stringify({ path: target.path, content: contents[target.path] });
    } });
    const result = await resume.run(source, config, new AbortController().signal, callbacks(), 'frontend', undefined,
      { files: restored, checkpoint: { plan, phase: 'coding', kept: [], hashes: {} } });
    assert.equal(result.files.length, plan.files.length);
    assert.ok(requested.every(path => !saved.has(path)));
  });

  it('renders standard Nest config but falls back for custom or unknown scaffolding', () => {
    const pkg = { path: 'backend/package.json', content: JSON.stringify({ dependencies: { '@nestjs/core': '^11' }, devDependencies: { typescript: '^5.9' } }) };
    const target = { path: 'backend/tsconfig.json', purpose: 'standard Nest config', template: 'auto' };
    const plan = { ...dependencyPlan(), files: [target] };
    const rendered = JSON.parse(templateFile(target, plan, [pkg]).content);
    assert.equal(rendered.compilerOptions.experimentalDecorators, true);
    assert.equal(rendered.compilerOptions.emitDecoratorMetadata, true);
    assert.equal(templateFile({ ...target, template: 'none' }, plan, [pkg]), undefined);
    assert.equal(templateFile(target, plan, []), undefined);
    assert.equal(templateFile(target, plan, [{ ...pkg, content: '{"type":"module"}' }]), undefined);
  });

  it('measures each format retry using its actual input and retains first-token timing', async () => {
    const metrics = [], prompts = [];
    const client = { generate: async (_config, prompt, onDelta) => {
      prompts.push(prompt);
      const text = prompts.length === 1 ? '{' : '{"path":"a.ts","content":"ok"}'; onDelta(text); return text;
    } };
    const prompt = { instructions: 'return JSON', input: '{"target":"a.ts"}', jsonSchema: FILE_SCHEMA };
    const result = await generateProjectData(client, config, prompt, text => parseFile(text, 'a.ts'), new AbortController().signal, 'file a.ts', async () => {}, m => metrics.push(m));
    assert.equal(result.content, 'ok');
    assert.deepEqual(metrics.map(m => m.outcome), ['failed', 'success']);
    assert.deepEqual(metrics.map(m => m.attempt), [1, 2]);
    assert.equal(metrics[0].code, 'INVALID_PROJECT_JSON');
    assert.ok(metrics.every((m, i) => m.inputCharacters === prompts[i].input.length + prompts[i].instructions.length));
    assert.ok(metrics.every(m => m.firstTokenMs >= 0));
  });
});

describe('Generation checkpoint write isolation', () => {
  const entry = id => ({ task: { id, status: 'running', stage: 'coding', files: [] }, source: { input: { name: 'frozen' } }, events: new Subject(), abort: new AbortController() });
  it('lets a second task persist while the first task is waiting for storage', async () => {
    const original = storage.writeJsonAtomic;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const service = new GenerationService({ dataDirectory: '/test' }, {}, {}, {}, {});
    const first = entry('first'), second = entry('second');
    storage.writeJsonAtomic = async filename => { if (filename.endsWith('first.json')) await gate; };
    try {
      const waiting = service.persist(first);
      await Promise.race([service.persist(second), delay(1000).then(() => { throw new Error('tasks share a write queue'); })]);
      release(); await waiting;
    } finally { release(); storage.writeJsonAtomic = original; }
  });

  it('coalesces cosmetic updates while durably flushing each completed checkpoint', async () => {
    const original = storage.writeJsonAtomic, snapshots = [], events = [];
    storage.writeJsonAtomic = async (_filename, value) => snapshots.push(value);
    const service = new GenerationService({ dataDirectory: '/test' }, {}, {}, {}, {}), item = entry('one');
    service.entries.set('one', item); item.events.subscribe(event => events.push(event));
    try {
      await service.persist(item);
      service.recordStage(item);
      for (let i = 0; i < 10; i++) { item.task.progressMessage = 'progress ' + i; await service.progress(item, false); }
      assert.equal(snapshots.length, 1); assert.equal(events.length, 10);
      item.task.files.push({ path: 'src/a.ts', bytes: 12 });
      await service.progress(item);
      assert.equal(snapshots.length, 2);
      assert.equal(snapshots[0].task.files.length, 0);
      assert.equal(snapshots[1].task.files.length, 1);
      assert.equal(snapshots[1].task.progressMessage, 'progress 9');
      item.task.stage = 'testing';
      await service.progress(item, false);
      assert.equal(snapshots.length, 3, 'stage transitions flush even inside the coalescing window');
      assert.equal(snapshots[2].task.stage, 'testing');
    } finally { storage.writeJsonAtomic = original; }
  });
});
