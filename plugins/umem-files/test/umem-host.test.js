import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  FileStore,
  createJobRunner,
  createParseHandler,
} from '../src/index.js';

const monorepoServerPath = fileURLToPath(new URL('../../../src/umem/server.js', import.meta.url));
const hostIntegrationAvailable = existsSync(monorepoServerPath);

function makeRoot() {
  return mkdtempSync(join(tmpdir(), 'umem-host-smoke-'));
}

async function call(base, pathname, token) {
  const response = await fetch(base + pathname, {
    headers: { authorization: `Bearer ${token}` },
  });
  return { status: response.status, json: await response.json() };
}

test('umem service and umem-files coexist, persist, and purge independently', {
  skip: !hostIntegrationAvailable,
}, async () => {
  const { startServer } = await import(pathToFileURL(monorepoServerPath).href);
  const root = makeRoot();
  const umemDbPath = join(root, 'umem.db');
  const tokenPath = join(root, 'umem-token');
  const filesDbPath = join(root, 'files', 'files.db');
  const storageRoot = join(root, 'files', 'objects');
  let service;
  let files;
  try {
    service = startServer({
      port: 0,
      dbPath: umemDbPath,
      tokenPath,
      now: () => Date.now(),
    });
    await service.ready;
    const token = readFileSync(tokenPath, 'utf8').trim();
    const health = await call(`http://127.0.0.1:${service.port}`, '/health', token);
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    files = new FileStore({
      dbPath: filesDbPath,
      storageRoot,
      requireOwnerScope: true,
    });
    const received = files.receiveBytes({
      bytes: Buffer.from('umem host integration synthetic policy', 'utf8'),
      originalName: 'host-policy.txt',
      ownerScope: 'host-test',
      sensitivity: 2,
    });
    files.enqueueJob(received.documentId, 'parse', `host-parse:${received.documentId}`);
    const runner = createJobRunner({
      store: files,
      handlers: { parse: createParseHandler({ store: files }) },
    });
    const parsed = await runner.runOnce();
    assert.equal(parsed.status, 'committed');
    assert.equal(files.search('integration', { ownerScope: 'host-test' }).length, 1);
    assert.equal(existsSync(umemDbPath), true);
    assert.equal(existsSync(filesDbPath), true);

    files.close();
    files = new FileStore({
      dbPath: filesDbPath,
      storageRoot,
      requireOwnerScope: true,
    });
    assert.equal(files.search('synthetic', { ownerScope: 'host-test' }).length, 1);
    files.purgeDocument(received.documentId, { actor: 'host-test', reason: 'smoke cleanup' });
    assert.deepEqual(files.search('integration', { ownerScope: 'host-test' }), []);
  } finally {
    try { files?.close(); } catch {}
    if (service) await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
