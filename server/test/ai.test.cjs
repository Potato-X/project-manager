const assert = require('node:assert/strict');
const { describe, it, before, after } = require('node:test');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { mkdtemp, readFile, readdir, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { randomUUID } = require('node:crypto');
const { createApp } = require('../dist/app.factory');

describe('LangGraph AI configuration, streaming and task lifecycle', () => {
  let directory, provider, providerUrl, app, baseUrl;
  const secret = 'sk-local-test-key-do-not-return';
  const calls = [];
  let retryFailureUsed = false;
  const requirements = '## 需求拆解\nR1：创建任务 🌱\n验收：任务可显示在列表中。';
  const solutions = '## 技术方案\n方案 A：Vue 3 + Vite。\n请确认方案后再生成代码。';

  async function request(path, method = 'GET', body) {
    const response = await fetch(`${baseUrl}/api/ai${path}`, {
      method, headers: { 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, body: await response.json() };
  }

  async function boot() {
    app = await createApp({ logger: false });
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  }

  async function waitForTask(id, predicate = task => ['completed', 'failed', 'cancelled'].includes(task.status)) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const { body } = await request(`/tasks/${id}`);
      if (predicate(body)) return body;
      await delay(10);
    }
    assert.fail('Task did not reach the expected state');
  }

  async function createTask(marker = '') {
    const result = await request('/requirements', 'POST', {
      name: '任务管理', type: 'web',
      description: `为小型团队创建清爽的任务管理网站，支持新增任务、查看列表和筛选状态。${marker}`,
    });
    assert.equal(result.status, 202);
    return result.body;
  }

  before(async () => {
    directory = await mkdtemp(join(tmpdir(), 'sprout-ai-test-'));
    process.env.AI_DATA_DIR = directory;
    process.env.NODE_ENV = 'test';
    process.env.AI_MODEL = 'gpt-6.1-sol';
    process.env.OPENAI_API_KEY = '';
    process.env.LANGSMITH_TRACING = 'false';
    process.env.LANGCHAIN_TRACING_V2 = 'false';

    provider = createServer(async (req, res) => {
      try {
        let text = '';
        for await (const chunk of req) text += chunk;
        const body = JSON.parse(text);
        calls.push({ url: req.url, authorization: req.headers.authorization, body });
        if (body.input.includes('RETRY_REFINE_ONCE') && !retryFailureUsed) {
          retryFailureUsed = true;
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Temporary error ${secret}` }));
          return;
        }
        if (body.input.includes('FAIL_AUTH')) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Rejected ${secret}` }));
          return;
        }
        if (body.input.includes('REDIRECT')) {
          res.writeHead(307, { Location: '/v1/responses-redirected' });
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const event = delta => `data: ${JSON.stringify({ type: 'response.output_text.delta', delta })}\r\n\r\n`;
        if (body.input.includes('INVALID_JSON')) {
          res.end(`data: upstream returned invalid JSON ${secret}\n\n`);
          return;
        }
        if (body.input.includes('INVALID_EVENT')) {
          res.end('data: null\n\n');
          return;
        }
        if (body.input.includes('SLOW')) {
          res.write(event('正在分析…'));
          return; // Client cancellation must close the stream.
        }
        if (body.input.includes('TRUNCATE')) {
          res.end(event('未完成的结果'));
          return;
        }
        if (body.input.includes('INCOMPLETE')) {
          res.end(event('输出达到上限') + 'data: {"type":"response.incomplete"}\n\n');
          return;
        }
        const output = body.instructions.includes('前端架构师') ? solutions
          : body.instructions.includes('connection test') ? 'OK' : requirements;
        await delay(20);
        // Exercise event framing and UTF-8 split across arbitrary network chunks.
        const bytes = Buffer.from(event(output));
        const unicode = bytes.indexOf(Buffer.from('需'));
        const split = unicode > 0 ? unicode + 1 : 17;
        res.write(bytes.subarray(0, split));
        await delay(5);
        res.write(bytes.subarray(split));
        await delay(15);
        res.end('data: {"type":"response.completed"}\r\n\r\n');
      } catch { res.destroy(); }
    });
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    providerUrl = `http://127.0.0.1:${provider.address().port}/v1`;
    await boot();
  });

  after(async () => {
    if (app) await app.close();
    if (provider) {
      provider.closeAllConnections();
      await new Promise(resolve => provider.close(resolve));
    }
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it('reports the requested model without exposing credentials and rejects analysis before setup', async () => {
    const config = await request('/config');
    assert.equal(config.body.model, 'gpt-6.1-sol');
    assert.equal(config.body.hasApiKey, false);
    assert.equal(config.body.apiKey, undefined);
    const result = await request('/requirements', 'POST', {
      type: 'web', description: '请创建一个适合小型团队的任务管理网站，支持新增和查看任务。',
    });
    assert.equal(result.status, 503);
  });

  it('validates configuration and saves the API key only on the server', async () => {
    for (const baseUrl of ['http://example.com/v1', 'https://u:p@example.com/v1', 'https://example.com/v1?key=x']) {
      assert.equal((await request('/config', 'PUT', { model: 'gpt-6.1-sol', baseUrl })).status, 400);
    }
    assert.equal((await request('/config', 'PUT', { model: '  ', baseUrl: providerUrl })).status, 400);
    const result = await request('/config', 'PUT', { model: 'gpt-6.1-sol', baseUrl: `${providerUrl}/`, apiKey: secret });
    assert.equal(result.status, 200);
    assert.equal(result.body.baseUrl, providerUrl);
    assert.equal(result.body.hasApiKey, true);
    assert.ok(!JSON.stringify(result.body).includes(secret));
    assert.equal(JSON.parse(await readFile(join(directory, 'ai-settings.json'), 'utf8')).apiKey, secret);
    assert.equal((await request('/config/test', 'POST')).body.ok, true);
    assert.equal(calls.at(-1).url, '/v1/responses');
    assert.equal(calls.at(-1).authorization, `Bearer ${secret}`);
    assert.equal(calls.at(-1).body.store, false);
  });

  it('preserves an existing key on blank replacement and supports explicit clearing', async () => {
    assert.equal((await request('/config', 'PUT', { model: 'custom-model', baseUrl: providerUrl })).body.hasApiKey, true);
    assert.equal((await request('/config/test', 'POST')).body.model, 'custom-model');
    assert.equal((await request('/config', 'PUT', { model: 'gpt-6.1-sol', baseUrl: providerUrl, clearApiKey: true })).body.hasApiKey, false);
    assert.equal((await request('/config/test', 'POST')).status, 503);
    await request('/config', 'PUT', { model: 'gpt-6.1-sol', baseUrl: providerUrl, apiKey: secret });
  });

  it('returns actionable transport errors from POST config/test without exposing upstream details', async t => {
    const nativeFetch = global.fetch;
    let failure;
    t.mock.method(global, 'fetch', (url, options) => {
      if (String(url) === `${providerUrl}/responses`) return Promise.reject(failure);
      return nativeFetch(url, options);
    });
    const systemError = code => Object.assign(new Error(`Request failed with ${secret}`), { code });
    for (const [cause, code] of [
      [systemError('EACCES'), 'NETWORK_ACCESS_DENIED'],
      [systemError('ENOTFOUND'), 'DNS_LOOKUP_FAILED'],
      [new AggregateError([systemError('ECONNREFUSED')]), 'CONNECTION_REFUSED'],
      [systemError('CERT_HAS_EXPIRED'), 'TLS_CERTIFICATE_ERROR'],
      [systemError('UND_ERR_CONNECT_TIMEOUT'), 'TIMEOUT'],
      [systemError(`UNKNOWN_${secret}`), 'CONNECTION_FAILED'],
    ]) {
      failure = new TypeError('fetch failed', { cause });
      const result = await request('/config/test', 'POST');
      assert.equal(result.status, 502);
      assert.equal(result.body.code, code);
      assert.ok(!JSON.stringify(result.body).includes(secret));
    }
  });

  it('runs both real LangGraph nodes, emits SSE, and persists outputs without the key', async () => {
    const created = await createTask();
    const response = await fetch(`${baseUrl}/api/ai/tasks/${created.id}/events`, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const stream = await response.text();
    assert.match(stream, /"kind":"snapshot"/);
    assert.match(stream, /"kind":"delta"/);
    assert.match(stream, /"kind":"finished"/);
    assert.ok(!stream.includes(secret));
    const done = await waitForTask(created.id);
    assert.equal(done.status, 'completed');
    assert.deepEqual(done.output, { requirements, solutions });
    const architect = calls.findLast(call => call.body.instructions.includes('前端架构师'));
    assert.equal(JSON.parse(architect.body.input).requirements, requirements);
    const saved = await readFile(join(directory, 'tasks', `${created.id}.json`), 'utf8');
    assert.ok(!saved.includes(secret));
    assert.equal(JSON.parse(saved).status, 'completed');
  });

  it('continues after subscriber disconnect and restores a full snapshot on reconnect', async () => {
    const created = await createTask();
    const response = await fetch(`${baseUrl}/api/ai/tasks/${created.id}/events`, { signal: AbortSignal.timeout(5000) });
    await response.body.cancel();
    assert.equal((await waitForTask(created.id)).status, 'completed');
    const resumed = await fetch(`${baseUrl}/api/ai/tasks/${created.id}/events`, { signal: AbortSignal.timeout(5000) });
    const stream = await resumed.text();
    assert.match(stream, /"kind":"snapshot"/);
    assert.ok(stream.includes('方案 A'));
  });

  it('saves an explicit decision against the completed version and validates user input', async () => {
    const done = await waitForTask((await createTask()).id);
    const path = `/tasks/${done.id}/decision`;
    for (const body of [{ selection: '   ' }, { selection: 'x'.repeat(3001) }, { selection: 'A', extra: true }]) {
      assert.equal((await request(path, 'POST', body)).status, 400);
    }
    const chosen = await request(path, 'POST', { selection: '  选择方案 A，采用 Vue 3 + Vite。  ' });
    assert.equal(chosen.status, 200);
    assert.equal(chosen.body.decision.selection, '选择方案 A，采用 Vue 3 + Vite。');
    assert.ok(!Number.isNaN(Date.parse(chosen.body.decision.confirmedAt)));
    assert.deepEqual(chosen.body.output, done.output);
    const saved = JSON.parse(await readFile(join(directory, 'tasks', `${done.id}.json`), 'utf8'));
    assert.deepEqual(saved.decision, chosen.body.decision);
    assert.equal((await request(path, 'POST', { selection: '改选方案 B。' })).body.decision.selection, '改选方案 B。');
  });

  it('carries the original project, previous analysis and all feedback into each new unconfirmed version', async () => {
    const original = await waitForTask((await createTask()).id);
    const selection = '方案 A，采用 Vue 3 + Vite。';
    await request(`/tasks/${original.id}/decision`, 'POST', { selection });
    assert.equal((await request(`/tasks/${original.id}/feedback`, 'POST', { message: '   ' })).status, 400);
    assert.equal((await request(`/tasks/${original.id}/feedback`, 'POST', { message: 'x'.repeat(3001) })).status, 400);
    const offset = calls.length;
    const message = '团队熟悉 React，请改用 React，并增加任务搜索功能。';
    const created = await request(`/tasks/${original.id}/feedback`, 'POST', { message: ` ${message} ` });
    assert.equal(created.status, 202);
    const updated = await waitForTask(created.body.id);
    assert.equal(updated.status, 'completed');
    assert.equal(updated.revision, 2);
    assert.equal(updated.parentTaskId, original.id);
    assert.deepEqual(updated.input, original.input);
    assert.equal(updated.feedback[0].message, message);
    assert.equal(updated.decision, undefined);
    const analyzeInput = JSON.parse(calls[offset].body.input);
    assert.deepEqual(analyzeInput.project, original.input);
    assert.deepEqual(analyzeInput.refinement.previousAnalysis, original.output);
    assert.equal(analyzeInput.refinement.previousDecision, selection);
    assert.equal(analyzeInput.refinement.feedback[0].message, message);
    assert.equal(JSON.parse(calls[offset + 1].body.input).refinement.feedback[0].message, message);
    assert.equal((await request(`/tasks/${original.id}`)).body.decision.selection, selection);
    await request(`/tasks/${updated.id}/decision`, 'POST', { selection: '选择新版 React 方案。' });
    const next = await request(`/tasks/${updated.id}/feedback`, 'POST', { message: '首版先不做登录。' });
    const latest = await waitForTask(next.body.id);
    assert.equal(latest.revision, 3);
    assert.deepEqual(latest.feedback.map(item => item.message), [message, '首版先不做登录。']);
    assert.equal(latest.decision, undefined);
    const context = JSON.parse(calls.at(-1).body.input).refinement;
    assert.deepEqual(context.previousAnalysis, updated.output);
    assert.equal(context.previousDecision, '选择新版 React 方案。');
    assert.equal(context.feedback.length, 2);
    const saved = await readFile(join(directory, 'tasks', `${latest.id}.json`), 'utf8');
    assert.ok(!saved.includes(secret));
    assert.deepEqual(JSON.parse(saved).feedback, latest.feedback);
  });

  it('retries a failed revision with its feedback and the last complete analysis intact', async () => {
    const original = await waitForTask((await createTask()).id);
    const message = '保留全部需求并增加搜索。RETRY_REFINE_ONCE';
    const created = await request(`/tasks/${original.id}/feedback`, 'POST', { message });
    const failed = await waitForTask(created.body.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error.code, 'RATE_LIMITED');
    assert.equal((await request(`/tasks/${failed.id}/decision`, 'POST', { selection: '方案 A' })).status, 409);
    const offset = calls.length;
    const retry = await request(`/tasks/${failed.id}/retry`, 'POST');
    assert.equal(retry.status, 202);
    const retried = await waitForTask(retry.body.id);
    assert.equal(retried.status, 'completed');
    assert.deepEqual(retried.input, original.input);
    assert.deepEqual(retried.feedback, failed.feedback);
    assert.deepEqual(JSON.parse(calls[offset].body.input).refinement.previousAnalysis, original.output);
    assert.equal(retried.decision, undefined);
  });

  it('rejects decisions, feedback and retries while a version is still running', async () => {
    const active = await createTask('SLOW');
    try {
      assert.equal((await request(`/tasks/${active.id}/decision`, 'POST', { selection: '方案 A' })).status, 409);
      assert.equal((await request(`/tasks/${active.id}/feedback`, 'POST', { message: '增加搜索。' })).status, 409);
      assert.equal((await request(`/tasks/${active.id}/retry`, 'POST')).status, 409);
    } finally { await request(`/tasks/${active.id}/cancel`, 'POST'); }
    assert.equal((await request(`/tasks/${active.id}/decision`, 'POST', { selection: '方案 A' })).status, 409);
  });

  it('redacts upstream error bodies and fails truncated or incomplete streams', async () => {
    for (const [marker, code] of [
      ['FAIL_AUTH', 'API_KEY_REJECTED'], ['TRUNCATE', 'INCOMPLETE_STREAM'], ['INCOMPLETE', 'INCOMPLETE_OUTPUT'],
      ['INVALID_JSON', 'INVALID_STREAM'], ['INVALID_EVENT', 'INVALID_STREAM'], ['REDIRECT', 'ENDPOINT_REDIRECTED'],
    ]) {
      const done = await waitForTask((await createTask(marker)).id);
      assert.equal(done.status, 'failed');
      assert.equal(done.error.code, code);
      assert.ok(!JSON.stringify(done).includes(secret));
    }
  });

  it('cancels an active provider stream and enforces the concurrency limit', async () => {
    const first = await createTask('SLOW');
    const second = await createTask('SLOW');
    await waitForTask(first.id, task => Boolean(task.output.requirements));
    const excess = await request('/requirements', 'POST', {
      type: 'web', description: '请创建一个适合小型团队的任务管理网站，支持新增和查看任务。',
    });
    assert.equal(excess.status, 503);
    assert.equal((await request(`/tasks/${first.id}/cancel`, 'POST')).body.status, 'cancelled');
    assert.equal((await request(`/tasks/${second.id}/cancel`, 'POST')).body.status, 'cancelled');
  });

  it('rejects malformed requests and invalid or missing task IDs', async () => {
    assert.equal((await request('/requirements', 'POST', { type: 'web', description: 'too short' })).status, 400);
    assert.equal((await request('/requirements', 'POST', { type: 'web', description: ' '.repeat(30) })).status, 400);
    assert.equal((await request('/tasks/invalid')).status, 400);
    assert.equal((await request(`/tasks/${randomUUID()}`)).status, 404);
  });

  it('restores saved configuration and completed tasks, marking interrupted work as failed on startup', async () => {
    const completed = await waitForTask((await createTask()).id);
    const next = await request(`/tasks/${completed.id}/feedback`, 'POST', { message: '首版增加任务搜索。' });
    const revised = await waitForTask(next.body.id);
    const selected = (await request(`/tasks/${revised.id}/decision`, 'POST', { selection: '确认本版方案 A。' })).body;
    await app.close();
    app = undefined;
    const interrupted = { ...completed, id: randomUUID(), status: 'running' };
    await writeFile(join(directory, 'tasks', `${interrupted.id}.json`), JSON.stringify(interrupted));
    const legacy = { ...completed, id: randomUUID() };
    delete legacy.revision;
    delete legacy.feedback;
    await writeFile(join(directory, 'tasks', `${legacy.id}.json`), JSON.stringify(legacy));
    await boot();
    assert.equal((await request('/config')).body.hasApiKey, true);
    assert.deepEqual((await request(`/tasks/${completed.id}`)).body.output, completed.output);
    const restoredRevision = (await request(`/tasks/${revised.id}`)).body;
    assert.deepEqual(restoredRevision.decision, selected.decision);
    assert.deepEqual(restoredRevision.feedback, revised.feedback);
    assert.equal(restoredRevision.parentTaskId, completed.id);
    const restoredLegacy = (await request(`/tasks/${legacy.id}`)).body;
    assert.equal(restoredLegacy.revision, 1);
    assert.deepEqual(restoredLegacy.feedback, []);
    const restored = (await request(`/tasks/${interrupted.id}`)).body;
    assert.equal(restored.status, 'failed');
    assert.equal(restored.error.code, 'SERVER_RESTARTED');
    for (const filename of await readdir(join(directory, 'tasks'))) {
      assert.ok(!(await readFile(join(directory, 'tasks', filename), 'utf8')).includes(secret));
    }
  });
});
