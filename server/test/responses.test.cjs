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

  it('downgrades explicitly unsupported schema and JSON modes and remembers each gateway capability', async t => {
    const { config, requests } = await provider(t, (body, res) => {
      if (body.text) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { param: 'text.format', message: 'Unsupported parameter: text.format' } }));
      } else { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(completed(JSON.stringify(plan))); }
    });
    const client = new ResponsesClient();
    for (let i = 0; i < 2; i++) assert.deepEqual(parsePlan(await client.generate(config, prompt, () => {}, new AbortController().signal)), plan);
    assert.equal(requests.length, 4);
    assert.ok(requests[0].text);
    assert.equal(requests[1].text.format.type, 'json_object');
    assert.equal(requests[2].text, undefined);
    assert.equal(requests[3].text, undefined);
    assert.equal(requests[1].input, requests[0].input);
  });

  it('uses JSON object mode when a gateway rejects schema but supports JSON', async t => {
    const expected=JSON.stringify(plan);
    const {config,requests}=await provider(t,(body,res)=>{
      if(body.text?.format.type==='json_schema') {
        res.writeHead(422,{'Content-Type':'application/json'});
        res.end(JSON.stringify({error:{param:'text.format.type',message:'json_schema is not supported'}}));
      } else {res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({status:'completed',output:[{type:'message',content:[{type:'output_text',text:expected}]}]}));}
    });
    const client=new ResponsesClient();
    for(let i=0;i<2;i++)assert.deepEqual(parsePlan(await client.generate(config,prompt,()=>{},new AbortController().signal)),plan);
    assert.equal(requests.length,3);
    assert.equal(requests[1].text.format.type,'json_object');
    assert.equal(requests[2].text.format.type,'json_object');
    assert.equal(requests[1].input,requests[0].input);
  });

  it('reads complete JSON Responses envelopes including final-answer phases', async t => {
    const expected=JSON.stringify(plan);
    const {config,requests}=await provider(t,(body,res,count)=>{
      res.writeHead(200,{'Content-Type':'Application/JSON; charset=utf-8'});
      res.end(JSON.stringify(count===1 ? {status:'completed',output:[
        {type:'reasoning',summary:[{type:'summary_text',text:'planning'}]},
        {type:'message',phase:'commentary',content:[{type:'output_text',text:'Working on the JSON { not final }'}]},
        {type:'message',phase:'final_answer',content:[{type:'output_text',text:expected}]},
      ]} : {status:'completed',output_text:expected}));
    });
    const client=new ResponsesClient();
    for(let i=0;i<2;i++){
      let streamed='';
      assert.equal(await client.generate(config,{...prompt,stream:false},text=>streamed+=text,new AbortController().signal),expected);
      assert.equal(streamed,expected);
    }
    assert.ok(requests.every(body=>body.stream===false && body.store===false));
  });

  it('recovers final output_item.done content without deltas or a full completed payload',async t=>{
    const expected=JSON.stringify(plan);
    const {config}=await provider(t,(body,res)=>{
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      res.end(event({type:'response.output_item.done',output_index:0,item:{type:'message',phase:'commentary',content:[{type:'output_text',text:'Planning { intermediate }'}]}})+
        event({type:'response.output_item.done',output_index:1,item:{type:'message',phase:'final_answer',content:[{type:'output_text',text:expected}]}})+event({type:'response.completed'}));
    });
    assert.equal(await new ResponsesClient().generate(config,prompt,()=>{},new AbortController().signal),expected);
  });

  it('rejects invalid, incomplete and refused complete responses without leaking upstream content',async t=>{
    for(const [body,code] of [
      ['broken '+baseConfig.apiKey,'INVALID_RESPONSE'],
      [JSON.stringify({status:'incomplete',output_text:'{}'}),'INCOMPLETE_OUTPUT'],
      [JSON.stringify({status:'failed',error:{message:baseConfig.apiKey}}),'MODEL_FAILED'],
      [JSON.stringify({output:[{type:'message',content:[{type:'refusal',refusal:baseConfig.apiKey}]}]}),'MODEL_REFUSAL'],
      [JSON.stringify({choices:[{message:{content:baseConfig.apiKey}}]}),'INVALID_RESPONSE'],
      [JSON.stringify({output_text:'x'.repeat(200001)}),'OUTPUT_TOO_LARGE'],
    ]){
      const {config}=await provider(t,(_body,res)=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(body);});
      await assert.rejects(new ResponsesClient().generate(config,{...prompt,stream:false},()=>{},new AbortController().signal),error=>error.code===code&&!error.message.includes(baseConfig.apiKey));
    }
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
  it('distinguishes connection, headers and body timeouts and treats temporary disconnects as retryable', async t => {
    let failure;
    t.mock.method(global, 'fetch', async () => { throw failure; });
    for (const [systemCode, code, retryable, message] of [
      ['UND_ERR_CONNECT_TIMEOUT', 'TIMEOUT', true, /尚未建立连接/],
      ['ETIMEDOUT', 'TIMEOUT', true, /尚未建立连接/],
      ['UND_ERR_HEADERS_TIMEOUT', 'TIMEOUT', true, /响应头/],
      ['UND_ERR_BODY_TIMEOUT', 'TIMEOUT', true, /读取模型响应/],
      ['ECONNRESET', 'CONNECTION_INTERRUPTED', true, /连接中断/],
      ['UND_ERR_SOCKET', 'CONNECTION_INTERRUPTED', true, /连接中断/],
      ['EACCES', 'NETWORK_ACCESS_DENIED', false, /出站网络权限/],
    ]) {
      const cause = Object.assign(new Error(baseConfig.apiKey), { code: systemCode });
      failure = new TypeError('Private URL ' + baseConfig.apiKey, { cause: new AggregateError([cause]) });
      await assert.rejects(new ResponsesClient().generate(baseConfig, prompt, () => {}, new AbortController().signal), error => {
        assert.equal(error.code, code); assert.equal(error.retryable, retryable);
        assert.match(error.message, message); assert.ok(!error.message.includes(baseConfig.apiKey));
        return true;
      });
    }
    let attempts = 0;
    failure = new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
    const notices = [];
    await assert.rejects(generateProjectData(new ResponsesClient(), baseConfig, prompt, parsePlan, new AbortController().signal,
      '文件 backend/src/database/migrate.ts', async notice => { attempts++; notices.push(notice); }), error => {
        assert.equal(error.code, 'TIMEOUT'); assert.match(error.message, /migrate\.ts连续 3 次调用失败/); return true;
      });
    assert.equal(attempts, 2); assert.ok(notices.every(notice => /自动重试/.test(notice)));
  });

  it('reports the configured request deadline separately from connection timeouts', async t => {
    const { config } = await provider(t, (_body, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': waiting\n\n'); });
    await assert.rejects(new ResponsesClient().generate({ ...config, timeoutMs: 50 }, prompt, () => {}, new AbortController().signal), error => {
      assert.equal(error.code, 'TIMEOUT'); assert.equal(error.retryable, true);
      assert.match(error.message, /AI_REQUEST_TIMEOUT_MS/); return true;
    });
  });

  it('classifies JSON, SSE and HTTP provider errors without exposing upstream details', async t => {
    const cases = [
      ['server_error', 'PROVIDER_UNAVAILABLE', true],
      ['rate_limit_exceeded', 'RATE_LIMITED', true],
      ['insufficient_quota', 'QUOTA_EXCEEDED', false],
      ['context_length_exceeded', 'CONTEXT_LIMIT_EXCEEDED', false],
      ['invalid_api_key', 'API_KEY_REJECTED', false],
      ['model_not_found', 'MODEL_OR_ENDPOINT_NOT_FOUND', false],
      ['content_policy_violation', 'MODEL_REFUSAL', false],
      ['unknown-' + baseConfig.apiKey, 'MODEL_FAILED', false],
    ];
    for (const [upstreamCode, expected, retryable] of cases) {
      const error = { code: upstreamCode, message: 'Private provider URL and key ' + baseConfig.apiKey };
      const { config, requests } = await provider(t, (_body, res, count) => {
        if (count === 1) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'failed', error }));
        } else {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          const failures = [
            { type: 'response.failed', response: { error } },
            { type: 'error', ...error },
            { type: 'response.error', error },
            { type: 'response.completed', response: { status: 'failed', error } },
          ];
          res.end(event(failures[count - 2]));
        }
      });
      for (let i = 0; i < 5; i++) await assert.rejects(
        new ResponsesClient().generate(config, prompt, () => {}, new AbortController().signal),
        failure => failure.code === expected && failure.retryable === retryable && !JSON.stringify(failure).includes(baseConfig.apiKey) && !failure.message.includes(baseConfig.apiKey),
      );
      assert.equal(requests.length, 5, 'transport itself never retries model execution');
    }
    for (const [status, body, expected, retryable] of [
      [429, {error:{code:'insufficient_quota'}}, 'QUOTA_EXCEEDED', false],
      [429, {error:{code:'rate_limit_exceeded'}}, 'RATE_LIMITED', true],
      [400, {error:{code:'context_length_exceeded'}}, 'CONTEXT_LIMIT_EXCEEDED', false],
      [503, {error:{type:'server_error'}}, 'PROVIDER_UNAVAILABLE', true],
      [502, 'Invalid gateway response '+baseConfig.apiKey, 'PROVIDER_UNAVAILABLE', true],
      [400, {error:{code:'insufficient_quota',param:'text.format',message:'json_schema is not supported'}}, 'QUOTA_EXCEEDED', false],
    ]) {
      const { config, requests } = await provider(t, (_body, res) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
      });
      await assert.rejects(new ResponsesClient().generate(config, prompt, () => {}, new AbortController().signal),
        failure => failure.code === expected && failure.retryable === retryable && !failure.message.includes(baseConfig.apiKey));
      assert.equal(requests.length, 1);
    }
  });

  it('retries temporary JSON, SSE and HTTP failures at the same file with unchanged token budget and context', async t => {
    const { config, requests } = await provider(t, (_body, res, count) => {
      if (count === 1) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'server_error', message: baseConfig.apiKey } }));
      } else if (count === 2) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(delta('{bad previous fragment') + event({ type: 'response.failed', response: { error: { code: 'server_error', message: baseConfig.apiKey } } }));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'completed', output_text: JSON.stringify(plan) }));
      }
    });
    const notices = [];
    assert.deepEqual(await generateProjectData(new ResponsesClient(), config, prompt, parsePlan, new AbortController().signal,
      '文件 backend/src/common/http-exception.filter.ts', async message => notices.push(message)), plan);
    assert.equal(requests.length, 3);
    assert.ok(requests.every(body => body.input === prompt.input && body.instructions === prompt.instructions && body.max_output_tokens === baseConfig.maxOutputTokens));
    assert.deepEqual(requests.map(body => body.text.format), requests.map(() => requests[0].text.format));
    assert.equal(notices.length, 2);
    assert.ok(notices.every(message => message.includes('backend/src/common/http-exception.filter.ts') && !message.includes(baseConfig.apiKey)));
  });

  it('caps persistent temporary failures at three attempts and reports the failing file', async t => {
    const { config, requests } = await provider(t, (_body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'failed', error: { code: 'server_error', message: baseConfig.apiKey } }));
    });
    const notices = [];
    await assert.rejects(generateProjectData(new ResponsesClient(), config, prompt, parsePlan, new AbortController().signal,
      '文件 backend/src/main.ts', async message => notices.push(message)), failure =>
      failure.code === 'PROVIDER_UNAVAILABLE' && /backend\/src\/main.ts/.test(failure.message) && /3/.test(failure.message) && !failure.message.includes(baseConfig.apiKey));
    assert.equal(requests.length, 3);
    assert.equal(notices.length, 2);
  });

  it('never retries quota, auth, context limits or unknown execution failures', async t => {
    for (const code of ['insufficient_quota', 'invalid_api_key', 'context_length_exceeded', 'unknown-provider-error']) {
      const { config, requests } = await provider(t, (_body, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(event({ type: 'response.failed', response: { error: { code, message: baseConfig.apiKey } } }));
      });
      let notices = 0;
      await assert.rejects(generateProjectData(new ResponsesClient(), config, prompt, parsePlan, new AbortController().signal,
        '文件 src/main.ts', async () => notices++), failure => /src\/main.ts/.test(failure.message) && !failure.message.includes(baseConfig.apiKey));
      assert.equal(requests.length, 1);
      assert.equal(notices, 0);
    }
  });

  it('shares one retry budget across provider failures and malformed output', async () => {
    let attempts = 0;
    const client = { async generate() {
      if (++attempts === 1) throw new AiProviderError('PROVIDER_UNAVAILABLE', 'Temporary failure', true);
      return 'invalid JSON';
    } };
    await assert.rejects(generateProjectData(client, baseConfig, prompt, parsePlan, new AbortController().signal,
      '文件 src/main.ts', async () => {}), failure => failure.code === 'INVALID_PROJECT_JSON' && !failure.message.includes('已尝试流式'));
    assert.equal(attempts, 3);
  });

  it('cancels a pending backoff without starting another provider call', async () => {
    const controller = new AbortController();
    let attempts = 0;
    const client = { async generate() { attempts++; throw new AiProviderError('PROVIDER_UNAVAILABLE', 'Temporary failure', true); } };
    await assert.rejects(generateProjectData(client, baseConfig, prompt, parsePlan, controller.signal,
      '文件 src/main.ts', async () => { setTimeout(() => controller.abort(), 20); }), failure => failure.name === 'AbortError');
    assert.equal(attempts, 1);
  });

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
    assert.equal(calls[1].stream,false);
    assert.match(calls[1].instructions, /从头重新返回/);
    assert.equal(notices.length, 2);
  });

  it('switches transport then format when a gateway silently ignores schema output',async t=>{
    const {config,requests}=await provider(t,(body,res)=>{
      if(body.stream){res.writeHead(200,{'Content-Type':'text/event-stream'});res.end(completed('Project plan: not JSON'));return;}
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify({status:'completed',output_text:body.text?.format.type==='json_object'?JSON.stringify(plan):'Still not JSON'}));
    });
    const notices=[];
    assert.deepEqual(await generateProjectData(new ResponsesClient(),config,prompt,parsePlan,new AbortController().signal,'项目文件规划',async message=>notices.push(message)),plan);
    assert.deepEqual(requests.map(body=>body.stream),[true,false,false]);
    assert.deepEqual(requests.map(body=>body.text.format.type),['json_schema','json_schema','json_object']);
    assert.ok(requests.every(body=>body.model===baseConfig.model && body.input===prompt.input));
    assert.match(notices[0],/切换完整响应/);assert.match(notices[1],/JSON 兼容模式/);
  });

  it('keeps schema constraints on all attempts for genuinely incomplete output',async()=>{
    const calls=[];
    const client={async generate(_config,body){calls.push(body);throw new AiProviderError('INCOMPLETE_OUTPUT','test');}};
    await assert.rejects(generateProjectData(client,baseConfig,prompt,parsePlan,new AbortController().signal,'文件规划',async()=>{}),error=>error.code==='INCOMPLETE_OUTPUT');
    assert.equal(calls.length,3);assert.ok(calls.every(body=>body.outputMode===undefined));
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
