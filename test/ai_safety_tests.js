// What reaches the model, and what an AI failure may leave behind.

const Module = require('module');
const originalRequire = Module.prototype.require;
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { mockVscode, documentListeners } = require('./mock_vscode');

let reply = async () => 'ok';
let lastPrompt = '';
class FakeGenAI {
    constructor() {
        this.models = { generateContent: async ({ contents }) => { lastPrompt = contents; return { text: await reply() }; } };
    }
}

Module.prototype.require = function (request) {
    if (request === 'vscode') return mockVscode;
    if (request === '@google/genai') return { GoogleGenAI: FakeGenAI };
    return originalRequire.apply(this, arguments);
};

let aiSettings = { apiKey: 'test-key', smartSummaries: true };
mockVscode.workspace.getConfiguration = section => ({
    get: (k, d) => (section === 'chronos.ai' && k in aiSettings) ? aiSettings[k] : d
});

const { AIService } = require('../out/ai/aiService');
const { compactDiff, isSensitivePath, redactSecrets } = require('../out/ai/promptSafety');
const { HistoryStorage } = require('../out/storage');
const { HistoryManager } = require('../out/historyManager');
const { GitService } = require('../out/git/gitService');

let failures = 0;
function check(ok, pass, fail) {
    if (ok) process.stdout.write(`✅ ${pass}\n`);
    else { failures++; process.stdout.write(`❌ ${fail}\n`); }
}

/** A full-context diff, as getDiff produces, changing the given lines. */
function fullDiff(name, total, changed) {
    const body = [];
    for (let i = 1; i <= total; i++) {
        if (changed.includes(i)) body.push(`-old line ${i}`, `+new line ${i}`);
        else body.push(` context line ${i} ................................`);
    }
    return `diff --git a/x b/${name}\n--- a/x\n+++ b/${name}\n@@ -1,${total} +1,${total} @@\n${body.join('\n')}\n`;
}

function testCompaction() {
    process.stdout.write('\n[Test 1] Diffs keep their changes and withhold credentials\n');
    const diff = fullDiff('big.ts', 2000, [1500]);
    check(diff.substring(0, 4000).indexOf('new line 1500') === -1, 'Setup: a prefix cut would lose the change.', 'Setup is wrong.');
    const out = compactDiff(diff, 4000);
    check(out.includes('-old line 1500') && out.includes('+new line 1500') && out.length < 600,
        'A change far down a large file is kept, with little context.', `Got: ${out.slice(0, 200)}`);

    const many = compactDiff(fullDiff('a.ts', 400, [10, 200, 201, 202, 203, 204]), 500);
    check(many.includes('new line 202') && !many.includes('new line 10\n') && many.includes('omitted'),
        'Over budget, the largest change wins and the omission is said.', many);

    const dashes = compactDiff('--- a/q.sql\n+++ b/q.sql\n@@ -1,2 +1,1 @@\n--- old comment\n keep\n', 1000);
    check(dashes.includes('--- old comment'), 'A removed "--" line is not mistaken for a header.', dashes);

    const mixed = compactDiff(`File: .env\n${fullDiff('0f3a', 3, [2])}\nFile: src/a.ts\n${fullDiff('a.ts', 3, [2])}`, 4000);
    check(mixed.includes('src/a.ts') && mixed.includes('withheld') && mixed.match(/new line 2/g).length === 1,
        'A .env file is left out of a combined diff.', mixed);
    check(compactDiff(fullDiff('.env.local', 3, [2]), 4000) === '', 'A diff of only .env yields nothing.', 'The .env diff was kept.');
    check(isSensitivePath('config/secrets.json') && isSensitivePath('k/id_rsa') && !isSensitivePath('src/secretsManager.ts'),
        'Credential files are recognised, source files are not.', 'Wrong classification.');

    const google = 'AIza' + 'x'.repeat(35);
    const text = redactSecrets(`+const k = "${google}";\n+password: 'hunter2hunter2'\n+const token = getToken();`);
    check(!text.includes(google) && !text.includes('hunter2') && text.includes('getToken()'),
        'Key-shaped and quoted secrets are redacted, code is not.', text);
}

async function testFailuresAreNotAnswers() {
    process.stdout.write('\n[Test 2] An AI failure is not a label\n');
    const ai = new AIService();
    reply = async () => { throw new Error('quota exceeded'); };
    check(await ai.summarizeDiff(fullDiff('a.ts', 3, [2])) === '', 'summarizeDiff returns nothing on failure.', 'The error text came back as a summary.');
    check((await ai.explainDiff(fullDiff('a.ts', 3, [2]))).includes('quota exceeded'), 'Explain still tells the user.', 'The error was swallowed.');

    aiSettings = { apiKey: 'test-key', explainChanges: false };
    check(/explainChanges/.test(new AIService().explainUnavailableReason() || ''), 'Explain off names the setting.', 'No reason given.');
    aiSettings = { apiKey: 'test-key', smartSummaries: true };
}

