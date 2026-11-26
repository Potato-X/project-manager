const assert = require('node:assert/strict');
const { describe, it, before, after } = require('node:test');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { validateEnvironment } = require('../dist/config/environment');

describe('Environment configuration', () => {
  it('provides working local defaults and converts the port to a number', () => {
    const config = validateEnvironment({});
    assert.equal(config.HOST, '127.0.0.1');
    assert.equal(config.PORT, 3000);
    assert.equal(config.NODE_ENV, 'development');
    assert.deepEqual(config.CORS_ORIGINS, [
      'http://localhost:5173', 'http://127.0.0.1:5173',
    ]);
    assert.equal(validateEnvironment({ PORT: '3100' }).PORT, 3100);
  });

  it('rejects invalid ports and environments', () => {
    for (const PORT of ['', 'abc', '1.5', '-1', '0', '65536']) {
      assert.throws(() => validateEnvironment({ PORT }), /PORT/);
    }
    assert.throws(() => validateEnvironment({ NODE_ENV: 'invalid' }), /NODE_ENV/);
    assert.throws(() => validateEnvironment({ HOST: '  ' }), /HOST/);
  });

  it('rejects invalid CORS origins and removes duplicates', () => {
    for (const CORS_ORIGINS of ['', '*', 'file:///tmp', 'https://example.com/path']) {
      assert.throws(() => validateEnvironment({ CORS_ORIGINS }), /CORS_ORIGINS/);
    }
    assert.deepEqual(validateEnvironment({
      CORS_ORIGINS: 'https://example.com, https://example.com',
    }).CORS_ORIGINS, ['https://example.com']);
  });
});

describe('NestJS HTTP server', () => {
  let app;
  let baseUrl;
  let dataDirectory;

  before(async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'sprout-http-test-'));
    process.env.AI_DATA_DIR = dataDirectory;
    process.env.NODE_ENV = 'test';
    process.env.CORS_ORIGINS = 'http://localhost:5173,http://127.0.0.1:5173';
    const { createApp } = require('../dist/app.factory');
    app = await createApp({ logger: false });
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  after(async () => {
    if (app) await app.close();
    if (dataDirectory) await rm(dataDirectory, { recursive: true, force: true });
  });

  it('serves API information under the /api prefix', async () => {
    const response = await fetch(`${baseUrl}/api`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.name, 'sprout-server');
    assert.equal(body.health, '/api/health');
    assert.equal(response.headers.get('x-powered-by'), null);
  });

  it('reports health with a timestamp and process uptime', async () => {
    const response = await fetch(`${baseUrl}/api/health`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.service, 'sprout-server');
    assert.ok(Number.isFinite(Date.parse(body.timestamp)));
    assert.ok(Number.isInteger(body.uptime) && body.uptime >= 0);
  });

  it('allows both local frontend origins', async () => {
    for (const origin of ['http://localhost:5173', 'http://127.0.0.1:5173']) {
      const response = await fetch(`${baseUrl}/api/health`, { headers: { Origin: origin } });
      assert.equal(response.headers.get('access-control-allow-origin'), origin);
    }
  });

  it('handles browser preflight requests', async () => {
    const response = await fetch(`${baseUrl}/api/health`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Content-Type,Authorization',
      },
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), 'http://localhost:5173');
    assert.match(response.headers.get('access-control-allow-methods'), /POST/);
    assert.match(response.headers.get('access-control-allow-headers'), /Authorization/i);
  });

  it('does not grant CORS access to unconfigured origins', async () => {
    const response = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://unconfigured.example' },
    });
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  });

  it('returns standard JSON 404 responses for unknown routes', async () => {
    const response = await fetch(`${baseUrl}/api/unknown`);
    assert.equal(response.status, 404);
    assert.equal((await response.json()).statusCode, 404);
    assert.equal((await fetch(`${baseUrl}/health`)).status, 404);
  });
});
