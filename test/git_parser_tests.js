const Module = require('module');
const originalRequire = Module.prototype.require;
const cp = require('child_process');
const { EventEmitter } = require('events');
const { mockVscode } = require('./mock_vscode');

// Mock vscode module
Module.prototype.require = function(request) {
    if (request === 'vscode') return mockVscode;
    return originalRequire.apply(this, arguments);
};

const { GitService } = require('../out/git/gitService');

// A failed check is counted, so that it reaches the exit code.
let failures = 0;
function fail(...what) {
    failures++;
    console.error(...what);
}

/** Runs a GitService call with git answering exactly this output. */
async function withGitOutput(stdout, call) {
    const spawn = cp.spawn;
    cp.spawn = () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        setImmediate(() => {
            child.stdout.emit('data', stdout);
            child.emit('close', 0);
        });
        return child;
    };
    try { return await call(); } finally { cp.spawn = spawn; }
}

async function runGitParserTests() {
    console.log('\n--- Chronos Git Parser Unit Tests ---');
    const git = new GitService();

    try {
        // --- Test 1: Churn Parsing ---
        console.log('\n[Test 1] Git Churn Parser');
        const testChurn = async (stdout, expectedAdded, expectedDeleted) => {
            const { added, deleted } = await withGitOutput(stdout, () => git.getWorkspaceChurn());

            if (added === expectedAdded && deleted === expectedDeleted) {
                console.log(`✅ Passed for: "${stdout.trim()}"`);
            } else {
                fail(`❌ Failed! Expected +${expectedAdded}-${expectedDeleted}, got +${added}-${deleted}`);
            }
        };

        await testChurn(" 1 file changed, 5 insertions(+), 3 deletions(-)", 5, 3);
        await testChurn(" 2 files changed, 1 insertion(+)", 1, 0);
        await testChurn(" 1 file changed, 10 deletions(-)", 0, 10);

        // --- Test 3: git log -L per-commit range ---
        // `git log -L` prints one hunk header per commit, and those numbers are
        // the only ones that apply inside that version of the file.
        console.log('\n[Test 3] git log -L per-commit range');
        const logLOutput = [
            'commit aaaa1111',
            'Author: Me',
            'Date: 2024-01-01',
            '    touch the block',
            'diff --git a/file.ts b/file.ts',
            '--- a/file.ts',
            '+++ b/file.ts',
            '@@ -41,5 +41,6 @@',
            ' context',
            '+added',
            'commit bbbb2222',
            'Author: Me',
            'Date: 2023-12-01',
            '    earlier',
            'diff --git a/file.ts b/file.ts',
            '@@ -10,2 +10,2 @@',
            '-old',
            '+new',
            ''
        ].join('\n');

        const parsed = git.parseGitLogL(logLOutput, 10);
        const expectRange = (commit, start, end, label) => {
            const r = commit && commit.relevantRange;
            if (r && r.start === start && r.end === end) {
                console.log(`✅ ${label} (${start}-${end})`);
            } else {
                fail(`❌ ${label} — expected ${start}-${end}, got ${r ? r.start + '-' + r.end : r}`);
            }
        };

        if (parsed.length !== 2) {
            fail(`❌ Expected 2 commits, got ${parsed.length}`);
        } else {
            console.log('✅ Both commits parsed.');
            expectRange(parsed[0], 40, 45, "newest commit's range comes from its own hunk header");
            expectRange(parsed[1], 9, 10, "older commit's range is independent of it");
        }

        // --- Test 2: Blame Porcelain Parser ---
        console.log('\n[Test 2] Blame Porcelain Parser');
        const mockBlameOutput = 
`4e888279aa924ba1bdb4bad0160d0146 1 1 1
author Ilidio
author-mail <test@example.com>
author-time 1737900000
author-tz +0000
committer Ilidio
summary Test
filename test.ts
	import * as vscode from 'vscode';
f55778a4b874450baa79755148168d0a 2 2 1
author Ilidio
author-mail <test@example.com>
author-time 1737910000
author-tz +0000
filename test.ts
	export class Test {}`;

        const blameMap = await withGitOutput(mockBlameOutput, () => git.getBlame('/workspace/test.ts'));
        if (blameMap.size === 2 && blameMap.get(0) === 1737900000000 && blameMap.get(1) === 1737910000000) {
            console.log('✅ Blame porcelain parsed correctly (timestamps and line numbers).');
        } else {
            fail('❌ Blame parsing failed. Map size:', blameMap.size);
            console.log('Map data:', Array.from(blameMap.entries()));
        }

    } catch (e) {
        fail('❌ Git Parser Tests Failed:', e);
    }
}

runGitParserTests().then(() => {
    if (failures > 0) {
        console.error(`\n❌ ${failures} check(s) failed.`);
        process.exit(1);
    }
});
