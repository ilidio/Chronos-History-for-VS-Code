import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import AdmZip from 'adm-zip';
import { HistoryStorage, isSafeBlobName } from './storage';
import { HistoryIndex, Snapshot } from './types';

export class BackupService {
    constructor(private storage: HistoryStorage) {}

    public async exportHistory(destinationPath: string): Promise<void> {
        const rootUri = await this.storage.getWorkspaceStorageRoot();
        const rootPath = rootUri.fsPath;

        if (!fs.existsSync(rootPath)) {
            throw new Error('No history to export.');
        }

        const zip = new AdmZip();
        // Add all files from the storage root to the zip
        zip.addLocalFolder(rootPath);
        
        // Write the zip file
        zip.writeZip(destinationPath);
    }

    public async exportSnapshot(snapshot: Snapshot, destinationPath: string): Promise<void> {
        if (!vscode.workspace.workspaceFolders) throw new Error('No workspace open');
        
        const rootUri = await this.storage.getWorkspaceStorageRoot();
        const rootPath = rootUri.fsPath;
        const zip = new AdmZip();

        // 1. Create a mini index
        const indexData: HistoryIndex = { snapshots: [snapshot] };
        zip.addFile('index.json', Buffer.from(JSON.stringify(indexData, null, 2)));

        // 2. Add the content file
        if (snapshot.storagePath) {
            const blobPath = path.join(rootPath, snapshot.storagePath);
            if (fs.existsSync(blobPath)) {
                zip.addLocalFile(blobPath);
            } else {
                // Try to find it via storage API if path logic differs (e.g. separate .history folders)
                // But getWorkspaceStorageRoot tries to unify this.
                // Let's verify if we need to be more robust.
                // snapshot.storagePath is usually just the UUID.
            }
        }

        zip.writeZip(destinationPath);
    }

    public async importHistory(sourcePath: string): Promise<void> {
        const rootUri = await this.storage.getWorkspaceStorageRoot();
        const rootPath = rootUri.fsPath;

        // Ensure root exists
        if (!fs.existsSync(rootPath)) {
            fs.mkdirSync(rootPath, { recursive: true });
        }

        try {
            // The archive is someone else's input. Nothing is extracted: only the
            // index and the blobs it names are read, each under a checked name.
            const zip = new AdmZip(sourcePath);
            const indexEntry = zip.getEntry('index.json');
            if (!indexEntry) throw new Error('the file has no index.json');
            const imported = JSON.parse(indexEntry.getData().toString('utf8')) as HistoryIndex;
            if (!imported || !Array.isArray(imported.snapshots)) throw new Error('index.json is not a history index');

            const usable = imported.snapshots.filter(isImportable);
            let unusable = imported.snapshots.length - usable.length;

            const added = await this.storage.mergeSnapshots(rootUri, usable, async snapshot => {
                if (!snapshot.storagePath) return true;
                const blob = zip.getEntry(snapshot.storagePath);
                if (!blob) {
                    unusable++;
                    return false;
                }
                const data = blob.getData();
                const destination = path.join(rootPath, snapshot.storagePath);
                try {
                    // 'wx': never overwrite content that is already history.
                    fs.writeFileSync(destination, data, { flag: 'wx' });
                } catch (e) {
                    if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || !fs.readFileSync(destination).equals(data)) {
                        unusable++;
                        return false;
                    }
                }
                return true;
            });

            const skipped = unusable > 0 ? ` ${unusable} unusable or unsafe entries were skipped.` : '';
            vscode.window.showInformationMessage(`Import complete. Added ${added} snapshots.${skipped}`);
        } catch (e) {
            throw new Error(`Import failed: ${e}`);
        }
    }
}

/**
 * Whether an imported entry is safe to keep: its content name stays inside the
 * storage root and its file path inside the workspace, since a restore writes
 * to it.
 */
function isImportable(s: Snapshot): boolean {
    if (!s || typeof s.id !== 'string' || !Number.isFinite(s.timestamp) || typeof s.filePath !== 'string') return false;
    if (s.storagePath !== undefined && !isSafeBlobName(s.storagePath)) return false;
    return !path.isAbsolute(s.filePath)
        && !path.win32.isAbsolute(s.filePath)
        && !s.filePath.split(/[\\/]/).includes('..');
}
