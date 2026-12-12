// Live architecture snapshot. The infra reporter POSTs a JSON document;
// the office keeps the latest one in data/architecture.json (same directory
// as data/state.json, so a container restart keeps it when /app/data is mounted).
import fs from 'node:fs';
import path from 'node:path';

export const MAX_ARCHITECTURE_BYTES = 750_000;
export const ARCHITECTURE_FILE = 'architecture.json';

const EMPTY = { snapshot: null, receivedAt: null };
const WATCH_STATUS = new Map([
  ['deferred', 'Deferred'],
  ['needs window', 'Needs Window'],
  ['check later', 'Check Later'],
  ['optional', 'Optional'],
  ['live', 'Live'],
]);
const LAYERS = new Set(['edge', 'proxy', 'core', 'apps', 'host']);
const CERT_KINDS = new Map([
  ['letsencrypt', 'letsencrypt'],
  ['le', 'letsencrypt'],
  ['acme', 'letsencrypt'],
  ['internal', 'internal'],
  ['internal-ca', 'internal'],
  ['ca', 'internal'],
  ['other', 'other'],
]);
const PRIORITIES = new Map([
  ['high', 'high'],
  ['med', 'med'],
  ['medium', 'med'],
  ['low', 'low'],
  ['info', 'info'],
]);

export function architecturePath(dataDir) {
  return path.join(dataDir, ARCHITECTURE_FILE);
}

export function readArchitecture(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(architecturePath(dataDir), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...EMPTY };
    if (!raw.snapshot || typeof raw.snapshot !== 'object' || Array.isArray(raw.snapshot)) return { ...EMPTY };
    return {
      snapshot: raw.snapshot,
      receivedAt: typeof raw.receivedAt === 'string' ? raw.receivedAt : null,
    };
  } catch {
    return { ...EMPTY };
  }
}

export function writeArchitecture(dataDir, snapshot, receivedAt) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = architecturePath(dataDir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ receivedAt, snapshot }, null, 2));
  fs.renameSync(tmp, file);
}

// Read a JSON body without the small limit used by status updates.
export function readJsonRequest(req, max = MAX_ARCHITECTURE_BYTES) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > max) {
        finish({ error: 'body too large' });
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return finish({ value: {} });
      try { finish({ value: JSON.parse(raw) }); }
      catch { finish({ error: 'invalid JSON' }); }
    });
    req.on('error', () => finish({ error: 'invalid JSON' }));
    req.on('close', () => {
      if (!settled && (req.destroyed || req.aborted)) finish({ error: 'invalid JSON' });
    });
  });
}

const text = (value, max) => String(value).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);

function stringField(value, label, max, { required = false } = {}) {
  if (value == null || value === '') {
    if (required) return { error: `${label} is required` };
    return {};
  }
  if (typeof value !== 'string') return { error: `${label} must be a string` };
  const clean = text(value, max);
  if (!clean) {
    if (required) return { error: `${label} is required` };
    return {};
  }
  return { value: clean };
}

function numberField(value, label, { required = false, min = 0, max = 1e12, cents = false } = {}) {
  if (value == null || value === '') {
    if (required) return { error: `${label} is required` };
    return {};
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) return { error: `${label} must be a number` };
  if (value < min || value > max) return { error: `${label} is out of range` };
  const factor = cents ? 100 : 1000;
  return { value: Math.round(value * factor) / factor };
}

function boolField(value, label) {
  if (value == null) return {};
  if (typeof value !== 'boolean') return { error: `${label} must be a boolean` };
  return { value };
}

function isoField(value, label, { required = false, nullable = false } = {}) {
  if (value == null || value === '') {
    if (required) return { error: `${label} is required` };
    return nullable ? { value: null } : {};
  }
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) return { error: `${label} must be an ISO-8601 timestamp` };
  return { value: new Date(value).toISOString() };
}

function idField(value, label, { required = false } = {}) {
  const got = stringField(value, label, 64, { required });
  if (got.error || got.value == null) return got;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(got.value)) return { error: `${label} must be a short id` };
  return got;
}

export function canonicalStack(stack) {
  const key = String(stack || '').trim().toLowerCase().replace(/[_-]+/g, ' ');
  if (key === 'coolify' || key === 'coolify core' || key === 'core') return 'Coolify Core';
  if (key === 'poc' || key === 'poc stack' || key === 'jumpbox' || key === 'jumpbox poc') return 'PoC Stack';
  if (!key || key === 'other' || key === 'other apps' || key === 'apps') return 'Other Apps';
  return text(stack, 40);
}

