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

test('the answer arrives by itself after the AI reads a file (issue #1)', async () => {
    fs.writeFileSync(path.join(ext.root, 'index.html'), '<h1>매트릭스 랜딩</h1>');
    ext.llm.replies = ['먼저 파일을 볼게요.\n<read_file path="index.html"/>', '분석 결과입니다.'];
    const screen = await ext.chat('내 랜딩 페이지를 분석해줘');
    assert.strictEqual(questions().length, 2);
    assert.match(JSON.stringify(questions()[1].body.messages), /매트릭스 랜딩/);
    assert.match(screen, /분석 결과입니다/);
    // The chat screen drops every chunk that comes after streamEnd.
    const kinds = ext.posted.map(m => m.type).filter(t => /^stream/.test(t));
    assert.strictEqual(kinds.indexOf('streamEnd'), kinds.length - 1);
});

test('a model that keeps asking for the same file is stopped', async () => {
    ext.llm.replies = ['<read_file path="index.html"/>'];
    await ext.chat('분석해줘');
    assert.ok(questions().length > 1 && questions().length <= 10, `${questions().length} calls`);
});

test('a plain answer is asked for once', async () => {
    ext.llm.replies = ['안녕하세요.'];
    assert.strictEqual(await ext.chat('안녕'), '안녕하세요.');
    assert.strictEqual(questions().length, 1);
});

test('a command the AI wrote runs only after the user agrees', async () => {
    const made = path.join(ext.root, 'made.txt');
    const command = `<run_command>node -e "require('fs').writeFileSync('made.txt','x')"</run_command>`;
    ext.answer(() => undefined);
    ext.llm.replies = [command, '알겠습니다.'];
    await ext.chat('파일 만들어줘');
    assert.ok(!fs.existsSync(made));
    assert.match(JSON.stringify(ext.shown), /made\.txt/);
    ext.answer((_text, items) => items.find(i => i === '실행'));
    ext.llm.replies = [command, '만들었어요.'];
    assert.match(await ext.chat('파일 만들어줘'), /만들었어요/);
    assert.ok(fs.existsSync(made));
});

test('a file the AI deletes goes to the trash', async () => {
    const file = path.join(ext.root, '지울 것.txt');
    fs.writeFileSync(file, 'x');
    ext.llm.replies = ['<delete_file path="지울 것.txt"/>'];
    await ext.chat('지워줘');
    assert.deepStrictEqual(ext.deleted, [{ path: file, recursive: true, useTrash: true }]);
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

test('a web site the user did not allow cannot talk to the local bridge', async () => {
    const prompt = JSON.stringify({ prompt: 'run something' });
    ext.posted.length = ext.llm.requests.length = 0;
    const evil = await bridge('POST', '/api/exam', { origin: 'https://evil.example', 'content-type': 'text/plain' }, prompt);
    assert.strictEqual(evil.status, 403);
    assert.strictEqual(evil.headers['access-control-allow-origin'], undefined);
    assert.strictEqual((await bridge('GET', '/ping', { 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.strictEqual((await bridge('GET', '/ping', { host: 'evil.example:4825' })).status, 403);
    await new Promise(r => setTimeout(r, 400));
    assert.deepStrictEqual([ext.posted, ext.llm.requests], [[], []]);
});

test('the school site and local tools still reach the bridge', async () => {
    const site = await bridge('GET', '/ping', { origin: 'https://www.ezerai.xyz', 'sec-fetch-site': 'cross-site' });
    assert.strictEqual(site.status, 200);
    assert.strictEqual(site.headers['access-control-allow-origin'], 'https://www.ezerai.xyz');
    assert.strictEqual((await bridge('GET', '/ping')).status, 200);
});

test('taking over the port stops only the program that listens on it', async () => {
    const real = cp.spawnSync;
    const calls = [];
    cp.spawnSync = (cmd, args) => { calls.push([cmd, ...args].join(' ')); return { status: 1, stdout: '' }; };
    ext.answer((_text, items) => items.find(i => String(i).includes('인계')));
    ext.bridge.emit('error', Object.assign(new Error('busy'), { code: 'EADDRINUSE' }));
    await new Promise(r => setTimeout(r, 300));
    cp.spawnSync = real;
    if (process.platform !== 'win32') assert.match(calls.join('\n'), /-sTCP:LISTEN/);
});
