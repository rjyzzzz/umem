import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveUmemConfig } from './config/index.js';

test('UMEM_CLIENT_TOKENS 解析多个固定身份绑定', () => {
  const config = resolveUmemConfig({
    env: {
      UMEM_CLIENT_TOKENS: JSON.stringify([
        { token: 'token-a', as: 'qq:1001' },
        { token: 'token-b', as: 'qq:1002' },
      ]),
    },
  });
  assert.deepEqual(config.clientTokens, [
    { token: 'token-a', as: 'qq:1001' },
    { token: 'token-b', as: 'qq:1002' },
  ]);
});

test('UMEM_CLIENT_TOKENS 拒绝非法结构', () => {
  assert.throws(
    () => resolveUmemConfig({ env: { UMEM_CLIENT_TOKENS: '{"token":"x"}' } }),
    /must be a JSON array/
  );
  assert.throws(
    () => resolveUmemConfig({ env: { UMEM_CLIENT_TOKENS: '[{"token":"x"}]' } }),
    /requires token and as/
  );
});