function assign(target, key, parsed) {
  if (parsed.error) return parsed.error;
  if (parsed.value !== undefined) target[key] = parsed.value;
  return null;
}

function takeStrings(list, label, { max = 40, itemMax = 120 } = {}) {
  if (list == null) return {};
  if (!Array.isArray(list)) return { error: `${label} must be an array` };
  if (list.length > max) return { error: `${label} has too many entries` };
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const got = stringField(list[i], `${label}[${i}]`, itemMax, { required: true });
    if (got.error) return got;
    out.push(got.value);
  }
  return { value: out };
}

function unknown(obj, allowed, label) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return `${label} has unknown field "${key}"`;
  }
  return null;
}

const TOP_KEYS = new Set(['capturedAt', 'generatedBy', 'host', 'budget', 'costs', 'containers', 'certs', 'endpoints', 'topology', 'watchlist']);

// Returns { snapshot } or { error }. Unknown fields are rejected so a typo
// cannot silently drop a section the reporter meant to send.
export function validateArchitecture(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'architecture snapshot must be a JSON object' };
  const extra = unknown(body, TOP_KEYS, 'snapshot');
  if (extra) return { error: extra };
  const snapshot = {};

  let err = assign(snapshot, 'capturedAt', isoField(body.capturedAt, 'capturedAt'));
  if (err) return { error: err };
  err = assign(snapshot, 'generatedBy', stringField(body.generatedBy, 'generatedBy', 80));
  if (err) return { error: err };

  if (body.host != null) {
    const host = sanitizeHost(body.host);
    if (host.error) return host;
    snapshot.host = host.value;
  }
  if (body.budget != null) {
    const budget = sanitizeBudget(body.budget);
    if (budget.error) return budget;
    snapshot.budget = budget.value;
  }
  if (body.costs != null) {
    const costs = sanitizeCosts(body.costs);
    if (costs.error) return costs;
    snapshot.costs = costs.value;
  }
  if (body.containers != null) {
    const containers = sanitizeContainers(body.containers);
    if (containers.error) return containers;
    snapshot.containers = containers.value;
  }
  if (body.certs != null) {
    const certs = sanitizeCerts(body.certs);
    if (certs.error) return certs;
    snapshot.certs = certs.value;
  }
  if (body.endpoints != null) {
    const endpoints = sanitizeEndpoints(body.endpoints);
    if (endpoints.error) return endpoints;
    snapshot.endpoints = endpoints.value;
  }
  if (body.topology != null) {
    const topology = sanitizeTopology(body.topology);
    if (topology.error) return topology;
    snapshot.topology = topology.value;
  }
  if (body.watchlist != null) {
    const watchlist = sanitizeWatchlist(body.watchlist);
    if (watchlist.error) return watchlist;
    snapshot.watchlist = watchlist.value;
  }
  return { snapshot };
}

