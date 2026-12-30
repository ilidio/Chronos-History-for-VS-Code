/**
 * History for a selection is about the selection, and nothing next to it.
 *
 *  - lines with no earlier version say so, instead of borrowing the history of
 *    the lines around them (real git, saved and unsaved)
 *  - "Restore Selection" writes back those lines alone, wherever they have gone
 *    since the list was opened, and refuses when it cannot tell
 *  - with nothing selected, the line under the cursor is what is asked about
 *
 * Only vscode is mocked; git and the files are real.
 */
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { mockVscode, commandsMap, documentListeners } = require('./mock_vscode');

const originalRequire = Module.prototype.require;
Module.prototype.require = function (request) {
    return request === 'vscode' ? mockVscode : originalRequire.apply(this, arguments);
};
const log = console.log;
console.log = () => {};
console.warn = () => {};

let failed = 0, passed = 0;
function check(condition, message, detail) {
    if (condition) { passed++; log(`  ✅ ${message}`); }
    else { failed++; console.error(`  ❌ ${message}${detail === undefined ? '' : ` — got ${JSON.stringify(detail)}`}`); }
}
const equal = (actual, expected, message) => check(JSON.stringify(actual) === JSON.stringify(expected), message, actual);

// ─── vscode, as far as an edit needs it ──────────────────────────────────────
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-selection-')));
const documents = new Map();

class Document {
    constructor(file, text) {
        this.uri = mockVscode.Uri.file(file);
        this.fileName = file;
        this.text = text;
        this.eol = text.includes('\r\n') ? 2 : 1;
        this.isDirty = false;
        documents.set(file, this);
    }
    get lines() { return this.text.split(/\r?\n/); }
    get lineCount() { return this.lines.length; }
    getText() { return this.text; }
    lineAt(line) {
        if (line >= this.lineCount) throw new Error('Illegal value for `line`');
        return { text: this.lines[line] };
    }
    offset({ line, character }) {
        const breaks = this.eol === 2 ? 2 : 1;
        return this.lines.slice(0, line).reduce((n, l) => n + l.length + breaks, 0) + character;
    }
    /** Edits like VS Code does: the text first, then one event. */
    edit(startLine, startChar, endLine, endChar, text) {
        const range = new mockVscode.Range(startLine, startChar, endLine, endChar);
        const from = this.offset(range.start), to = this.offset(range.end);
        this.text = this.text.slice(0, from) + text + this.text.slice(to);
        this.isDirty = true;
        for (const handler of [...documentListeners.change]) handler({ document: this, contentChanges: [{ range, text }] });
    }
}

let acceptEdits = true;
const notices = [];
let answer;
Object.assign(mockVscode, {
    EndOfLine: { LF: 1, CRLF: 2 },
    ConfigurationTarget: { Global: 1 },
    WorkspaceEdit: class {
        constructor() { this.edits = []; }
        replace(uri, range, text) { this.edits.push({ uri, range, text }); }
    }
});
Object.assign(mockVscode.workspace, {
    workspaceFolders: [{ uri: mockVscode.Uri.file(root), name: 'w', index: 0 }],
    getWorkspaceFolder: () => ({ uri: mockVscode.Uri.file(root), name: 'w', index: 0 }),
    applyEdit: async edit => {
        if (!acceptEdits) return false;
        for (const { uri, range, text } of edit.edits) {
            documents.get(uri.fsPath).edit(range.start.line, range.start.character, range.end.line, range.end.character, text);
        }
        return true;
    },
    openTextDocument: async uri => documents.get(uri.fsPath)
});
Object.assign(mockVscode.workspace.fs, {
    readFile: async uri => fs.readFileSync(uri.fsPath),
    stat: async uri => ({ type: 1, size: fs.statSync(uri.fsPath).size })
});
mockVscode.window.showTextDocument = async () => {};
for (const kind of ['showWarningMessage', 'showInformationMessage', 'showErrorMessage', 'setStatusBarMessage']) {
    mockVscode.window[kind] = async (message, ...rest) => { notices.push({ kind, message: String(message), rest }); return answer; };
}
let toHost;
const posted = [];
mockVscode.window.createWebviewPanel = () => ({
    webview: {
        html: '', cspSource: 'x', asWebviewUri: u => u,
        onDidReceiveMessage: handler => { toHost = handler; },
        postMessage: message => { posted.push(message); }
    },
    onDidDispose: () => {}, reveal: () => {}, dispose: () => {}
});

