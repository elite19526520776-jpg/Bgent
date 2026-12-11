import test from 'node:test';

test('managed Codex lifecycle uses the installed App Server with an offline SSE fixture', {
  skip: process.env.BGENT_TEST_CODEX !== '1',
}, async () => {
  await import('../scripts/offline-codex.mjs');
});
