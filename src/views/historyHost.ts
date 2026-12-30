import * as vscode from 'vscode';
import { DiffPreview, HistoryActions, HistorySession, itemId } from './historySession';
import { readViewSettings } from './viewSettings';
import { webviewPage } from './webviewPage';

/**
 * Drives one history webview: one message listener for its whole life, acting
 * on whatever session is current. Showing something else replaces the session,
 * never the listener, so a click can only ever do one thing.
 */
export class HistoryHost {
    private session?: HistorySession;
    private last?: DiffPreview;

    constructor(
        private readonly webview: vscode.Webview,
        private readonly extensionUri: vscode.Uri,
        private readonly actions: HistoryActions
    ) {
        webview.onDidReceiveMessage(message => this.receive(message));
        this.render();
    }

    private render() {
        this.webview.html = webviewPage(this.webview, this.extensionUri, {
            title: 'Chronos History',
            styles: ['webview/history.css'],
            scripts: ['webview/history.js'],
            body: HISTORY_BODY
        });
    }

    show(session: HistorySession) {
        if (this.session !== session) this.session?.block?.dispose();
        this.session = session;
        this.last = undefined;
        this.load(true);
    }

    dispose() {
        this.session?.block?.dispose();
    }

    private load(reset: boolean) {
        const session = this.session;
        if (!session) return;
        const settings = readViewSettings();
        this.webview.postMessage({
            command: 'load',
            reset,
            mode: session.mode,
            items: session.items,
            filePath: session.filePath,
            block: !!session.block,
            settings,
            explainUnavailable: this.actions.explainUnavailable() ?? null,
            semanticUnavailable: this.actions.semanticUnavailable() ?? null
        });
    }

    private showDiff(preview: DiffPreview | undefined) {
        if (!preview) return;
        this.last = preview;
        const { openNative, ...rest } = preview;
        this.webview.postMessage({ command: 'diff', ...rest, hasNative: !!openNative });
    }

    async receive(message: any): Promise<void> {
        try {
            await this.route(message);
        } catch (e) {
            vscode.window.showErrorMessage(`Chronos: ${e instanceof Error ? e.message : String(e)}`);
        }
    }

    private async route(message: any): Promise<void> {
        if (message.command === 'ready') {
            this.load(true);
            return;
        }
        const session = this.session;
        if (!session) return;
        const actions = this.actions;
        const find = (id: string) => session.items.find(i => itemId(i) === id);
        const item = message.id !== undefined ? find(message.id) : undefined;
        const global = vscode.ConfigurationTarget.Global;

        switch (message.command) {
            case 'open': {
                if (!item) return;
                const settings = readViewSettings();
                // Replay is watched in place, whatever a click would do.
                if (settings.preview && (message.replay || settings.clickAction === 'preview')) {
                    this.showDiff(await actions.preview(session, item));
                } else {
                    await actions.openNative(session, item);
                }
                return;
            }
            case 'compare': {
                const first = find(message.first);
                const second = find(message.second);
                if (first && second) this.showDiff(await actions.compare(session, first, second));
                return;
            }
            case 'compareWithCurrent': if (item) await actions.compareWithCurrent(session, item); return;
            case 'compareWithActive': if (item) await actions.compareWithActive(item); return;
            case 'compareWithBranch': if (item) this.showDiff(await actions.compareWithBranch(session, item)); return;
            case 'compareWithBranchVersion': if (item) await actions.compareWithVersion(session, item); return;
            case 'restore': if (item) await actions.restore(session, item); return;
            case 'share': if (item) await actions.share(item); return;
            case 'pin': {
                if (!item) return;
                item.pinned = await actions.togglePin(item);
                this.load(false);
                return;
            }
            case 'label': {
                const items = await actions.putLabel(session, item);
                if (items) {
                    session.items = items;
                    this.load(false);
                }
                return;
            }
            case 'explain': {
                if (!item) return;
                const text = actions.explainUnavailable() ?? await actions.explain(session, item);
                this.webview.postMessage({ command: 'explanation', id: message.id, text });
                return;
            }
            case 'search': {
                const query = String(message.query ?? '').trim();
                if (!query) return;
                let results;
                if (message.semantic) {
                    const reason = actions.semanticUnavailable();
                    if (reason) {
                        this.webview.postMessage({ command: 'results', query, items: [], notice: reason });
                        return;
                    }
                    results = await actions.semanticSearch(session, query);
                } else {
                    results = await actions.search(session, query, !!message.content);
                }
                // Results may name snapshots outside the list shown; keep them
                // actionable by knowing about them.
                const known = new Set(session.items.map(itemId));
                const extra = results.filter(r => !known.has(r.id));
                if (extra.length) session.items = [...session.items, ...extra];
                this.webview.postMessage({ command: 'results', query, items: results.map(r => find(r.id) ?? r) });
                return;
            }
            case 'openNative': await this.last?.openNative?.(); return;
            case 'savePatch': if (this.last?.diff) await actions.savePatch(this.last.diff); return;
            case 'setLayout':
                await vscode.workspace.getConfiguration('chronos').update('diff.htmlPreviewLayout', message.layout === 'unified' ? 'unified' : 'side-by-side', global);
                return;
            case 'setSync':
                await vscode.workspace.getConfiguration('chronos').update('diff.syncScroll', !!message.sync, global);
                return;
        }
    }
}

const HISTORY_BODY = `
<div id="toolbar">
  <input id="query" type="search" placeholder="Search history" aria-label="Search history">
  <label id="deepLabel" title="Also search inside the stored content"><input id="deep" type="checkbox"> Deep</label>
  <button id="btnSearch">Search</button>
  <button id="btnSemantic" title="Describe what you are looking for">Semantic</button>
  <button id="btnClear" hidden>Clear</button>
  <span class="spacer"></span>
  <span id="replay" title="Session Replay">
    <button id="btnPrev" title="Older step back">‹</button>
    <button id="btnPlay" title="Play / pause">▶</button>
    <button id="btnNext" title="Step forward">›</button>
    <span id="replayPos"></span>
  </span>
</div>
<div id="banner" hidden><span id="bannerText"></span> <button id="btnCancelCompare">Cancel</button></div>
<div id="main">
  <div id="preview">
    <div id="actions" hidden>
      <span id="info"></span>
      <button data-command="restore">Restore</button>
      <button data-command="compareWithCurrent">Compare with Current</button>
      <button data-command="compareWithActive">Compare with Active Editor</button>
      <button data-command="compareWithBranch">Branch</button>
      <button data-command="compareWithBranchVersion">Version</button>
      <button data-command="label">Label</button>
      <button data-command="pin">Pin</button>
      <button data-command="share">Share</button>
      <button data-command="explain">✨ Explain</button>
    </div>
    <div id="explanation" hidden><button id="btnCloseExplanation">✕</button><div id="explanationText"></div></div>
    <div id="diff" hidden>
      <div id="diffHeader">
        <span id="diffTag"></span><span id="diffTitle"></span><span id="diffPath"></span>
        <button id="btnSbs" title="Side-by-side">◫</button>
        <button id="btnUnified" title="Unified">☰</button>
        <button id="btnSync"></button>
        <button id="btnPatch" title="Save as patch">Save</button>
        <button id="btnNative">Open in Editor ↗</button>
        <button id="btnCloseDiff" title="Close">✕</button>
      </div>
      <div id="diffContent"></div>
    </div>
  </div>
  <div id="history">
    <div id="notice" hidden></div>
    <table id="table"><thead><tr id="headers"></tr></thead><tbody id="rows"></tbody></table>
    <div id="cards"></div>
  </div>
</div>`;
