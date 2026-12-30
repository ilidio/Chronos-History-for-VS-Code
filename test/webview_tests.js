// The webviews, run for real: the HTML the extension produces is loaded into
// jsdom with its actual scripts, messages travel both ways, and buttons are
// clicked. What it cannot show is layout and styling.
const Module = require('module');
const originalRequire = Module.prototype.require;
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const { mockVscode } = require('./mock_vscode');

Module.prototype.require = function (request) {
    if (request === 'vscode') return mockVscode;
    return originalRequire.apply(this, arguments);
};

const settings = {};
mockVscode.workspace.getConfiguration = () => ({
    get: (key, fallback) => key in settings ? settings[key] : fallback,
    update: async (key, value) => { settings[key] = value; }
});
mockVscode.ConfigurationTarget = { Global: 1 };
mockVscode.ProgressLocation = { Notification: 15 };
mockVscode.window.withProgress = async (_o, task) => task({ report: () => {} });

const { HistoryViewProvider } = require('../out/views/historyWebview');
const { HistoryPanelProvider } = require('../out/views/historyPanelProvider');
const { GraphViewProvider } = require('../out/views/graphWebview');
const { localSession, gitSession } = require('../out/views/historySession');
const { readViewSettings } = require('../out/views/viewSettings');

const root = path.join(__dirname, '..');
let failures = 0;
function check(ok, what) {
    if (ok) console.log(`  ✅ ${what}`);
    else { failures++; console.error(`  ❌ ${what}`); }
}
const tick = () => new Promise(r => setTimeout(r, 0));

/** A webview whose page really runs. */
function liveWebview(extra = {}) {
    const listeners = [];
    const sent = [];
    const errors = [];
    let dom;
    let inbox = [];
    const webview = {
        cspSource: 'vscode-resource:',
        options: {},
        asWebviewUri: uri => ({ toString: () => 'vscode-resource:' + uri.path }),
        onDidReceiveMessage: cb => { listeners.push(cb); return { dispose() {} }; },
        postMessage: msg => {
            inbox.push(msg);
            // Messages arrive as data, as they do across the real boundary.
            dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: JSON.parse(JSON.stringify(msg)) }));
        },
        set html(value) {
            this._html = value;
            dom = new JSDOM(value.replace(/<script nonce[^>]*><\/script>/g, ''), { runScripts: 'outside-only' });
            dom.window.addEventListener('error', e => errors.push(e.error));
            dom.window.acquireVsCodeApi = () => ({
                postMessage: msg => {
                    const copy = JSON.parse(JSON.stringify(msg));
                    sent.push(copy);
                    listeners.forEach(cb => cb(copy));
                }
            });
            Object.assign(dom.window, extra);
            const scripts = [...value.matchAll(/<script nonce="[^"]+" src="vscode-resource:([^"]+)">/g)].map(m => m[1]);
            for (const src of scripts) {
                const file = src.slice(src.indexOf('resources/'));
                if (extra.vis && file.endsWith('vis-network.min.js')) continue;
                try { dom.window.eval(fs.readFileSync(path.join(root, file), 'utf8')); }
                catch (e) { errors.push(e); }
            }
        },
        get html() { return this._html; }
    };
    const page = {
        webview, listeners, sent, errors, inbox,
        get document() { return dom.window.document; },
        get window() { return dom.window; },
        $: selector => dom.window.document.querySelector(selector),
        all: selector => [...dom.window.document.querySelectorAll(selector)],
        async click(selector) {
            const node = typeof selector === 'string' ? page.$(selector) : selector;
            if (!node) throw new Error('nothing to click: ' + selector);
            node.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
            await tick();
        }
    };
    return page;
}