function sanitizeHost(host) {
  if (!host || typeof host !== 'object' || Array.isArray(host)) return { error: 'host must be an object' };
  const extra = unknown(host, new Set(['name', 'label', 'plan', 'region', 'ipv4', 'os', 'kernel', 'cpu', 'uptime', 'firewall', 'rebootRequired', 'load', 'ram', 'disk', 'tailscale', 'volumes', 'images']), 'host');
  if (extra) return { error: extra };
  const out = {};
  const strings = [
    ['name', 64], ['label', 64], ['plan', 64], ['region', 32], ['ipv4', 64],
    ['os', 80], ['kernel', 80], ['cpu', 80], ['uptime', 40], ['firewall', 160],
  ];
  for (const [key, max] of strings) {
    const err = assign(out, key, stringField(host[key], `host.${key}`, max));
    if (err) return { error: err };
  }
  const flag = boolField(host.rebootRequired, 'host.rebootRequired');
  if (flag.error) return { error: flag.error };
  if (flag.value !== undefined) out.rebootRequired = flag.value;

  if (host.load != null) {
    if (!Array.isArray(host.load) || host.load.length < 1 || host.load.length > 3) return { error: 'host.load must be 1 to 3 numbers' };
    const load = [];
    for (let i = 0; i < host.load.length; i++) {
      const n = numberField(host.load[i], `host.load[${i}]`, { required: true, min: 0, max: 10000 });
      if (n.error) return n;
      load.push(n.value);
    }
    out.load = load;
  }
  if (host.ram != null) {
    const ram = sanitizeNumbers(host.ram, 'host.ram', ['totalMiB', 'usedMiB', 'availableMiB', 'buffCacheMiB', 'swapTotalMiB', 'swapUsedMiB'], { max: 1e7 });
    if (ram.error) return ram;
    out.ram = ram.value;
  }
  if (host.disk != null) {
    const disk = sanitizeDisk(host.disk, 'host.disk');
    if (disk.error) return disk;
    out.disk = disk.value;
  }
  if (host.tailscale != null) {
    if (!host.tailscale || typeof host.tailscale !== 'object' || Array.isArray(host.tailscale)) return { error: 'host.tailscale must be an object' };
    const tsExtra = unknown(host.tailscale, new Set(['version', 'ip', 'name', 'tailnet']), 'host.tailscale');
    if (tsExtra) return { error: tsExtra };
    const ts = {};
    for (const [key, max] of [['version', 32], ['ip', 64], ['name', 64], ['tailnet', 80]]) {
      const err = assign(ts, key, stringField(host.tailscale[key], `host.tailscale.${key}`, max));
      if (err) return { error: err };
    }
    out.tailscale = ts;
  }
  if (host.volumes != null) {
    const volumes = sanitizeVolumes(host.volumes);
    if (volumes.error) return volumes;
    out.volumes = volumes.value;
  }
  if (host.images != null) {
    const images = sanitizeImages(host.images);
    if (images.error) return images;
    out.images = images.value;
  }
  return { value: out };
}

function sanitizeNumbers(obj, label, keys, { max = 1e12 } = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { error: `${label} must be an object` };
  const extra = unknown(obj, new Set(keys), label);
  if (extra) return { error: extra };
  const out = {};
  for (const key of keys) {
    const err = assign(out, key, numberField(obj[key], `${label}.${key}`, { min: 0, max }));
    if (err) return { error: err };
  }
  return { value: out };
}

function sanitizeDisk(disk, label) {
  if (!disk || typeof disk !== 'object' || Array.isArray(disk)) return { error: `${label} must be an object` };
  const extra = unknown(disk, new Set(['mount', 'totalGB', 'usedGB', 'usedPercent']), label);
  if (extra) return { error: extra };
  const out = {};
  let err = assign(out, 'mount', stringField(disk.mount, `${label}.mount`, 80));
  if (err) return { error: err };
  err = assign(out, 'totalGB', numberField(disk.totalGB, `${label}.totalGB`, { min: 0, max: 1e7 }));
  if (err) return { error: err };
  err = assign(out, 'usedGB', numberField(disk.usedGB, `${label}.usedGB`, { min: 0, max: 1e7 }));
  if (err) return { error: err };
  err = assign(out, 'usedPercent', numberField(disk.usedPercent, `${label}.usedPercent`, { min: 0, max: 100 }));
  if (err) return { error: err };
  if (out.usedPercent == null && out.totalGB > 0 && out.usedGB != null) {
    out.usedPercent = Math.round((out.usedGB / out.totalGB) * 1000) / 10;
  }
  return { value: out };
}

function sanitizeVolumes(list) {
  if (!Array.isArray(list)) return { error: 'host.volumes must be an array' };
  if (list.length > 20) return { error: 'host.volumes has too many entries' };
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const row = list[i];
    const label = `host.volumes[${i}]`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) return { error: `${label} must be an object` };
    const extra = unknown(row, new Set(['name', 'mount', 'sizeGB', 'usedGB', 'usedPercent']), label);
    if (extra) return { error: extra };
    const item = {};
    let err = assign(item, 'name', stringField(row.name, `${label}.name`, 64, { required: true }));
    if (err) return { error: err };
    err = assign(item, 'mount', stringField(row.mount, `${label}.mount`, 120));
    if (err) return { error: err };
    err = assign(item, 'sizeGB', numberField(row.sizeGB, `${label}.sizeGB`, { min: 0, max: 1e7 }));
    if (err) return { error: err };
    err = assign(item, 'usedGB', numberField(row.usedGB, `${label}.usedGB`, { min: 0, max: 1e7 }));
    if (err) return { error: err };
    err = assign(item, 'usedPercent', numberField(row.usedPercent, `${label}.usedPercent`, { min: 0, max: 100 }));
    if (err) return { error: err };
    out.push(item);
  }
  return { value: out };
}

