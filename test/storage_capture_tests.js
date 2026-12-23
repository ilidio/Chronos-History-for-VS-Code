// Regression tests for capture and storage: what gets recorded, where it is
// read back from, and what survives two writers. Runs on a real temporary
// directory, with real git for the range walk.

const Module = require('module');
const originalRequire = Module.prototype.require;
const fs = require('fs');
const os = require('os');
const path = require('path');
const { mockVscode, documentListeners } = require('./mock_vscode');

Module.prototype.require = function (request) {
    if (request === 'vscode') return mockVscode;
    return originalRequire.apply(this, arguments);
};

let failures = 0;
const log = console.log;
function check(ok, message) {
    if (ok) log(`✅ ${message}`);
    else { failures++; console.error(`❌ ${message}`); }
}

// --- the mock, pointed at the real filesystem ---
const Uri = mockVscode.Uri;
const w = mockVscode.workspace;
w.fs = {
    createDirectory: async uri => { fs.mkdirSync(uri.fsPath, { recursive: true }); },
    writeFile: async (uri, content) => {
        fs.mkdirSync(path.dirname(uri.fsPath), { recursive: true });
        fs.writeFileSync(uri.fsPath, content);
    },
    readFile: async uri => fs.readFileSync(uri.fsPath),
    delete: async uri => { fs.unlinkSync(uri.fsPath); },
    stat: async uri => {
        const s = fs.statSync(uri.fsPath);
        return { type: s.isDirectory() ? 2 : 1, size: s.size };
    },
    readDirectory: async uri => fs.readdirSync(uri.fsPath, { withFileTypes: true })
        .map(e => [e.name, e.isDirectory() ? 2 : 1])
};
const folderOf = uri => w.workspaceFolders
    .find(f => uri.fsPath === f.uri.fsPath || uri.fsPath.startsWith(f.uri.fsPath + path.sep));
w.getWorkspaceFolder = folderOf;
w.asRelativePath = uri => {
    const folder = folderOf(uri);
    return folder ? path.relative(folder.uri.fsPath, uri.fsPath) : uri.fsPath;
};
mockVscode.RelativePattern = class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } };
w.findFiles = async ({ base }) => {
    const found = [];
    const walk = dir => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) walk(p);
            else if (e.name === '.gitignore') found.push(Uri.file(p));
        }
    };
    walk(base.uri.fsPath);
    return found;
};
const listeners = {};
const event = name => handler => { (listeners[name] ??= []).push(handler); return { dispose() {} }; };
for (const name of ['onWillSaveTextDocument', 'onWillDeleteFiles', 'onWillRenameFiles', 'onDidRenameFiles',
    'onDidCreateFiles', 'onDidChangeConfiguration']) w[name] = event(name);
const fire = async (name, payload) => {
    const waits = [];
    for (const handler of listeners[name] || []) {
        const result = handler({ ...payload, waitUntil: p => waits.push(p) });
        waits.push(result);
    }
    await Promise.all(waits);
};
let settings = {};
w.getConfiguration = () => ({ get: (key, fallback) => key in settings ? settings[key] : fallback });

// Loaded only now: the compiled modules copy the mock's members on import.
const { HistoryStorage } = require('../out/storage');
const { HistoryManager } = require('../out/historyManager');
const { HistoryFilter, previousContentSnapshot } = require('../out/historyFilter');
const { GitService } = require('../out/git/gitService');
const { GitIgnoreService } = require('../out/git/gitIgnoreService');
const { BackupService } = require('../out/backup');

const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-capture-')));
let run = 0;
const tick = () => new Promise(r => setTimeout(r, 5));

