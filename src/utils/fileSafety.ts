import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

/** A lock older than this belongs to a window that died holding it. */
const STALE_LOCK_MS = 10_000;
const LOCK_WAIT_MS = 15_000;

/** Whether node can work on the file directly: local disk, folder present. */
function onDisk(uri: vscode.Uri): boolean {
    return uri.scheme === 'file' && fs.existsSync(path.dirname(uri.fsPath));
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Replaces a file so that a reader, or a crash, sees either the old content or
 * the new one and never a part.
 *
 * Node's rename is used because `vscode.workspace.fs.rename` with `overwrite`
 * deletes the target first, which is the window this exists to close.
 */
export async function writeFileAtomically(uri: vscode.Uri, data: Uint8Array): Promise<void> {
    if (!onDisk(uri)) {
        await vscode.workspace.fs.writeFile(uri, data);
        return;
    }

    const temp = `${uri.fsPath}.${process.pid}.${Date.now()}.tmp`;
    try {
        await fs.promises.writeFile(temp, data);
        for (let attempt = 0; ; attempt++) {
            try {
                await fs.promises.rename(temp, uri.fsPath);
                return;
            } catch (e) {
                // Windows refuses while another process has the target open.
                if (attempt >= 5) throw e;
                await sleep(20 * (attempt + 1));
            }
        }
    } finally {
        await fs.promises.rm(temp, { force: true });
    }
}

/**
 * Runs `task` while no other window is changing `target`.
 *
 * Every window on a project keeps its own queue, which orders nothing between
 * them; the lock file does. Not re-entrant.
 */
export async function withFileLock<T>(target: vscode.Uri, task: () => Promise<T>): Promise<T> {
    if (!onDisk(target)) return task();

    const lock = `${target.fsPath}.lock`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
        try {
            await fs.promises.writeFile(lock, String(process.pid), { flag: 'wx' });
            break;
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
            const age = await fs.promises.stat(lock).then(s => Date.now() - s.mtimeMs, () => 0);
            if (age > STALE_LOCK_MS) {
                await fs.promises.rm(lock, { force: true });
                continue;
            }
            if (Date.now() > deadline) throw new Error(`Timed out waiting for ${lock}`);
            await sleep(15 + Math.random() * 25);
        }
    }

    // A long task must not look abandoned.
    const heartbeat = setInterval(() => fs.utimes(lock, new Date(), new Date(), () => {}), STALE_LOCK_MS / 3);
    try {
        return await task();
    } finally {
        clearInterval(heartbeat);
        await fs.promises.rm(lock, { force: true });
    }
}