function recordingActions(overrides = {}) {
    const calls = [];
    const record = (name, result) => (...args) => { calls.push({ name, args }); return result?.(...args); };
    const diff = () => Promise.resolve({
        diff: 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n keep\n--- old comment\n+++counter;\n <img src=x onerror=alert(1)>\n',
        title: 'T', tag: 'SNAPSHOT', path: '/w/a.ts', openNative: record('nativeFromPreview')
    });
    const actions = {
        fileFor: () => '/w/a.ts',
        openNative: record('openNative'),
        preview: record('preview', diff),
        compare: record('compare', diff),
        compareWithCurrent: record('compareWithCurrent'),
        compareWithActive: record('compareWithActive'),
        compareWithBranch: record('compareWithBranch', diff),
        compareWithVersion: record('compareWithVersion'),
        restore: record('restore'),
        share: record('share'),
        togglePin: record('togglePin', () => Promise.resolve(true)),
        putLabel: record('putLabel', session => Promise.resolve([{ id: 'l', timestamp: 9999, filePath: 'a.ts', eventType: 'label', label: 'mark' }, ...session.items])),
        explain: record('explain', () => Promise.resolve('<b>because</b>')),
        explainUnavailable: () => undefined,
        search: record('search', session => Promise.resolve([session.items[1]])),
        semanticSearch: record('semanticSearch', session => Promise.resolve([session.items[0]])),
        semanticUnavailable: () => undefined,
        savePatch: record('savePatch'),
        ...overrides
    };
    return { actions, calls, names: () => calls.map(c => c.name) };
}

const snapshots = () => [
    { id: 's2', timestamp: 2000, filePath: 'a.ts', eventType: 'save', storagePath: 's2', linesAdded: 2 },
    { id: 's1', timestamp: 1000, filePath: 'a.ts', eventType: 'save', storagePath: 's1', label: '<script>x</script>' }
];
const commits = () => [
    { hash: 'bbbbbbbbbb', author: 'Ana', date: '2026-02-01 10:00', timestamp: 2000, message: 'second', diff: '' },
    { hash: 'aaaaaaaaaa', author: 'Rui', date: '2026-01-01 10:00', timestamp: 1000, message: 'first', diff: '' }
];

function editorView(actions) {
    const page = liveWebview();
    mockVscode.window.createWebviewPanel = () => ({ webview: page.webview, onDidDispose: () => {}, reveal: () => {} });
    const provider = new HistoryViewProvider(mockVscode.Uri.file(root), actions);
    return { page, provider };
}

function panelView(actions) {
    const page = liveWebview();
    const provider = new HistoryPanelProvider(mockVscode.Uri.file(root), actions);
    return { page, provider, resolve: () => provider.resolveWebviewView({ webview: page.webview, show: () => {} }) };
}

const row = id => `.row[data-id="${id}"]`;
const action = command => `#actions button[data-command="${command}"]`;

