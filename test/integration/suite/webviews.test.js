/**
 * The webviews in a real VS Code: whether their scripts load at all under the
 * page's Content Security Policy, with the real `asWebviewUri` and `cspSource`.
 * test/webview_tests.js runs the same scripts in jsdom, which enforces neither.
 */
const assert = require('assert');
const path = require('path');
const vscode = require('vscode');

const ROOT = path.resolve(__dirname, '../../..');
const out = name => require(path.join(ROOT, 'out', name));

function message(webview, command) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`the page never sent "${command}"`)), 30000);
        webview.onDidReceiveMessage(m => {
            if (m.command === command) {
                clearTimeout(timer);
                resolve(m);
            }
        });
    });
}

function panel() {
    return vscode.window.createWebviewPanel('chronos.test', 'Chronos test', vscode.ViewColumn.One,
        { enableScripts: true, localResourceRoots: [vscode.Uri.file(ROOT)] });
}

describe('webviews under their security policy', () => {
    it('runs the history view script', async () => {
        const { HistoryHost } = out('views/historyHost');
        const view = panel();
        try {
            const actions = { explainUnavailable: () => undefined, semanticUnavailable: () => undefined };
            const listener = message(view.webview, 'ready');
            new HistoryHost(view.webview, vscode.Uri.file(ROOT), actions);
            await listener;
        } finally {
            view.dispose();
        }
    });

    it('runs the graph, vis-network included', async () => {
        const { GraphViewProvider } = out('views/graphWebview');
        const { webviewPage } = out('views/webviewPage');
        assert.ok(GraphViewProvider && webviewPage);
        const view = panel();
        try {
            const ready = message(view.webview, 'ready');
            view.webview.html = webviewPage(view.webview, vscode.Uri.file(ROOT), {
                title: 'graph',
                styles: ['webview/graph.css'],
                scripts: ['vis-network.min.js', 'webview/graph.js'],
                data: [{ id: 'a', timestamp: 1, filePath: 'a.ts', eventType: 'save' }],
                body: '<button id="btnReset"></button><div id="network" style="width:300px;height:300px"></div>'
            });
            await ready;
        } finally {
            view.dispose();
        }
    });
});
