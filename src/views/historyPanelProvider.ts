import * as vscode from 'vscode';
import { HistoryHost } from './historyHost';
import { HistoryActions, HistorySession } from './historySession';

/** The history view in the bottom panel. */
export class HistoryPanelProvider implements vscode.WebviewViewProvider {
    public static readonly viewType = 'chronos.historyPanel';
    private view?: vscode.WebviewView;
    private host?: HistoryHost;
    private session?: HistorySession;

    constructor(private readonly extensionUri: vscode.Uri, private readonly actions: HistoryActions) {}

    public resolveWebviewView(view: vscode.WebviewView) {
        this.view = view;
        view.webview.options = { enableScripts: true, localResourceRoots: [this.extensionUri] };
        this.host = new HistoryHost(view.webview, this.extensionUri, this.actions);
        view.onDidDispose?.(() => {
            this.view = undefined;
            this.host = undefined;
        });
        if (this.session) this.host.show(this.session);
    }

    public show(session: HistorySession) {
        this.session = session;
        this.view?.show?.(true);
        this.host?.show(session);
    }
}
