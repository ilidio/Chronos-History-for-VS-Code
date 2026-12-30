import * as vscode from 'vscode';
import * as path from 'path';
import { HistoryStorage } from './storage';
import { HistoryManager } from './historyManager';
import { GitService } from './git/gitService';
import { AIService } from './ai/aiService';
import { Snapshot, GitCommit } from './types';
import { DiffPreview, HistoryActions, HistorySession } from './views/historySession';
import { TrackedBlock } from './trackedBlock';
import { readViewSettings } from './views/viewSettings';

export interface ActionDependencies {
    storage: HistoryStorage;
    manager: HistoryManager;
    gitService: GitService;
    aiService: AIService;
    /** Where a snapshot's file is on disk. */
    resolvePath: (snapshot: Snapshot) => vscode.Uri;
    /** Puts back only the lines the list is about. */
    restoreSelection: (snapshot: Snapshot, filePath: string, block: TrackedBlock) => Promise<void>;
}

/** What the history views' buttons do. */
export function createHistoryActions(deps: ActionDependencies): HistoryActions {
    const { storage, manager, gitService, aiService, resolvePath, restoreSelection } = deps;
    const run = <T = unknown>(command: string, ...args: unknown[]) => vscode.commands.executeCommand<T>(command, ...args);

    const fileFor = (session: HistorySession, item: any): string =>
        session.filePath || resolvePath(item).fsPath;

    const when = (item: Snapshot) => new Date(item.timestamp).toLocaleString();
    const short = (commit: GitCommit) => commit.hash.substring(0, 7);

    const commitDiff = async (session: HistorySession, commit: GitCommit) =>
        commit.diff || await run<string>('_chronos.getGitDiff', commit, session.filePath) || '';

    const openNative = (session: HistorySession, item: any) => session.mode === 'git'
        ? run('_chronos.openDiffGit', item, session.filePath, session.selection)
        : run('_chronos.openDiff', item, session.filePath, session.selection);

    async function pickBranch(filePath: string): Promise<string | undefined> {
        let branches = await run<string[]>('_chronos.getBranches', filePath);
        if (!branches || branches.length === 0) {
            vscode.window.showInformationMessage('No branches found.');
            return undefined;
        }
        const filter = '$(filter) Filter by file changes';
        const selected = await vscode.window.showQuickPick([filter, ...branches], { placeHolder: 'Select branch to compare with' });
        if (selected !== filter) return selected;

        branches = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: 'Filtering branches...' },
            async () => await run<string[]>('_chronos.getBranches', filePath, true) ?? []
        );
        if (branches.length === 0) {
            vscode.window.showInformationMessage('No branches found with changes to this file.');
            return undefined;
        }
        return vscode.window.showQuickPick(branches, { placeHolder: 'Select branch with changes to this file' });
    }

    return {
        fileFor,
        openNative,

        async preview(session, item): Promise<DiffPreview> {
            const native = () => openNative(session, item);
            if (session.mode === 'git') {
                return {
                    diff: await commitDiff(session, item),
                    title: `Commit ${short(item)}`,
                    tag: 'COMMIT ' + short(item),
                    path: session.filePath,
                    target: item.relevantRange,
                    openNative: native
                };
            }
            const selection = session.selection;
            return {
                diff: await run<string>('_chronos.getDiffForSnapshot', item, session.filePath) || '',
                title: `${item.label || 'Snapshot'} Diff`,
                tag: 'SNAPSHOT',
                path: fileFor(session, item),
                target: item.relevantRange ?? (selection && { start: selection.startLine, end: selection.endLine }),
                openNative: native
            };
        },

        async compare(session, first, second): Promise<DiffPreview | undefined> {
            if (session.mode === 'git') {
                const at = (c: GitCommit & { timestamp?: number }) => c.timestamp || Date.parse(c.date) || 0;
                const [older, newer] = at(first) <= at(second) ? [first, second] : [second, first];
                return {
                    diff: await gitService.getCommitDiff(older.hash, newer.hash, session.filePath),
                    title: `${short(older)} ↔ ${short(newer)}`,
                    tag: 'RANGE',
                    path: session.filePath
                };
            }
            const native = () => run('chronos.compareTwoSnapshots', first, second);
            if (!readViewSettings().preview) {
                await native();
                return undefined;
            }
            const [older, newer] = first.timestamp <= second.timestamp ? [first, second] : [second, first];
            return {
                diff: await run<string>('_chronos.getDiffTwoSnapshots', older, newer) || '',
                title: `${when(older)} ↔ ${when(newer)}`,
                tag: 'RANGE',
                path: fileFor(session, newer),
                openNative: native
            };
        },

        compareWithCurrent: (session, item) =>
            run('_chronos.openDiffGitCurrent', item, session.filePath, session.selection),

        compareWithActive: item => run('chronos.compareWithActive', item),

        async compareWithBranch(session, item): Promise<DiffPreview | undefined> {
            const filePath = fileFor(session, item);
            const branch = await pickBranch(filePath);
            if (!branch) return undefined;
            const git = session.mode === 'git';
            const native = () => git
                ? run('chronos.compareCommitWithBranch', item, branch, filePath)
                : run('chronos.compareSnapshotWithBranch', item, branch);
            if (!readViewSettings().preview) {
                await native();
                return undefined;
            }
            const diff = git
                ? await run<string>('_chronos.getDiffCommitWithBranch', item, branch, filePath)
                : await run<string>('_chronos.getDiffSnapshotWithBranch', item, branch);
            return { diff: diff || '', title: `↔ ${branch}`, tag: 'BRANCH', path: filePath, openNative: native };
        },

        compareWithVersion: (session, item) => run('chronos.compareWithBranchVersion', {
            ...(session.mode === 'git' ? { commit: item } : { snapshot: item }),
            filePath: fileFor(session, item)
        }),

        restore: (session, item) => session.block && item.relevantRange
            ? restoreSelection(item, session.filePath, session.block)
            : run('chronos.restoreSnapshot', item.id, session.filePath || item.filePath),

        share: item => run('chronos.shareSnapshot', item),

        togglePin: item => storage.togglePin(item.id),

        async putLabel(session, item) {
            const filePath = session.filePath || (item ? resolvePath(item).fsPath : '');
            if (!filePath) return undefined;
            const name = await vscode.window.showInputBox({ prompt: 'Label Name (e.g. Before refactor)' });
            if (!name) return undefined;
            const since = Date.now();
            await manager.putLabel(name, '', undefined, filePath);
            const history = session.filePath
                ? await storage.getHistoryForFile(vscode.Uri.file(filePath))
                : await storage.getProjectHistory();
            // Added to what is on screen: the list may be a filtered one, which
            // reloading the whole history would silently widen.
            const known = new Set(session.items.map(i => i.id));
            const added = history.filter(s => s.eventType === 'label' && !known.has(s.id) && s.timestamp >= since);
            return [...added, ...session.items];
        },

        async explain(session, item) {
            const diff = session.mode === 'git'
                ? await commitDiff(session, item)
                : await run<string>('_chronos.getDiffForSnapshot', item, session.filePath) || '';
            return aiService.explainDiff(diff);
        },

        explainUnavailable: () => aiService.explainUnavailableReason(),

        async search(session, query, content) {
            if (!session.filePath) return storage.search(query, content);
            const needle = query.toLowerCase();
            const found: Snapshot[] = [];
            for (const s of session.items as Snapshot[]) {
                let match = [s.label, s.description, s.filePath, s.eventType]
                    .some(text => text?.toLowerCase().includes(needle));
                if (!match && content && s.storagePath && !s.contentMissing) {
                    try {
                        const uri = await storage.getSnapshotUri(s, vscode.Uri.file(session.filePath));
                        const data = await vscode.workspace.fs.readFile(uri);
                        match = new TextDecoder().decode(data).toLowerCase().includes(needle);
                    } catch (e) {
                        // Unreadable content cannot match.
                    }
                }
                if (match) found.push(s);
            }
            return found;
        },

        semanticSearch: (session, query) =>
            manager.semanticSearch(query, session.filePath ? session.items : undefined),

        semanticUnavailable: () => aiService.isConfigured()
            ? undefined
            : 'AI is not configured. Add your Gemini API key in the chronos.ai.apiKey setting.',

        savePatch: diff => run('_chronos.savePatch', diff)
    };
}