const { parseHunks, mapRangeBackwards, isRangeNew } = require('../out/utils/rangeMapper');
const { shiftRange, TrackedBlock, restoreBlock } = require('../out/trackedBlock');
const { HistoryFilter } = require('../out/historyFilter');
const { HistoryStorage } = require('../out/storage');
const { GitService } = require('../out/git/gitService');
const { createHistoryActions } = require('../out/historyActions');

const lines = (startLine, endLine) => ({ startLine, endLine });
const change = (sl, sc, el, ec, text) => ({ range: { start: { line: sl, character: sc }, end: { line: el, character: ec } }, text });
const selection = (startLine, startChar, endLine, endChar) => {
    const range = new mockVscode.Range(startLine, startChar, endLine, endChar);
    range.active = range.end;
    return range;
};
const body = text => text.join('\n') + '\n';

function testRanges() {
    log('\n[Ranges] lines the old version does not have');
    const inserted = parseHunks('@@ -5,0 +6,3 @@\n+a\n+b\n+c\n');
    check(isRangeNew(lines(5, 7), inserted), 'all of an insertion is new');
    check(isRangeNew(lines(6, 6), inserted), 'and so is one line of it');
    check(!isRangeNew(lines(4, 6), inserted), 'a line above it is not');
    check(!isRangeNew(lines(6, 8), inserted), 'a line below it is not');
    check(!isRangeNew(lines(5, 6), parseHunks('@@ -6,1 +6,2 @@\n-x\n+a\n+b\n')), 'rewritten lines have an earlier version');

    equal(mapRangeBackwards(lines(3, 6), inserted), lines(3, 4), 'an insertion across the end adds no line that was outside');
    equal(mapRangeBackwards(lines(3, 7), inserted), lines(3, 4), 'nor does one that ends with the range');
    equal(mapRangeBackwards(lines(6, 9), inserted), lines(5, 6), 'an insertion across the start leaves the lines below it');
    equal(mapRangeBackwards(lines(3, 5), parseHunks('@@ -6,2 +6,1 @@\n-x\n-y\n+a\n')), lines(3, 6), 'a rewritten last line maps to all it replaced');
}

function testShift() {
    log('\n[Following] where the lines are after an edit');
    const at = (range, changes, below) => shiftRange(range, [].concat(changes), below) ?? null;
    const block = lines(5, 8);
    equal(at(block, change(2, 3, 2, 3, '\nnew')), lines(6, 9), 'a line typed above moves them');
    equal(at(block, change(5, 0, 5, 0, 'import x;\n')), lines(6, 9), 'a line pasted right above is not one of them');
    equal(at(block, change(3, 0, 5, 0, '')), lines(3, 6), 'lines deleted right above move them back');
    equal(at(block, change(6, 2, 6, 2, 'x\r\ny\r\nz')), lines(5, 10), 'lines typed inside are theirs');
    equal(at(block, change(6, 0, 8, 0, '')), lines(5, 6), 'lines deleted inside are gone from them');
    equal(at(block, change(8, 0, 9, 0, '')), lines(5, 7), 'so is the last one, deleted whole');
    equal(at(block, change(5, 0, 8, 4, 'one')), lines(5, 5), 'replacing them all keeps what replaced them');
    equal(at(block, change(9, 0, 9, 0, 'below\n')), block, 'a line pasted below changes nothing');
    equal(at(block, change(8, 4, 8, 4, '\n'), true), block, 'Enter at the end of the last line opens a line below');
    equal(at(block, change(8, 2, 8, 2, '\n')), lines(5, 9), 'Enter in the middle of it splits a line of theirs');
    equal(at(block, change(5, 0, 9, 0, '')), null, 'deleting them all loses them');
    equal(at(block, change(4, 2, 6, 1, 'x')), null, 'an edit across the start loses them');
    equal(at(block, change(7, 0, 10, 1, 'x\ny')), null, 'an edit across the end loses them');
    equal(at(block, change(4, 9, 5, 0, '')), null, 'joining the first line to the one above loses them');
    equal(at(block, [change(10, 0, 10, 0, 'z\n'), change(7, 0, 7, 0, 'y\n'), change(1, 0, 1, 0, 'x\n\n')]), lines(7, 11),
        'edits of one event above, inside and below add up');
    equal(at(block, [change(7, 0, 9, 0, ''), change(6, 0, 7, 0, 'a\nb\n')]), lines(5, 7),
        'each is read against the text before the event');
}

