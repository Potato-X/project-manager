const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { ResponsesClient, AiProviderError } = require('../dist/ai/responses.client');
const { generateProjectData, PLAN_SCHEMA } = require('../dist/ai/project-output');
const { parsePlan } = require('../dist/ai/project-files');

const event = value => `data: ${JSON.stringify(value)}\n\n`;
const delta = text => event({ type: 'response.output_text.delta', delta: text });
const completed = text => event({ type: 'response.completed', response: { status: 'completed', output: [{ type: 'reasoning' }, { type: 'message', content: [{ type: 'output_text', text }] }] } });
const plan = { name: 'test-project', architecture: 'Vue + Vite', files: ['package.json', 'src/main.js', 'README.md'].map(path => ({ path, purpose: path })) };
const baseConfig = { model: 'gpt-6.1-sol', apiKey: 'sk-test-do-not-return', maxOutputTokens: 8192, timeoutMs: 5000 };
const prompt = { instructions: 'Return one JSON object.', input: '{}', jsonSchema: PLAN_SCHEMA };

async function provider(t, handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const part of req) raw += part;
    const body = JSON.parse(raw); requests.push(body);
    await handler(body, res, requests.length);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { config: { ...baseConfig, baseUrl: `http://127.0.0.1:${server.address().port}/v1` }, requests };
}

describe('Responses completion text and structured output compatibility', () => {
  it('uses canonical completed output and output_text.done without requiring deltas', async t => {
    const expected = JSON.stringify(plan);
    const { config, requests } = await provider(t, (body, res, count) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (count === 1) res.end(completed(expected));
      else if (count === 2) res.end(delta(expected.slice(0, 30)) + completed(expected));
      else if (count === 3) res.end(delta('incomplete gateway delta') + completed(expected));
      else res.end(event({ type: 'response.output_text.done', output_index: 0, content_index: 0, text: expected }) + event({ type: 'response.completed' }));
    });
    const client = new ResponsesClient();
    for (let i = 1; i <= 4; i++) {
      let streamed = '';
      assert.equal(await client.generate(config, prompt, text => streamed += text, new AbortController().signal), expected);
      if (i !== 3) assert.equal(streamed, expected);
    }
    assert.equal(requests[0].model, 'gpt-6.1-sol');
    assert.deepEqual(requests[0].text.format, { type: 'json_schema', ...PLAN_SCHEMA, strict: true });
  });

  it('downgrades only explicitly unsupported structured output and remembers the gateway', async t => {
    const { config, requests } = await provider(t, (body, res) => {
      if (body.text) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { param: 'text.format', message: 'Unsupported parameter: text.format' } }));
      } else { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(completed(JSON.stringify(plan))); }
    });
    const client = new ResponsesClient();
    for (let i = 0; i < 2; i++) assert.deepEqual(parsePlan(await client.generate(config, prompt, () => {}, new AbortController().signal)), plan);
    assert.equal(requests.length, 3);
    assert.ok(requests[0].text);
    assert.equal(requests[1].text, undefined);
    assert.equal(requests[2].text, undefined);
    assert.equal(requests[1].input, requests[0].input);
  });

  it('does not retry auth, quota or unrelated parameter errors, or expose their bodies', async t => {
    for (const [status, code] of [[401, 'API_KEY_REJECTED'], [429, 'RATE_LIMITED'], [400, 'PROVIDER_REJECTED']]) {
      const { config, requests } = await provider(t, (body, res) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { param: 'max_output_tokens', message: `Invalid limit ${baseConfig.apiKey}` } }));
      });
      await assert.rejects(new ResponsesClient().generate(config, prompt, () => {}, new AbortController().signal), error => error.code === code && !error.message.includes(baseConfig.apiKey));
      assert.equal(requests.length, 1);
    }
  });

  it('rejects incomplete completion status, missing terminal events, refusals and oversized final output', async t => {
    for (const [stream, code] of [
      [delta('{}') + event({ type: 'response.completed', response: { status: 'incomplete', output: [] } }), 'INCOMPLETE_OUTPUT'],
      [delta('{}'), 'INCOMPLETE_STREAM'],
      [event({ type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: baseConfig.apiKey }] }] } }), 'MODEL_REFUSAL'],
      [completed('x'.repeat(200001)), 'OUTPUT_TOO_LARGE'],
    ]) {
      const { config } = await provider(t, (body, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(stream); });
      await assert.rejects(new ResponsesClient().generate(config, prompt, () => {}, new AbortController().signal), error => error.code === code && !error.message.includes(baseConfig.apiKey));
    }
  });
});

describe('Bounded project JSON retry policy', () => {
  it('regenerates invalid JSON with unchanged context and raises the budget for incomplete output', async () => {
    const calls = []; const notices = [];
    const client = { async generate(config, body) {
      calls.push(body);
      if (calls.length === 1) return '{"files": [';
      if (calls.length === 2) throw new AiProviderError('INCOMPLETE_OUTPUT', 'test');
      return JSON.stringify(plan);
    } };
    assert.deepEqual(await generateProjectData(client, baseConfig, prompt, parsePlan, new AbortController().signal, '项目文件规划', async message => notices.push(message)), plan);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map(c => c.maxOutputTokens), [8192, 16384, 32768]);
    assert.ok(calls.every(c => c.input === prompt.input && c.jsonSchema === prompt.jsonSchema));
    assert.match(calls[1].instructions, /从头重新返回/);
    assert.equal(notices.length, 2);
  });

  it('stops after three attempts and does not retry path violations or permission errors', async () => {
    for (const code of ['INVALID_PROJECT_JSON', 'NETWORK_ACCESS_DENIED', 'INVALID_PROJECT']) {
      let attempts = 0;
      const client = { async generate() { attempts++; throw new AiProviderError(code, 'test'); } };
      await assert.rejects(generateProjectData(client, baseConfig, prompt, parsePlan, new AbortController().signal, '项目文件规划', async () => {}), error => error.code === code);
      assert.equal(attempts, code === 'INVALID_PROJECT_JSON' ? 3 : 1);
    }
  });

  it('stops immediately when cancelled between attempts', async () => {
    const controller = new AbortController(); let attempts = 0;
    const client = { async generate() { attempts++; return 'invalid JSON'; } };
    await assert.rejects(generateProjectData(client, baseConfig, prompt, parsePlan, controller.signal, '项目文件规划', async () => controller.abort()), error => error.name === 'AbortError');
    assert.equal(attempts, 1);
  });
});