async function testLocalButtons(kind, jetBrains) {
    console.log(`\n[${kind}, ${jetBrains ? 'table' : 'cards'}] every button reaches its action once`);
    Object.keys(settings).forEach(k => delete settings[k]);
    settings['ui.useJetBrainsStyle'] = jetBrains;
    settings['ai.explainChanges'] = true;
    const rec = recordingActions();
    const view = kind === 'editor' ? editorView(rec.actions) : panelView(rec.actions);
    const { page, provider } = view;
    // Shown twice before and after the view exists: listeners must not pile up.
    provider.show(localSession(snapshots(), '/w/a.ts'));
    view.resolve?.();
    provider.show(localSession(snapshots(), '/w/a.ts'));
    await tick();

    check(page.listeners.length === 1, 'one message listener after showing twice');
    check(page.all('.row').length === 2, 'both entries are listed');
    check(!page.$('script:not([type="application/json"])[src=""]') && !page.document.body.innerHTML.includes('<script>x'), 'a label is shown as text, never as markup');

    await page.click(row('s2'));
    check(rec.names().join() === 'openNative', 'a click opens the native diff by default');
    check(!page.$('#actions').hidden && page.$('#diff').hidden, 'the actions are visible without an inline diff');

    for (const [command, expected] of [['restore', 'restore'], ['compareWithActive', 'compareWithActive'],
        ['compareWithBranch', 'compareWithBranch'], ['compareWithBranchVersion', 'compareWithVersion'],
        ['share', 'share'], ['pin', 'togglePin'], ['explain', 'explain'], ['label', 'putLabel']]) {
        rec.calls.length = 0;
        await page.click(action(command));
        await tick();
        check(rec.names().filter(n => n === expected).length === 1, `${command} → ${expected}`);
    }
    check(page.$('#explanationText').textContent === '<b>because</b>', 'the explanation is shown as text');
    check(page.all('.row').length === 3, 'the new label appears in the list');
    check(!page.$(`${row('l')} .btn-compare`) && !!page.$(`${row('s1')} .btn-compare`), 'an entry without content offers no comparison');
    check(page.$(action('pin')).textContent === 'Unpin', 'the pin state is reflected');
    check(page.$(action('compareWithCurrent')).hidden, 'the Git-only button is hidden');

    // Branch comparison produced an inline diff: check its controls and parsing.
    check(!page.$('#diff').hidden, 'the diff preview is open');
    const text = () => page.all('#diffContent .line').map(l => l.textContent).join('\n');
    check(text().includes('-- old comment') && text().includes('++counter;'), 'changed lines starting -- or ++ are kept');
    check(page.all('#diffContent img').length === 0, 'file content is not turned into elements');
    for (const [selector, verify] of [
        ['#btnUnified', () => settings['diff.htmlPreviewLayout'] === 'unified' && !page.$('.sbs')],
        ['#btnSbs', () => settings['diff.htmlPreviewLayout'] === 'side-by-side' && !!page.$('.sbs')],
        ['#btnSync', () => settings['diff.syncScroll'] === false],
        ['#btnPatch', () => rec.names().includes('savePatch')],
        ['#btnNative', () => rec.names().includes('nativeFromPreview')],
        ['#btnCloseExplanation', () => page.$('#explanation').hidden],
        ['#btnCloseDiff', () => page.$('#diff').hidden]
    ]) {
        rec.calls.length = 0;
        await page.click(selector);
        check(verify(), `${selector} works`);
    }

    console.log('  select for compare');
    rec.calls.length = 0;
    await page.click(`${row('s1')} .btn-compare`);
    check(!page.$('#banner').hidden && rec.calls.length === 0, 'first ↔ marks the source and opens nothing');
    await page.click('#btnCancelCompare');
    check(page.$('#banner').hidden, 'Cancel leaves compare mode');
    await page.click(`${row('s1')} .btn-compare`);
    await page.click(`${row('s2')} .btn-compare`);
    const compared = rec.calls.find(c => c.name === 'compare');
    check(compared && compared.args[1].id === 's1' && compared.args[2].id === 's2', 'second ↔ compares the two');

    console.log('  search');
    page.$('#query').value = 'thing';
    page.$('#deep').checked = true;
    rec.calls.length = 0;
    await page.click('#btnSearch'); await tick();
    check(rec.calls[0]?.name === 'search' && rec.calls[0].args[2] === true, 'Search asks for content when Deep is on');
    check(page.all('.row').length === 1, 'only the results are listed');
    await page.click('#btnClear');
    check(page.all('.row').length === 3, 'Clear restores the list');
    page.$('#query').value = 'where I fixed it';
    await page.click('#btnSemantic'); await tick();
    check(rec.names().includes('semanticSearch'), 'Semantic asks the model');

    console.log('  session replay');
    await page.click('#btnClear');
    rec.calls.length = 0;
    await page.click('#btnCloseDiff');
    provider.show(localSession(snapshots(), '/w/a.ts'));
    await page.click('#btnNext'); await tick();
    await page.click('#btnNext'); await tick();
    await page.click('#btnPrev'); await tick();
    check(rec.calls.filter(c => c.name === 'preview').map(c => c.args[1].id).join() === 's1,s2,s1',
        'steps go oldest to newest and back, previewed inline');
    await page.click('#btnPlay');
    check(page.$('#btnPlay').textContent === '⏸', 'play shows pause');
    await page.click('#btnPlay');
    check(page.$('#btnPlay').textContent === '▶', 'pause stops');

    check(page.errors.length === 0, 'no script errors ' + page.errors.map(String).join());
}

