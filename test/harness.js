// Runs the built extension (out/extension.js) in plain Node with a small stand-in
// for the `vscode` module, a temporary home folder and a scripted LLM server.
const fs = require('fs');
const http = require('http');
const Module = require('module');
const net = require('net');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), '커넥트 ai '));
process.env.HOME = process.env.USERPROFILE = home;

// Never touch the real port 4825: a developer may have the extension running.
let bridge;
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (port, ...rest) {
    if (port !== 4825) return listen.call(this, port, ...rest);
    bridge = this;
    return listen.call(this, 0, ...rest);
};
const every = global.setInterval;
global.setInterval = (...a) => { const t = every(...a); t.unref(); return t; };

const settings = {};
const shown = [];          // every notification: { kind, text, items }
let answer = () => undefined; // decides what the user clicks
const deleted = [];
const uri = p => ({ fsPath: p, scheme: 'file', path: p, toString: () => 'file://' + p });
const ask = kind => async (text, ...items) => { shown.push({ kind, text, items }); return answer(text, items); };
const noop = () => ({ dispose() {} });
class EventEmitter { constructor() { this.event = noop; } fire() {} dispose() {} }
const vscode = {
    EventEmitter, TreeItem: class {}, ThemeIcon: class {}, ThemeColor: class {}, MarkdownString: class {},
    TreeItemCollapsibleState: {}, StatusBarAlignment: {}, ViewColumn: {}, ProgressLocation: {},
    ConfigurationTarget: { Global: 1 },
    Uri: { file: uri, parse: uri, joinPath: (u, ...p) => uri(path.join(u.fsPath, ...p)) },
    env: { openExternal: async () => true },
    commands: { registerCommand: noop, executeCommand: async () => undefined },
    workspace: {
        workspaceFolders: undefined,
        onDidChangeConfiguration: noop,
        openTextDocument: async () => ({}),
        fs: { delete: async (u, o) => { deleted.push({ path: u.fsPath, ...o }); fs.rmSync(u.fsPath, { recursive: true }); } },
        getConfiguration: () => ({
            get: (k, d) => (k in settings ? settings[k] : d),
            inspect: k => ({ globalValue: settings[k], workspaceValue: vscode.projectSettings?.[k] }),
            update: async (k, v) => { settings[k] = v; },
        }),
    },
    window: {
        createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
        setStatusBarMessage: noop, showTextDocument: async () => undefined,
        showInformationMessage: ask('info'), showWarningMessage: ask('warning'), showErrorMessage: ask('error'),
        showQuickPick: async () => undefined, showInputBox: async () => undefined, showOpenDialog: async () => undefined,
        registerWebviewViewProvider: (_id, p) => { vscode.provider = p; return noop(); },
    },
};
const load = Module._load;
Module._load = (id, ...rest) => (id === 'vscode' ? vscode : load(id, ...rest));

// LLM server: `replies` is a queue of answers (the last one repeats), `requests` records what arrived.
const llm = { replies: [], requests: [] };
const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', async () => {
        llm.requests.push({ url: req.url, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
        if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'served-model' }] }));
        if (req.url !== '/v1/chat/completions') { res.statusCode = 404; return res.end('{}'); }
        const text = llm.replies.length > 1 ? llm.replies.shift() : llm.replies[0] || '';
        for (const part of text.match(/[\s\S]{1,7}/g) || []) {
            const line = Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`);
            if (!llm.split) { res.write(line); continue; }
            const middle = line.findIndex(b => b > 127) + 1; // inside the first Korean letter
            res.write(line.subarray(0, middle));
            await new Promise(r => setTimeout(r, 30));
            res.write(line.subarray(middle));
        }
        res.end('data: [DONE]\n\n');
    });
});

async function start() {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const root = path.join(home, '작업 폴더');
    fs.mkdirSync(root);
    vscode.workspace.workspaceFolders = [{ uri: uri(root) }];
    Object.assign(settings, {
        ollamaUrl: `http://127.0.0.1:${server.address().port}/v1/`,
        defaultModel: 'test-model',
        localBrainPath: path.join(home, '두뇌'),
    });
    fs.mkdirSync(settings.localBrainPath);
    const state = new Map([['setupComplete', true], ['engineUrlRecovered', true]]);
    const memento = { get: (k, d) => (state.has(k) ? state.get(k) : d), update: async (k, v) => { state.set(k, v); } };
    const ext = path.join(__dirname, '..');
    require('../out/extension.js').activate({
        subscriptions: [], extensionPath: ext, extensionUri: uri(ext), globalState: memento, workspaceState: memento,
    });
    await new Promise(r => setTimeout(r, 200));
    const posted = []; // everything the extension sends to the chat screen
    let receive;
    vscode.provider.resolveWebviewView({
        show() {}, visible: true, onDidDispose: noop, onDidChangeVisibility: noop,
        webview: { postMessage: m => { posted.push(m); return true; }, onDidReceiveMessage: f => { receive = f; return noop(); }, asWebviewUri: u => u, cspSource: '' },
    });
    return {
        home, root, settings, shown, deleted, llm, posted, bridge, vscode,
        answer: f => { answer = f; },
        async chat(text) {
            posted.length = shown.length = deleted.length = llm.requests.length = 0;
            await receive({ type: 'prompt', value: text, model: 'test-model' });
            return posted.filter(m => m.type === 'streamChunk').map(m => m.value).join('');
        },
        send: m => receive(m),
        stop() { server.close(); bridge.close(); setTimeout(() => process.exit(), 50).unref(); },
    };
}
module.exports = { start };
