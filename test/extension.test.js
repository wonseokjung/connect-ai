const assert = require('node:assert');
const cp = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { test, before, after } = require('node:test');
const { start } = require('./harness');

let ext;
before(async () => { ext = await start(); });
after(() => ext.stop());

const questions = () => ext.llm.requests.filter(r => r.url === '/v1/chat/completions');
const bridge = (method, url, headers, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: ext.bridge.address().port, method, path: url, headers: { host: '127.0.0.1:4825', ...headers } }, res => {
        let text = '';
        res.on('data', c => { text += c; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
});

test('a plain answer is asked for once', async () => {
    ext.llm.replies = ['안녕하세요.'];
    assert.strictEqual(await ext.chat('안녕'), '안녕하세요.');
    assert.strictEqual(questions().length, 1);
});

test('an OpenAI-compatible address ending in /v1 works, with a key (issue #2)', async () => {
    ext.settings.apiKey = 'test-key';
    ext.llm.replies = ['네.'];
    assert.strictEqual(await ext.chat('안녕'), '네.');
    await ext.send({ type: 'getModels' });
    delete ext.settings.apiKey;
    assert.deepStrictEqual([...new Set(ext.llm.requests.filter(r => r.url.startsWith('/v1/')).map(r => r.auth))], ['Bearer test-key']);
    assert.ok(ext.posted.some(m => m.type === 'modelsList' && m.value.includes('served-model')));
});

test('the key is sent only to the configured server', async () => {
    const seen = [];
    const other = http.createServer((req, res) => { seen.push(req.headers.authorization); res.end('page'); });
    await new Promise(r => other.listen(0, '127.0.0.1', r));
    ext.settings.apiKey = 'test-key';
    ext.llm.replies = [`<read_url>http://127.0.0.1:${other.address().port}/v1/x</read_url>`, '읽었어요.'];
    await ext.chat('읽어줘');
    delete ext.settings.apiKey;
    other.close();
    assert.deepStrictEqual([...new Set(seen)], [undefined]);
});
