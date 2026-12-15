const assert = require('node:assert/strict');
const { describe, it, before, after } = require('node:test');
const { mkdtemp, rm, readdir } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { RequirementsDocumentsService } = require('../dist/ai/requirements-documents.service');
const { MAX_REQUIREMENT_CHARACTERS, MAX_REQUIREMENT_DOCUMENT_BYTES } = require('../dist/ai/requirements-document');
const { doc, docx, pdf, zip } = require('./support/requirement-documents.cjs');
const file = (originalname, buffer) => ({ originalname, buffer, size: buffer.length });

describe('Requirement document extraction', () => {
  const service = new RequirementsDocumentsService();
  after(() => service.onModuleDestroy());

  it('preserves Chinese Markdown headings, lists, tables and supported BOM encodings', async () => {
    const text = '# 需求文档\n\n1. 支持订单新增和状态查询。\n\n| 角色 | 权限 |\n| --- | --- |\n| 管理员 | 新增订单 |';
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
    for (const buffer of [Buffer.from(text), Buffer.from('\uFEFF' + text), utf16]) {
      const result = await service.parse(file('需求.MD', buffer));
      assert.equal(result.text, text); assert.equal(result.format, 'md'); assert.equal(result.characters, text.length);
    }
  });

  it('extracts Chinese Word paragraphs and table cells from DOCX', async () => {
    const result = await service.parse(file('需求.docx', docx()));
    for (const text of ['订单管理需求', '用户登录', '角色', '权限', '管理员', '新增和删除订单']) assert.ok(result.text.includes(text), text);
    assert.equal(result.format, 'docx');
  });

  it('extracts Chinese text from a binary Word 97 DOC document', async () => {
    const result = await service.parse(file('旧版需求.doc', doc()));
    assert.ok(result.text.includes('旧版需求：支持用户登录、创建订单和按状态查询订单。'));
    assert.equal(result.format, 'doc');
  });

  it('reads every PDF page and reports pages without readable text', async () => {
    const result = await service.parse(file('requirements.pdf', pdf(['Create orders.', '', 'Search by status.'])));
    assert.ok(result.text.includes('Create orders.')); assert.ok(result.text.includes('Search by status.'));
    assert.equal(result.pages, 3); assert.match(result.warnings.join(''), /1 页/);
  });

  it('asks for OCR when a PDF contains no text, instead of importing an empty analysis', async () => {
    await assert.rejects(service.parse(file('scan.pdf', pdf(['']))), /OCR/);
  });

  it('rejects unsupported, corrupt, empty, oversized and invalid-encoding files', async () => {
    await assert.rejects(service.parse(), /有内容/);
    await assert.rejects(service.parse(file('test.png', Buffer.from('image'))), /支持 PDF/);
    for (const name of ['wrong.pdf', 'wrong.docx', 'wrong.doc']) await assert.rejects(service.parse(file(name, Buffer.from('not a document'))), /格式不正确/);
    await assert.rejects(service.parse({ ...file('huge.md', Buffer.from('x')), size: MAX_REQUIREMENT_DOCUMENT_BYTES + 1 }), error => error.getStatus() === 413);
    await assert.rejects(service.parse(file('bad.md', Buffer.from([0x81, 0xff, 0x82]))), /UTF-8/);
    await assert.rejects(service.parse(file('corrupt.docx', Buffer.from('504b0304000000', 'hex'))), /格式不正确/);
    await assert.rejects(service.parse(file('archive.docx', zip({ 'data.txt': 'not a Word document' }))), /格式不正确/);
  });

  it('imports long requirements in full and rejects text overflow without truncation', async () => {
    const text = '需求'.repeat(MAX_REQUIREMENT_CHARACTERS / 2);
    assert.equal((await service.parse(file('long.md', Buffer.from(text)))).text, text);
    await assert.rejects(service.parse(file('too-long.md', Buffer.from(text + '多'))), /超过 100,000/);
  });

  it('rejects a DOCX that expands beyond the extraction budget before reading its XML', async () => {
    const bytes = docx();
    const central = bytes.indexOf(Buffer.from('504b0102', 'hex'));
    bytes.writeUInt32LE(65 * 1024 * 1024, central + 24);
    await assert.rejects(service.parse(file('huge.docx', bytes)), /解压后内容过大/);
  });

  it('bounds simultaneous parsers and releases capacity after an extraction timeout', async () => {
    const pending = [service.parse(file('one.md', Buffer.from('正常需求正文'))), service.parse(file('two.md', Buffer.from('另一份需求正文')))];
    await assert.rejects(service.parse(file('three.md', Buffer.from('第三份需求正文'))), error => error.getStatus() === 503);
    await Promise.all(pending);
    const limited = new RequirementsDocumentsService();
    limited.parserTimeoutMs = 1;
    await assert.rejects(limited.parse(file('slow.pdf', pdf())), error => error.getStatus() === 408);
    limited.parserTimeoutMs = 30000;
    assert.equal((await limited.parse(file('retry.md', Buffer.from('超时后可以重新导入。')))).text, '超时后可以重新导入。');
    await limited.onModuleDestroy();
  });

  it('stops parsing on cancellation and allows a new import immediately', async () => {
    const controller = new AbortController();
    const pending = service.parse(file('cancel.pdf', pdf()), controller.signal);
    const rejected = assert.rejects(pending, /已取消/);
    controller.abort();
    await rejected;
    assert.equal(service.parsers.size, 0);
    await assert.rejects(service.parse(file('aborted.md', Buffer.from('不会开始解析')), controller.signal), /已取消/);
    assert.equal((await service.parse(file('retry.md', Buffer.from('取消后可以继续导入。')))).text, '取消后可以继续导入。');
  });
});