async function testFollowing() {
    log('\n[Following] a document over time');
    const file = path.join(root, 'follow.ts');
    const doc = new Document(file, body(['a', 'b', 'c', 'd', 'e']));
    const before = documentListeners.change.length;
    let block = new TrackedBlock(doc.uri, lines(1, 2));

    doc.edit(2, 1, 2, 1, '\nafter');
    equal(block.locate(doc), lines(1, 2), 'typing a new line after the block does not add it');
    doc.edit(0, 0, 0, 0, 'top\n');
    equal(block.locate(doc), lines(2, 3), 'the block moves with the text');
    new Document(path.join(root, 'other.ts'), 'x\n').edit(0, 0, 0, 0, 'y\ny\n');
    equal(block.locate(doc), lines(2, 3), 'edits to another file do not');

    equal(await restoreBlock(doc, block, body(['h', 'B1', 'B2', 'B3', 't']), { start: 1, end: 3 }), 'restored', 'the lines are restored');
    equal(doc.text, body(['top', 'a', 'B1', 'B2', 'B3', 'after', 'd', 'e']), 'and nothing around them changed');
    equal(await restoreBlock(doc, block, body(['only']), { start: 0, end: 0 }), 'restored', 'a second restore follows the first');
    equal(doc.text, body(['top', 'a', 'only', 'after', 'd', 'e']), 'and replaces exactly what the first one wrote');
    equal(await restoreBlock(doc, block, body(['', 'x', 'y']), { start: 0, end: 2 }), 'restored', 'a version starting with a blank line');
    equal(block.locate(doc), lines(2, 4), 'is still followed whole');

    acceptEdits = false;
    const untouched = doc.text;
    equal(await restoreBlock(doc, block, body(['z']), { start: 0, end: 0 }), 'rejected', 'an edit VS Code refuses is reported');
    acceptEdits = true;
    equal(doc.text, untouched, 'with the file as it was');

    doc.edit(1, 0, 2, 0, 'q');
    equal(await restoreBlock(doc, block, body(['z']), { start: 0, end: 0 }), 'lost', 'an edit across the edge: nothing to restore over');
    check(!doc.text.includes('z'), 'and nothing is written');
    block.dispose();
    equal(documentListeners.change.length, before, 'dispose stops listening');

    const close = d => [...documentListeners.close].forEach(h => h(d));
    const open = d => mockVscode.workspace.fireDocumentEvent('open', d);
    block = new TrackedBlock(doc.uri, lines(1, 1));
    close(doc);
    await open(doc);
    equal(block.locate(doc), lines(1, 1), 'closed and reopened unchanged, the block is still known');
    close(doc);
    doc.text = 'pulled\n' + doc.text;
    await open(doc);
    check(block.locate(doc) === undefined, 'reopened with other text, it is not');
    block.dispose();
    block = new TrackedBlock(doc.uri, lines(1, 1));
    close(doc);
    doc.text = 'pulled\n' + doc.text;
    check(block.locate(doc) === undefined, 'nor before the open event arrives');
    block.dispose();

    const gap = new Document(path.join(root, 'gap.ts'), body(['a', '', 'b']));
    block = new TrackedBlock(gap.uri, lines(1, 1));
    await restoreBlock(gap, block, body(['', 'x', 'y']), { start: 0, end: 2 });
    equal(block.locate(gap), lines(1, 3), 'a single empty line filled with several is followed whole');
    block.dispose();

    const windows = new Document(path.join(root, 'crlf.ts'), 'a\r\nb\r\nc\r\n');
    block = new TrackedBlock(windows.uri, lines(1, 1));
    await restoreBlock(windows, block, 'x\ny\n', { start: 0, end: 1 });
    equal(windows.text, 'a\r\nx\r\ny\r\nc\r\n', "the file's own line endings are kept");
    block.dispose();
}

const FOO = 'function foo() {';
function history(name, versions) {
    // Newest first, like storage returns them.
    return versions.map((text, i) => {
        const id = `${name}-${versions.length - i}`;
        fs.writeFileSync(path.join(root, id), body(text));
        return { id, timestamp: 1000 * (versions.length - i), filePath: `${name}.ts`, eventType: 'save', storagePath: id };
    });
}
const newFilter = () => new HistoryFilter({ getSnapshotUri: async s => mockVscode.Uri.file(path.join(root, s.storagePath)) }, new GitService());

