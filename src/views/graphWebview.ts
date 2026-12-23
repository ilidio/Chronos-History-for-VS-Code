import * as vscode from 'vscode';
import { Snapshot } from '../types';
import { webviewPage } from './webviewPage';

export class GraphViewProvider {
    public static readonly viewType = 'chronos.graphView';
    private panel: vscode.WebviewPanel | undefined;
    private history: Snapshot[] = [];

    constructor(private readonly extensionUri: vscode.Uri) {}

    public async show(history: Snapshot[]) {
        this.history = history;
        if (this.panel) {
            this.panel.reveal(vscode.ViewColumn.One);
        } else {
            this.panel = vscode.window.createWebviewPanel(GraphViewProvider.viewType, 'Chronos History Graph', vscode.ViewColumn.One, {
                enableScripts: true,
                localResourceRoots: [this.extensionUri],
                retainContextWhenHidden: true
            });
            this.panel.onDidDispose(() => { this.panel = undefined; });
            this.panel.webview.onDidReceiveMessage(message => {
                if (message.command !== 'openDiff') return;
                const snapshot = this.history.find(s => s.id === message.id);
                // No base path: the recorded one is relative to its workspace
                // folder, and the command resolves it there.
                if (snapshot) vscode.commands.executeCommand('_chronos.openDiff', snapshot, '');
            });
        }

        this.panel.webview.html = webviewPage(this.panel.webview, this.extensionUri, {
            title: 'Chronos History Graph',
            styles: ['webview/graph.css'],
            scripts: ['vis-network.min.js', 'webview/graph.js'],
            data: history,
            body: `
<div class="controls"><button id="btnReset">Reset View</button><div>Double-click a node to open its diff</div></div>
<div class="legend">One colour per file · ◆ labelled · gold border pinned</div>
<div id="network"></div>`
        });
    }
}
