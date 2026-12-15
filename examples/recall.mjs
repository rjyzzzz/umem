// Run from the repository root with node examples/recall.mjs
import assert from 'node:assert/strict';
import { UnifiedMemory } from '../src/umem/service.js';
import { SENSITIVITY } from '../src/umem/constants.js';

const memory = new UnifiedMemory({ dbPath: ':memory:' });
try {
  memory.store.init();
  const author = 'qq:1';
  memory.upsertPerson({ personId: author, role: 'owner', accessLevel: 3 });
  const add = (text, sensitivity, originKind) => memory.remember({
    kind: 'fact', subject: 'self', author, text, sensitivity, originKind,
  });
  const shared = add('Meet at the library', SENSITIVITY.normal, 'group');
  const personal = add('Bring the blue notebook', SENSITIVITY.confidential, 'private');

  // This is the trusted in-process API. A server must authenticate the caller.
  for (const [as, label, expected] of [
    ['qq:2', 'Guest', [shared]],
    [author, 'Owner', [shared, personal]],
  ]) {
    const { items } = memory.recall({ as });
    assert.deepEqual(new Set(items.map(m => m.id)), new Set(expected.map(m => m.id)));
    console.log(label + ' | ' + items.map(m => m.text).sort().join(' / '));
  }
} finally {
  memory.close();
}
