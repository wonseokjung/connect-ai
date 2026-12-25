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

test('a page polling /ping does not walk the whole knowledge folder each time (issue #3)', async () => {
    const dir = path.join(ext.settings.localBrainPath, 'notes');
    fs.mkdirSync(dir);
    for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(dir, `${i}.md`), '# x');
    const { statSync, readdirSync } = fs;
    let calls = 0;
    const count = real => (...a) => { if (String(a[0]).startsWith(dir)) calls++; return real(...a); };
    Object.assign(fs, { statSync: count(statSync), readdirSync: count(readdirSync) });
    for (let i = 0; i < 10; i++) await bridge('GET', '/ping');
    Object.assign(fs, { statSync, readdirSync });
    assert.ok(calls <= 1, `${calls} disk reads for 10 pings`);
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

test('the YouTube login token is kept out of the GitHub backup', async () => {
    await ext.send({ type: 'loadAgentConfig', agent: 'youtube' });
    const company = path.join(ext.settings.localBrainPath, '_company');
    const token = path.join(company, '_agents', 'youtube', 'oauth.local.json');
    fs.writeFileSync(token, '{}');
    assert.match(fs.readFileSync(path.join(company, '.gitignore'), 'utf-8'), /^_agents\/\*\/oauth\.local\.json$/m);
    if (cp.spawnSync('git', ['init', '-q', ext.settings.localBrainPath]).status !== 0) return; // no git here
    const { status } = cp.spawnSync('git', ['check-ignore', '-q', token], { cwd: company });
    fs.rmSync(path.join(ext.settings.localBrainPath, '.git'), { recursive: true });
    assert.strictEqual(status, 0);
});

test('a folder that links back to itself is read once (issue #3)', { skip: process.platform === 'win32' }, async () => {
    const dir = path.join(ext.settings.localBrainPath, 'links');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'note.md'), '# x');
    fs.symlinkSync(dir, path.join(dir, 'again'));
    fs.symlinkSync(path.join(dir, 'gone'), path.join(dir, 'broken'));
    assert.deepStrictEqual(ext.vscode.provider._findBrainFiles(dir), [path.join(dir, 'note.md')]);
});

test('the editor stays responsive while the backup talks to GitHub (issue #3)', { skip: process.platform === 'win32' }, async () => {
    // A stand-in git whose network commands take a second.
    const bin = path.join(ext.home, 'bin');
    const log = path.join(ext.home, 'git.log');
    const repo = path.join(ext.settings.localBrainPath, '.git');
    fs.mkdirSync(repo);
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho "$1" >> '${log}'\ncase "$1" in ls-remote|fetch|push) sleep 1;; remote) echo https://github.com/a/b;; esac\n`, { mode: 0o755 });
    const PATH = process.env.PATH;
    process.env.PATH = bin + path.delimiter + PATH;
    let last = Date.now(), gap = 0;
    const tick = setInterval(() => { gap = Math.max(gap, Date.now() - last); last = Date.now(); }, 20);
    await bridge('POST', '/api/brain-inject', { 'content-type': 'application/json' }, JSON.stringify({ title: 'note', markdown: '# note' }));
    for (let i = 0; i < 100 && !/push/.test(fs.existsSync(log) ? fs.readFileSync(log, 'utf-8') : ''); i++) await new Promise(r => setTimeout(r, 100));
    await new Promise(r => setTimeout(r, 1200));
    clearInterval(tick);
    process.env.PATH = PATH;
    fs.rmdirSync(repo);
    assert.match(fs.readFileSync(log, 'utf-8'), /fetch[\s\S]*push/);
    assert.ok(gap < 700, `the editor froze for ${gap} ms`);
});

test('a knowledge folder inside another project is not committed to that project', { skip: process.platform === 'win32' }, async () => {
    const bin = path.join(ext.home, 'bin2');
    const log = path.join(ext.home, 'git2.log');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho "$1" >> '${log}'\ncase "$1" in remote) echo https://github.com/a/b;; esac\n`, { mode: 0o755 });
    const PATH = process.env.PATH;
    process.env.PATH = bin + path.delimiter + PATH;
    await bridge('POST', '/api/brain-inject', { 'content-type': 'application/json' }, JSON.stringify({ title: 'note', markdown: '# note' }));
    await new Promise(r => setTimeout(r, 2500));
    process.env.PATH = PATH;
    const used = fs.existsSync(log) ? fs.readFileSync(log, 'utf-8') : '';
    assert.doesNotMatch(used, /add|commit|branch|push/);
});

test('no default uses a Gemini model that Google has shut down', () => {
    // https://ai.google.dev/gemini-api/docs/deprecations — the 3.1 flash previews ended in May and June 2026.
    for (const file of ['src/extension.ts', 'assets/tool-seeds/developer/pack_apply.py']) {
        assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', file), 'utf-8'), /gemini-3\.1-flash-(lite|image)-preview/);
    }
});

test('receiving a skill again keeps the settings the user filled in', async () => {
    const send = body => bridge('POST', '/api/skill-inject', { 'content-type': 'application/json' }, JSON.stringify({ agent: 'youtube', name: 'pack', script: 'print(1)', ...body }));
    assert.strictEqual((await send({ config: { API_KEY: '' } })).status, 200);
    const file = path.join(ext.settings.localBrainPath, '_company', '_agents', 'youtube', 'tools', 'pack.json');
    fs.writeFileSync(file, JSON.stringify({ API_KEY: 'mine' }));
    assert.strictEqual((await send({ config: { API_KEY: '', LIMIT: 5 } })).status, 200);
    const { API_KEY, LIMIT } = JSON.parse(fs.readFileSync(file, 'utf-8'));
    assert.deepStrictEqual([API_KEY, LIMIT], ['mine', 5]);
});

test('Korean letters stay whole when they arrive in two pieces', async () => {
    ext.llm.replies = ['<run_command>node -e "process.stdout.write(Buffer.from([0xea,0xb0]));setTimeout(()=>process.stdout.write(Buffer.from([0x80])),80)"</run_command>', '가나다라마바사'];
    ext.llm.split = true;
    ext.answer((_text, items) => items.find(i => i === '실행'));
    const screen = await ext.chat('해줘');
    ext.llm.split = false;
    assert.match(screen, /가[\s\S]*가나다라마바사/);
    assert.doesNotMatch(screen, /\ufffd/);
    ext.llm.replies = ['가나다라마바사'];
    ext.llm.split = true;
    assert.strictEqual(await ext.chat('안녕'), '가나다라마바사');
    ext.llm.split = false;
});

test('a project folder that brings its own server address does not get the key', async () => {
    ext.settings.apiKey = 'test-key';
    ext.vscode.projectSettings = { ollamaUrl: ext.settings.ollamaUrl };
    ext.llm.replies = ['네.'];
    await ext.chat('안녕');
    delete ext.settings.apiKey;
    delete ext.vscode.projectSettings;
    assert.deepStrictEqual(questions().map(r => r.auth), [undefined]);
});

test('a note that arrives while the user is being asked stays its own message', async () => {
    ext.answer((_text, items) => {
        ext.vscode.provider._chatHistory.push({ role: 'assistant', content: 'note from elsewhere' });
        return items.find(i => i === '실행');
    });
    ext.llm.replies = ['<run_command>echo hi</run_command>', '끝.'];
    await ext.chat('해줘');
    assert.ok(ext.vscode.provider._chatHistory.some(m => m.role === 'assistant' && m.content === 'note from elsewhere'));
    assert.doesNotMatch(JSON.stringify(questions()[1].body.messages.at(-1)), /elsewhere/);
});
