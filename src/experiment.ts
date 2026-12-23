import * as vscode from 'vscode';
import * as path from 'path';
import { HistoryStorage } from './storage';

/** What to put back for one file; no `snapshotId` means it did not exist. */
export interface Baseline {
    snapshotId?: string;
    /** The entry was pinned for this experiment and is released with it. */
    pinnedHere?: boolean;
}

export interface ExperimentState {
    name: string;
    snapshotId: string;
    filePath: string;
    /** Absolute path of every file changed since the start. */
    baselines: Record<string, Baseline>;
}

/**
 * Records each file as it was before the experiment first touched it: the
 * "will" events fire while the disk still holds that state. Changes made
 * outside VS Code raise no event and are not covered.
 */
export function baselineRecorder(
    storage: HistoryStorage,
    active: () => ExperimentState | null,
    tracked: (uri: vscode.Uri) => boolean,
    persist: () => Promise<void>
): vscode.Disposable[] {
    const record = async (uri: vscode.Uri, isNew: boolean) => {
        const state = active();
        if (!state || state.baselines[uri.fsPath] || !tracked(uri)) return;
        try {
            let content: Uint8Array | undefined;
            if (!isNew) {
                try {
                    content = await vscode.workspace.fs.readFile(uri);
                } catch (e) {
                    // A folder, or nothing there yet.
                    return;
                }
            }
            if (content) {
                const held = await storage.preserveContent(uri, content, 'Experiment baseline', true);
                state.baselines[uri.fsPath] = { snapshotId: held.id, pinnedHere: held.pinnedHere };
            } else {
                state.baselines[uri.fsPath] = {};
            }
            await persist();
        } catch (e) {
            console.error(`[Experiment] Could not record ${uri.fsPath}:`, e);
            vscode.window.showWarningMessage(`Chronos: discarding the experiment will not revert ${uri.fsPath}: its content could not be saved.`);
        }
    };
    const all = (uris: readonly vscode.Uri[], isNew: boolean) => Promise.all(uris.map(u => record(u, isNew)));

    const w = vscode.workspace;
    // Optional calls: not every host (or test double) has all of these events.
    return [
        w.onWillSaveTextDocument?.(e => e.waitUntil(record(e.document.uri, false))),
        w.onWillDeleteFiles?.(e => e.waitUntil(all(e.files, false))),
        w.onWillRenameFiles?.(e => e.waitUntil(all(e.files.map(f => f.oldUri), false))),
        w.onDidRenameFiles?.(e => all(e.files.map(f => f.newUri), true)),
        w.onDidCreateFiles?.(e => all(e.files, true))
    ].filter((d): d is vscode.Disposable => !!d);
}

/**
 * Puts every file the experiment changed back. What is overwritten is kept in
 * history, and files it created go to the trash. Returns the files that could
 * not be reverted; reverted ones are dropped from `state`.
 */
export async function discardExperiment(storage: HistoryStorage, state: ExperimentState): Promise<string[]> {
    const failed: string[] = [];
    // Kept until the whole experiment is released: dropping a reverted baseline
    // must not leave its entry pinned for good.
    const release: Record<string, string[]> = {};

    for (const [file, baseline] of Object.entries(state.baselines)) {
        const uri = vscode.Uri.file(file);
        try {
            let current: Uint8Array | undefined;
            try {
                current = await vscode.workspace.fs.readFile(uri);
            } catch (e) {
                current = undefined;
            }

            if (!baseline.snapshotId) {
                if (current) {
                    await storage.preserveContent(uri, current, 'Before experiment discard');
                    await vscode.workspace.fs.delete(uri, { useTrash: true });
                }
            } else {
                const entry = (await storage.getHistoryForFile(uri)).find(s => s.id === baseline.snapshotId);
                if (!entry) throw new Error('its baseline is no longer in history');
                const content = await vscode.workspace.fs.readFile(await storage.getSnapshotUri(entry, uri));
                if (current) await storage.preserveContent(uri, current, 'Before experiment discard');
                await writeThroughEditor(uri, content);
                if (baseline.pinnedHere) (release[file] ??= []).push(baseline.snapshotId);
            }
            delete state.baselines[file];
        } catch (e) {
            console.error(`[Experiment] Could not revert ${file}:`, e);
            failed.push(path.basename(file));
        }
    }

    for (const [file, ids] of Object.entries(release)) {
        await storage.releasePins(vscode.Uri.file(file), ids);
    }
    return failed;
}

export async function releaseExperiment(storage: HistoryStorage, state: ExperimentState): Promise<void> {
    for (const [file, baseline] of Object.entries(state.baselines)) {
        if (baseline.pinnedHere && baseline.snapshotId) {
            await storage.releasePins(vscode.Uri.file(file), [baseline.snapshotId]);
        }
    }
}

/** An open editor is changed through itself, or its buffer would win on save. */
async function writeThroughEditor(uri: vscode.Uri, content: Uint8Array): Promise<void> {
    const doc = (vscode.workspace.textDocuments || []).find(d => d.uri.fsPath === uri.fsPath);
    if (!doc) {
        await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(uri.fsPath)));
        await vscode.workspace.fs.writeFile(uri, content);
        return;
    }
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, new vscode.Range(0, 0, doc.lineCount, 0), new TextDecoder().decode(content));
    if (!(await vscode.workspace.applyEdit(edit))) throw new Error('the editor refused the change');
    await doc.save();
}
