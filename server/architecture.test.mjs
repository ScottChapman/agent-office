import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createOfficeApi } from './api.mjs';
import { validateArchitecture, canonicalStack, MAX_ARCHITECTURE_BYTES, architecturePath } from './architecture.mjs';

process.env.USAGE_FROM_CLAUDE_CODE = '0';

const sample = JSON.parse(fs.readFileSync(new URL('../docs/architecture-sample.json', import.meta.url), 'utf8'));

function invoke(api, { method, url, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = url;
    req.headers = headers;
    req.destroyed = false;
    req.aborted = false;
    req.destroy = () => { req.destroyed = true; };
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(key, value) { this.headers[key] = value; },
      end(payload) {
        let json = null;
        try { json = payload ? JSON.parse(payload) : null; } catch { json = payload; }
        resolve({ status: this.statusCode, json });
      },
    };
    Promise.resolve(api(req, res, () => resolve({ status: 0, next: true }))).catch(reject);
    queueMicrotask(() => {
      if (body !== undefined) {
        const raw = typeof body === 'string' ? body : JSON.stringify(body);
        req.emit('data', Buffer.from(raw));
      }
      req.emit('end');
    });
  });
}

test('validateArchitecture accepts the documented sample and normalizes aliases', () => {
  const result = validateArchitecture(sample);
  assert.equal(result.error, undefined);
  assert.equal(result.snapshot.containers.length, 25);
  assert.equal(result.snapshot.costs.reduce((sum, row) => sum + row.monthlyUsd, 0), 58.08);

  const aliased = validateArchitecture({
    containers: [{ name: 'poc-jenkins', stack: 'poc', ramMiB: 10, capMiB: 0, status: 'Healthy' }],
    watchlist: [{ title: 'Reboot', status: 'needs window' }],
  });
  assert.equal(aliased.error, undefined);
  assert.equal(aliased.snapshot.containers[0].stack, 'PoC Stack');
  assert.equal(aliased.snapshot.containers[0].capMiB, null);
  assert.equal(aliased.snapshot.containers[0].status, 'healthy');
  assert.equal(aliased.snapshot.watchlist[0].status, 'Needs Window');
  assert.equal(canonicalStack('coolify-core'), 'Coolify Core');
});

test('validateArchitecture rejects a bad snapshot', () => {
  assert.match(validateArchitecture([]).error, /JSON object/);
  assert.match(validateArchitecture({ containers: [{ name: 'x' }] }).error, /ramMiB/);
  assert.match(validateArchitecture({ watchlist: [{ title: 'Later', status: 'todo' }] }).error, /status/);
  assert.match(validateArchitecture({ extra: true }).error, /unknown field/);
  assert.match(validateArchitecture({
    topology: { nodes: [{ id: 'a', label: 'A', layer: 'nope' }], edges: [] },
  }).error, /layer/);
});