function sanitizeImages(list) {
  if (!Array.isArray(list)) return { error: 'host.images must be an array' };
  if (list.length > 40) return { error: 'host.images has too many entries' };
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const row = list[i];
    const label = `host.images[${i}]`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) return { error: `${label} must be an object` };
    const extra = unknown(row, new Set(['name', 'stage', 'sizeMB', 'note']), label);
    if (extra) return { error: extra };
    const item = {};
    let err = assign(item, 'name', stringField(row.name, `${label}.name`, 80, { required: true }));
    if (err) return { error: err };
    err = assign(item, 'stage', stringField(row.stage, `${label}.stage`, 24));
    if (err) return { error: err };
    err = assign(item, 'sizeMB', numberField(row.sizeMB, `${label}.sizeMB`, { min: 0, max: 1e8 }));
    if (err) return { error: err };
    err = assign(item, 'note', stringField(row.note, `${label}.note`, 160));
    if (err) return { error: err };
    out.push(item);
  }
  return { value: out };
}

function sanitizeBudget(budget) {
  if (!budget || typeof budget !== 'object' || Array.isArray(budget)) return { error: 'budget must be an object' };
  const extra = unknown(budget, new Set(['monthlyUsd', 'estimatedUsd', 'currency']), 'budget');
  if (extra) return { error: extra };
  const out = {};
  let err = assign(out, 'monthlyUsd', numberField(budget.monthlyUsd, 'budget.monthlyUsd', { required: true, min: 0, max: 1e9, cents: true }));
  if (err) return { error: err };
  err = assign(out, 'estimatedUsd', numberField(budget.estimatedUsd, 'budget.estimatedUsd', { min: 0, max: 1e9, cents: true }));
  if (err) return { error: err };
  err = assign(out, 'currency', stringField(budget.currency, 'budget.currency', 8));
  if (err) return { error: err };
  return { value: out };
}

function sanitizeCosts(list) {
  if (!Array.isArray(list)) return { error: 'costs must be an array' };
  if (list.length > 40) return { error: 'costs has too many entries' };
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const row = list[i];
    const label = `costs[${i}]`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) return { error: `${label} must be an object` };
    const extra = unknown(row, new Set(['id', 'label', 'monthlyUsd', 'detail', 'group']), label);
    if (extra) return { error: extra };
    const item = {};
    let err = assign(item, 'id', idField(row.id, `${label}.id`));
    if (err) return { error: err };
    err = assign(item, 'label', stringField(row.label, `${label}.label`, 80, { required: true }));
    if (err) return { error: err };
    err = assign(item, 'monthlyUsd', numberField(row.monthlyUsd, `${label}.monthlyUsd`, { required: true, min: 0, max: 1e9, cents: true }));
    if (err) return { error: err };
    err = assign(item, 'detail', stringField(row.detail, `${label}.detail`, 180));
    if (err) return { error: err };
    err = assign(item, 'group', stringField(row.group, `${label}.group`, 32));
    if (err) return { error: err };
    out.push(item);
  }
  return { value: out };
}

function sanitizeContainers(list) {
  if (!Array.isArray(list)) return { error: 'containers must be an array' };
  if (list.length > 300) return { error: 'containers has too many entries' };
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const row = list[i];
    const label = `containers[${i}]`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) return { error: `${label} must be an object` };
    const extra = unknown(row, new Set(['name', 'image', 'stack', 'status', 'ramMiB', 'capMiB', 'nodeId', 'uptime']), label);
    if (extra) return { error: extra };
    const item = {};
    let err = assign(item, 'name', stringField(row.name, `${label}.name`, 80, { required: true }));
    if (err) return { error: err };
    err = assign(item, 'image', stringField(row.image, `${label}.image`, 160));
    if (err) return { error: err };
    if (row.stack != null && row.stack !== '' && typeof row.stack !== 'string') return { error: `${label}.stack must be a string` };
    item.stack = canonicalStack(row.stack);
    const status = stringField(row.status, `${label}.status`, 24);
    if (status.error) return status;
    item.status = (status.value || 'running').toLowerCase();
    const ram = numberField(row.ramMiB, `${label}.ramMiB`, { required: true, min: 0, max: 1e7 });
    if (ram.error) return ram;
    item.ramMiB = ram.value;
    if (row.capMiB == null || row.capMiB === 0) item.capMiB = null;
    else {
      const cap = numberField(row.capMiB, `${label}.capMiB`, { required: true, min: 0, max: 1e7 });
      if (cap.error) return cap;
      item.capMiB = cap.value;
    }
    err = assign(item, 'nodeId', idField(row.nodeId, `${label}.nodeId`));
    if (err) return { error: err };
    err = assign(item, 'uptime', stringField(row.uptime, `${label}.uptime`, 40));
    if (err) return { error: err };
    out.push(item);
  }
  return { value: out };
}

