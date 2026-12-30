import * as vscode from 'vscode';
import { HistoryHost } from './historyHost';
import { HistoryActions, HistorySession } from './historySession';

/** The history view as an editor tab. */
export class HistoryViewProvider {
    public static readonly viewType = 'chronos.historyView';
    private panel: vscode.WebviewPanel | undefined;
    private host: HistoryHost | undefined;

    constructor(private readonly extensionUri: vscode.Uri, private readonly actions: HistoryActions) {}

    public show(session: HistorySession) {
        const title = session.mode === 'git' ? 'Git History' : 'Chronos History';
        if (this.panel) {
            this.panel.title = title;
            this.panel.reveal(vscode.ViewColumn.One);
        } else {
            this.panel = vscode.window.createWebviewPanel(HistoryViewProvider.viewType, title, vscode.ViewColumn.One, {
                enableScripts: true,
                localResourceRoots: [this.extensionUri],
                retainContextWhenHidden: true
            });
            this.panel.onDidDispose(() => {
                this.panel = undefined;
                this.host?.dispose();
                this.host = undefined;
            });
            this.host = new HistoryHost(this.panel.webview, this.extensionUri, this.actions);
        }
        this.host!.show(session);
    }
}
