/**
 * Restoring a selection in a real editor.
 *
 * The list stays open beside the editor, so the block has to be followed through
 * whatever is typed, undone or reloaded meanwhile. That rests entirely on what
 * VS Code reports in `onDidChangeTextDocument`, which a mock would only repeat
 * back to us.
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const vscode = require('vscode');

const OUT = path.resolve(__dirname, '../../../out');
const { TrackedBlock, restoreBlock } = require(path.join(OUT, 'trackedBlock.js'));
const FIXTURE = path.resolve(__dirname, '../fixture');
const SCRATCH = path.join(FIXTURE, 'selection_restore.txt');
const REOPENED = path.join(FIXTURE, 'selection_reopened.txt');
const TRACKED = path.join(FIXTURE, 'sample.ts');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const NOW = ['above', 'start {', '  body', '}', 'below', ''].join('\n');
// The same block in two older versions, elsewhere in the file and of other heights.
const LONGER = ['x', 'y', 'start {', '  one', '  two', '  three', '}', 'z', ''].join('\n');
const LONGER_RANGE = { start: 2, end: 6 };
const SHORTER = ['start {}', 'z', ''].join('\n');
const SHORTER_RANGE = { start: 0, end: 0 };

async function until(condition, what) {
    for (let i = 0; i < 100; i++) {
        if (await condition()) return;
        await sleep(100);
    }
    assert.fail(`timed out waiting for ${what}`);
}

describe('selection history in a real editor', () => {
    const uri = vscode.Uri.file(SCRATCH);
    const notices = [];
    const real = {};
    let storeDir;
    let block;

    before(async () => {
        storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-selection-'));
        const config = vscode.workspace.getConfiguration('chronos');
        await config.update('customStoragePath', storeDir, vscode.ConfigurationTarget.Global);
        await config.update('enabled', false, vscode.ConfigurationTarget.Global);
        await sleep(1000);
        for (const name of ['showWarningMessage', 'showInformationMessage', 'showErrorMessage']) {
            real[name] = vscode.window[name];
            vscode.window[name] = async (message) => { notices.push([name, message]); };
        }
    });

    after(async () => {
        Object.assign(vscode.window, real);
        const config = vscode.workspace.getConfiguration('chronos');
        await config.update('customStoragePath', undefined, vscode.ConfigurationTarget.Global);
        await config.update('enabled', undefined, vscode.ConfigurationTarget.Global);
        fs.rmSync(storeDir, { recursive: true, force: true });
        fs.rmSync(SCRATCH, { force: true });
        fs.rmSync(REOPENED, { force: true });
    });

    afterEach(async () => {
        block?.dispose();
        block = undefined;
        await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    });

    /** Opens `text` with lines 1-3, the block, tracked. */
    async function open(text = NOW) {
        fs.writeFileSync(SCRATCH, text);
        const document = await vscode.workspace.openTextDocument(uri);
        // A document VS Code kept from the previous test catches up with the disk.
        await until(() => document.getText() === text, 'the scratch file to be loaded');
        const editor = await vscode.window.showTextDocument(document, { preview: false });
        block = new TrackedBlock(uri, { startLine: 1, endLine: 3 });
        return { document, editor };
    }

    const lines = (...all) => all.join('\n');

    it('replaces the block and nothing else', async () => {
        const { document } = await open();
        assert.strictEqual(await restoreBlock(document, block, LONGER, LONGER_RANGE), 'restored');
        assert.strictEqual(document.getText(), lines('above', 'start {', '  one', '  two', '  three', '}', 'below', ''));
        assert.strictEqual(fs.readFileSync(SCRATCH, 'utf8'), NOW, 'the restore must be left unsaved');
    });

    it('hits the right lines again after a restore of another height', async () => {
        const { document } = await open();
        await restoreBlock(document, block, LONGER, LONGER_RANGE);
        assert.strictEqual(await restoreBlock(document, block, SHORTER, SHORTER_RANGE), 'restored');
        assert.strictEqual(document.getText(), lines('above', 'start {}', 'below', ''));
        assert.strictEqual(await restoreBlock(document, block, LONGER, LONGER_RANGE), 'restored');
        assert.strictEqual(document.getText(), lines('above', 'start {', '  one', '  two', '  three', '}', 'below', ''));
    });

    it('follows a single empty line that was filled with several', async () => {
        const { document } = await open(lines('above', '', 'below', ''));
        block.dispose();
        block = new TrackedBlock(uri, { startLine: 1, endLine: 1 });
        await restoreBlock(document, block, lines('', 'a', 'b'), { start: 0, end: 2 });
        assert.strictEqual(document.getText(), lines('above', '', 'a', 'b', 'below', ''));
        await restoreBlock(document, block, 'c', { start: 0, end: 0 });
        assert.strictEqual(document.getText(), lines('above', 'c', 'below', ''));
    });

    it('keeps what was typed around the block while the list was open', async () => {
        const { document, editor } = await open();
        await editor.edit(e => e.insert(new vscode.Position(0, 0), 'new 1\nnew 2\n'));
        // Typed the way a person does: Enter at the end of the last line, then text.
        const end = document.lineAt(5).range.end;
        editor.selection = new vscode.Selection(end, end);
        await vscode.commands.executeCommand('type', { text: '\n' });
        await vscode.commands.executeCommand('type', { text: 'mine' });
        const typed = document.lineAt(6).text;
        assert.match(typed, /mine$/, 'the text should be on the line under the block');

        assert.strictEqual(await restoreBlock(document, block, SHORTER, SHORTER_RANGE), 'restored');
        assert.strictEqual(document.getText(), lines('new 1', 'new 2', 'above', 'start {}', typed, 'below', ''));
    });

    it('is undone in one step, and still knows where the block is', async () => {
        const { document } = await open();
        await restoreBlock(document, block, LONGER, LONGER_RANGE);
        await vscode.window.showTextDocument(document);
        await vscode.commands.executeCommand('undo');
        assert.strictEqual(document.getText(), NOW);
        assert.deepStrictEqual(block.locate(document), { startLine: 1, endLine: 3 });
        assert.strictEqual(await restoreBlock(document, block, SHORTER, SHORTER_RANGE), 'restored');
        assert.strictEqual(document.getText(), lines('above', 'start {}', 'below', ''));
    });

    it('restores nothing once an edit crossed an edge of the block', async () => {
        const { document, editor } = await open();
        await editor.edit(e => e.replace(new vscode.Range(0, 2, 1, 3), 'joined'));
        const edited = document.getText();
        assert.strictEqual(await restoreBlock(document, block, LONGER, LONGER_RANGE), 'lost');
        assert.strictEqual(document.getText(), edited);
    });

    it('keeps the line endings of the file', async () => {
        const { document } = await open(NOW.replace(/\n/g, '\r\n'));
        assert.strictEqual(document.eol, vscode.EndOfLine.CRLF);
        assert.strictEqual(await restoreBlock(document, block, LONGER, LONGER_RANGE), 'restored');
        assert.strictEqual(document.getText(), ['above', 'start {', '  one', '  two', '  three', '}', 'below', ''].join('\r\n'));
    });

    it('restores nothing when the file came back different', async () => {
        // A file of its own, opened as a click would: VS Code keeps a document
        // an extension opened for minutes, and this one has to be let go.
        const reopened = vscode.Uri.file(REOPENED);
        fs.writeFileSync(REOPENED, NOW);
        await vscode.commands.executeCommand('vscode.open', reopened, { preview: false });
        const document = vscode.window.activeTextEditor.document;
        assert.strictEqual(document.uri.fsPath, REOPENED);
        block = new TrackedBlock(reopened, { startLine: 1, endLine: 3 });
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
        await until(() => document.isClosed, 'the document to be closed');

        const changed = 'inserted while closed\n' + NOW;
        fs.writeFileSync(REOPENED, changed);
        const again = await vscode.workspace.openTextDocument(reopened);
        await vscode.window.showTextDocument(again, { preview: false });
        assert.strictEqual(again.getText(), changed);
        assert.strictEqual(await restoreBlock(again, block, LONGER, LONGER_RANGE), 'lost');
        assert.strictEqual(again.getText(), changed);
    });

    it('says that lines never committed have no Git history', async () => {
        const before = fs.readFileSync(TRACKED, 'utf8');
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(TRACKED));
        const editor = await vscode.window.showTextDocument(document, { preview: false });
        assert.ok(!document.isDirty, 'the file should start clean');
        await editor.edit(e => e.insert(new vscode.Position(0, 0), '// unsaved one\n// unsaved two\n'));
        editor.selection = new vscode.Selection(0, 0, 1, 5);

        notices.length = 0;
        await vscode.commands.executeCommand('chronos.gitHistoryForSelection');
        assert.deepStrictEqual(notices, [['showInformationMessage',
            'Chronos: lines 1-2 are not committed yet, so Git has no history for them.']]);

        await vscode.commands.executeCommand('workbench.action.files.revert');
        assert.strictEqual(document.getText(), before);
        assert.strictEqual(fs.readFileSync(TRACKED, 'utf8'), before, 'the test wrote to a file of this repository');
    });
});