async function testFilter() {
    log('\n[Local history] the trail ends where the lines were written');
    const base = ['h1', 'h2', 'h3', 'h4', 't1', 't2'];
    const block = ['new1', 'new2', 'new3'];
    const withBlock = [...base.slice(0, 4), ...block, ...base.slice(4)];
    const changed = withBlock.map(l => l === 'new2' ? 'NEW2' : l);
    const file = path.join(root, 'origin.ts');
    fs.writeFileSync(file, body(changed));
    const uri = mockVscode.Uri.file(file);
    const older = base.map(l => l === 'h4' ? 'H4' : l);
    let result = await newFilter().filterHistoryForRange(history('origin', [changed, withBlock, base, older]), uri, selection(4, 0, 6, 1));
    equal(result.relevant.map(s => s.id), ['origin-4', 'origin-3'], 'versions from before the lines existed are left out');
    equal(result.relevant[1]?.rangeAnchoring, 'origin', 'and the one that introduced them is the origin');
    equal(result.relevant.map(s => s.relevantRange), [{ start: 4, end: 6 }, { start: 4, end: 6 }], 'with the right lines');
    check(!result.relevant.some(s => s.rangeApproximate), 'nothing there is a guess');

    result = await newFilter().filterHistoryForRange(history('newer', [base, older]), uri, selection(4, 0, 6, 1));
    equal([result.relevant.length, result.newerThanHistory], [0, true], 'lines newer than every snapshot are reported as such');
    result = await newFilter().filterHistoryForRange(history('newerfoo', [base, older]), uri, selection(4, 0, 6, 1), { signatureLine: 'new1' });
    equal([result.relevant.length, result.newerThanHistory], [0, true], 'a block found by name too');
    result = await newFilter().filterHistoryForRange(history('older', [changed, withBlock]), uri, selection(0, 0, 1, 1));
    equal([result.relevant.length, result.newerThanHistory ?? false], [0, false], 'lines that never changed are a different answer');

    const rest = ['o1', 'o2', 'o3', 'o4', 'o5', 'o6'];
    const now = ['h', FOO, '    x', '}', ...rest, 't'];
    fs.writeFileSync(file, body(now));
    result = await newFilter().filterHistoryForRange(
        history('moved', [now, ['h', ...rest, FOO, '    x', '}', 't'], ['h', ...rest, FOO, '    y', '}', 't']]),
        uri, selection(1, 0, 3, 1), { signatureLine: FOO });
    equal(result.relevant.map(s => !!s.rangeApproximate), [false, true, true],
        'once the block had to be looked for, its extent is marked as a guess from there back');
}

const GIT_ENV = {
    ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid'
};
const git = (...args) => cp.execFileSync('git', args, { cwd: root, env: GIT_ENV, encoding: 'utf8' });

function edit(doc, range) {
    mockVscode.window.activeTextEditor = { document: doc, selection: range };
}

async function testGitCommand() {
    log('\n[Git history] the command, with real git');
    const file = path.join(root, 'tracked.ts');
    const committed = ['one', 'two', 'three', 'four', 'five'];
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(file, body(committed));
    git('add', 'tracked.ts'); git('commit', '-qm', 'first');
    committed[2] = 'THREE';
    fs.writeFileSync(file, body(committed));
    git('commit', '-qam', 'second');

    let asked = [];
    const original = GitService.prototype.getHistoryForSelection;
    GitService.prototype.getHistoryForSelection = async function (f, start, end, config) {
        const result = await original.call(this, f, start, end, config);
        asked.push({ start, end, messages: result.commits.map(c => c.message.trim()) });
        return result;
    };
    const run = async (doc, range) => {
        edit(doc, range);
        asked = []; notices.length = 0; posted.length = 0;
        await commandsMap.get('chronos.gitHistoryForSelection')();
    };
    try {
        await run(new Document(file, body(committed)), selection(2, 3, 2, 3));
        equal(asked, [{ start: 2, end: 2, messages: ['second', 'first'] }], 'with nothing selected, the line under the cursor');
        check(posted.some(m => m.command === 'load' && m.mode === 'git' && m.items.length === 2), 'and its history is shown');

        const grown = [...committed.slice(0, 2), 'fresh1', 'fresh2', ...committed.slice(2)];
        const dirty = new Document(file, body(grown));
        dirty.isDirty = true;
        for (const [how, doc] of [['unsaved', dirty], ['saved', new Document(file, body(grown))]]) {
            if (how === 'saved') fs.writeFileSync(file, body(grown));
            await run(doc, selection(2, 0, 3, 6));
            equal(asked, [], `${how}, never committed: git log -L is not asked about the neighbours`);
            check(posted.length === 0, 'no list is opened');
            check(notices.length === 1 && /lines 3-4 are not committed yet/.test(notices[0].message), 'and the user is told why', notices);
            check(notices[0]?.rest.includes('Show Local History'), 'with the local history on offer');
        }
        await run(documents.get(file), selection(3, 1, 3, 1));
        check(/line 4 is not committed yet/.test(notices[0]?.message), 'one line reads as one line', notices);
        await run(documents.get(file), selection(1, 0, 2, 6));
        equal(asked, [{ start: 1, end: 1, messages: ['first'] }], 'partly new: the committed part, and only that');
    } finally {
        GitService.prototype.getHistoryForSelection = original;
    }
}

