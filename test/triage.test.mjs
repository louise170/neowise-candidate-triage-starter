import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

let server;
let base;
before(async () => {
  const socket = createServer();
  await new Promise((resolve, reject) => socket.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['server.mjs'], { env: { ...process.env, PORT: String(port) } });
  for (let i = 0; i < 100; i++) {
    try { await fetch(base); return; } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
  }
  throw new Error('Server did not start');
});
after(() => server?.kill());

async function request(body) {
  const response = await fetch(`${base}/api/triage`, { method: 'POST', body });
  return [response.status, await response.json()];
}

test('rejects invalid input', async () => {
  for (const body of ['{', 'null', '{}', '{"text":null}', '{"text":42}', '{"text":"  "}']) {
    assert.deepEqual(await request(body), [400, { status: 'invalid_input' }]);
  }
});

test('returns a validated result', async () => {
  assert.deepEqual(await request(JSON.stringify({ text: 'Сколько стоит доставка?' })), [200, {
    status: 'ready', topic: 'delivery', draft: 'Спасибо за обращение. Уточним детали заявки.'
  }]);
});

test('sends model failures to manual review', async () => {
  for (const marker of ['[error]', '[bad-json]', '[bad-topic]', '[empty-draft]']) {
    assert.deepEqual(await request(JSON.stringify({ text: marker })), [200, {
      status: 'manual_review', topic: null, draft: null
    }], marker);
  }
});

test('returns manual review within the timeout budget', async () => {
  const httpSlackMs = 150;
  const maxResponseMs = 300 + httpSlackMs;
  const start = performance.now();
  const response = await request(JSON.stringify({ text: '[timeout]' }));
  const elapsedMs = performance.now() - start;

  assert.deepEqual(response, [200, { status: 'manual_review', topic: null, draft: null }]);
  assert.ok(elapsedMs <= maxResponseMs,
    `Expected manual review within ${maxResponseMs} ms, got ${Math.round(elapsedMs)} ms`);
});

test('clears an earlier draft when a request needs manual review', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  let submit;
  const result = { textContent: '' };
  const form = { addEventListener: (_, handler) => { submit = handler; } };
  const message = { value: 'test' };
  const replies = [
    { status: 'ready', topic: 'delivery', draft: 'Предыдущий черновик' },
    { status: 'manual_review', topic: null, draft: null }
  ];
  vm.runInNewContext(script, {
    document: { querySelector: selector => ({ form, '#result': result, '#message': message })[selector] },
    fetch: async () => ({ json: async () => replies.shift() })
  });
  await submit({ preventDefault() {} });
  assert.match(result.textContent, /Предыдущий черновик/);
  await submit({ preventDefault() {} });
  assert.doesNotMatch(result.textContent, /Предыдущий черновик/);
  assert.match(result.textContent, /ручн/i);
});
