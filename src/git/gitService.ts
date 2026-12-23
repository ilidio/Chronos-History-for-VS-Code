import * as cp from 'child_process';
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { format } from 'date-fns';
import { GitCommit, GitHistoryConfig, GitRangeFailure, GitRangeHistory, GitRangeTruncation } from '../types';
import { hunkNewRange, parseHunks } from '../utils/rangeMapper';

/**
 * Turns git's stderr into something that can be shown to the user. The strings
 * matched here are git's own fatal messages, which is the only signal it gives
 * for these cases.
 */
export function classifyGitRangeFailure(stderr: string, fileName: string): GitRangeFailure {
    const detail = (stderr || '').trim();

    if (/does not have any commits yet/i.test(detail)) {
        return { reason: 'no-commits', message: 'This repository has no commits yet, so there is no line history to show.', detail };
    }
    if (/there is no path|no such path|exists on disk, but not in/i.test(detail)) {
        return { reason: 'not-tracked', message: `${fileName} is not committed yet, so Git has no history for these lines.`, detail };
    }
    if (/has only \d+ lines/i.test(detail)) {
        return { reason: 'bad-range', message: `Those lines do not exist in the committed version of ${fileName}.`, detail };
    }
    if (/not a git repository/i.test(detail)) {
        return { reason: 'no-repo', message: `${fileName} is not inside a Git repository.`, detail };
    }

    return { reason: 'unknown', message: `Git could not read the line history for ${fileName}.`, detail };
}

/** Formats a commit date as configured, keeping the time apart for sorting. */
function readDate(raw: string, dateFormat?: string): { date: string, timestamp?: number } {
    const timestamp = new Date(raw).getTime();
    if (Number.isNaN(timestamp)) return { date: raw };
    if (!dateFormat) return { date: raw, timestamp };
    try {
        return { date: format(timestamp, dateFormat), timestamp };
    } catch (e) {
        // An invalid format string in the settings.
        return { date: raw, timestamp };
    }
}

/**
 * Records where a commit's own change sits, in that commit's line numbers.
 *
 * `git log -L` prints a hunk header per commit, and those numbers are the only
 * ones that mean anything inside that version of the file — a range taken from
 * HEAD, or from the editor, does not apply to a commit from last year. Without
 * this, anything wanting to reveal the change has nothing accurate to aim at.
 */
function withCommitRange(commit: GitCommit): GitCommit {
    const hunks = parseHunks(commit.diff);
    if (hunks.length === 0) return commit;

    const range = hunkNewRange(hunks[0]);
    return { ...commit, relevantRange: { start: range.startLine, end: range.endLine } };
}

/**
 * True when the range's hunk in this commit is a pure insertion.
 *
 * That is what `git log -L` reports for the commit where a block first appears
 * — and equally for one where it merely moved, which is why it cannot be taken
 * as the block's origin without checking the file's own history.
 */
function blockAppearsIn(diff: string): boolean {
    const lines = diff.split('\n');
    const start = lines.findIndex(l => l.startsWith('@@'));
    if (start === -1) return false;

    let added = 0;
    for (const line of lines.slice(start + 1)) {
        if (line.startsWith('@@')) break;
        if (line.startsWith('+')) added++;
        else if (line.startsWith('-')) return false;
    }
    return added > 0;
}

const MAX_GIT_OUTPUT = 256 * 1024 * 1024;

export class GitService {