describe('Document upload and requirements analysis HTTP flow', () => {
  let app, directory, base, provider;
  const requests = [];
  before(async () => {
    directory = await mkdtemp(join(tmpdir(), 'sprout-document-import-'));
    Object.assign(process.env, { AI_DATA_DIR: directory, NODE_ENV: 'test', LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false' });
    provider = createServer(async (request, response) => {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end('data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: requests.length % 2 ? '## 需求拆解\nR1：新增和查询订单。' : '## 技术方案\n方案 A：Vue + NestJS。' }) + '\n\ndata: ' + JSON.stringify({ type: 'response.completed' }) + '\n\n');
    });
    provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
    const { createApp } = require('../dist/app.factory');
    app = await createApp({ logger: false }); await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${app.getHttpServer().address().port}/api/ai`;
    const settings = await fetch(base + '/config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'mock-document-analysis', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, apiKey: 'sk-local-document-test' }) });
    assert.equal(settings.status, 200);
  });
  after(async () => { if (app) await app.close(); if (provider) await new Promise(resolve => provider.close(resolve)); if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 3 }); });

  async function upload(name, bytes) {
    const body = new FormData(); body.append('file', new Blob([bytes]), name);
    const response = await fetch(base + '/requirements/import', { method: 'POST', body });
    return { status: response.status, body: await response.json() };
  }

  it('accepts real multipart uploads for all formats without invoking AI or saving raw documents', async () => {
    for (const [name, bytes, expected] of [
      ['requirements.md', Buffer.from('# 订单需求\n支持新增、查询订单和角色权限控制。'), '订单需求'],
      ['requirements.pdf', pdf(), 'Requirements:'],
      ['requirements.docx', docx(), '订单管理需求'],
      ['requirements.doc', doc(), '旧版需求'],
      ['requirements.txt', Buffer.from('用户登录后可以创建订单，并根据订单状态进行查询。'), '用户登录'],
    ]) {
      const result = await upload(name, bytes);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.ok(result.body.text.includes(expected));
      assert.equal(result.body.characters, result.body.text.length);
    }
    assert.equal(requests.length, 0);
    assert.ok(!(await readdir(directory)).includes('uploads'));
  });

  it('returns readable upload errors and enforces multipart limits', async () => {
    const empty = await fetch(base + '/requirements/import', { method: 'POST' }); assert.equal(empty.status, 400);
    const unsupported = await upload('test.png', Buffer.from('not supported')); assert.equal(unsupported.status, 400);
    const scan = await upload('scan.pdf', pdf([''])); assert.equal(scan.status, 400); assert.match(scan.body.message, /OCR/);
    const oversized = await upload('large.pdf', Buffer.alloc(MAX_REQUIREMENT_DOCUMENT_BYTES + 1)); assert.equal(oversized.status, 413);
    const body = new FormData(); body.append('file', new Blob(['one']), 'one.md'); body.append('file', new Blob(['two']), 'two.md');
    assert.equal((await fetch(base + '/requirements/import', { method: 'POST', body })).status, 400);
  });

  it('preserves Chinese, accented and emoji filenames in multipart responses', async () => {
    for (const name of ['需求分析（终版）.MD', 'café.md', '需求📋.docx']) {
      const result = await upload(name, name.endsWith('.docx') ? docx() : Buffer.from('支持订单查询。'));
      assert.equal(result.status, 200);
      assert.equal(result.body.filename, name);
    }
  });

  it('analyzes imported Chinese requirements exceeding the old 10,000-character and JSON byte limits', async () => {
    const text = '# IMPORTED_REQUIREMENT\n' + '用户登录后可以创建订单，并根据订单状态查询，管理员维护权限。\n'.repeat(1500);
    assert.ok(Buffer.byteLength(text) > 100 * 1024);
    const imported = await upload('long-requirements.md', Buffer.from(text)); assert.equal(imported.status, 200);
    const response = await fetch(base + '/requirements', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '订单平台', type: 'admin', description: imported.body.text }) });
    assert.equal(response.status, 202, JSON.stringify(await response.clone().json()));
    const created = await response.json();
    let task;
    for (let attempt = 0; attempt < 100; attempt++) {
      task = await (await fetch(base + '/tasks/' + created.id)).json();
      if (['completed', 'failed'].includes(task.status)) break;
      await delay(20);
    }
    assert.equal(task.status, 'completed', JSON.stringify(task.error));
    assert.equal(task.input.description, text.trim());
    assert.equal(requests.length, 2);
    const modelText = JSON.parse(requests[0].input).description;
    assert.equal(modelText.length, text.trim().length);
    assert.ok(modelText === text.trim(), 'The model must receive the full imported requirements without content changes.');
    assert.match(task.output.requirements, /R1/);
  });
});