test('POST /api/architecture auth, persistence, and GET', async () => {
  const dirs = [];
  const stop = () => globalThis.__officeApiStop?.();
  const boot = (opts = {}) => {
    stop();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-arch-'));
    dirs.push(dataDir);
    const api = createOfficeApi({ dataDir, token: opts.token ?? '', password: opts.password ?? '' });
    return { api, dataDir };
  };
  try {
    const open = boot();
    const empty = await invoke(open.api, { method: 'GET', url: '/api/architecture' });
    assert.deepEqual(empty.json, { snapshot: null, receivedAt: null });

    const posted = await invoke(open.api, {
      method: 'POST', url: '/api/architecture',
      headers: { 'content-type': 'application/json' },
      body: sample,
    });
    assert.equal(posted.status, 200);
    assert.equal(posted.json.ok, true);
    assert.equal(Number.isNaN(Date.parse(posted.json.receivedAt)), false);

    const stored = JSON.parse(fs.readFileSync(architecturePath(open.dataDir), 'utf8'));
    assert.equal(stored.receivedAt, posted.json.receivedAt);
    assert.equal(stored.snapshot.containers.length, 25);
    assert.equal(stored.snapshot.host.ram.usedMiB, 3041);

    const got = await invoke(open.api, { method: 'GET', url: '/api/architecture' });
    assert.equal(got.status, 200);
    assert.equal(got.json.receivedAt, posted.json.receivedAt);
    assert.equal(got.json.snapshot.budget.monthlyUsd, 100);
    assert.equal(got.json.snapshot.certs[0].name, 'coolify.scottchapman.us');

    const bad = await invoke(open.api, {
      method: 'POST', url: '/api/architecture',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    assert.equal(bad.status, 400);
    const still = await invoke(open.api, { method: 'GET', url: '/api/architecture' });
    assert.equal(still.json.receivedAt, posted.json.receivedAt);
    assert.equal(still.json.snapshot.containers.length, 25);

    const persistedDir = open.dataDir;
    stop();
    const revived = createOfficeApi({ dataDir: persistedDir, token: '', password: '' });
    const revivedGet = await invoke(revived, { method: 'GET', url: '/api/architecture' });
    assert.equal(revivedGet.json.receivedAt, posted.json.receivedAt);
    assert.equal(revivedGet.json.snapshot.containers.length, 25);
    assert.equal(revivedGet.json.snapshot.host.name, 'coolify-host');

    fs.writeFileSync(architecturePath(persistedDir), '{not json');
    const corrupt = await invoke(revived, { method: 'GET', url: '/api/architecture' });
    assert.deepEqual(corrupt.json, { snapshot: null, receivedAt: null });

    const locked = boot({ token: 'office-token' });
    const missing = await invoke(locked.api, {
      method: 'POST', url: '/api/architecture',
      headers: { 'content-type': 'application/json' },
      body: { host: { name: 'x' } },
    });
    assert.equal(missing.status, 401);
    assert.equal(missing.json.error, 'missing or wrong OFFICE_TOKEN');
    const wrong = await invoke(locked.api, {
      method: 'POST', url: '/api/architecture',
      headers: { authorization: 'Bearer nope', 'content-type': 'application/json' },
      body: { host: { name: 'x' } },
    });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.json.error, 'missing or wrong OFFICE_TOKEN');
    assert.equal(fs.existsSync(architecturePath(locked.dataDir)), false);

    const authed = await invoke(locked.api, {
      method: 'POST', url: '/api/architecture',
      headers: { authorization: 'Bearer office-token', 'content-type': 'application/json' },
      body: sample,
    });
    assert.equal(authed.status, 200);
    const publicGet = await invoke(locked.api, { method: 'GET', url: '/api/architecture' });
    assert.equal(publicGet.status, 200);
    assert.equal(publicGet.json.snapshot.containers.length, 25);

    const both = boot({ token: 'office-token', password: 'pw' });
    const noSession = await invoke(both.api, {
      method: 'POST', url: '/api/architecture',
      headers: { 'content-type': 'application/json' },
      body: { host: { name: 'x' } },
    });
    assert.equal(noSession.status, 401);
    assert.equal(noSession.json.error, 'locked');
    const withBearer = await invoke(both.api, {
      method: 'POST', url: '/api/architecture',
      headers: { authorization: 'Bearer office-token', 'content-type': 'application/json' },
      body: { host: { name: 'coolify-host' } },
    });
    assert.equal(withBearer.status, 200);

    const huge = boot({ token: 'office-token' });
    const tooBig = await invoke(huge.api, {
      method: 'POST', url: '/api/architecture',
      headers: { authorization: 'Bearer office-token', 'content-type': 'application/json' },
      body: `{"pad":"${'a'.repeat(MAX_ARCHITECTURE_BYTES)}"}`,
    });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.json.error, 'body too large');
  } finally {
    stop();
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  }
});