async function testRestoreFromList() {
    log('\n[Restore Selection] from the list to the file');
    const file = path.join(root, 'restore.ts');
    const older = ['a', 'b', FOO, '    old', '    older', '}', 'c', 'd'];
    const newer = ['a', 'b', FOO, '    new', '}', 'c', 'D'];
    fs.writeFileSync(file, body(newer));
    const snapshots = history('restore', [newer, older]);
    const real = { h: HistoryStorage.prototype.getHistoryForFile, u: HistoryStorage.prototype.getSnapshotUri };
    HistoryStorage.prototype.getHistoryForFile = async () => snapshots;
    HistoryStorage.prototype.getSnapshotUri = async s => mockVscode.Uri.file(path.join(root, s.storagePath));
    const openList = async doc => {
        edit(doc, selection(2, 0, 4, 1));
        posted.length = 0;
        await commandsMap.get('chronos.showHistoryForSelection')();
        return posted.find(m => m.command === 'load');
    };
    const restore = () => toHost({ command: 'restore', id: 'restore-1' });
    try {
        let doc = new Document(file, body(newer));
        const list = await openList(doc);
        check(list?.block === true && list.items.some(i => i.id === 'restore-1'), 'the list is about the block');
        doc.edit(0, 0, 0, 0, 'typed meanwhile\n');
        await restore();
        equal(doc.text, body(['typed meanwhile', 'a', 'b', ...older.slice(2, 6), 'c', 'D']),
            'only the block goes back; the change below it and the line typed above stay');

        doc.edit(2, 0, 3, 3, 'x');
        const broken = doc.text;
        notices.length = 0;
        await restore();
        equal(doc.text, broken, 'after an edit across the edge nothing is written');
        check(notices.some(n => /nothing was restored/.test(n.message)), 'and the user is told', notices);

        // A guessed extent asks first.
        doc = new Document(file, body(newer));
        const guess = (await openList(doc)).items.find(i => i.id === 'restore-1');
        guess.rangeApproximate = true;
        notices.length = 0;
        await restore();
        equal(doc.text, body(newer), 'a guessed extent is not written without a yes');
        check(notices[0]?.rest[0]?.modal === true, 'the question is modal');
        answer = 'Restore These Lines';
        await restore();
        answer = undefined;
        equal(doc.text, body(['a', 'b', ...older.slice(2, 6), 'c', 'D']), 'and is written after one');
    } finally {
        HistoryStorage.prototype.getHistoryForFile = real.h;
        HistoryStorage.prototype.getSnapshotUri = real.u;
    }

    const calls = [];
    commandsMap.set('chronos.restoreSnapshot', (...args) => calls.push(['file', ...args]));
    const actions = createHistoryActions({ restoreSelection: async (...args) => { calls.push(['block', ...args]); } });
    const block = {}, ranged = { id: 'r', relevantRange: { start: 1, end: 2 } }, plain = { id: 'p' };
    await actions.restore({ mode: 'local', filePath: '/w/a.ts', block }, ranged);
    await actions.restore({ mode: 'local', filePath: '/w/a.ts', block }, plain);
    await actions.restore({ mode: 'local', filePath: '/w/a.ts' }, ranged);
    equal(calls.map(c => c[0]), ['block', 'file', 'file'], 'the block needs both a followed selection and its lines in that version');
    check(calls[0][1] === ranged && calls[0][3] === block, 'and gets both');
}

function testMenus() {
    log('\n[Menus] both commands are there without a selection');
    const menu = require('../package.json').contributes.menus['chronos/context'];
    for (const command of ['chronos.showHistoryForSelection', 'chronos.gitHistoryForSelection']) {
        equal(menu.filter(m => m.command === command).map(m => m.when), ['editorTextFocus'], command);
    }
}

(async () => {
    try {
        testRanges();
        testShift();
        await testFollowing();
        await testFilter();
        require('../out/extension').activate(new mockVscode.ExtensionContext());
        await testGitCommand();
        await testRestoreFromList();
        testMenus();
    } catch (e) {
        failed++;
        console.error('Test suite error:', e);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
    log(`\n--- Selection Restore Tests: ${passed} passed, ${failed} failed ---\n`);
    process.exit(failed > 0 ? 1 : 0);
})();