async function setup() {
    const base = path.join(sandbox, String(++run));
    const folder = (name, index) => {
        const dir = path.join(base, name);
        fs.mkdirSync(dir, { recursive: true });
        return { uri: Uri.file(dir), name, index };
    };
    w.workspaceFolders = [folder('project', 0)];
    w.textDocuments = [];
    settings = {};
    for (const key of Object.keys(listeners)) delete listeners[key];
    documentListeners.open.length = 0;
    documentListeners.save.length = 0;

    const state = new Map();
    const context = new mockVscode.ExtensionContext();
    context.storageUri = context.globalStorageUri = Uri.file(path.join(base, 'store'));
    context.workspaceState = { get: k => state.get(k), update: async (k, v) => { v === undefined ? state.delete(k) : state.set(k, structuredClone(v)); } };
    const storage = new HistoryStorage(context);
    await storage.init();
    const project = w.workspaceFolders[0].uri.fsPath;
    const storeRoot = (await storage.getWorkspaceStorageRoot()).fsPath;
    const file = (rel, dir = project) => path.join(dir, rel);
    const write = (rel, text, dir) => {
        fs.mkdirSync(path.dirname(file(rel, dir)), { recursive: true });
        fs.writeFileSync(file(rel, dir), text);
    };
    const read = (rel, dir) => fs.readFileSync(file(rel, dir), 'utf8');
    const doc = (rel, dir, buffer) => {
        const p = file(rel, dir);
        return { uri: Uri.file(p), fileName: p, isDirty: buffer !== undefined, lineCount: 1,
            getText: () => buffer ?? fs.readFileSync(p, 'utf8') };
    };
    const index = () => JSON.parse(fs.readFileSync(path.join(storeRoot, 'index.json'), 'utf8'));
    const manager = () => new HistoryManager(context, storage, new GitService(), new GitIgnoreService());
    return { base, context, project, storeRoot, storage, folder, file, write, read, doc, index, manager };
}

const save = doc => mockVscode.workspace.fireDocumentEvent('save', doc);

async function testGitIgnore() {
    log('\n[Test 1] respectGitIgnore');
    const s = await setup();
    s.write('.gitignore', '*.env\n/dist\nbuild\ncache/\n!keep.env\nnode_modules/\n!*.js\n');
    s.write('pkg/.gitignore', '/local.txt\n');
    settings = { respectGitIgnore: true };
    s.manager();
    const ignored = ['secret.env', 'dist/a.js', 'build/a.js', 'sub/build/a.js', 'sub/cache/a.js', 'pkg/local.txt', 'node_modules/x.js'];
    const kept = ['keep.env', 'sub/dist/a.js', 'local.txt', 'pkg/deeper/local.txt', 'src/a.js', 'cache'];
    for (const rel of [...ignored, ...kept]) { s.write(rel, rel); await save(s.doc(rel)); }
    const recorded = s.index().snapshots.map(x => x.filePath).sort();
    check(recorded.join() === [...kept].sort().join(), `Ignored files are not recorded, the rest are (recorded: ${recorded.join(', ')})`);
}

async function testSameName() {
    log('\n[Test 2] Same file name in another folder');
    const s = await setup();
    s.write('README.md', 'root'); s.write('docs/README.md', 'docs');
    await s.storage.saveSnapshot(s.doc('README.md'), 'save');
    await s.storage.saveSnapshot(s.doc('docs/README.md'), 'save');
    const root = await s.storage.getHistoryForFile(Uri.file(s.file('README.md')));
    const docs = await s.storage.getHistoryForFile(Uri.file(s.file('docs/README.md')));
    check(root.length === 1 && docs.length === 1, 'Each README.md has only its own history.');
}

async function testAtomicIndex() {
    log('\n[Test 3] Index writes are atomic');
    const s = await setup();
    s.write('a', '1');
    await s.storage.saveSnapshot(s.doc('a'), 'save');
    const before = fs.readFileSync(path.join(s.storeRoot, 'index.json'), 'utf8');
    const rename = fs.promises.rename;
    const showError = mockVscode.window.showErrorMessage;
    mockVscode.window.showErrorMessage = () => {};
    fs.promises.rename = async () => { throw new Error('disk gone'); };
    s.write('a', '2');
    const failed = await s.storage.saveSnapshot(s.doc('a'), 'save').then(() => false, () => true);
    fs.promises.rename = rename;
    mockVscode.window.showErrorMessage = showError;
    check(failed && fs.readFileSync(path.join(s.storeRoot, 'index.json'), 'utf8') === before,
        'A write that does not complete leaves the previous index whole.');
    check(!fs.readdirSync(s.storeRoot).some(n => /\.(tmp|lock)$/.test(n)), 'No temporary or lock file is left behind.');
}

