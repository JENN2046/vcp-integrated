const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeChatOptions } = require('../modules/geminiContextImages');

function payload(model, urls) {
  return { body: JSON.stringify({ model, messages: [
    { role: 'user', content: 'history' },
    { role: 'user', content: urls.map(url => ({ type: 'image_url', image_url: { url, detail: 'high' } })) },
  ] }) };
}

test('Gemini context image policy', async t => {
  const original = process.env.GeminiContextImageLimit;
  t.after(() => {
    if (original === undefined) delete process.env.GeminiContextImageLimit;
    else process.env.GeminiContextImageLimit = original;
  });
  const invalid = 'data:image/png;base64,bm90YW5pbWFnZQ==';
  delete process.env.GeminiContextImageLimit;
  const disabled = payload('vendor/Gemini', [invalid]);
  assert.equal(await normalizeChatOptions(disabled), disabled);

  process.env.GeminiContextImageLimit = 'true';
  const other = payload('other', [invalid]);
  assert.equal(await normalizeChatOptions(other), other);
  const remote = payload('GEMINI', ['https://example.invalid/test.png', 'data:video/mp4;base64,AA==']);
  assert.equal(await normalizeChatOptions(remote), remote);

  const { default: sharp } = await import('sharp');
  async function png(width, height) {
    const buffer = await sharp({ create: { width, height, channels: 4, background: '#abcdef88' } }).png().toBuffer();
    return `data:image/png;base64,${buffer.toString('base64')}`;
  }
  const small = await png(48, 48);
  const compliant = payload('GEMINI', [small]);
  assert.equal(await normalizeChatOptions(compliant), compliant);

  const urls = [small, await png(2100, 2100), await png(4000, 100)];
  const input = payload('vendor/pre-GeMiNi-custom', urls);
  const result = await normalizeChatOptions(input);
  const parts = JSON.parse(result.body).messages[1].content;
  assert.equal(parts[0].image_url.url, small);
  for (const [i, expected] of [[1, [1448, 1448]], [2, [2560, 64]]]) {
    const data = parts[i].image_url.url.split(',')[1];
    const meta = await sharp(Buffer.from(data, 'base64')).metadata();
    assert.deepEqual([meta.width, meta.height], expected);
    assert.equal(meta.hasAlpha, true);
    assert.equal(parts[i].image_url.detail, 'high');
  }
  assert.equal(input.body, payload('vendor/pre-GeMiNi-custom', urls).body);
  assert.equal((await normalizeChatOptions(input)).body, result.body);
  assert.equal(await normalizeChatOptions(result), result);
  await assert.rejects(normalizeChatOptions(disabled));
});

test('native HTTP fallback sends the Gemini resize and then the original image to another model', async t => {
  const { createServer } = require('node:http');
  const { EventEmitter } = require('node:events');
  const ChatCompletionHandler = require('../modules/chatCompletionHandler');
  const { default: sharp } = await import('sharp');
  const previous = process.env.GeminiContextImageLimit;
  process.env.GeminiContextImageLimit = 'true';
  t.after(() => {
    if (previous === undefined) delete process.env.GeminiContextImageLimit;
    else process.env.GeminiContextImageLimit = previous;
  });
  const attempts = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    attempts.push(JSON.parse(Buffer.concat(chunks)));
    res.setHeader('Content-Type', 'application/json');
    if (attempts.length === 1) { res.statusCode = 503; res.end('{}'); return; }
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const handler = new ChatCompletionHandler({
    apiUrl: 'http://127.0.0.1:' + server.address().port,
    activeRequests: new Map(),
    writeDebugLog: async () => {},
    modelRedirectHandler: { redirectModelForBackend: model => model },
    semanticModelRouter: {
      isRoutingModel: model => model === 'fixture-router',
      resolveRoute: async () => ({ active: true, selectedModel: 'fixture-gemini', candidates: ['fixture-gemini', 'fixture-alternative'] }),
    },
    pluginManager: { messagePreprocessors: new Map() },
    apiRetries: 2, apiRetryDelay: 1, apiConnectionTimeoutMs: 3000,
  });
  const bytes = await sharp({ create: { width: 4000, height: 100, channels: 3, background: 'red' } }).png().toBuffer();
  const url = 'data:image/png;base64,' + bytes.toString('base64');
  const body = JSON.parse(payload('fixture-router', [url]).body);
  const req = Object.assign(new EventEmitter(), { method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' }, body });
  const res = Object.assign(new EventEmitter(), {
    status(code) { this.statusCode = code; return this; },
    setHeader() {},
    json(value) { this.body = value; this.writableEnded = true; this.emit('finish'); },
    send(value) { this.json(JSON.parse(value.toString())); },
  });
  await handler.handle(req, res);
  assert.deepEqual(attempts.map(attempt => attempt.model), ['fixture-gemini', 'fixture-alternative']);
  const outboundUrl = attempt => attempt.messages.flatMap(message => message.content)
    .find(part => part?.type === 'image_url').image_url.url;
  const reduced = await sharp(Buffer.from(outboundUrl(attempts[0]).split(',')[1], 'base64')).metadata();
  assert.equal(reduced.width, 2560);
  assert.equal(outboundUrl(attempts[1]), url);
  assert.equal(outboundUrl(body), url);
});