// The page scrolls when the panel is short. Showing a diff must leave it alone
// while the change is on screen, and bring the change into view when it is not.
async function testDiffScrollStaysInside() {
    console.log('\n[diff scroll]');
    const { page, resolve } = panelView(recordingActions().actions);
    resolve();
    await tick();
    let pageScrolls = 0;
    page.window.Element.prototype.scrollIntoView = () => { pageScrolls++; };
    const data = { command: 'diff', diff: 'diff --git a/a b/a\n@@ -1 +1 @@\n-a\n+b\n', title: 't', tag: 'SNAPSHOT', path: 'a' };
    page.window.dispatchEvent(new page.window.MessageEvent('message', { data }));
    check(!!page.$('.diff-target'), 'the first change is marked');
    check(pageScrolls === 0, 'showing a diff does not scroll the page');

    // jsdom has no layout, so the positions are given: a 220px panel.
    const root = page.document.scrollingElement || page.document.documentElement;
    Object.defineProperty(root, 'clientHeight', { value: 220, configurable: true });
    const place = (diff, row) => {
        page.window.Element.prototype.getBoundingClientRect = function () {
            const [top, bottom] = this.id === 'diff' ? diff : this.classList.contains('diff-target') ? row : [0, 0];
            return { top, bottom, left: 0, right: 0, width: 0, height: bottom - top };
        };
        root.scrollTop = 200;
        page.window.dispatchEvent(new page.window.MessageEvent('message', { data }));
        return root.scrollTop - 200;
    };
    check(place([80, 210], [150, 170]) === 0, 'the page stays put when the change is on screen');
    check(place([230, 360], [310, 330]) === 140, 'a diff below the fold is brought into view');
    check(place([230, 700], [500, 520]) === 230, 'but never past its own header');
    check(place([-150, -20], [-60, -40]) === -150, 'a diff above the fold is brought back');
}

async function testGit(kind) {
    console.log(`\n[${kind}] Git history`);
    Object.keys(settings).forEach(k => delete settings[k]);
    const rec = recordingActions();
    const view = kind === 'editor' ? editorView(rec.actions) : panelView(rec.actions);
    const { page, provider } = view;
    // A local list first: nothing of it may answer once Git is shown.
    provider.show(localSession(snapshots(), '/w/a.ts'));
    view.resolve?.();
    provider.show(gitSession(commits(), '/w/a.ts', { startLine: 1, endLine: 2 }));
    await tick();

    await page.click(row('bbbbbbbbbb'));
    check(rec.names().join() === 'openNative' && rec.calls[0].args[0].mode === 'git', 'a click opens the commit, once');
    check(!page.$('#actions').hidden, 'the actions are visible');
    for (const command of ['restore', 'compareWithActive', 'label', 'pin', 'share', 'explain']) {
        check(page.$(action(command)).hidden, `${command} is hidden`);
    }
    for (const [command, expected] of [['compareWithCurrent', 'compareWithCurrent'],
        ['compareWithBranch', 'compareWithBranch'], ['compareWithBranchVersion', 'compareWithVersion']]) {
        rec.calls.length = 0;
        await page.click(action(command));
        check(rec.names().join() === expected, `${command} → ${expected}`);
    }
    page.$('#query').value = 'rui';
    await page.click('#btnSearch');
    check(page.all('.row').length === 1, 'commits are filtered in the view');
    check(page.errors.length === 0, 'no script errors ' + page.errors.map(String).join());
}

async function testRestoreButton(kind) {
    console.log(`\n[${kind}] the restore button says what it restores`);
    Object.keys(settings).forEach(k => delete settings[k]);
    const rec = recordingActions();
    const view = kind === 'editor' ? editorView(rec.actions) : panelView(rec.actions);
    const { page, provider } = view;
    let disposed = 0;
    const block = { dispose: () => { disposed++; } };
    const [ranged, plain] = snapshots();
    ranged.relevantRange = { start: 1, end: 2 };

    provider.show(localSession([ranged, plain], '/w/a.ts', { startLine: 1, endLine: 2 }, block));
    view.resolve?.();
    await tick();
    const button = () => page.$(action('restore')).textContent;
    await page.click(row('s2'));
    check(button() === 'Restore Selection', 'a version of the selected lines: Restore Selection');
    await page.click(action('restore'));
    check(rec.calls.some(c => c.name === 'restore' && c.args[0].block === block), 'the action receives the followed block');
    await page.click(row('s1'));
    check(button() === 'Restore', 'an entry with no range is restored whole, and says so');

    check(disposed === 0, 'the block is followed while its list is shown');
    provider.show(localSession([ranged, plain], '/w/a.ts'));
    await tick();
    check(disposed === 1, 'and let go when another list replaces it');
    await page.click(row('s2'));
    check(button() === 'Restore', 'a list about the whole file: Restore');
    check(page.errors.length === 0, 'no script errors ' + page.errors.map(String).join());
}

