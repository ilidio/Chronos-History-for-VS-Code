import * as vscode from 'vscode';
import * as path from 'path';
import { minimatch } from 'minimatch';

interface IgnoreRule {
    /** Folder of the .gitignore, relative to the workspace folder; '' at the root. */
    base: string;
    pattern: string;
    negated: boolean;
    directoryOnly: boolean;
    /** A slash at the start or in the middle ties the pattern to `base`. */
    anchored: boolean;
}

export class GitIgnoreService {
    /** Rules per workspace folder path, shallowest .gitignore first. */
    private rules = new Map<string, IgnoreRule[]>();
    private lastGitIgnoreReadTime: number = 0;
    private readonly GITIGNORE_REFRESH_INTERVAL = 5 * 60 * 1000; // 5 minutes
    private loading: Promise<void> | undefined;

    constructor(private outputChannel?: vscode.OutputChannel) {}

    private log(msg: string) {
        if (this.outputChannel) {
            this.outputChannel.appendLine(`[GitIgnoreService] ${msg}`);
        }
    }

    /**
     * Reads the .gitignore files of the workspace. Only re-reads if the last
     * read was beyond the refresh interval or forced. Resolves once the rules
     * can be asked about.
     */
    public refreshGitIgnorePatterns(force: boolean = false): Promise<void> {
        if (!force) {
            if (this.loading) return this.loading;
            if (Date.now() - this.lastGitIgnoreReadTime < this.GITIGNORE_REFRESH_INTERVAL) return Promise.resolve();
        }

        const load = this.load().finally(() => {
            if (this.loading === load) this.loading = undefined;
        });
        this.loading = load;
        return load;
    }

    private async load(): Promise<void> {
        // Built aside and swapped in, so a question asked meanwhile is answered
        // from the previous rules and not from none.
        const next = new Map<string, IgnoreRule[]>();
        for (const folder of vscode.workspace.workspaceFolders || []) {
            const rules: IgnoreRule[] = [];
            for (const uri of await this.findGitIgnores(folder)) {
                const base = toPosix(path.relative(folder.uri.fsPath, path.dirname(uri.fsPath)));
                try {
                    const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
                    rules.push(...parseGitIgnore(text, base === '.' ? '' : base));
                } catch (e) {
                    // .gitignore might not exist, which is fine
                }
            }
            next.set(folder.uri.fsPath, rules);
        }
        this.rules = next;
        this.lastGitIgnoreReadTime = Date.now();
    }

    private async findGitIgnores(folder: vscode.WorkspaceFolder): Promise<vscode.Uri[]> {
        const root = vscode.Uri.joinPath(folder.uri, '.gitignore');
        let nested: vscode.Uri[] = [];
        if (typeof vscode.workspace.findFiles === 'function') {
            nested = await vscode.workspace.findFiles(
                new vscode.RelativePattern(folder, '**/.gitignore'), '**/{node_modules,.git}/**');
        }
        const depth = (u: vscode.Uri) => u.fsPath.split(/[\\/]/).length;
        return [root, ...nested.filter(u => u.fsPath !== root.fsPath).sort((a, b) => depth(a) - depth(b))];
    }

    /**
     * Checks if a given file path should be ignored based on the loaded rules.
     * @param filePath The absolute path of the file to check.
     * @returns True if the path should be ignored, false otherwise.
     */
    public isPathIgnored(filePath: string): boolean {
        for (const [folder, rules] of this.rules) {
            const relative = toPosix(path.relative(folder, filePath));
            if (!relative || relative.startsWith('../') || path.isAbsolute(relative)) continue;
            if (isIgnored(relative, rules)) {
                this.log(`Path ${filePath} ignored by .gitignore in ${folder}`);
                return true;
            }
        }
        return false;
    }

    /**
     * Clears all loaded gitignore patterns.
     */
    public clearPatterns(): void {
        this.rules.clear();
        this.lastGitIgnoreReadTime = 0;
        this.log('Gitignore patterns cleared.');
    }
}

function toPosix(p: string): string {
    return p.split(path.sep).join('/');
}

function parseGitIgnore(text: string, base: string): IgnoreRule[] {
    const rules: IgnoreRule[] = [];
    for (let line of text.split(/\r?\n/)) {
        line = line.trim();
        if (!line || line.startsWith('#')) continue;
        const negated = line.startsWith('!');
        if (negated) line = line.slice(1);
        const directoryOnly = line.endsWith('/');
        line = line.replace(/\/+$/, '');
        const anchored = line.includes('/');
        line = line.replace(/^\//, '');
        if (line) rules.push({ base, pattern: line, negated, directoryOnly, anchored });
    }
    return rules;
}

/** The last rule that names this very path, if any does. */
function lastMatch(relative: string, isDirectory: boolean, rules: IgnoreRule[]): IgnoreRule | undefined {
    for (let i = rules.length - 1; i >= 0; i--) {
        const rule = rules[i];
        if (rule.directoryOnly && !isDirectory) continue;
        if (rule.base && !relative.startsWith(rule.base + '/')) continue;
        const local = rule.base ? relative.slice(rule.base.length + 1) : relative;
        const subject = rule.anchored ? local : local.slice(local.lastIndexOf('/') + 1);
        if (minimatch(subject, rule.pattern, { dot: true, nobrace: true, nocomment: true, nonegate: true })) {
            return rule;
        }
    }
    return undefined;
}

function isIgnored(relative: string, rules: IgnoreRule[]): boolean {
    const parts = relative.split('/');
    let insideIgnored = false;
    for (let i = 1; i < parts.length; i++) {
        const rule = lastMatch(parts.slice(0, i).join('/'), true, rules);
        if (rule && !rule.negated) {
            insideIgnored = true;
            break;
        }
    }

    const own = lastMatch(relative, false, rules);
    if (!insideIgnored) return !!own && !own.negated;
    // Under an ignored folder, only a negation that spells out the path brings
    // a file back; `!*.js` must not record all of node_modules.
    return !(own && own.negated && own.anchored);
}