    /**
     * The root of the repository a file belongs to. Paths from
     * `getCanonicalPath` are relative to it, so commands given one must run
     * there: the workspace folder may be a subfolder of the repository.
     */
    async getFileRepoRoot(filePath: string): Promise<string> {
        const workspaceRoot = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath))?.uri.fsPath;
        let dir = path.dirname(filePath);
        // The file's folder may be gone, but never look above the workspace for it.
        while (!fs.existsSync(dir) && dir !== workspaceRoot && path.dirname(dir) !== dir) dir = path.dirname(dir);
        try {
            // Relative to `dir`, so a symlinked prefix is kept as the caller knows it.
            const { stdout } = await this.runGit(['rev-parse', '--show-cdup'], dir);
            return path.resolve(dir, stdout.trim() || '.');
        } catch (e) {
            return workspaceRoot ?? dir;
        }
    }

    /**
     * A file's content in a revision. Empty only when the revision does not have
     * the file; a git failure throws, so it cannot pass for an empty file.
     *
     * `repoPath` is relative to the repository root.
     */
    async getFileAtRevision(revision: string, repoPath: string, cwd: string): Promise<string> {
        const { stdout: listed } = await this.runGit(['ls-tree', '--full-tree', '--name-only', revision, '--', repoPath], cwd);
        if (!listed.trim()) return '';
        const { stdout } = await this.runGit(['show', `${revision}:${repoPath}`], cwd);
        return stdout;
    }

    /** Like `getFileAtRevision` for the commit's first parent, if it has one. */
    async getFileInParent(hash: string, repoPath: string, cwd: string): Promise<string> {
        const { stdout } = await this.runGit(['rev-list', '--parents', '-n1', hash], cwd);
        const parent = stdout.trim().split(' ')[1];
        return parent ? this.getFileAtRevision(parent, repoPath, cwd) : '';
    }
    
    async getWorkspaceChurn(): Promise<{added: number, deleted: number}> {
        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (!workspaceFolders) return { added: 0, deleted: 0 };

        const args = ['-c', 'color.ui=false', 'diff', '--shortstat', 'HEAD'];
        
        return new Promise((resolve) => {
            const git = cp.spawn('git', args, { cwd: workspaceFolders[0].uri.fsPath, env: process.env });
            let stdout = '';

            git.stdout.on('data', data => stdout += data);
            git.on('error', err => {
                console.warn('Git churn failed to start:', err);
                resolve({ added: 0, deleted: 0 });
            });
            git.on('close', code => {
                if (code !== 0 || !stdout.trim()) {
                    resolve({ added: 0, deleted: 0 });
                    return;
                }
                
                // Example output: " 1 file changed, 5 insertions(+), 3 deletions(-)"
                const addedMatch = stdout.match(/(\d+) insertion/);
                const deletedMatch = stdout.match(/(\d+) deletion/);
                
                resolve({
                    added: addedMatch ? parseInt(addedMatch[1]) : 0,
                    deleted: deletedMatch ? parseInt(deletedMatch[1]) : 0
                });
            });
        });
    }

    /**
     * The whole file's diff between two commits. A line range is deliberately not
     * taken: `git diff` has no `-L`, and a range read from HEAD or the editor
     * does not describe either of those versions.
     */
    async getCommitDiff(hash1: string, hash2: string, filePath: string): Promise<string> {
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
        if (!workspaceFolder) return "";

        const paths = new Set([
            await this.getCanonicalPath(filePath, hash1),
            await this.getCanonicalPath(filePath, hash2)
        ]);
        try {
            const { stdout } = await this.runGit(
                ['-c', 'color.ui=false', 'diff', '-M', '--unified=1000', hash1, hash2, '--', ...paths],
                await this.getFileRepoRoot(filePath)
            );
            return stdout;
        } catch (e) {
            console.warn('Git commit diff failed:', e);
            return `Error calculating diff: ${e}`;
        }
    }

    async getBlame(filePath: string): Promise<Map<number, number>> {
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
        if (!workspaceFolder) return new Map();

        const args = ['-c', 'color.ui=false', 'blame', '--line-porcelain', filePath];
        
        return new Promise((resolve) => {
            const git = cp.spawn('git', args, { cwd: workspaceFolder.uri.fsPath, env: process.env });
            let stdout = '';
            let stderr = '';

            git.stdout.on('data', data => stdout += data);
            git.stderr.on('data', data => stderr += data);

            git.on('error', err => {
                console.warn('Git blame failed to start:', err);
                resolve(new Map());
            });

            git.on('close', code => {
                if (code !== 0) {
                    resolve(new Map());
                    return;
                }
                
                const result = new Map<number, number>();
                const lines = stdout.split('\n');
                
                for (let i = 0; i < lines.length; i++) {
                    const line = lines[i];
                    // porcelain format starts with: <hash> <origLine> <finalLine> <groupLines>
                    if (line.match(/^[a-f0-9]{32,40} \d+ \d+ \d+/)) {
                        const parts = line.split(' ');
                        const finalLine = parseInt(parts[2]); // 1-based
                        
                        // Find author-time
                        // It usually follows within the next few lines before the content line (starts with \t)
                        let j = i + 1;
                        while (j < lines.length && !lines[j].startsWith('\t')) {
                            if (lines[j].startsWith('author-time ')) {
                                const timestamp = parseInt(lines[j].substring(12));
                                result.set(finalLine - 1, timestamp * 1000); // Convert to ms
                            }
                            j++;
                        }
                        i = j; // Skip to the content line
                    }
                }
                resolve(result);
            });
        });
    }

    public async runGit(args: string[], cwd: string): Promise<{stdout: string, stderr: string}> {
        return new Promise((resolve, reject) => {
            // The default buffer is 1MB, less than plenty of source files.
            cp.execFile('git', args, { cwd, maxBuffer: MAX_GIT_OUTPUT }, (error, stdout, stderr) => {
                if (error) {
                    reject(error);
                } else {
                    resolve({ stdout, stderr });
                }
            });
        });
    }

    async getHistoryForSelection(filePath: string, startLine: number, endLine: number, config: GitHistoryConfig): Promise<GitRangeHistory> {
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
        if (!workspaceFolder) {
            throw new Error('File not in workspace');
        }

        // git log -L <start>,<end>:<file>
        // Note: git -L uses 1-based line numbers.
        const range = `${startLine + 1},${endLine + 1}`;
        const canonicalPath = await this.getCanonicalPath(filePath);
        const limit = Math.max(1, config.maxCommits);

        // -L does honour -n, so the walk stops at the limit instead of producing
        // history we would only throw away while parsing.
        // `-L` always follows renames; `followRenames` cannot switch that off.
        const args = ['-c', 'color.ui=false', 'log', '--date=iso-strict', `-n${limit}`, `-L${range}:${canonicalPath}`];
        const fileName = path.basename(filePath);
        const repoRoot = await this.getFileRepoRoot(filePath);

        return new Promise((resolve) => {
            const git = cp.spawn('git', args, { cwd: repoRoot, env: process.env });
            let stdout = '';
            let stderr = '';

            git.stdout.on('data', data => stdout += data);
            git.stderr.on('data', data => stderr += data);

            git.on('error', err => {
                console.warn('Git log failed to start:', err);
                resolve({
                    commits: [],
                    failure: {
                        reason: 'git-missing',
                        message: 'Git could not be started. Is it installed and on your PATH?',
                        detail: String(err)
                    }
                });
            });

            git.on('close', code => {
                if (code !== 0) {
                    // Distinguish "git could not answer" from "there is no history
                    // here": the two look identical to the caller otherwise.
                    const failure = classifyGitRangeFailure(stderr, fileName);
                    console.warn(`Git log -L failed (${failure.reason}):`, stderr);
                    resolve({ commits: [], failure });
                    return;
                }
                const commits = this.parseGitLogL(stdout, limit, config.dateFormat);
                // Resolved after the promise settles would be too late, so the
                // check happens here; it costs one `git log -n1` and only when
                // the oldest commit looks like the block's beginning.
                this.detectTruncation(commits, filePath, repoRoot, limit)
                    .then(truncation => resolve(truncation ? { commits, truncation } : { commits }))
                    .catch(() => resolve({ commits }));
            });
        });
    }

    async getHistoryForFile(filePath: string, config: GitHistoryConfig, branch?: string): Promise<GitCommit[]> {
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
        if (!workspaceFolder) {
            throw new Error('File not in workspace');
        }

        const canonicalPath = await this.getCanonicalPath(filePath);
        const args = ['-c', 'color.ui=false', 'log', '--date=iso-strict', '-p', `-n${Math.max(1, config.maxCommits)}`,
            config.followRenames ? '--follow' : '--no-renames'];
        if (branch) {
            args.push(branch);
        }
        args.push('--', canonicalPath);
        const repoRoot = await this.getFileRepoRoot(filePath);
        
        return new Promise((resolve) => {
            const git = cp.spawn('git', args, { cwd: repoRoot, env: process.env });
            let stdout = '';
            let stderr = '';

            git.stdout.on('data', data => stdout += data);
            git.stderr.on('data', data => stderr += data);

            git.on('error', err => {
                console.warn('Git log -p failed to start:', err);
                resolve([]);
            });

            git.on('close', code => {
                if (code !== 0) {
                    console.warn('Git log -p failed:', stderr);
                    resolve([]); 
                    return;
                }
                resolve(this.parseGitLogL(stdout, config.maxCommits, config.dateFormat));
            });
        });
    }

    /**
     * Finds every time a specific symbol or text was changed in the file history.
     * Uses 'git log -G' to find patches that contain the pattern.
     */
    async getHistoryBySearch(filePath: string, pattern: string, config: GitHistoryConfig): Promise<GitCommit[]> {
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
        if (!workspaceFolder) return [];

        const canonicalPath = await this.getCanonicalPath(filePath);
        // -G looks for patches that match the regex. -p shows the patch.
        const limit = Math.max(1, config.maxCommits);
        const args = ['-c', 'color.ui=false', 'log', '--date=iso-strict', '-p', `-n${limit}`, `-G${pattern}`, '--', canonicalPath];

        return this.runLogSearch(args, await this.getFileRepoRoot(filePath), limit, '-G', config.dateFormat);
    }

    /**
     * Finds occurrences of a string adding or removing in the history.
     * Uses 'git log -S' (pickaxe).
     */
    async getHistoryBySymbol(filePath: string, symbol: string, config: GitHistoryConfig): Promise<GitCommit[]> {
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
        if (!workspaceFolder) return [];

        const canonicalPath = await this.getCanonicalPath(filePath);
        const limit = Math.max(1, config.maxCommits);
        const args = ['-c', 'color.ui=false', 'log', '--date=iso-strict', '-p', `-n${limit}`, `-S${symbol}`, '--', canonicalPath];

        return this.runLogSearch(args, await this.getFileRepoRoot(filePath), limit, '-S', config.dateFormat);
    }

    /**
     * The same pickaxe search, but over the whole repository.
     *
     * Scoped to one file it cannot answer the question that matters when a
     * block's history stops at the file's first commit: the code was written
     * somewhere else, under another path, and that is exactly what the
     * file-scoped search excludes. The extension filters this to the same file
     * extension so a symbol like `add` does not drag in every language in the
     * tree.
     */
    async getHistoryBySymbolAnywhere(filePath: string, symbol: string, config: GitHistoryConfig): Promise<GitCommit[]> {
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
        if (!workspaceFolder) return [];

        const limit = Math.max(1, config.maxCommits);
        const extension = path.extname(filePath);
        const pathspec = extension ? [`*${extension}`] : [];
        const args = ['-c', 'color.ui=false', 'log', '--date=iso-strict', '-p', `-n${limit}`, `-S${symbol}`, '--', ...pathspec];

        return this.runLogSearch(args, await this.getFileRepoRoot(filePath), limit, '-S (repository-wide)', config.dateFormat);
    }

    /**
     * Runs a `git log` search and parses it. A failure here is not worth a
     * message of its own: these searches are fallbacks, so an empty result is
     * the right answer for the caller.
     */
    private runLogSearch(args: string[], cwd: string, limit: number, label: string, dateFormat: string): Promise<GitCommit[]> {
        return new Promise((resolve) => {
            const git = cp.spawn('git', args, { cwd, env: process.env });
            let stdout = '';
            let stderr = '';

            git.stdout.on('data', data => stdout += data);
            git.stderr.on('data', data => stderr += data);

            // Without this listener a failure to spawn git throws instead of
            // resolving.
            git.on('error', err => {
                console.warn(`Git log ${label} failed to start:`, err);
                resolve([]);
            });

            git.on('close', code => {
                if (code !== 0) {
                    console.warn(`Git log ${label} failed:`, stderr);
                    resolve([]);
                    return;
                }
                resolve(this.parseGitLogL(stdout, limit, dateFormat));
            });
        });
    }

    /**
     * Hunk headers only (-U0) for two files on disk.
     *
     * Range tracking needs nothing but the @@ headers, so it must not pay for
     * the full file context that getDiff produces for display.
     */
    async getHunks(file1: string, file2: string): Promise<string> {
        const args = ['-c', 'color.ui=false', 'diff', '--unified=0', '--no-index', file1, file2];

        return new Promise((resolve) => {
            const git = cp.spawn('git', args, { env: process.env });
            let stdout = '';
            let stderr = '';

            git.stdout.on('data', data => stdout += data);
            git.stderr.on('data', data => stderr += data);

            git.on('error', err => {
                console.warn('Git diff (hunks) failed to start:', err);
                resolve('');
            });

            git.on('close', code => {
                // --no-index returns 1 when the files differ, >1 on error.
                if (code !== null && code > 1) {
                    console.warn('Git diff (hunks) failed:', stderr);
                    resolve('');
                    return;
                }
                resolve(stdout);
            });
        });
    }

    /**
     * Hunk headers (-U0) between HEAD and the text the editor is showing.
     *
     * `getUncommittedHunks` compares HEAD with the file on disk, which is blind
     * to edits that have not been saved yet: a selection made in a dirty buffer
     * would then be resolved against lines that have already moved, and
     * `git log -L` would answer about whatever HEAD happens to hold there. The
     * buffer's own text is diffed against HEAD instead, so the mapping sees
     * exactly what the user sees.
     *
     * Returns no hunks when the file is not in HEAD — there is nothing to map a
     * range onto, and `getHistoryForSelection` reports that case itself.
     */
    async getUncommittedHunksForText(filePath: string, bufferText: string): Promise<string> {
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
        if (!workspaceFolder) return '';
        const cwd = workspaceFolder.uri.fsPath;

        let headContent: string;
        try {
            const canonicalPath = await this.getCanonicalPath(filePath);
            const { stdout } = await this.runGit(['show', `HEAD:${canonicalPath}`], cwd);
            headContent = stdout;
        } catch (e) {
            // Not in HEAD at all (a new file), or not a repository.
            return '';
        }

        // git compares files, so both sides have to be files. They are written
        // to a directory of their own and removed again straight away.
        let dir: string | undefined;
        try {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-buffer-'));
            const base = path.basename(filePath);
            const headFile = path.join(dir, `head-${base}`);
            const bufferFile = path.join(dir, `buffer-${base}`);
            fs.writeFileSync(headFile, headContent);
            fs.writeFileSync(bufferFile, bufferText);
            return await this.getHunks(headFile, bufferFile);
        } catch (e) {
            console.warn('Git diff (buffer hunks) failed:', e);
            return '';
        } finally {
            if (dir) {
                try {
                    fs.rmSync(dir, { recursive: true, force: true });
                } catch (e) {
                    console.warn('Could not remove the temporary buffer diff directory:', e);
                }
            }
        }
    }

    /**
     * Hunk headers (-U0) between HEAD and the working tree for one file.
     *
     * Line numbers taken from the editor describe the buffer, but `git log -L`
     * resolves them against HEAD. These hunks let a caller translate between
     * the two.
     */
    async getUncommittedHunks(filePath: string): Promise<string> {
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
        if (!workspaceFolder) return '';

        const canonicalPath = await this.getCanonicalPath(filePath);
        const args = ['-c', 'color.ui=false', 'diff', '--unified=0', 'HEAD', '--', canonicalPath];
        const repoRoot = await this.getFileRepoRoot(filePath);

        return new Promise((resolve) => {
            const git = cp.spawn('git', args, { cwd: repoRoot, env: process.env });
            let stdout = '';
            let stderr = '';

            git.stdout.on('data', data => stdout += data);
            git.stderr.on('data', data => stderr += data);

            git.on('error', err => {
                console.warn('Git diff HEAD failed to start:', err);
                resolve('');
            });

            git.on('close', code => {
                if (code !== 0) {
                    // No HEAD yet, or the file is untracked: nothing to map.
                    console.warn('Git diff HEAD failed:', stderr);
                    resolve('');
                    return;
                }
                resolve(stdout);
            });
        });
    }

    async getDiff(file1: string, file2: string): Promise<string> {
        // git diff --no-index <file1> <file2>
        const args = ['-c', 'color.ui=false', 'diff', '--unified=999999', '--no-index', file1, file2];
        
        return new Promise((resolve, reject) => {
            // We use cwd as the dirname of one of the files or root, doesn't matter much for --no-index
            const git = cp.spawn('git', args, { env: process.env });
            let stdout = '';
            let stderr = '';

            git.stdout.on('data', data => stdout += data);
            git.stderr.on('data', data => stderr += data);

            git.on('error', err => {
                console.warn('Git diff failed to start:', err);
                resolve('Error calculating diff.');
            });

            git.on('close', code => {
                // git diff --no-index returns 1 if differences are found, 0 if equal.
                // It returns > 1 on error.
                if (code !== null && code > 1) {
                     console.warn('Git diff failed:', stderr);
                     resolve('Error calculating diff.');
                     return;
                }
                resolve(stdout);
            });
        });
    }

    async getLastCommitTimestamp(cwd: string): Promise<number> {
        return new Promise((resolve) => {
            cp.exec('git log -1 --format=%ct', { cwd }, (err, stdout) => {
                if (err) resolve(0);
                else resolve(parseInt(stdout.trim()) * 1000);
            });
        });
    }

    async getBranches(cwd: string, filterFilePath?: string): Promise<string[]> {
        try {
            // Get local branches and remote branches, excluding HEAD
            const { stdout } = await this.runGit(['branch', '-a', '--format="%(refname:short)"'], cwd);
            const branches = stdout.split('\n')
                .map(b => b.trim().replace(/^remotes\//, ''))
                .map(b => b.replace(/^"(.*)"$/, '$1')) // Remove quotes if they exist
                .filter(b => b.length > 0 && !b.includes('/HEAD'));

            if (filterFilePath) {
                const canonicalPath = await this.getCanonicalPath(filterFilePath);
                const repoRoot = await this.getFileRepoRoot(filterFilePath);
                const filtered: string[] = [];
                
                // We check each branch if it has changes for the file compared to current HEAD
                // Using parallel promises for efficiency
                await Promise.all(branches.map(async (branch) => {
                    try {
                        // git rev-list --count HEAD..branch -- file
                        // returns number of commits on 'branch' that are not in HEAD and changed 'file'
                        const { stdout: count } = await this.runGit(['rev-list', '--count', `HEAD..${branch}`, '--', canonicalPath], repoRoot);
                        if (parseInt(count.trim()) > 0) {
                            filtered.push(branch);
                        }
                    } catch (e) {
                        // If HEAD doesn't exist yet or other git error, we skip filtering for this branch
                    }
                }));
                return filtered;
            }

            return branches;
        } catch (e) {
            return [];
        }
    }

    async getRepoRoot(cwd: string): Promise<string> {
        try {
            const { stdout } = await this.runGit(['rev-parse', '--show-toplevel'], cwd);
            return stdout.trim();
        } catch (e) {
            return cwd;
        }
    }

    async getCanonicalPath(filePath: string, hash?: string): Promise<string> {
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
        if (!workspaceFolder) return filePath;

        try {
            if (hash) {
                // To find the path at a specific commit, we trace history from HEAD following renames
                const { stdout } = await this.runGit(['log', '--follow', '--name-only', '--format=%H', '--', filePath], workspaceFolder.uri.fsPath);
                
                const lines = stdout.trim().split('\n');
                // The log looks like:
                // <hash1>
                // <empty>
                // <path1>
                // <hash2>
                // ...
                for (let i = 0; i < lines.length; i++) {
                    const line = lines[i].trim();
                    if (line === hash) {
                        // The path is usually 2 lines below if we have an empty line between hash and path
                        // or 1 line below if it's compact. We find the first non-empty line after this hash.
                        for (let j = i + 1; j < lines.length; j++) {
                            const pathLine = lines[j].trim();
                            if (pathLine.length > 0 && !pathLine.match(/^[0-9a-f]{40}$/)) {
                                return pathLine;
                            }
                            if (pathLine.match(/^[0-9a-f]{40}$/)) break; // Found next commit without path?
                        }
                    }
                }
            }

            const { stdout } = await this.runGit(['ls-files', '--full-name', filePath], workspaceFolder.uri.fsPath);
            if (stdout.trim()) return stdout.trim();
        } catch (e) {
            // Fall through to the path as it stands on disk.
        }
        return path.relative(await this.getFileRepoRoot(filePath), filePath).replace(/\\/g, '/');
    }

    async getRepoPath(filePath: string, hash?: string): Promise<string> {
        return this.getCanonicalPath(filePath, hash);
    }

    /** `relativePath` is relative to the repository root. */
    async getFileContentFromBranch(branch: string, relativePath: string, cwd: string): Promise<string> {
        // Git expects forward slashes
        return this.getFileAtRevision(branch, relativePath.replace(/\\/g, '/'), cwd);
    }

    /**
     * Whether a complete-looking `-L` answer is in fact cut short.
     *
     * The oldest commit it reached shows the range as a pure insertion, which
     * happens both where a block is first written and where it merely moved. If
     * the file itself has a commit older than that, the block's history did not
     * begin there and the rest is simply out of `-L`'s reach. Callers can then
     * say so instead of presenting a fragment as the whole story.
     */
    private async detectTruncation(
        commits: GitCommit[],
        filePath: string,
        cwd: string,
        limit: number
    ): Promise<GitRangeTruncation | undefined> {
        // A list cut off by -n is a different kind of incomplete, and the caller
        // asked for that one.
        if (commits.length === 0 || commits.length >= limit) return undefined;

        const oldest = commits[commits.length - 1];
        if (!blockAppearsIn(oldest.diff)) return undefined;

        try {
            // The file may well have had another name back there — that is one
            // of the ways a block ends up looking newly written — so the path
            // has to be the one that commit knew.
            const pathThen = await this.getCanonicalPath(filePath, oldest.hash);
            const { stdout } = await this.runGit(
                ['log', '-n1', '--format=%H', '--follow', `${oldest.hash}~1`, '--', pathThen],
                cwd
            );
            const previousFileCommit = stdout.trim().split('\n')[0];
            if (previousFileCommit) {
                // The file is older than the point where tracking stopped, so
                // the block's history cannot begin there.
                return { hash: oldest.hash, reason: 'block-moved', previousFileCommit };
            }

            // The file starts there. Either the code is genuinely new, or it
            // came from another file — a move line tracking cannot follow. The
            // caller decides, because telling the two apart needs a name.
            return { hash: oldest.hash, reason: 'new-file', previousFileCommit: '' };
        } catch (e) {
            // `<hash>~1` does not exist: the oldest commit is the repository's
            // first, so there is nothing beyond it to miss.
            return undefined;
        }
    }

    private parseGitLogL(output: string, maxCommits: number, dateFormat?: string): GitCommit[] {
        const commits: GitCommit[] = [];
        const lines = output.split('\n');
        
        let currentCommit: GitCommit | null = null;
        let captureDiff = false;
        
        for (const line of lines) {
            if (line.startsWith('commit ')) {
                if (currentCommit) {
                    commits.push(withCommitRange(currentCommit));
                    if (commits.length >= maxCommits) {
                        return commits;
                    }
                }
                currentCommit = {
                    hash: line.substring(7).trim(),
                    author: '',
                    date: '',
                    message: '',
                    diff: ''
                };
                captureDiff = false;
            } else if (currentCommit) {
                if (line.startsWith('Author: ')) {
                    currentCommit.author = line.substring(8).trim();
                } else if (line.startsWith('Date: ')) {
                    Object.assign(currentCommit, readDate(line.substring(6).trim(), dateFormat));
                } else if (line.startsWith('diff --git')) {
                    captureDiff = true;
                    currentCommit.diff += line + '\n';
                } else if (captureDiff) {
                    currentCommit.diff += line + '\n';
                } else if (line.startsWith('    ') && line.trim().length > 0) {
                     // Only the message is indented; headers such as "Merge:" are not.
                     currentCommit.message += line.trim() + ' ';
                }
            }
        }
        if (currentCommit && commits.length < maxCommits) {
            commits.push(withCommitRange(currentCommit));
        }
        
        return commits;
    }
}