async function testTwoWindows() {
    log('\n[Test 4] Two windows on one project');
    const s = await setup();
    const other = new HistoryStorage(s.context);
    s.write('a', 'a'); s.write('b', 'b'); s.write('c', 'c');
    await s.storage.saveSnapshot(s.doc('a'), 'save');
    await other.saveSnapshot(s.doc('b'), 'save');
    await s.storage.saveSnapshot(s.doc('c'), 'save');
    check(s.index().snapshots.length === 3, 'A stale cache does not overwrite the other window.');

    const names = Array.from({ length: 12 }, (_, i) => `p${i}`);
    names.forEach(n => s.write(n, n));
    await Promise.all(names.map((n, i) => (i % 2 ? other : s.storage).saveSnapshot(s.doc(n), 'save')));
    check(s.index().snapshots.length === 15, `Simultaneous saves all survive (${s.index().snapshots.length}/15).`);

    const lock = path.join(s.storeRoot, 'index.json.lock');
    fs.writeFileSync(lock, 'dead window');
    fs.utimesSync(lock, new Date(0), new Date(0));
    s.write('z', 'z');
    await s.storage.saveSnapshot(s.doc('z'), 'save');
    check(s.index().snapshots.length === 16 && !fs.existsSync(lock), 'An abandoned lock is taken over.');
}

async function testLabelsAndBuffer() {
    log('\n[Test 5] Labels and unsaved edits in range history');
    const s = await setup();
    const filter = new HistoryFilter(s.storage, new GitService());
    const text = third => `one\ntwo\n${third}\nfour\n`;
    s.write('a', text('old'));
    const first = await s.storage.saveSnapshot(s.doc('a'), 'save');
    await tick();
    await s.storage.createLabel('mark', undefined, undefined, Uri.file(s.file('a')));
    await tick();
    s.write('a', text('new'));
    const second = await s.storage.saveSnapshot(s.doc('a'), 'save');
    const history = await s.storage.getHistoryForFile(Uri.file(s.file('a')));
    const range = new mockVscode.Range(2, 0, 2, 3);
    const relevant = await filter.filterHistoryForSelection(history, Uri.file(s.file('a')), range);
    check(relevant.some(x => x.id === second.id), 'The change across a label is reported.');
    check(previousContentSnapshot(history, second.id)?.id === first.id, 'The diff base steps over the label.');

    // Two lines typed above, not saved: the selection is now on lines 4.
    w.textDocuments = [s.doc('a', undefined, `x\ny\n${text('new')}`)];
    const shifted = await filter.filterHistoryForSelection(history, Uri.file(s.file('a')), new mockVscode.Range(4, 0, 4, 3));
    check(shifted.some(x => x.id === second.id && x.relevantRange.start === 2), 'Lines are mapped from the unsaved buffer.');
}

async function testEnabledToggle() {
    log('\n[Test 6] chronos.enabled at runtime');
    const s = await setup();
    settings = { enabled: false };
    s.manager();
    s.write('a', '1');
    await save(s.doc('a'));
    check(!fs.existsSync(path.join(s.storeRoot, 'index.json')), 'Disabled: nothing is recorded.');
    settings = { enabled: true };
    await fire('onDidChangeConfiguration', { affectsConfiguration: () => true });
    await save(s.doc('a'));
    check(s.index().snapshots.length === 1, 'Enabled without a reload: the save is recorded.');
    settings = { enabled: false };
    await fire('onDidChangeConfiguration', { affectsConfiguration: () => true });
    s.write('a', '2');
    await save(s.doc('a'));
    check(s.index().snapshots.length === 1, 'Disabled again: recording stops.');
}

