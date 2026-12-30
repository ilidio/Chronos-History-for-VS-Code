// Workspace churn and commit-range diffs, against a real throwaway repository,
// and the resolution of a snapshot to its content. Only vscode is mocked.
const Module = require('module');
const originalRequire = Module.prototype.require;
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { mockVscode } = require('./mock_vscode');

// Mock vscode module
Module.prototype.require = function(request) {
    if (request === 'vscode') {
        return mockVscode;
    }
    return originalRequire.apply(this, arguments);
};

// Inherited by the git the service runs, so nobody's own settings take part.
Object.assign(process.env, {
    GIT_AUTHOR_NAME: 'Chronos Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Chronos Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null'
});

const { GitService } = require('../out/git/gitService');
const { HistoryStorage } = require('../out/storage');

let failures = 0;
function check(ok, what, detail) {
    if (ok) {
        console.log(`✅ ${what}`);
    } else {
        failures++;
        console.error(`❌ ${what}`, detail === undefined ? '' : detail);
    }
}

function useWorkspace(root) {
    const folder = { uri: mockVscode.Uri.file(root), name: 'workspace', index: 0 };
    mockVscode.workspace.workspaceFolders = [folder];
    mockVscode.workspace.getWorkspaceFolder = () => folder;
}

async function runComparisonTests() {
    console.log('\n--- Starting Chronos Comparison Features Tests ---');

    // realpath: on macOS the temporary folder is a symlink, and git reports the target.
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-comparison-')));
    try {
        const git = (...args) => cp.execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
        const file = path.join(repo, 'file.ts');
        const write = (...lines) => fs.writeFileSync(file, lines.join('\n') + '\n');
        const commit = message => { git('add', '-A'); git('commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };

        git('init', '-q');
        write('one', 'two', 'three');
        const first = commit('first');
        write('one', 'TWO', 'three', 'four');
        // A second file in the same commit, which the diff of file.ts must leave out.
        fs.writeFileSync(path.join(repo, 'other.ts'), 'unrelated\n');
        const second = commit('second');

        useWorkspace(repo);
        const gitService = new GitService();

        console.log('\n[Test 1] Git Workspace Churn');
        const clean = await gitService.getWorkspaceChurn();
        check(clean.added === 0 && clean.deleted === 0, 'nothing is counted when nothing changed', clean);
        write('one', 'three', 'five', 'six', 'seven');
        const churn = await gitService.getWorkspaceChurn();
        // Against HEAD: "TWO" and "four" are gone; "five", "six" and "seven" are new.
        check(churn.added === 3 && churn.deleted === 2, 'uncommitted lines are counted: +3 -2', churn);

        console.log('\n[Test 2] Git Commit Range Diff');
        const changed = diff => diff.split('\n').filter(l => /^[+-](?![+-]{2} )/.test(l)).join(' ');
        const forward = await gitService.getCommitDiff(first, second, file);
        check(changed(forward) === '-two +TWO +four', 'the diff holds exactly what changed in the file', forward);
        check(forward.includes('\n one\n') && !forward.includes('other.ts'), 'with its context, and no other file', forward);
        const backward = await gitService.getCommitDiff(second, first, file);
        check(changed(backward) === '-TWO +two -four', 'the order of the commits is respected', backward);

        const warn = console.warn;
        console.warn = () => {};
        const unknown = await gitService.getCommitDiff('0'.repeat(40), second, file).finally(() => { console.warn = warn; });
        check(unknown.startsWith('Error calculating diff:'), 'an unknown commit is reported, not shown as "no changes"', unknown);

        // --- Test 3: Local Snapshot URI Resolution ---
        console.log('\n[Test 3] Snapshot URI Resolution');
        useWorkspace('/workspace');
        const storage = new HistoryStorage(new mockVscode.ExtensionContext());
        await storage.init();
        const snapshot = {
            id: 'snap-xyz',
            storagePath: 'snap-xyz',
            filePath: 'test.ts'
        };
        const snapUri = await storage.getSnapshotUri(snapshot, mockVscode.Uri.file('/workspace/test.ts'));
        check(path.basename(snapUri.fsPath) === 'snap-xyz' && snapUri.fsPath.startsWith('/globalStorage/'),
            'the snapshot resolves to its content in the storage folder', snapUri.fsPath);
    } catch (e) {
        failures++;
        console.error('❌ Comparison Tests Failed:', e);
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }

    if (failures) console.error(`\n❌ ${failures} comparison check(s) failed.`);
    else console.log('\n✅ All comparison checks passed.');
    process.exitCode = failures ? 1 : 0;
}

// Stays a failure unless the run reaches its end.
process.exitCode = 1;
runComparisonTests();
