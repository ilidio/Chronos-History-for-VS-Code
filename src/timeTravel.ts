import * as vscode from 'vscode';
import * as path from 'path';
import { HistoryStorage } from './storage';
import { HistoryManager } from './historyManager';
import { Snapshot } from './types';

export class ProjectRestorer {
    constructor(
        private storage: HistoryStorage,
        private manager: HistoryManager
    ) {}

    public async restoreProjectState() {
        const snapshots = await this.storage.getProjectHistory();
        if (snapshots.length === 0) {
            vscode.window.showInformationMessage('No history available to restore.');
            return;
        }

        // Create QuickPick Items from snapshots to let user pick a time
        const items = snapshots.map(s => {
            const date = new Date(s.timestamp);
            return {
                label: `$(clock) ${date.toLocaleString()}`,
                description: s.eventType === 'label' ? `Label: ${s.label}` : `${s.eventType} - ${s.filePath}`,
                detail: s.id,
                timestamp: s.timestamp
            };
        });

        const selected = await vscode.window.showQuickPick(items, {
            placeHolder: 'Select a point in time to restore the project to',
            title: 'Restore Project State'
        });

        if (!selected) return;

        const confirm = await vscode.window.showWarningMessage(
            `Restore the project's files to ${new Date(selected.timestamp).toLocaleString()}? Files with history from then are overwritten; their current content is saved to history first. Files with no history from then are left as they are.`,
            { modal: true },
            'Restore'
        );

        if (confirm !== 'Restore') return;

        await this.performRestore(selected.timestamp);
    }

    private async performRestore(targetTime: number) {
        const folders = vscode.workspace.workspaceFolders;
        if (!folders) return;

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: "Restoring Project...",
            cancellable: false
        }, async (progress) => {
            let restored = 0;
            const untouched: string[] = [];
            const skipped: string[] = [];

            // Each folder is restored from its own history: the same relative
            // path in another folder is another file.
            for (const folder of folders) {
                const history = await this.storage.getFolderHistory(folder.uri);
                const files = new Set(history.map(s => s.filePath));

                for (const file of files) {
                    // Never follow a recorded path out of the folder.
                    if (!file || path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) continue;
                    progress.report({ increment: (1 / files.size / folders.length) * 100, message: `Restoring ${file}...` });

                    // Newest first; labels of the "Deleted:" kind hold no content.
                    const target = history.find(s => s.filePath === file && s.timestamp <= targetTime && !!s.storagePath);
                    if (!target) {
                        // Not in history at that time is not the same as not
                        // existing then: baselines are taken on first open, and
                        // old snapshots expire. So the file stays.
                        untouched.push(file);
                        continue;
                    }

                    const fileUri = vscode.Uri.joinPath(folder.uri, file);
                    try {
                        if (vscode.workspace.textDocuments.some(d => d.isDirty && d.uri.fsPath === fileUri.fsPath)) {
                            skipped.push(`${file} (unsaved changes)`);
                            continue;
                        }

                        const content = await vscode.workspace.fs.readFile(await this.storage.getSnapshotUri(target, fileUri));

                        let current: Uint8Array | undefined;
                        try {
                            current = await vscode.workspace.fs.readFile(fileUri);
                        } catch (e) {
                            if (await exists(fileUri)) throw e;
                        }
                        if (current) {
                            if (Buffer.from(current).equals(Buffer.from(content))) continue;
                            await this.storage.preserveContent(fileUri, current, 'Before project restore');
                        } else {
                            await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(fileUri.fsPath)));
                        }

                        await vscode.workspace.fs.writeFile(fileUri, content);
                        restored++;
                    } catch (e) {
                        console.error(`Failed to restore ${file}:`, e);
                        skipped.push(file);
                    }
                }
            }

            const notes: string[] = [];
            if (untouched.length > 0) notes.push(`${untouched.length} with no history from then left as they are`);
            if (skipped.length > 0) notes.push(`not restored: ${skipped.join(', ')}`);
            vscode.window.showInformationMessage(
                `Project restored to state at ${new Date(targetTime).toLocaleString()}. ${restored} files modified${notes.length ? '; ' + notes.join('; ') : ''}.`
            );
        });
    }
}

async function exists(uri: vscode.Uri): Promise<boolean> {
    try {
        await vscode.workspace.fs.stat(uri);
        return true;
    } catch (e) {
        return false;
    }
}
