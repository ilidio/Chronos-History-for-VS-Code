// Regression tests for the data-loss paths around restore, import, capture and
// the shared store. Each case destroyed or dropped something of the user's
// without saying so.
//
// Everything runs on a real temporary directory: restore and import go through
// both vscode.workspace.fs and node's fs, which the in-memory mock cannot show.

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
function check(ok, passMsg, failMsg) {
    if (ok) {
        console.log(`✅ ${passMsg}`);
    } else {
        failures++;
        console.error(`❌ ${failMsg}`);
    }
}

// --- the mock, pointed at the real filesystem ---
const Uri = mockVscode.Uri;
mockVscode.workspace.fs = {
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
const folderOf = uri => mockVscode.workspace.workspaceFolders
    .find(f => uri.fsPath === f.uri.fsPath || uri.fsPath.startsWith(f.uri.fsPath + path.sep));
mockVscode.workspace.getWorkspaceFolder = folderOf;
mockVscode.workspace.asRelativePath = uri => {
    const folder = folderOf(uri);
    return folder ? path.relative(folder.uri.fsPath, uri.fsPath) : uri.fsPath;
};
mockVscode.ProgressLocation = { Notification: 15 };
mockVscode.window.withProgress = async (_opts, task) => task({ report: () => {} });

// Loaded only now: the compiled modules copy the mock's members on import.
const AdmZip = require('adm-zip');
const { HistoryStorage } = require('../out/storage');
const { HistoryManager } = require('../out/historyManager');
const { BackupService } = require('../out/backup');
const { ProjectRestorer } = require('../out/timeTravel');
const { DeletedFileItem } = require('../out/views/deletedFilesProvider');

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-regression-'));
let run = 0;

/** A fresh shared store with one project open. */
async function setup() {
    const base = path.join(sandbox, String(++run));
    const open = name => {
        const dir = path.join(base, name);
        fs.mkdirSync(dir, { recursive: true });
        mockVscode.workspace.workspaceFolders = [{ uri: Uri.file(dir), name, index: 0 }];
        return dir;
    };
    const context = new mockVscode.ExtensionContext();
    context.storageUri = context.globalStorageUri = Uri.file(path.join(base, 'store'));
    const project = open('project-a');
    const storage = new HistoryStorage(context);
    await storage.init();
    const storeRoot = (await storage.getWorkspaceStorageRoot()).fsPath;
    const file = (rel, dir = project) => path.join(dir, rel);
    const write = (rel, text, dir) => fs.writeFileSync(file(rel, dir), text);
    const read = (rel, dir) => fs.readFileSync(file(rel, dir), 'utf8');
    const doc = (rel, dir) => {
        const p = file(rel, dir);
        return { uri: Uri.file(p), fileName: p, isDirty: false, getText: () => fs.readFileSync(p, 'utf8') };
    };
    const index = () => JSON.parse(fs.readFileSync(path.join(storeRoot, 'index.json'), 'utf8'));
    return { base, context, project, storeRoot, storage, open, file, write, read, doc, index };
}

const gitStub = { getDiff: async () => '' };
const ignoreStub = { refreshGitIgnorePatterns: () => {}, clearPatterns: () => {}, isPathIgnored: () => false };
const tick = () => new Promise(r => setTimeout(r, 5));

/** Runs "Restore Project", picking the entry whose timestamp is `at`. */
async function restoreTo(storage, at) {
    mockVscode.window.showQuickPick = async items => items.find(i => i.timestamp === at);
    mockVscode.window.showWarningMessage = async message => {
        check(!message.includes('$('), 'The confirmation shows a date, not icon markup.', message);
        return 'Restore';
    };
    await new ProjectRestorer(storage, undefined).restoreProjectState();
}

async function testRestoreDeletesNothing() {
    console.log('\n[Test 1] Restore Project never deletes, and keeps what it overwrites');
    const s = await setup();
    s.write('a.txt', 'v1');
    const first = await s.storage.saveSnapshot(s.doc('a.txt'), 'save');
    await tick();
    s.write('old.txt', 'was here long before Chronos saw it');
    await s.storage.saveSnapshot(s.doc('old.txt'), 'manual', 'Initial Baseline');
    s.write('a.txt', 'work never saved through VS Code');

    await restoreTo(s.storage, first.timestamp);

    check(fs.existsSync(s.file('old.txt')), 'A file with no history from then is still there.',
        'Restore deleted a file that merely had no history from then.');
    check(s.read('a.txt') === 'v1', 'The file with history was restored.', `a.txt holds ${s.read('a.txt')}`);
    const kept = s.index().snapshots.some(x => x.filePath === 'a.txt' &&
        fs.readFileSync(path.join(s.storeRoot, x.storagePath), 'utf8') === 'work never saved through VS Code');
    check(kept, 'The overwritten content was saved to history first.', 'The overwritten content is gone.');
}

function archive(target, snapshots, blobs) {
    const zip = new AdmZip();
    zip.addFile('index.json', Buffer.from(JSON.stringify({ snapshots })));
    for (const [name, content] of Object.entries(blobs)) zip.addFile(name, Buffer.from(content));
    zip.writeZip(target);
}

async function testImportCannotReachOutside() {
    console.log('\n[Test 2] A crafted import cannot reach outside the storage');
    const s = await setup();
    const victim = path.join(s.base, 'victim.txt');
    fs.writeFileSync(victim, 'not history');
    const escape = path.relative(s.storeRoot, victim);
    const entry = (id, extra) => ({ id, timestamp: 1, filePath: 'a.txt', eventType: 'save', storagePath: id, ...extra });
    const source = path.join(s.base, 'evil.zip');
    archive(source, [
        entry('blob-escape', { storagePath: escape }),
        entry('file-escape', { filePath: '../../x.txt' }),
        entry('file-absolute', { filePath: victim }),
        entry('good', { timestamp: Date.now() })
    ], { 'blob-escape': 'x', 'file-escape': 'x', 'file-absolute': 'x', good: 'fine' });

    await new BackupService(s.storage).importHistory(source);
    const ids = s.index().snapshots.map(x => x.id);
    check(ids.join() === 'good', 'Only the safe entry was imported.', `Imported: ${ids.join()}`);

    // An index poisoned by an earlier version must not delete anything either.
    const poisoned = s.index();
    poisoned.snapshots.push(entry('old-poison', { storagePath: escape }));
    fs.writeFileSync(path.join(s.storeRoot, 'index.json'), JSON.stringify(poisoned));
    await s.storage.prune(30, 500);
    check(fs.existsSync(victim), 'Pruning left the file outside storage alone.', 'Pruning deleted a file outside storage.');
    let refused = false;
    await s.storage.getSnapshotUri(entry('p', { storagePath: escape }), Uri.file(s.file('a.txt'))).catch(() => refused = true);
    check(refused, 'Reading through an escaping path is refused.', 'An escaping path was resolved.');
}

async function testImportSurvivesNextSave() {
    console.log('\n[Test 3] Imported history survives the next save');
    const s = await setup();
    s.write('a.txt', 'v1');
    await s.storage.saveSnapshot(s.doc('a.txt'), 'save');
    const source = path.join(s.base, 'other.zip');
    archive(source, [{ id: 'imported', timestamp: Date.now(), filePath: 'b.txt', eventType: 'save', storagePath: 'imported' }],
        { imported: 'from elsewhere' });
    await new BackupService(s.storage).importHistory(source);
    s.write('a.txt', 'v2');
    await s.storage.saveSnapshot(s.doc('a.txt'), 'save');
    check(s.index().snapshots.some(x => x.id === 'imported'),
        'The imported entry is still in the index.', 'The next save overwrote the imported entry.');
}

async function testProjectsStaySeparate() {
    console.log('\n[Test 4] Projects sharing a store do not reach into each other');
    const s = await setup();
    const b = s.open('project-b');
    s.write('README.md', 'B readme', b);
    s.write('only-b.txt', 'B only', b);
    await s.storage.saveSnapshot(s.doc('README.md', b), 'save');
    await s.storage.saveSnapshot(s.doc('only-b.txt', b), 'save');
    const bRoot = (await s.storage.getWorkspaceStorageRoot()).fsPath;
    fs.writeFileSync(path.join(s.base, 'store', 'workspaces.json'), JSON.stringify({
        workspaces: [{ name: 'project-b', id: path.basename(bRoot).split('-').pop(), rootPath: b }]
    }));

    s.open('project-a');
    await tick();
    s.write('README.md', 'A readme');
    const mine = await s.storage.saveSnapshot(s.doc('README.md'), 'save');

    const project = await s.storage.getProjectHistory(true);
    check(project.every(x => x.filePath === 'README.md') && project.length === 1,
        'Project history lists only this project.', `Listed: ${project.map(x => x.filePath)}`);
    const file = await s.storage.getHistoryForFile(Uri.file(s.file('README.md')));
    check(file.length === 1, 'File history ignores the same name elsewhere.', `${file.length} entries`);

    s.write('README.md', 'A edited');
    await restoreTo(s.storage, mine.timestamp);
    check(s.read('README.md') === 'A readme' && !fs.existsSync(s.file('only-b.txt')),
        'Restore used this project\'s content only.', 'Restore brought over another project\'s files.');
}

async function testDeletedFileRestore() {
    console.log('\n[Test 5] A deleted file can be previewed and restored');
    const s = await setup();
    const manager = new HistoryManager(s.context, s.storage, gitStub, ignoreStub);
    s.write('gone.txt', 'keep me');
    await s.storage.saveSnapshot(s.doc('gone.txt'), 'save');
    await tick();
    const uri = Uri.file(s.file('gone.txt'));
    fs.unlinkSync(uri.fsPath);
    await manager.onDelete({ files: [uri] });

    const latest = await manager.getLatestContent(uri);
    check(!!latest && fs.readFileSync(latest.uri.fsPath, 'utf8') === 'keep me',
        'Preview skips the "Deleted:" label.', 'No content found behind the delete label.');
    check(await manager.restoreDeletedFile(uri) && s.read('gone.txt') === 'keep me',
        'The file was restored.', 'The deleted file was not restored.');
    const item = new DeletedFileItem('gone.txt');
    check(item.command.arguments[0] === item, 'Clicking the tree item passes the item.',
        'Clicking the tree item passes something the handler cannot read.');
}

async function testCaptureNeverStops() {
    console.log('\n[Test 6] Saves are recorded without a usable previous snapshot');
    const s = await setup();
    documentListeners.save.length = 0;
    new HistoryManager(s.context, s.storage, gitStub, ignoreStub);

    s.write('a.txt', 'v1');
    await mockVscode.workspace.fireDocumentEvent('save', s.doc('a.txt'));
    check((await s.storage.getProjectHistory()).length === 1,
        'The first save of a file with no history is recorded.', 'Nothing was recorded.');

    fs.unlinkSync(path.join(s.storeRoot, s.index().snapshots[0].storagePath));
    s.write('a.txt', 'v2');
    await mockVscode.workspace.fireDocumentEvent('save', s.doc('a.txt'));
    check(s.index().snapshots.length === 2,
        'A save is recorded when the previous content is missing.', 'The save was dropped.');

    await mockVscode.workspace.fireDocumentEvent('save', s.doc('a.txt'));
    check(s.index().snapshots.length === 2, 'An unchanged save adds nothing.', 'A duplicate was recorded.');
}

async function testConcurrentSaves() {
    console.log('\n[Test 7] Concurrent saves and reloads keep every entry');
    const s = await setup();
    const names = ['a', 'b', 'c', 'd', 'e'];
    names.forEach(n => s.write(n, n));
    await Promise.all([
        ...names.map(n => s.storage.saveSnapshot(s.doc(n), 'save')),
        s.storage.getProjectHistory(true),
        s.storage.createLabel('mark')
    ]);
    check(s.index().snapshots.length === 6, 'All six entries are in the index.',
        `Only ${s.index().snapshots.length} of 6 were kept.`);
}

async function testZeroMaxDays() {
    console.log('\n[Test 8] maxDays 0 expires nothing');
    const s = await setup();
    s.write('a.txt', 'v1');
    await s.storage.saveSnapshot(s.doc('a.txt'), 'save');
    await tick();
    await s.storage.prune(0, 500);
    check(s.index().snapshots.length === 1, 'The history is still there.', 'maxDays: 0 wiped the history.');
}

(async () => {
    const log = console.log;
    console.log = (msg, ...rest) => { if (/^\s*(✅|\[Test)|\n\[Test/.test(String(msg))) log(msg, ...rest); };
    console.warn = () => {};
    try {
        for (const test of [testRestoreDeletesNothing, testImportCannotReachOutside, testImportSurvivesNextSave,
            testProjectsStaySeparate, testDeletedFileRestore, testCaptureNeverStops, testConcurrentSaves, testZeroMaxDays]) {
            await test();
        }
    } catch (e) {
        failures++;
        console.error(e);
    } finally {
        fs.rmSync(sandbox, { recursive: true, force: true });
    }
    if (failures) {
        console.error(`\n❌ ${failures} restore/import regression check(s) failed.`);
        process.exit(1);
    }
    log('\n✅ All restore/import regression checks passed.');
    process.exit(0);
})();