function sanitizeCerts(list) {
  if (!Array.isArray(list)) return { error: 'certs must be an array' };
  if (list.length > 200) return { error: 'certs has too many entries' };
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const row = list[i];
    const label = `certs[${i}]`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) return { error: `${label} must be an object` };
    const extra = unknown(row, new Set(['id', 'name', 'kind', 'hosts', 'notAfter', 'issuer', 'autoRenew', 'note']), label);
    if (extra) return { error: extra };
    const item = {};
    let err = assign(item, 'id', idField(row.id, `${label}.id`));
    if (err) return { error: err };
    err = assign(item, 'name', stringField(row.name, `${label}.name`, 120, { required: true }));
    if (err) return { error: err };
    if (row.kind != null && row.kind !== '') {
      if (typeof row.kind !== 'string') return { error: `${label}.kind must be a string` };
      const kind = CERT_KINDS.get(row.kind.trim().toLowerCase());
      if (!kind) return { error: `${label}.kind must be letsencrypt, internal, or other` };
      item.kind = kind;
    } else item.kind = 'other';
    const hosts = takeStrings(row.hosts, `${label}.hosts`, { max: 40, itemMax: 120 });
    if (hosts.error) return hosts;
    if (hosts.value) item.hosts = hosts.value;
    const exp = isoField(row.notAfter, `${label}.notAfter`, { nullable: true });
    if (exp.error) return exp;
    item.notAfter = exp.value ?? null;
    err = assign(item, 'issuer', stringField(row.issuer, `${label}.issuer`, 80));
    if (err) return { error: err };
    const renew = boolField(row.autoRenew, `${label}.autoRenew`);
    if (renew.error) return renew;
    item.autoRenew = renew.value === true;
    err = assign(item, 'note', stringField(row.note, `${label}.note`, 180));
    if (err) return { error: err };
    out.push(item);
  }
  return { value: out };
}

function sanitizeEndpoints(list) {
  if (!Array.isArray(list)) return { error: 'endpoints must be an array' };
  if (list.length > 200) return { error: 'endpoints has too many entries' };
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const row = list[i];
    const label = `endpoints[${i}]`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) return { error: `${label} must be an object` };
    const extra = unknown(row, new Set(['service', 'hostname', 'nodeId', 'containers', 'port', 'exposure', 'health', 'note']), label);
    if (extra) return { error: extra };
    const item = {};
    let err = assign(item, 'service', stringField(row.service, `${label}.service`, 80, { required: true }));
    if (err) return { error: err };
    err = assign(item, 'hostname', stringField(row.hostname, `${label}.hostname`, 120));
    if (err) return { error: err };
    err = assign(item, 'nodeId', idField(row.nodeId, `${label}.nodeId`));
    if (err) return { error: err };
    const containers = takeStrings(row.containers, `${label}.containers`, { max: 20, itemMax: 80 });
    if (containers.error) return containers;
    if (containers.value) item.containers = containers.value;
    err = assign(item, 'port', numberField(row.port, `${label}.port`, { min: 1, max: 65535 }));
    if (err) return { error: err };
    err = assign(item, 'exposure', stringField(row.exposure, `${label}.exposure`, 80));
    if (err) return { error: err };
    err = assign(item, 'health', stringField(row.health, `${label}.health`, 40));
    if (err) return { error: err };
    err = assign(item, 'note', stringField(row.note, `${label}.note`, 180));
    if (err) return { error: err };
    out.push(item);
  }
  return { value: out };
}