async function testRegistry() {
    log('\n[Test 7] workspaces.json');
    const s = await setup();
    s.write('a', '1');
    await s.storage.saveSnapshot(s.doc('a'), 'save');
    const registry = path.join(s.base, 'store', 'workspaces.json');
    const entries = fs.existsSync(registry) ? JSON.parse(fs.readFileSync(registry)).workspaces : [];
    check(entries.length === 1 && entries[0].rootPath === s.project &&
        path.basename(s.storeRoot) === `${entries[0].name}-${entries[0].id}`, 'A new project is registered under its storage folder.');
}

async function testExperiment() {
    log('\n[Test 8] Discarding an experiment');
    const s = await setup();
    s.write('a', 'a0'); s.write('b', 'b0'); s.write('doomed', 'd0'); s.write('dirty', 'disk');
    mockVscode.window.activeTextEditor = { document: s.doc('a') };
    w.textDocuments = [];
    const manager = s.manager();
    await manager.startExperiment('try');

    // A new manager stands for a reloaded window.
    for (const key of Object.keys(listeners)) delete listeners[key];
    const reloaded = s.manager();
    check(!!reloaded.activeExperiment, 'The experiment survives a reload.');

    await fire('onWillSaveTextDocument', { document: s.doc('b') });
    s.write('b', 'b1');
    s.write('a', 'a1');
    await fire('onWillDeleteFiles', { files: [Uri.file(s.file('doomed'))] });
    fs.unlinkSync(s.file('doomed'));
    s.write('created', 'new');
    await fire('onDidCreateFiles', { files: [Uri.file(s.file('created'))] });
    await s.storage.prune(30, 0.0000001);

    await reloaded.stopExperiment(false);
    check(s.read('a') === 'a0' && s.read('b') === 'b0', 'Every changed file is reverted, not only the first.');
    check(s.read('doomed') === 'd0' && !fs.existsSync(s.file('created')), 'Deleted files return and created ones go.');
    check(!s.index().snapshots.some(x => x.pinned), 'Baselines are no longer pinned afterwards.');
    check(!s.context.workspaceState.get('chronos.experiment'), 'Nothing is left of the experiment.');
    mockVscode.window.activeTextEditor = undefined;
}

async function testExportAndMultiRoot() {
    log('\n[Test 9] Share without content, and multi-root paths');
    const s = await setup();
    s.write('a', '1');
    const snapshot = await s.storage.saveSnapshot(s.doc('a'), 'save');
    const backup = new BackupService(s.storage);
    const target = path.join(s.base, 'share.chronos');
    await backup.exportSnapshot(snapshot, target);
    check(fs.existsSync(target), 'A readable snapshot is shared.');
    fs.unlinkSync(path.join(s.storeRoot, snapshot.storagePath));
    const empty = path.join(s.base, 'empty.chronos');
    const refused = await backup.exportSnapshot(snapshot, empty).then(() => false, () => true);
    check(refused && !fs.existsSync(empty), 'A share with no content fails instead of being written.');

    const second = s.folder('second', 1);
    w.workspaceFolders.push(second);
    s.write('only', 'x', second.uri.fsPath);
    const inSecond = await s.storage.saveSnapshot(s.doc('only', second.uri.fsPath), 'save');
    await s.storage.getProjectHistory(true);
    check(s.storage.getFolderForSnapshot(inSecond.id)?.fsPath === second.uri.fsPath, 'A snapshot knows its folder.');
    fs.unlinkSync(s.file('only', second.uri.fsPath));
    const resolved = await s.manager().resolveDeleted('only');
    check(resolved?.fsPath === s.file('only', second.uri.fsPath), 'A deleted file resolves to the folder it was in.');
}

(async () => {
    console.log = () => {};
    console.warn = () => {};
    try {
        for (const test of [testGitIgnore, testSameName, testAtomicIndex, testTwoWindows, testLabelsAndBuffer,
            testEnabledToggle, testRegistry, testExperiment, testExportAndMultiRoot]) {
            await test();
        }
    } catch (e) {
        failures++;
        console.error(e);
    } finally {
        fs.rmSync(sandbox, { recursive: true, force: true });
    }
    if (failures) {
        console.error(`\n❌ ${failures} capture/storage regression check(s) failed.`);
        process.exit(1);
    }
    log('\n✅ All capture/storage regression checks passed.');
    process.exit(0);
})();