async function testCaptureDoesNotWait() {
    process.stdout.write('\n[Test 3] The snapshot is recorded before the summary arrives\n');
    const storage = new HistoryStorage(new mockVscode.ExtensionContext());
    documentListeners.save.length = 0;
    const gitService = { getDiff: async () => fullDiff('a.ts', 3, [2]) };
    const ignore = { refreshGitIgnorePatterns: () => {}, clearPatterns: () => {}, isPathIgnored: () => false };
    new HistoryManager(new mockVscode.ExtensionContext(), storage, gitService, ignore);

    let content = 'v1';
    const doc = { uri: mockVscode.Uri.file('/workspace/a.ts'), fileName: '/workspace/a.ts', isDirty: false, getText: () => content };
    await mockVscode.workspace.fireDocumentEvent('save', doc);

    let answer;
    reply = () => new Promise(resolve => { answer = resolve; });
    content = 'v2';
    await mockVscode.workspace.fireDocumentEvent('save', doc);
    let history = await storage.getHistoryForFile(doc.uri);
    check(history.length === 2 && history.every(s => !s.label), 'Recorded while the model is still thinking.', `${history.length} entries`);

    answer('Changed line two');
    await new Promise(r => setTimeout(r, 20));
    history = await storage.getHistoryForFile(doc.uri);
    // Both saves can share a millisecond, so their order is not asserted.
    check(history.some(s => s.label === 'Changed line two'), 'The label follows.', `Labels: ${history.map(s => s.label)}`);
}

async function testCommitDraft() {
    process.stdout.write('\n[Test 4] The commit draft includes the first edit since the commit\n');
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-ai-'));
    const git = (...args) => cp.execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
    const write = (name, text) => fs.writeFileSync(path.join(repo, name), text);
    try {
        git('init', '-q');
        git('config', 'user.email', 't@example.com');
        git('config', 'user.name', 'T');
        write('.gitignore', 'ignored.txt\n');
        write('a.txt', 'committed\n');
        write('.env', 'A=1\n');
        git('add', '.');
        git('commit', '-qm', 'init');
        write('a.txt', 'first edit\n');
        write('.env', 'A=topsecretvalue\n');
        write('new.txt', 'brand new\n');
        write('ignored.txt', 'do not send\n');

        const folder = { uri: mockVscode.Uri.file(repo), name: 'r', index: 0 };
        mockVscode.workspace.workspaceFolders = [folder];
        const later = Date.now() + 5000;
        const storage = {
            getFolderHistory: async () => ['a.txt', '.env', 'new.txt', 'ignored.txt']
                .map(filePath => ({ id: filePath, filePath, timestamp: later, eventType: 'save', storagePath: filePath }))
        };
        const manager = new HistoryManager(new mockVscode.ExtensionContext(), storage, new GitService(), {});
        reply = async () => 'feat: x';
        await manager.generateCommitDraft();
        check(lastPrompt.includes('+first edit') && lastPrompt.includes('-committed'), 'The single edit of a file is in the diff.', lastPrompt);
        check(lastPrompt.includes('+brand new'), 'An untracked file is included.', 'new.txt is missing.');
        check(!lastPrompt.includes('topsecretvalue') && !lastPrompt.includes('do not send'),
            'Neither .env nor an ignored file is sent.', 'Private content was sent.');
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
}

// A repository's .vscode/settings.json must not be able to swap in its own key
// and receive the user's diffs under it.
function testApiKeyIsNotWorkspaceSettable() {
    const setting = require('../package.json').contributes.configuration.properties['chronos.ai.apiKey'];
    check(setting.scope === 'application', 'The API key is a User-only setting.', `Scope is ${setting.scope}.`);
}

(async () => {
    console.log = () => {};
    console.warn = () => {};
    console.error = () => {};
    try {
        testCompaction();
        testApiKeyIsNotWorkspaceSettable();
        await testFailuresAreNotAnswers();
        await testCaptureDoesNotWait();
        await testCommitDraft();
    } catch (e) {
        failures++;
        process.stdout.write(`❌ ${e.stack}\n`);
    }
    process.stdout.write(failures ? `\n❌ ${failures} AI safety check(s) failed.\n` : '\n✅ All AI safety checks passed.\n');
    process.exit(failures ? 1 : 0);
})();