function sanitizeTopology(topology) {
  if (!topology || typeof topology !== 'object' || Array.isArray(topology)) return { error: 'topology must be an object' };
  const extra = unknown(topology, new Set(['nodes', 'edges']), 'topology');
  if (extra) return { error: extra };
  if (!Array.isArray(topology.nodes)) return { error: 'topology.nodes must be an array' };
  if (topology.nodes.length > 80) return { error: 'topology.nodes has too many entries' };
  const nodes = [];
  const ids = new Set();
  for (let i = 0; i < topology.nodes.length; i++) {
    const row = topology.nodes[i];
    const label = `topology.nodes[${i}]`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) return { error: `${label} must be an object` };
    const extra = unknown(row, new Set(['id', 'label', 'layer', 'detail', 'status', 'containers']), label);
    if (extra) return { error: extra };
    const item = {};
    let err = assign(item, 'id', idField(row.id, `${label}.id`, { required: true }));
    if (err) return { error: err };
    if (ids.has(item.id)) return { error: `duplicate topology node "${item.id}"` };
    ids.add(item.id);
    err = assign(item, 'label', stringField(row.label, `${label}.label`, 60, { required: true }));
    if (err) return { error: err };
    if (typeof row.layer !== 'string' || !LAYERS.has(row.layer.trim().toLowerCase())) {
      return { error: `${label}.layer must be edge, proxy, core, apps, or host` };
    }
    item.layer = row.layer.trim().toLowerCase();
    err = assign(item, 'detail', stringField(row.detail, `${label}.detail`, 180));
    if (err) return { error: err };
    err = assign(item, 'status', stringField(row.status, `${label}.status`, 24));
    if (err) return { error: err };
    const containers = takeStrings(row.containers, `${label}.containers`, { max: 40, itemMax: 80 });
    if (containers.error) return containers;
    if (containers.value) item.containers = containers.value;
    nodes.push(item);
  }
  const edges = [];
  const rawEdges = topology.edges == null ? [] : topology.edges;
  if (!Array.isArray(rawEdges)) return { error: 'topology.edges must be an array' };
  if (rawEdges.length > 200) return { error: 'topology.edges has too many entries' };
  for (let i = 0; i < rawEdges.length; i++) {
    const row = rawEdges[i];
    const label = `topology.edges[${i}]`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) return { error: `${label} must be an object` };
    const extra = unknown(row, new Set(['from', 'to', 'label', 'dashed']), label);
    if (extra) return { error: extra };
    const item = {};
    let err = assign(item, 'from', idField(row.from, `${label}.from`, { required: true }));
    if (err) return { error: err };
    err = assign(item, 'to', idField(row.to, `${label}.to`, { required: true }));
    if (err) return { error: err };
    if (!ids.has(item.from) || !ids.has(item.to)) return { error: `${label} references an unknown node` };
    if (item.from === item.to) return { error: `${label} cannot link a node to itself` };
    err = assign(item, 'label', stringField(row.label, `${label}.label`, 40));
    if (err) return { error: err };
    const dashed = boolField(row.dashed, `${label}.dashed`);
    if (dashed.error) return dashed;
    if (dashed.value) item.dashed = true;
    edges.push(item);
  }
  return { value: { nodes, edges } };
}

function sanitizeWatchlist(list) {
  if (!Array.isArray(list)) return { error: 'watchlist must be an array' };
  if (list.length > 100) return { error: 'watchlist has too many entries' };
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const row = list[i];
    const label = `watchlist[${i}]`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) return { error: `${label} must be an object` };
    const extra = unknown(row, new Set(['id', 'title', 'status', 'priority', 'detail']), label);
    if (extra) return { error: extra };
    const item = {};
    let err = assign(item, 'id', idField(row.id, `${label}.id`));
    if (err) return { error: err };
    err = assign(item, 'title', stringField(row.title, `${label}.title`, 120, { required: true }));
    if (err) return { error: err };
    const statusKey = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
    const status = WATCH_STATUS.get(statusKey);
    if (!status) return { error: `${label}.status must be Deferred, Needs Window, Check Later, Optional, or Live` };
    item.status = status;
    if (row.priority != null && row.priority !== '') {
      if (typeof row.priority !== 'string') return { error: `${label}.priority must be a string` };
      const priority = PRIORITIES.get(row.priority.trim().toLowerCase());
      if (!priority) return { error: `${label}.priority must be high, med, low, or info` };
      item.priority = priority;
    }
    err = assign(item, 'detail', stringField(row.detail, `${label}.detail`, 240));
    if (err) return { error: err };
    out.push(item);
  }
  return { value: out };
}
