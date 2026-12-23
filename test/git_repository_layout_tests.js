// Real-git regressions: a workspace that is a subfolder of its repository, large
// files, temporary diff names, commit comparison and the history settings.

const Module = require('module');
const originalRequire = Module.prototype.require;
const path = require('path');
const fs = require('fs');
const os = require('os');
const cp = require('child_process');
const { mockVscode } = require('./mock_vscode_real_fs');

Module.prototype.require = function (request) {
    if (request === 'vscode') return mockVscode;
    return originalRequire.apply(this, arguments);
};

const { GitService } = require('../out/git/gitService');
const { parseHunks, isRangeRelevant, asRange } = require('../out/utils/rangeMapper');
const { tempFileName } = require('../out/tempFiles');

let failed = 0;
function check(ok, msg) {
    if (ok) console.log(`  ✅ ${msg}`);
    else { failed++; console.error(`  ❌ ${msg}`); }
}

const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Chronos Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Chronos Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null'
};

async function main() {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-layout-'));
    const git = (...args) => cp.execFileSync('git', args, { cwd: repo, env }).toString().trim();
    const write = (rel, text) => {
        fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
        fs.writeFileSync(path.join(repo, rel), text);
    };
    const commit = message => { git('add', '-A'); git('commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };

    try {
        git('init', '-q', '-b', 'main');
        const big = 'x'.repeat(100) + '\n';
        write('app/src/a.js', 'one\ntwo\nthree\n');
        write('app/big.txt', big.repeat(20000)); // about 2MB
        const first = commit('first');
        write('app/src/a.js', 'one\nTWO\nthree\n');
        const second = commit('second');

        git('checkout', '-q', '-b', 'side');
        write('side.txt', 'side\n');
        commit('side work');
        git('checkout', '-q', 'main');
        write('app/src/a.js', 'one\nTWO\nTHREE\n');
        commit('third');
        git('merge', '-q', '--no-ff', 'side', '-m', 'merge side');

        // The workspace is a subfolder of the repository.
        const folder = { uri: mockVscode.Uri.file(path.join(repo, 'app')), name: 'app', index: 0 };
        mockVscode.workspace.workspaceFolders = [folder];
        mockVscode.workspace.getWorkspaceFolder = () => folder;
        const file = path.join(repo, 'app/src/a.js');
        const service = new GitService();
        const config = { maxCommits: 100, followRenames: true, dateFormat: 'yyyy' };

        console.log('\n[Test 1] A workspace in a subfolder of the repository');
        const history = await service.getHistoryForFile(file, config);
        check(history.length === 3, `file history is found (${history.length})`);
        const lines = await service.getHistoryForSelection(file, 1, 1, config);
        check(!lines.failure && lines.commits.length === 2, `line history is found (${lines.commits.length})`);
        fs.writeFileSync(file, 'zero\none\nTWO\nTHREE\n');
        check(parseHunks(await service.getUncommittedHunks(file)).length === 1, 'uncommitted hunks are found');
        fs.writeFileSync(file, 'one\nTWO\nTHREE\n');
        const repoPath = await service.getCanonicalPath(file);
        check(await service.getFileContentFromBranch('side', repoPath, folder.uri.fsPath) === 'one\nTWO\n' + 'three\n',
            'branch content is found');

        console.log('\n[Test 2] Large files, and failures that are not empty files');
        const content = await service.getFileContentFromBranch('main', 'app/big.txt', folder.uri.fsPath);
        check(content.length === big.length * 20000, `a 2MB file is read whole (${content.length})`);
        let threw = false;
        await service.getFileContentFromBranch('no-such-branch', repoPath, repo).catch(() => threw = true);
        check(threw, 'an unreadable revision throws instead of reading as empty');
        check(await service.getFileAtRevision(first, 'app/none.js', repo) === '', 'a file absent from a revision is empty');
        check(await service.getFileInParent(first, repoPath, repo) === '', 'the first commit has an empty parent');
        check(await service.getFileInParent(second, repoPath, repo) === 'one\ntwo\nthree\n', 'the parent version is read');

        console.log('\n[Test 3] Temporary diff names');
        check(tempFileName('git_abc1234', '/r/one/index.js') !== tempFileName('git_abc1234', '/r/two/index.js')
            && tempFileName('git_abc1234', '/r/one/index.js').endsWith('_index.js'),
            'two files at one commit get their own temporaries');

        console.log('\n[Test 4] Comparing two commits of a line-range history');
        const diff = await service.getCommitDiff(first, second, file);
        check(diff.includes('-two') && diff.includes('+TWO'), 'the change between them is shown');

        console.log('\n[Test 5] Changed lines starting with -- or ++');
        const hunks = parseHunks([
            'diff --git a/q.sql b/q.sql', '--- a/q.sql', '+++ b/q.sql',
            '@@ -1,2 +1,2 @@', '--- old comment', '+++i;', ' select 1;',
            'diff --git a/r b/r', '--- a/r', '+++ b/r', '@@ -9 +9 @@', '-x', '+y'
        ].join('\n'));
        check(isRangeRelevant({ startLine: 0, endLine: 0 }, [hunks[0]]), 'both lines are counted');
        check(hunks[0].touchedLines.size === 1 && hunks[1].touchedLines.size === 1, 'file headers are not');

        console.log('\n[Test 6] History settings');
        const limited = await service.getHistoryForFile(file, { ...config, maxCommits: 1 });
        check(limited.length === 1, 'maxCommits limits file history');
        check(/^\d{4}$/.test(history[0].date) && history[0].timestamp > 0, `dateFormat is applied (${history[0].date})`);
        git('mv', 'app/src/a.js', 'app/src/b.js');
        commit('rename');
        const renamed = path.join(repo, 'app/src/b.js');
        check((await service.getHistoryForFile(renamed, config)).length === 4, 'followRenames follows the old name');
        check((await service.getHistoryForFile(renamed, { ...config, followRenames: false })).length === 1,
            'followRenames off stops at the rename');

        console.log('\n[Test 7] Merge commits');
        const merges = await service.getHistoryBySymbol(path.join(repo, 'app/src/b.js'), 'TWO', config);
        const all = service.parseGitLogL(git('log', '--date=iso-strict', '-n3'), 3, 'yyyy');
        check(all.some(c => c.message.trim() === 'merge side') && merges.length > 0, 'the message has no "Merge:" prefix');

        console.log('\n[Test 8] A command run from the explorer menu');
        check(asRange([mockVscode.Uri.file(file)]) === undefined, 'a list of URIs is not a selection');
        const range = { start: { line: 1 }, end: { line: 2 } };
        check(asRange(range) === range, 'a range is kept');
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }

    console.log(`\n--- Git Repository Layout Tests: ${failed} failed ---`);
    process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
