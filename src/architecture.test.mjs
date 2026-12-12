import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { canonicalStack as serverStack } from '../server/architecture.mjs';
import {
  FALLBACK_TOPOLOGY, canonicalStack, summarize, memoryByStack, filterContainers,
} from './architecture.js';

const sample = JSON.parse(fs.readFileSync(new URL('../docs/architecture-sample.json', import.meta.url), 'utf8'));

test('client stack aliases match the server', () => {
  for (const name of ['coolify', 'Coolify Core', 'poc', 'PoC-Stack', 'jumpbox', 'other', 'steward', '']) {
    assert.equal(canonicalStack(name), serverStack(name));
  }
});

test('fallback topology matches the documented sample map', () => {
  const sig = (topology) => ({
    nodes: topology.nodes.map((node) => `${node.id}|${node.label}|${node.layer}`),
    edges: topology.edges.map((edge) => `${edge.from}>${edge.to}|${edge.label || ''}|${edge.dashed ? 1 : 0}`),
  });
  assert.deepEqual(sig(sample.topology), sig(FALLBACK_TOPOLOGY));
});

test('summarize turns the sample into the four header figures', () => {
  const now = Date.parse('2026-12-12T22:20:00.000Z');
  const summary = summarize(sample, now);
  assert.equal(summary.ramUsedPercent, 38.3);
  assert.equal(summary.ramUsedMiB, 3041);
  assert.equal(summary.containersUp, 25);
  assert.equal(summary.containersTotal, 25);
  assert.equal(summary.spendUsd, 58.08);
  assert.equal(summary.budgetUsd, 100);
  assert.equal(summary.headroomUsd, 41.92);
  assert.equal(summary.earliestCert.name, 'coolify.scottchapman.us');
  assert.equal(summary.earliestCert.notAfter, '2027-02-17T22:48:00.000Z');
  assert.equal(summary.earliestCert.days, 67);

  assert.equal(filterContainers(sample.containers, 'core').length, 6);
  assert.equal(filterContainers(sample.containers, 'poc').length, 13);
  assert.equal(filterContainers(sample.containers, 'other').length, 6);
  const memory = memoryByStack(sample.containers);
  assert.equal(memory[0].stack, 'Coolify Core');
  assert.equal(memory[0].ramMiB, 324.4);
  assert.equal(memory[0].uncapped, 6);
  assert.equal(memory.find((row) => row.stack === 'PoC Stack').ramMiB, 1127);
  assert.equal(memory.find((row) => row.stack === 'Other Apps').ramMiB, 1108);
});
