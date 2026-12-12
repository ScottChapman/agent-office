// Architecture & Ops drawer. Reads GET /api/architecture and draws the
// live snapshot. No snapshot yet: an empty state, not empty charts.
// Stack aliases match server/architecture.mjs.

const UP = new Set(['running', 'healthy', 'unhealthy', 'restarting', 'up']);
const STACK_ORDER = ['Coolify Core', 'PoC Stack', 'Other Apps'];
const LAYER_ORDER = ['edge', 'proxy', 'core', 'apps', 'host'];
const LAYER_TITLE = { edge: 'Edge', proxy: 'Proxy', core: 'Coolify Core', apps: 'Managed Apps', host: 'Host & Linode' };
const LAYER_SETS = {
  all: null,
  edge: new Set(['edge', 'proxy', 'core']),
  apps: new Set(['apps']),
  host: new Set(['host']),
};
const KIND_LABEL = { letsencrypt: "Let's Encrypt", internal: 'Internal CA', other: 'Other' };
const WATCH_TONE = { Live: 'ok', 'Needs Window': 'bad', Deferred: 'idle', 'Check Later': 'warn', Optional: 'faint' };
const SVG_NS = 'http://www.w3.org/2000/svg';

export const FALLBACK_TOPOLOGY = {
  nodes: [
    { id: 'dns', label: 'Linode DNS', layer: 'edge', detail: 'scottchapman.us · chapman.us' },
    { id: 'firewall', label: 'Cloud Firewall', layer: 'edge', detail: 'coolify-fw · 80/443 public' },
    { id: 'tailscale', label: 'Tailscale', layer: 'edge', detail: 'tail9d5909.ts.net' },
    { id: 'proxy', label: 'coolify-proxy', layer: 'proxy', detail: "Traefik v3.7 · Let's Encrypt" },
    { id: 'coolify-core', label: 'Coolify Core', layer: 'core', detail: 'coolify · db · redis · sentinel' },
    { id: 'steward', label: 'Steward', layer: 'apps', detail: 'steward.chapman.us' },
    { id: 'office', label: 'Agent Office', layer: 'apps', detail: 'office.scottchapman.us' },
    { id: 'fw-mcp', label: 'Firewalla MCP', layer: 'apps', detail: 'fw-mcp.scottchapman.us' },
    { id: 'observability', label: 'Observability', layer: 'apps', detail: 'grafana.scottchapman.us' },
    { id: 'poc-auth', label: 'PoC Auth', layer: 'apps', detail: 'oauth2-proxy · Google' },
    { id: 'poc-stack', label: 'Jumpbox PoC', layer: 'apps', detail: 'temporal · jenkins · worker' },
    { id: 'host-os', label: 'Host OS & Timers', layer: 'host', detail: 'Ubuntu 24.04 · 10m reporter' },
    { id: 'linode-storage', label: 'Linode Storage', layer: 'host', detail: 'volumes · images · backups' },
  ],
  edges: [
    { from: 'dns', to: 'firewall' },
    { from: 'firewall', to: 'proxy' },
    { from: 'tailscale', to: 'host-os' },
    { from: 'proxy', to: 'coolify-core' },
    { from: 'proxy', to: 'steward' },
    { from: 'proxy', to: 'office' },
    { from: 'proxy', to: 'fw-mcp' },
    { from: 'proxy', to: 'observability' },
    { from: 'proxy', to: 'poc-auth' },
    { from: 'poc-auth', to: 'poc-stack' },
    { from: 'poc-stack', to: 'observability', label: 'OTLP' },
    { from: 'host-os', to: 'linode-storage' },
    { from: 'poc-stack', to: 'linode-storage', label: 'volumes', dashed: true },
  ],
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function canonicalStack(stack) {
  const key = String(stack || '').trim().toLowerCase().replace(/[_-]+/g, ' ');
  if (key === 'coolify' || key === 'coolify core' || key === 'core') return 'Coolify Core';
  if (key === 'poc' || key === 'poc stack' || key === 'jumpbox' || key === 'jumpbox poc') return 'PoC Stack';
  if (!key || key === 'other' || key === 'other apps' || key === 'apps') return 'Other Apps';
  return String(stack).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
}

export function formatUsd(n) {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  const digits = Math.abs(v - Math.round(v)) < 0.001 ? 0 : 2;
  return '$' + v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: 2 });
}

export function formatMiB(n) {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  const v = Math.round(Number(n) * 10) / 10;
  return v.toLocaleString('en-US', { maximumFractionDigits: 1 });
}

function formatPct(n) {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  return `${Number(n).toLocaleString('en-US', { maximumFractionDigits: 1 })}%`;
}