async function testSettings() {
    console.log('\n[settings] what a click does, and Explain');
    Object.keys(settings).forEach(k => delete settings[k]);
    check(readViewSettings().clickAction === 'openDiff', 'default: the native diff');
    settings.showDiffSideBySide = false;
    check(readViewSettings().clickAction === 'preview', 'showDiffSideBySide: false shows the diff in the view');
    settings['diff.enableHtmlPreview'] = false;
    check(readViewSettings().clickAction === 'openDiff', 'with no preview, the native diff');
    delete settings.showDiffSideBySide; delete settings['diff.enableHtmlPreview'];
    settings['diff.htmlPreviewLayout'] = "';alert(1);'";
    check(readViewSettings().layout === 'side-by-side', 'an unexpected value falls back');

    const rec = recordingActions({ explainUnavailable: () => 'no key' });
    const { page, provider } = editorView(rec.actions);
    provider.show(localSession(snapshots(), '/w/a.ts'));
    await page.click(row('s2'));
    check(page.$(action('explain')).hidden, 'Explain is hidden while turned off');
    settings['ai.explainChanges'] = true;
    provider.show(localSession(snapshots(), '/w/a.ts'));
    await page.click(row('s2'));
    check(page.$(action('explain')).disabled && page.$(action('explain')).title === 'no key', 'and disabled with the reason when it cannot run');

    const csp = page.webview.html.match(/Content-Security-Policy" content="([^"]+)"/)?.[1] ?? '';
    check(/default-src 'none'/.test(csp) && /script-src 'nonce-/.test(csp) && !/unsafe-eval/.test(csp), 'the history view has a strict CSP');
    check(!/\son[a-z]+=/.test(page.webview.html), 'no inline event handlers');
}

async function testGraph() {
    console.log('\n[graph]');
    let drawn, handler, onDoubleClick;
    const vis = {
        DataSet: class { constructor(items) { this.items = items; } },
        Network: class {
            constructor(_el, data) { drawn = data; }
            on(_name, cb) { onDoubleClick = cb; }
            fit() {}
        }
    };
    const page = liveWebview({ vis });
    mockVscode.window.createWebviewPanel = () => ({ webview: page.webview, onDidDispose: () => {}, reveal: () => {} });
    const opened = [];
    mockVscode.commands.executeCommand = async (...args) => { opened.push(args); };
    const graph = new GraphViewProvider(mockVscode.Uri.file(root));
    const history = [{ id: 'g1', timestamp: 1, filePath: 'src/a.ts', eventType: 'save', label: '</script><b>x</b>' }];
    await graph.show(history);
    await graph.show(history);
    check(page.errors.length === 0, 'no script errors ' + page.errors.map(String).join());
    check(page.listeners.length === 1, 'one listener after showing twice');
    const title = drawn?.nodes.items[0].title;
    check(title && typeof title !== 'string' && !title.querySelector('b') && title.textContent.includes('src/a.ts'), 'tooltip is an element holding text');
    onDoubleClick({ nodes: ['g1'] });
    check(opened.length === 1 && opened[0][0] === '_chronos.openDiff' && opened[0][2] === '', 'double-click leaves the path to be resolved in the workspace');
    check(/default-src 'none'/.test(page.webview.html), 'the graph has a CSP');
    // The real library must load under the same page without errors.
    const library = new JSDOM('<div></div>', { runScripts: 'outside-only' });
    library.window.eval(fs.readFileSync(path.join(root, 'resources', 'vis-network.min.js'), 'utf8'));
    check(typeof library.window.vis?.Network === 'function', 'vis-network defines Network');
}

(async () => {
    const log = console.log;
    console.log = (first, ...rest) => { if (/^\s*(✅|\[|select|search|session)|^\n\[/.test(String(first))) log(first, ...rest); };
    try {
        for (const kind of ['editor', 'panel']) {
            await testLocalButtons(kind, true);
            await testLocalButtons(kind, false);
            await testGit(kind);
            await testRestoreButton(kind);
        }
        await testSettings();
        await testDiffScrollStaysInside();
        await testGraph();
    } catch (e) {
        failures++;
        console.error(e);
    }
    if (failures) { console.error(`\n❌ ${failures} webview check(s) failed.`); process.exit(1); }
    log('\n✅ All webview checks passed.');
    process.exit(0);
})();
