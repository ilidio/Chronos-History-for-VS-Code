const Module = require('module');
const originalRequire = Module.prototype.require;
const path = require('path');
const { mockVscode, setFileContent } = require('./mock_vscode');
const fs = require('fs');

// The AI part talks to the real Gemini, so it runs only when asked for:
//   CHRONOS_LIVE_AI=1 node test/comprehensive_tests.js
// with the key in .gemini.test.json ({ apiKey, modelId }, gitignored).
function liveAIConfig() {
    if (process.env.CHRONOS_LIVE_AI !== '1') return { skip: 'set CHRONOS_LIVE_AI=1 to run it' };
    const file = path.join(__dirname, '..', '.gemini.test.json');
    if (!fs.existsSync(file)) return { skip: 'there is no .gemini.test.json' };
    const { apiKey, modelId } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!apiKey || apiKey.includes('YOUR_API_KEY')) return { skip: '.gemini.test.json holds no key' };
    return { apiKey, modelId };
}

// Mock modules
Module.prototype.require = function(request) {
    if (request === 'vscode') return mockVscode;
    return originalRequire.apply(this, arguments);
};

let failures = 0;
function check(ok, what, detail) {
    if (ok) {
        console.log(`✅ ${what}`);
    } else {
        failures++;
        console.error(`❌ ${what}`, detail === undefined ? '' : detail);
    }
}

/** The service answers with a message when it fails, so any text is not enough. */
function isAnswer(text) {
    return typeof text === 'string' && text.trim() !== '' && !/^(Error:|AI Client not initialized)/.test(text);
}

async function runComprehensiveTests() {
    console.log('--- Starting Chronos Comprehensive Tests ---');

    try {
        const { HistoryManager } = require('../out/historyManager');
        const { HistoryStorage } = require('../out/storage');
        const { AIService } = require('../out/ai/aiService');
        const { GitService } = require('../out/git/gitService');
        const { HistoryFilter } = require('../out/historyFilter');

        const context = new mockVscode.ExtensionContext();
        const storage = new HistoryStorage(context);
        const gitService = new GitService();
        const manager = new HistoryManager(context, storage, gitService);
        const aiService = new AIService();
        const filter = new HistoryFilter(storage, gitService);

        // --- 1. LOGIC TEST: Magnitude Parsing ---
        console.log('\n[Test 1] Magnitude Parsing');
        const diff = '--- a\n+++ b\n@@ -1,1 +1,2 @@\n context\n-old\n+new 1\n+new 2';
        // Accessing private method for test
        const mag = manager.parseMagnitude(diff);
        check(mag.added === 2 && mag.deleted === 1, 'counts two added lines and one deleted', mag);

        // --- 2. LOGIC TEST: Clustering ---
        console.log('\n[Test 2] Snapshot Clustering');
        const t = Date.now();
        const snaps = [
            { id: 'a', timestamp: t },
            { id: 'b', timestamp: t - 60000 }, // 1 min
            { id: 'c', timestamp: t - 120000 }, // 2 min
            { id: 'd', timestamp: t - 1000000 } // 16 min
        ];
        const clustered = manager.clusterSnapshots(snaps);
        check(clustered.length === 2 && clustered[0].type === 'cluster' && clustered[0].items.length === 3 && clustered[1].id === 'd',
            'the three close snapshots are grouped, the distant one is not', clustered);

        // --- 3. AI INTEGRATION TEST ---
        console.log('\n[Test 3] AI Integration (Gemini)');
        
        const live = liveAIConfig();
        if (live.skip) {
            console.log(`⚠️  SKIPPED, the AI was not tested: ${live.skip}.`);
        } else {
            const originalConfiguration = mockVscode.workspace.getConfiguration;
            mockVscode.workspace.getConfiguration = (section) => ({
                get: (k, d) => section !== 'chronos.ai' ? d : k === 'apiKey' ? live.apiKey : k === 'model' ? (live.modelId || d) : d
            });
            try {
                aiService.init();
                const summary = await aiService.summarizeDiff(diff);
                check(isAnswer(summary), 'summarizes a diff', summary);
                const explanation = await aiService.explainDiff(diff);
                check(isAnswer(explanation), 'explains a diff', explanation);
                const commitMsg = await aiService.generateCommitMessage(diff);
                check(isAnswer(commitMsg), 'writes a commit message', commitMsg);
                const found = await aiService.semanticSearch('Fix old logic', JSON.stringify([{ id: '1', label: 'Fixed old bug' }]));
                check(isAnswer(found) && /\b1\b/.test(found), 'finds the matching snapshot', found);
            } finally {
                mockVscode.workspace.getConfiguration = originalConfiguration;
            }
        }

        // --- 4. CORE TEST: History Filter (Regression) ---
        console.log('\n[Test 4] History Filter (Selection Range)');
        // Mock git diff for filter
        gitService.getDiff = async () => '@@ -1,1 +1,1 @@\n-old\n+new';
        storage.getSnapshotUri = async (s) => mockVscode.Uri.file('/tmp/' + s.id);
        setFileContent(mockVscode.Uri.file('/tmp/h1'), 'old\n');
        
        const history = [{ id: 'h1', timestamp: Date.now(), filePath: 'test.ts', eventType: 'save', storagePath: 'h1' }];
        const sel = new mockVscode.Range(0, 0, 1, 0);
        
        const filtered = await filter.filterHistoryForSelection(history, mockVscode.Uri.file('/test.ts'), sel);
        check(filtered.length === 1 && filtered[0].id === 'h1' && !!filtered[0].relevantRange, 'the version is kept, with its range', filtered);

        // --- 5. REGRESSION CHECK: Registered Commands ---
        console.log('\n[Test 5] Regression Check (Registered Commands)');
        // Mocking activate context
        const extension = require('../out/extension');
        const extContext = new mockVscode.ExtensionContext();
        extension.activate(extContext);
        
        const commands = mockVscode.commands.getCommands();
        const necessary = ['_chronos.openDiff', '_chronos.openDiffGit', 'chronos.generateCommitMessage'];
        necessary.forEach(c => check(commands.has(c), `${c} is registered`));

    } catch (e) {
        failures++;
        console.error('❌ Test Suite Exception:', e);
    }

    if (failures) console.error(`\n❌ ${failures} comprehensive check(s) failed.`);
    else console.log('\n✅ All comprehensive checks passed.');
    process.exitCode = failures ? 1 : 0;
}

// Stays a failure unless the run reaches its end.
process.exitCode = 1;
runComprehensiveTests();