function formatStamp(iso) {
  const t = Date.parse(iso || '');
  if (Number.isNaN(t)) return '';
  return new Date(t).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function ago(iso, now = Date.now()) {
  const t = Date.parse(iso || '');
  if (Number.isNaN(t)) return '';
  const s = Math.max(0, (now - t) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function dayLabel(days) {
  if (days == null || !Number.isFinite(days)) return '—';
  if (days < 0) return 'expired';
  if (days === 0) return 'today';
  if (days === 1) return '1 day';
  return `${days}d`;
}

export function earliestCert(certs, now = Date.now()) {
  if (!Array.isArray(certs)) return null;
  let best = null;
  for (const cert of certs) {
    const t = Date.parse(cert?.notAfter || '');
    if (Number.isNaN(t)) continue;
    if (!best || t < best.t) best = { t, cert };
  }
  if (!best) return null;
  return {
    name: best.cert.name || 'Certificate',
    notAfter: new Date(best.t).toISOString(),
    days: Math.floor((best.t - now) / 86400000),
  };
}

export function summarize(snapshot, now = Date.now()) {
  const ram = snapshot?.host?.ram || {};
  const ramUsedPercent = ram.totalMiB > 0 && ram.usedMiB != null
    ? Math.round((ram.usedMiB / ram.totalMiB) * 1000) / 10
    : null;
  const containers = Array.isArray(snapshot?.containers) ? snapshot.containers : [];
  const containersUp = containers.filter((c) => UP.has(String(c.status || '').toLowerCase())).length;
  const costs = Array.isArray(snapshot?.costs) ? snapshot.costs : [];
  const spendFromCosts = costs.reduce((sum, c) => sum + (Number(c.monthlyUsd) || 0), 0);
  const spendUsd = costs.length
    ? Math.round(spendFromCosts * 100) / 100
    : (snapshot?.budget?.estimatedUsd != null ? Math.round(Number(snapshot.budget.estimatedUsd) * 100) / 100 : null);
  const budgetUsd = snapshot?.budget?.monthlyUsd != null ? Math.round(Number(snapshot.budget.monthlyUsd) * 100) / 100 : null;
  const headroomUsd = spendUsd != null && budgetUsd != null ? Math.round((budgetUsd - spendUsd) * 100) / 100 : null;
  return {
    ramUsedPercent,
    ramUsedMiB: ram.usedMiB ?? null,
    ramTotalMiB: ram.totalMiB ?? null,
    containersUp,
    containersTotal: containers.length,
    spendUsd,
    budgetUsd,
    headroomUsd,
    earliestCert: earliestCert(snapshot?.certs, now),
  };
}

export function memoryByStack(containers) {
  const groups = new Map();
  for (const c of containers || []) {
    const stack = canonicalStack(c.stack);
    if (!groups.has(stack)) groups.set(stack, { stack, ramMiB: 0, capMiB: 0, uncapped: 0, count: 0 });
    const group = groups.get(stack);
    group.ramMiB += Number(c.ramMiB) || 0;
    group.count += 1;
    if (c.capMiB == null) group.uncapped += 1;
    else group.capMiB += Number(c.capMiB) || 0;
  }
  for (const group of groups.values()) {
    group.ramMiB = Math.round(group.ramMiB * 10) / 10;
    group.capMiB = Math.round(group.capMiB * 10) / 10;
  }
  return [...groups.values()].sort((a, b) => {
    const ai = STACK_ORDER.indexOf(a.stack);
    const bi = STACK_ORDER.indexOf(b.stack);
    if (ai !== -1 || bi !== -1) return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    return a.stack.localeCompare(b.stack);
  });
}

export function filterContainers(containers, bucket) {
  return (containers || []).filter((c) => {
    const stack = canonicalStack(c.stack);
    if (!bucket || bucket === 'all') return true;
    if (bucket === 'core') return stack === 'Coolify Core';
    if (bucket === 'poc') return stack === 'PoC Stack';
    return stack !== 'Coolify Core' && stack !== 'PoC Stack';
  });
}

export function sortedCerts(certs) {
  return [...(certs || [])].sort((a, b) => {
    const ta = Date.parse(a?.notAfter || '');
    const tb = Date.parse(b?.notAfter || '');
    if (Number.isNaN(ta) && Number.isNaN(tb)) return 0;
    if (Number.isNaN(ta)) return 1;
    if (Number.isNaN(tb)) return -1;
    return ta - tb;
  });
}

function statusTone(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'healthy' || s === 'running' || s === 'up') return 'ok';
  if (s === 'unhealthy' || s === 'restarting' || s === 'starting') return 'warn';
  if (s === 'exited' || s === 'dead' || s === 'stopped' || s === 'oom') return 'bad';
  return 'idle';
}

function healthTone(health) {
  const s = String(health || '');
  if (/^[23]\d\d/.test(s)) return 'ok';
  if (/^401/.test(s)) return 'warn';
  if (/^[45]\d\d|fail|down|nxdomain/i.test(s)) return 'bad';
  return 'idle';
}

function resolveTopology(snapshot) {
  const posted = snapshot?.topology;
  if (posted?.nodes?.length) return posted;
  return FALLBACK_TOPOLOGY;
}

function relatedContainers(node, containers) {
  const names = new Set(node.containers || []);
  return (containers || []).filter((c) => c.nodeId === node.id || names.has(c.name));
}

function relatedEndpoints(node, endpoints) {
  const names = new Set(node.containers || []);
  return (endpoints || []).filter((e) => e.nodeId === node.id || (e.containers || []).some((name) => names.has(name)));
}

function nodeTone(node, containers) {
  const posted = String(node.status || '').toLowerCase();
  if (posted === 'ok' || posted === 'live') return 'ok';
  if (posted === 'warn' || posted === 'warning') return 'warn';
  if (posted === 'down' || posted === 'bad') return 'bad';
  const list = relatedContainers(node, containers);
  if (!list.length) return 'idle';
  if (list.some((c) => statusTone(c.status) === 'bad')) return 'bad';
  if (list.some((c) => statusTone(c.status) === 'warn')) return 'warn';
  if (list.some((c) => statusTone(c.status) === 'ok')) return 'ok';
  return 'idle';
}

function bars(rows, { value, ghost, scale, caption }) {
  const max = Math.max(scale || 0, 1);
  return `<div class="arch-bars">${rows.map((row) => {
    const live = Math.max(0, Math.min(100, (value(row) / max) * 100));
    const cap = ghost?.(row);
    const ghostWidth = cap != null ? Math.max(0, Math.min(100, (cap / max) * 100)) : 0;
    return `<div class="arch-bar-row">
      <div class="arch-bar-label"><span>${esc(row.label)}</span><span>${esc(caption(row))}</span></div>
      <div class="arch-bar-track" role="img" aria-label="${esc(row.label)} ${esc(caption(row))}">
        ${ghostWidth ? `<i class="ghost" style="width:${ghostWidth}%"></i>` : ''}
        <i style="width:${live}%"></i>
      </div>
    </div>`;
  }).join('')}</div>`;
}

function kpiCards(summary) {
  const ramWarn = summary.ramUsedPercent >= 90 ? 'bad' : summary.ramUsedPercent >= 80 ? 'warn' : '';
  const spendWarn = summary.headroomUsd == null ? '' : summary.headroomUsd < 0 ? 'bad' : (summary.budgetUsd > 0 && summary.headroomUsd / summary.budgetUsd < 0.1) ? 'warn' : '';
  const certDays = summary.earliestCert?.days;
  const certWarn = certDays == null ? '' : certDays < 7 ? 'bad' : certDays < 30 ? 'warn' : '';
  const spendMain = summary.spendUsd == null ? '—' : formatUsd(summary.spendUsd);
  const spendSub = summary.budgetUsd == null
    ? 'Budget not in snapshot'
    : summary.headroomUsd == null
      ? `Budget ${formatUsd(summary.budgetUsd)}`
      : summary.headroomUsd < 0
        ? `${formatUsd(Math.abs(summary.headroomUsd))} over ${formatUsd(summary.budgetUsd)}`
        : `of ${formatUsd(summary.budgetUsd)} · ${formatUsd(summary.headroomUsd)} left`;
  const certMain = summary.earliestCert ? formatStamp(summary.earliestCert.notAfter) : '—';
  const certSub = summary.earliestCert
    ? `${summary.earliestCert.name} · ${dayLabel(summary.earliestCert.days)}`
    : 'No dated certificate';
  const ramSub = summary.ramUsedMiB != null && summary.ramTotalMiB
    ? `${formatMiB(summary.ramUsedMiB)} of ${formatMiB(summary.ramTotalMiB)} MiB`
    : 'Host RAM not in snapshot';
  const upSub = summary.containersTotal
    ? `of ${summary.containersTotal} reported`
    : 'No containers in snapshot';
  return `<div class="arch-kpis">
    <article class="arch-kpi ${ramWarn}"><span>Host RAM used</span><strong>${esc(formatPct(summary.ramUsedPercent))}</strong><small>${esc(ramSub)}</small></article>
    <article class="arch-kpi"><span>Containers up</span><strong>${summary.containersTotal ? esc(String(summary.containersUp)) : '—'}</strong><small>${esc(upSub)}</small></article>
    <article class="arch-kpi ${spendWarn}"><span>Est. monthly spend</span><strong>${esc(spendMain)}</strong><small>${esc(spendSub)}</small></article>
    <article class="arch-kpi ${certWarn}"><span>Earliest cert expiry</span><strong class="arch-kpi-date">${esc(certMain)}</strong><small>${esc(certSub)}</small></article>
  </div>`;
}

function seg(buttons, current, attr) {
  return `<div class="arch-seg" role="radiogroup">${buttons.map(([id, label]) =>
    `<button type="button" role="radio" aria-checked="${current === id}" data-arch-${attr}="${esc(id)}">${esc(label)}</button>`).join('')}</div>`;
}

function topologyHtml(snapshot, layer, selected) {
  const topology = resolveTopology(snapshot);
  const fallback = !(snapshot.topology?.nodes?.length);
  const allow = LAYER_SETS[layer] || null;
  const visible = topology.nodes.filter((n) => !allow || allow.has(n.layer));
  const visibleIds = new Set(visible.map((n) => n.id));
  const columns = LAYER_ORDER
    .map((id) => ({ id, title: LAYER_TITLE[id], nodes: visible.filter((n) => n.layer === id) }))
    .filter((col) => col.nodes.length);
  const cols = columns.map((col) => `<section class="arch-col"><h3>${esc(col.title)}</h3>${col.nodes.map((node) => {
    const list = relatedContainers(node, snapshot.containers);
    const ram = list.reduce((sum, c) => sum + (Number(c.ramMiB) || 0), 0);
    const meta = list.length ? `${list.length} · ${formatMiB(ram)} MiB` : '';
    const on = selected === node.id;
    return `<button type="button" class="arch-node ${on ? 'on' : ''}" data-layer="${esc(node.layer)}" data-arch-node="${esc(node.id)}" aria-pressed="${on}">
      <strong><i class="arch-dot ${nodeTone(node, snapshot.containers)}"></i>${esc(node.label)}</strong>
      ${node.detail ? `<span class="arch-node-detail">${esc(node.detail)}</span>` : ''}
      ${meta ? `<span class="arch-node-meta">${esc(meta)}</span>` : ''}
    </button>`;
  }).join('')}</section>`).join('');
  const legend = LAYER_ORDER.map((id) => `<span><i data-layer="${id}"></i>${esc(LAYER_TITLE[id])}</span>`).join('');
  const note = fallback
    ? '<p class="arch-note">Standard coolify-host map. Containers and endpoints in the snapshot attach to these nodes by <code>nodeId</code>.</p>'
    : '';
  const selectedNode = visibleIds.has(selected) ? topology.nodes.find((n) => n.id === selected) : null;
  return `<div class="arch-toolbar">
    ${seg([['all', 'Full Stack'], ['edge', 'Edge & Coolify Core'], ['apps', 'Managed Apps'], ['host', 'Host OS & Linode']], layer, 'layer')}
  </div>
  <div class="arch-legend">${legend}</div>
  ${note}
  <div class="arch-map"><div class="arch-map-canvas" id="arch-map">
    <svg class="arch-edges" aria-hidden="true"></svg>
    <div class="arch-cols" style="grid-template-columns:repeat(${Math.max(columns.length, 1)},minmax(0,1fr))">${cols || '<p class="arch-empty-inline">Nothing in this layer.</p>'}</div>
  </div></div>
  ${selectedNode ? nodeDetail(selectedNode, snapshot) : '<p class="arch-note">Select a node for its containers, endpoints, and host detail.</p>'}`;
}

function nodeDetail(node, snapshot) {
  const containers = relatedContainers(node, snapshot.containers);
  const endpoints = relatedEndpoints(node, snapshot.endpoints);
  const hostBits = hostDetail(node, snapshot.host);
  const containerRows = containers.length ? `<h4>Containers</h4><ul class="arch-detail-list">${containers.map((c) =>
    `<li><span><b>${esc(c.name)}</b>${c.image ? `<small>${esc(c.image)}</small>` : ''}</span><span>${esc(formatMiB(c.ramMiB))} MiB</span><span>${c.capMiB == null ? 'Uncapped' : `${esc(formatMiB(c.capMiB))} MiB`}</span><span class="arch-badge ${statusTone(c.status)}">${esc(c.status || 'running')}</span></li>`).join('')}</ul>` : '';
  const endpointRows = endpoints.length ? `<h4>Endpoints</h4><ul class="arch-detail-list">${endpoints.map((e) =>
    `<li><span><b>${esc(e.service)}</b>${e.hostname ? `<small>${esc(e.hostname)}</small>` : ''}</span><span>${e.port ? `:${esc(String(e.port))}` : ''}</span><span>${esc(e.exposure || '')}</span>${e.health ? `<span class="arch-badge ${healthTone(e.health)}">${esc(e.health)}</span>` : ''}</li>`).join('')}</ul>` : '';
  const empty = !hostBits && !containerRows && !endpointRows ? '<p class="arch-empty-inline">No live detail is linked to this node yet.</p>' : '';
  return `<section class="arch-detail"><header><h3>${esc(node.label)}</h3>${node.detail ? `<p>${esc(node.detail)}</p>` : ''}</header>${hostBits}${containerRows}${endpointRows}${empty}</section>`;
}

function hostDetail(node, host) {
  if (!host) return '';
  const bits = [];
  if (node.id === 'tailscale' && host.tailscale) {
    const ts = host.tailscale;
    bits.push(['Tailscale', [ts.name, ts.ip, ts.tailnet, ts.version && `v${ts.version}`].filter(Boolean).join(' · ')]);
  }
  if (node.id === 'firewall' && host.firewall) bits.push(['Firewall', host.firewall]);
  if (node.id === 'host-os') {
    if (host.os || host.kernel) bits.push(['OS', [host.os, host.kernel].filter(Boolean).join(' · ')]);
    if (host.cpu || host.uptime) bits.push(['Host', [host.cpu, host.uptime && `up ${host.uptime}`].filter(Boolean).join(' · ')]);
    if (host.load?.length) bits.push(['Load', host.load.join(' / ')]);
    if (host.ram?.totalMiB) bits.push(['RAM', `${formatMiB(host.ram.usedMiB)} / ${formatMiB(host.ram.totalMiB)} MiB used`]);
    if (host.disk?.totalGB) bits.push(['Disk', `${host.disk.mount || '/'} ${host.disk.usedGB ?? '—'} / ${host.disk.totalGB} GB`]);
    if (host.rebootRequired) bits.push(['Maintenance', 'Reboot required']);
  }
  if (node.id === 'linode-storage') {
    for (const vol of host.volumes || []) {
      bits.push([vol.name, [vol.mount, vol.sizeGB != null && `${vol.sizeGB} GB`, vol.usedPercent != null && `${vol.usedPercent}% used`].filter(Boolean).join(' · ')]);
    }
    for (const image of host.images || []) {
      bits.push([image.name, [image.stage, image.sizeMB != null && `${formatMiB(image.sizeMB)} MB`, image.note].filter(Boolean).join(' · ')]);
    }
  }
  if (!bits.length) return '';
  return `<h4>Host</h4><ul class="arch-kv">${bits.map(([k, v]) => `<li><span>${esc(k)}</span><b>${esc(v)}</b></li>`).join('')}</ul>`;
}

function containersHtml(snapshot, stack) {
  const all = snapshot.containers || [];
  if (!all.length) return '<p class="arch-empty-inline">No containers in this snapshot.</p>';
  const groups = memoryByStack(all);
  const scale = Math.max(...groups.map((g) => g.ramMiB), 1);
  const chart = bars(groups.map((g) => ({ ...g, label: g.stack })), {
    value: (g) => g.ramMiB,
    ghost: (g) => (!g.uncapped && g.capMiB > 0 && g.capMiB <= scale ? g.capMiB : null),
    scale,
    caption: (g) => g.uncapped
      ? `${formatMiB(g.ramMiB)} MiB live · ${g.uncapped} uncapped`
      : `${formatMiB(g.ramMiB)} / ${formatMiB(g.capMiB)} MiB`,
  });
  const rows = filterContainers(all, stack).slice().sort((a, b) => (b.ramMiB || 0) - (a.ramMiB || 0));
  const live = Math.round(all.reduce((sum, c) => sum + (Number(c.ramMiB) || 0), 0) * 10) / 10;
  const capped = all.filter((c) => c.capMiB != null);
  const capSum = Math.round(capped.reduce((sum, c) => sum + Number(c.capMiB), 0) * 10) / 10;
  const uncapped = all.length - capped.length;
  const table = rows.length ? `<div class="arch-table-wrap"><table class="arch-table">
    <thead><tr><th>Container</th><th>Stack</th><th>Live RAM (MiB)</th><th>Cap (MiB)</th><th>Status</th></tr></thead>
    <tbody>${rows.map((c) => `<tr>
      <td>${esc(c.name)}${c.image ? `<small>${esc(c.image)}</small>` : ''}</td>
      <td>${esc(canonicalStack(c.stack))}</td>
      <td class="num">${esc(formatMiB(c.ramMiB))}</td>
      <td class="num">${c.capMiB == null ? 'Uncapped' : esc(formatMiB(c.capMiB))}</td>
      <td><span class="arch-badge ${statusTone(c.status)}">${esc(c.status || 'running')}</span></td>
    </tr>`).join('')}</tbody>
  </table></div>` : '<p class="arch-empty-inline">No containers in this stack.</p>';
  return `<h3 class="arch-section">Memory by stack</h3>
    ${chart}
    <p class="arch-note">Live ${esc(formatMiB(live))} MiB across ${all.length} containers${capped.length ? ` · capped ceiling ${esc(formatMiB(capSum))} MiB` : ''}${uncapped ? ` · ${uncapped} uncapped` : ''}.</p>
    <div class="arch-toolbar">
      ${seg([['all', 'All'], ['core', 'Coolify Core'], ['poc', 'PoC Stack'], ['other', 'Other Apps']], stack, 'stack')}
      <span class="arch-count">${rows.length} shown</span>
    </div>
    ${table}`;
}

function costHtml(snapshot) {
  const costs = snapshot.costs || [];
  const summary = summarize(snapshot);
  let spend = '';
  if (!costs.length && summary.spendUsd == null) spend = '<p class="arch-empty-inline">No cost lines in this snapshot.</p>';
  else {
    const budget = summary.budgetUsd;
    const scale = Math.max(budget || 0, ...costs.map((c) => Number(c.monthlyUsd) || 0), 1);
    const chart = costs.length ? bars(costs.map((c) => ({ ...c, label: c.label })), {
      value: (c) => Number(c.monthlyUsd) || 0,
      scale,
      caption: (c) => formatUsd(c.monthlyUsd),
    }) : '';
    const pct = budget > 0 && summary.spendUsd != null ? Math.max(0, Math.min(100, (summary.spendUsd / budget) * 100)) : null;
    const over = summary.headroomUsd != null && summary.headroomUsd < 0;
    const meter = pct == null ? '' : `<div class="arch-meter" role="img" aria-label="${esc(formatUsd(summary.spendUsd))} of ${esc(formatUsd(budget))} budget">
      <i class="${over ? 'bad' : ''}" style="width:${over ? 100 : pct}%"></i></div>
      <p class="arch-note">${esc(formatUsd(summary.spendUsd))} estimated${budget != null ? ` of ${esc(formatUsd(budget))} budget` : ''}${summary.headroomUsd == null ? '' : over ? ` · ${esc(formatUsd(Math.abs(summary.headroomUsd)))} over` : ` · ${esc(formatUsd(summary.headroomUsd))} headroom`}.</p>`;
    const details = costs.some((c) => c.detail) ? `<ul class="arch-kv">${costs.map((c) => `<li><span>${esc(c.label)}</span><b>${esc(c.detail || formatUsd(c.monthlyUsd))}</b></li>`).join('')}</ul>` : '';
    spend = `${meter}${chart}${details}`;
  }
  const certs = sortedCerts(snapshot.certs);
  const certTable = certs.length ? `<div class="arch-table-wrap"><table class="arch-table">
    <thead><tr><th>Certificate</th><th>Kind</th><th>Expires</th><th>In</th><th>Renewal</th></tr></thead>
    <tbody>${certs.map((cert) => {
      const t = Date.parse(cert.notAfter || '');
      const days = Number.isNaN(t) ? null : Math.floor((t - Date.now()) / 86400000);
      const tone = days == null ? 'idle' : days < 0 ? 'bad' : days < 30 ? 'warn' : 'ok';
      const hosts = cert.hosts?.length ? `<small>${esc(cert.hosts.slice(0, 3).join(', '))}${cert.hosts.length > 3 ? ` +${cert.hosts.length - 3}` : ''}</small>` : '';
      return `<tr>
        <td>${esc(cert.name)}${hosts}${cert.note ? `<small>${esc(cert.note)}</small>` : ''}</td>
        <td>${esc(KIND_LABEL[cert.kind] || cert.kind || 'Other')}</td>
        <td>${cert.notAfter ? esc(formatStamp(cert.notAfter)) : 'None'}</td>
        <td><span class="arch-badge ${tone}">${esc(dayLabel(days))}</span></td>
        <td>${cert.autoRenew ? 'Auto' : 'Manual'}</td>
      </tr>`;
    }).join('')}</tbody></table></div>` : '<p class="arch-empty-inline">No certificates in this snapshot.</p>';
  const watch = snapshot.watchlist || [];
  const watchList = watch.length ? `<ul class="arch-watch">${watch.map((item) =>
    `<li><div><b>${esc(item.title)}</b>${item.detail ? `<p>${esc(item.detail)}</p>` : ''}</div><span class="arch-badge ${WATCH_TONE[item.status] || 'idle'}">${esc(item.status)}</span></li>`).join('')}</ul>`
    : '<p class="arch-empty-inline">No watchlist items in this snapshot.</p>';
  return `<h3 class="arch-section">Monthly spend</h3>${spend}
    <h3 class="arch-section">TLS certificates</h3>${certTable}
    <h3 class="arch-section">Watchlist</h3>${watchList}`;
}

function emptyState() {
  return `<div class="arch-empty">
    <h3>No architecture snapshot yet</h3>
    <p>The topology map, memory chart, and cost tables appear after the first snapshot is stored.</p>
    <code>POST /api/architecture</code>
    <p>When <code>OFFICE_TOKEN</code> is set, send <code>Authorization: Bearer $OFFICE_TOKEN</code>. The infra reporter posts about every 10 minutes.</p>
  </div>`;
}

export function mountArchitecture() {
  const btn = document.getElementById('arch-btn');
  if (!btn || document.getElementById('arch-drawer')) return;

  const drawer = document.createElement('div');
  drawer.id = 'arch-drawer';
  drawer.className = 'arch-drawer';
  drawer.hidden = true;
  drawer.innerHTML = `<div class="arch-backdrop" data-arch-close></div>
    <div class="arch-panel" role="dialog" aria-modal="true" aria-labelledby="arch-title">
      <header class="arch-head">
        <div class="arch-head-copy">
          <h2 id="arch-title">Architecture &amp; Ops</h2>
          <p id="arch-sub" class="arch-sub"></p>
          <p id="arch-updated" class="arch-updated"></p>
        </div>
        <div class="arch-head-actions">
          <button type="button" class="arch-text-btn" id="arch-refresh">Refresh</button>
          <button type="button" class="arch-text-btn" id="arch-close" data-arch-close>Close</button>
        </div>
      </header>
      <div class="arch-scroll" id="arch-scroll" tabindex="-1"></div>
    </div>`;
  document.body.appendChild(drawer);

  const state = {
    loading: false,
    error: null,
    record: null,
    tab: 'topology',
    layer: 'all',
    stack: 'all',
    selected: null,
    seq: 0,
    renderSeq: 0,
    poll: null,
    lastFocus: null,
    edges: [],
    observer: null,
    seen: '',
  };

  const sub = drawer.querySelector('#arch-sub');
  const updated = drawer.querySelector('#arch-updated');
  const scroll = drawer.querySelector('#arch-scroll');

  const snapshotOf = () => (state.record && state.record.snapshot && typeof state.record.snapshot === 'object' ? state.record.snapshot : null);

  function header() {
    const snapshot = snapshotOf();
    if (!snapshot) {
      sub.textContent = state.loading ? 'Loading snapshot…' : 'Waiting for POST /api/architecture';
    } else {
      const host = snapshot.host || {};
      const bits = [host.name, host.plan, host.region, host.ipv4].filter(Boolean);
      const source = snapshot.generatedBy ? ` · <span class="arch-nowrap">${esc(snapshot.generatedBy)}</span>` : '';
      sub.innerHTML = `${esc(bits.join(' · ') || 'Latest snapshot')}${source}`;
    }
    if (state.record?.receivedAt) {
      const captured = snapshot?.capturedAt ? ` · captured ${formatStamp(snapshot.capturedAt)}` : '';
      updated.textContent = `Last updated ${ago(state.record.receivedAt)} · ${formatStamp(state.record.receivedAt)}${captured}`;
    } else updated.textContent = state.error === 'stale' ? 'Refresh failed' : 'Not received yet';
  }

  function bodyHtml() {
    if (state.loading && !state.record) return '<p class="arch-empty-inline">Loading architecture snapshot…</p>';
    if (state.error === 'locked') return '<div class="arch-empty"><h3>Office is locked</h3><p>Sign in, then open Architecture again.</p></div>';
    if (state.error === 'load') return '<div class="arch-empty"><h3>Couldn’t load the snapshot</h3><p>GET /api/architecture did not answer.</p><button type="button" class="arch-text-btn" data-arch-retry>Retry</button></div>';
    const snapshot = snapshotOf();
    if (!snapshot) return emptyState();
    const summary = summarize(snapshot);
    const tabs = `<div class="arch-tabs" role="tablist" aria-label="Architecture sections">
      ${[['topology', 'Topology Map'], ['containers', 'Containers & RAM'], ['cost', 'Cost, Certs & Watchlist']].map(([id, label]) =>
        `<button type="button" role="tab" aria-selected="${state.tab === id}" data-arch-tab="${id}">${label}</button>`).join('')}
    </div>`;
    const stale = state.error === 'stale' ? '<p class="arch-banner">Couldn’t refresh. Showing the last snapshot.</p>' : '';
    let panel = '';
    if (state.tab === 'containers') panel = containersHtml(snapshot, state.stack);
    else if (state.tab === 'cost') panel = costHtml(snapshot);
    else panel = topologyHtml(snapshot, state.layer, state.selected);
    return `${stale}${kpiCards(summary)}${tabs}<div class="arch-panel-body" role="tabpanel">${panel}</div>`;
  }

  function drawEdges() {
    const map = document.getElementById('arch-map');
    if (!map || drawer.hidden || state.tab !== 'topology') return;
    const svg = map.querySelector('.arch-edges');
    if (!svg) return;
    const box = map.getBoundingClientRect();
    if (box.width < 8 || box.height < 8) return;
    const accent = getComputedStyle(drawer.querySelector('.arch-panel')).getPropertyValue('--arch-accent').trim() || '#5b6cf0';
    const muted = getComputedStyle(drawer.querySelector('.arch-panel')).getPropertyValue('--arch-faint').trim() || '#8a93a3';
    svg.setAttribute('viewBox', `0 0 ${box.width} ${box.height}`);
    svg.setAttribute('width', String(box.width));
    svg.setAttribute('height', String(box.height));
    svg.replaceChildren();
    const pos = new Map();
    for (const node of map.querySelectorAll('[data-arch-node]')) {
      const rect = node.getBoundingClientRect();
      pos.set(node.dataset.archNode, {
        left: rect.left - box.left,
        right: rect.right - box.left,
        cy: rect.top - box.top + rect.height / 2,
        rightEdge: rect.right - box.left,
      });
    }
    for (const edge of state.edges) {
      const a = pos.get(edge.from);
      const b = pos.get(edge.to);
      if (!a || !b) continue;
      const forward = b.left >= a.right - 8;
      const x1 = forward ? a.right : a.rightEdge;
      const x2 = forward ? b.left : b.rightEdge;
      const y1 = a.cy;
      const y2 = b.cy;
      const path = document.createElementNS(SVG_NS, 'path');
      let d;
      if (forward) {
        const mx = (x1 + x2) / 2;
        d = `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
      } else {
        const ox = Math.max(x1, x2) + 16;
        d = `M ${x1} ${y1} C ${ox} ${y1}, ${ox} ${y2}, ${x2} ${y2}`;
      }
      const hot = state.selected && (state.selected === edge.from || state.selected === edge.to);
      path.setAttribute('d', d);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', accent);
      path.setAttribute('stroke-opacity', hot ? '0.95' : '0.38');
      path.setAttribute('stroke-width', hot ? '2' : '1.25');
      path.setAttribute('stroke-linecap', 'round');
      if (edge.dashed) path.setAttribute('stroke-dasharray', '4 4');
      svg.appendChild(path);
      if (edge.label) {
        const mid = path.getPointAtLength(path.getTotalLength() / 2);
        const text = document.createElementNS(SVG_NS, 'text');
        text.setAttribute('x', String(mid.x + 6));
        text.setAttribute('y', String(mid.y - 6));
        text.setAttribute('fill', muted);
        text.setAttribute('font-size', '10');
        text.textContent = edge.label;
        svg.appendChild(text);
      }
    }
  }

  function watchMap() {
    state.observer?.disconnect();
    const map = document.getElementById('arch-map');
    if (!map || typeof ResizeObserver === 'undefined') return;
    state.observer = new ResizeObserver(() => drawEdges());
    state.observer.observe(map);
  }

  function render() {
    const snapshot = snapshotOf();
    const topology = snapshot ? resolveTopology(snapshot) : null;
    if (state.selected && (!topology || !topology.nodes.some((n) => n.id === state.selected))) state.selected = null;
    if (topology && state.selected) {
      const allow = LAYER_SETS[state.layer];
      const node = topology.nodes.find((n) => n.id === state.selected);
      if (allow && node && !allow.has(node.layer)) state.selected = null;
    }
    state.edges = topology && state.tab === 'topology'
      ? topology.edges.filter((e) => {
        const allow = LAYER_SETS[state.layer];
        if (!allow) return true;
        const from = topology.nodes.find((n) => n.id === e.from);
        const to = topology.nodes.find((n) => n.id === e.to);
        return from && to && allow.has(from.layer) && allow.has(to.layer);
      })
      : [];
    header();
    const active = document.activeElement;
    const prev = scroll.dataset.tab;
    const top = prev === state.tab ? scroll.scrollTop : 0;
    scroll.innerHTML = bodyHtml();
    scroll.dataset.tab = state.tab;
    scroll.scrollTop = top;
    restoreFocus(active);
    btn.classList.toggle('on', !drawer.hidden);
    btn.setAttribute('aria-expanded', String(!drawer.hidden));
    const token = ++state.renderSeq;
    if (!drawer.hidden && state.tab === 'topology' && snapshot) {
      requestAnimationFrame(() => {
        if (token !== state.renderSeq) return;
        drawEdges();
        watchMap();
      });
    } else state.observer?.disconnect();
  }

  async function refresh() {
    const mine = ++state.seq;
    if (!state.record) state.loading = true;
    try {
      const res = await fetch('/api/architecture', { cache: 'no-store', headers: { Accept: 'application/json' } });
      if (mine !== state.seq) return;
      if (res.status === 401) {
        state.error = 'locked';
      } else if (!res.ok) {
        throw new Error(String(res.status));
      } else {
        const data = await res.json();
        if (mine !== state.seq) return;
        state.record = {
          snapshot: data && typeof data.snapshot === 'object' ? data.snapshot : null,
          receivedAt: data?.receivedAt || null,
        };
        state.error = null;
      }
    } catch {
      if (mine !== state.seq) return;
      state.error = state.record?.snapshot ? 'stale' : 'load';
    } finally {
      if (mine === state.seq) state.loading = false;
    }
    const sig = JSON.stringify(state.record) + String(state.error);
    if (sig !== state.seen) {
      state.seen = sig;
      render();
    } else header();
  }

  function restoreFocus(active) {
    if (!active || !drawer.contains(active)) return;
    const pairs = [['archNode', 'data-arch-node'], ['archTab', 'data-arch-tab'], ['archLayer', 'data-arch-layer'], ['archStack', 'data-arch-stack']];
    for (const [key, attr] of pairs) {
      const value = active.dataset?.[key];
      if (!value) continue;
      scroll.querySelector(`[${attr}="${CSS.escape(value)}"]`)?.focus();
      return;
    }
  }

  function open() {
    state.lastFocus = document.activeElement;
    drawer.hidden = false;
    document.body.classList.add('arch-open');
    if (!state.record) state.loading = true;
    render();
    drawer.querySelector('#arch-close').focus();
    refresh();
    clearInterval(state.poll);
    state.poll = setInterval(() => { if (!drawer.hidden) refresh(); }, 60_000);
  }

  function close() {
    drawer.hidden = true;
    document.body.classList.remove('arch-open');
    clearInterval(state.poll);
    state.poll = null;
    state.observer?.disconnect();
    btn.setAttribute('aria-expanded', 'false');
    btn.classList.remove('on');
    state.lastFocus?.focus?.();
  }

  function focusables() {
    return [...drawer.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
      .filter((el) => !el.disabled && !el.closest('[hidden]'));
  }

  btn.addEventListener('click', () => { if (drawer.hidden) open(); else close(); });
  drawer.addEventListener('click', (e) => {
    if (e.target.closest('[data-arch-close]')) { close(); return; }
    if (e.target.closest('#arch-refresh') || e.target.closest('[data-arch-retry]')) { refresh(); return; }
    const tabBtn = e.target.closest('[data-arch-tab]');
    if (tabBtn) { state.tab = tabBtn.dataset.archTab; render(); return; }
    const layerBtn = e.target.closest('[data-arch-layer]');
    if (layerBtn) { state.layer = layerBtn.dataset.archLayer; render(); return; }
    const stackBtn = e.target.closest('[data-arch-stack]');
    if (stackBtn) { state.stack = stackBtn.dataset.archStack; render(); return; }
    const nodeBtn = e.target.closest('[data-arch-node]');
    if (nodeBtn) {
      state.selected = state.selected === nodeBtn.dataset.archNode ? null : nodeBtn.dataset.archNode;
      render();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (drawer.hidden) return;
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    if (e.key !== 'Tab') return;
    const list = focusables();
    if (!list.length) return;
    const first = list[0];
    const last = list[list.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !drawer.hidden) refresh();
  });
  window.addEventListener('resize', () => { if (!drawer.hidden && state.tab === 'topology') drawEdges(); });
}
