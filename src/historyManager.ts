import * as vscode from 'vscode';
import * as path from 'path';
import { HistoryStorage } from './storage';
import { ChronosConfig, Snapshot } from './types';
import { minimatch } from 'minimatch';
import { AIService } from './ai/aiService';
import { isSensitivePath } from './ai/promptSafety';
import { GitService } from './git/gitService';
import { GitIgnoreService } from './git/gitIgnoreService';
import { isChronosTempPath } from './tempFiles';
import { ExperimentState, baselineRecorder, discardExperiment, releaseExperiment } from './experiment';

const EXPERIMENT_KEY = 'chronos.experiment';

export class HistoryManager {
    private storage: HistoryStorage;
    private config: ChronosConfig;
    private statusBarItem: vscode.StatusBarItem;
    private activeExperiment: ExperimentState | null = null;
    private aiService: AIService;
    private gitService: GitService;
    private gitIgnoreService: GitIgnoreService; // Added private member
    private selectionTimeout: NodeJS.Timeout | null = null;

    constructor(private context: vscode.ExtensionContext, storage: HistoryStorage, gitService: GitService, gitIgnoreService: GitIgnoreService) { // Updated constructor
        this.storage = storage;
        this.gitService = gitService;
        this.aiService = new AIService();
        this.gitIgnoreService = gitIgnoreService; // Stored GitIgnoreService
        this.config = this.loadConfig();
        
        this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
        context.subscriptions.push(this.statusBarItem);

        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('chronos')) {
                const oldRespectGitIgnore = this.config.respectGitIgnore;
                const wasEnabled = this.config.enabled;
                this.config = this.loadConfig();
                // Turned on mid-session: what is already open gets its baseline.
                if (this.config.enabled && !wasEnabled) {
                    vscode.workspace.textDocuments.forEach(doc => this.onOpen(doc));
                }
                if (this.config.respectGitIgnore && !oldRespectGitIgnore) {
                    this.gitIgnoreService.refreshGitIgnorePatterns(true); // Force refresh if just enabled
                } else if (!this.config.respectGitIgnore && oldRespectGitIgnore) {
                    this.gitIgnoreService.clearPatterns(); // Clear patterns if just disabled
                }
            }
        });

        // Listeners are registered even while disabled, and each checks the
        // setting, so that turning it on needs no reload.
        this.activate(context);

        this.activeExperiment = context.workspaceState?.get<ExperimentState>(EXPERIMENT_KEY) ?? null;
        this.updateStatusBar();
        const recorder = baselineRecorder(storage, () => this.activeExperiment,
            uri => this.isTrackable(uri) && !this.isExcluded(vscode.workspace.asRelativePath(uri, false), uri.fsPath),
            () => this.persistExperiment());
        context.subscriptions.push(...recorder);
    }

    private async persistExperiment() {
        await this.context.workspaceState?.update(EXPERIMENT_KEY, this.activeExperiment ?? undefined);
    }

    private loadConfig(): ChronosConfig {
        const config = vscode.workspace.getConfiguration('chronos');
        return {
            enabled: config.get<boolean>('enabled', true),
            maxDays: config.get<number>('maxDays', 30),
            maxSizeMB: config.get<number>('maxSizeMB', 500),
            trackSelectionHistory: config.get<boolean>('trackSelectionHistory', true),
            exclude: config.get<string[]>('exclude', []),
            dailyBriefing: config.get<boolean>('ai.dailyBriefing', true),
            respectGitIgnore: config.get<boolean>('respectGitIgnore', false) // Added new setting
        };
    }

    private activate(context: vscode.ExtensionContext) {
        context.subscriptions.push(
            vscode.workspace.onDidSaveTextDocument(this.onSave, this),
            vscode.workspace.onDidOpenTextDocument(this.onOpen, this),
            vscode.workspace.onDidRenameFiles(this.onRename, this),
            vscode.workspace.onDidDeleteFiles(this.onDelete, this),
            vscode.window.onDidChangeTextEditorSelection(this.onSelectionChange, this)
        );

        setTimeout(async () => {
            if (!this.config.enabled) return;
            if (this.config.respectGitIgnore) {
                this.gitIgnoreService.refreshGitIgnorePatterns(true); // Initial load if enabled
            }
            // Maintenance first: a baseline taken for an open file must be judged
            // against the history that survives it, not the one about to expire.
            await this.storage.prune(this.config.maxDays, this.config.maxSizeMB).catch(err => console.error('Pruning failed:', err));
            vscode.workspace.textDocuments.forEach(doc => this.onOpen(doc));
        }, 1000);
    }

    private onSelectionChange(e: vscode.TextEditorSelectionChangeEvent) {
        if (!this.config.enabled || !this.config.trackSelectionHistory || e.selections.length === 0 || e.selections[0].isEmpty) return;
        
        if (this.selectionTimeout) clearTimeout(this.selectionTimeout);
        
        this.selectionTimeout = setTimeout(async () => {
            const doc = e.textEditor.document;
            if (!this.isTrackable(doc.uri)) return;
            const relativePath = vscode.workspace.asRelativePath(doc.uri, false);
            if (await this.skips(doc.uri, relativePath)) return;

            const selection = e.selections[0];
            const text = doc.getText(selection);
            if (text.length < 10) return; // Ignore very small selections

            await this.storage.saveSnapshot(doc, 'selection', `Selection: ${text.substring(0, 30)}...`);
        }, 5000); // 5 second debounce for selections
    }
    
    public async togglePin(snapshotId: string): Promise<boolean> {
        return await this.storage.togglePin(snapshotId);
    }

    public async showDailyBriefing() {
        if (!this.aiService.isEnabled('dailyBriefing')) return;

        const history = await this.storage.getProjectHistory();
        if (history.length === 0) return;

        const lastSnapshotTime = history[0].timestamp;
        const oneDay = 24 * 60 * 60 * 1000;
        const sessionSnapshots = history.filter(s => s.timestamp > (lastSnapshotTime - oneDay) && s.eventType === 'save');

        await this.generateBriefingForSnapshots(sessionSnapshots, `State at ${new Date(lastSnapshotTime).toLocaleDateString()}`);
    }

    public async showDailyBriefingForDate() {
        if (!this.aiService.isConfigured()) {
            vscode.window.showErrorMessage('Chronos: AI feature is not configured. Please add your Gemini API Key in Settings.', 'Open Settings').then(selection => {
                if (selection === 'Open Settings') {
                    vscode.commands.executeCommand('workbench.action.openSettings', 'chronos.ai.apiKey');
                }
            });
            return;
        }

        const history = await this.storage.getProjectHistory();
        if (history.length === 0) return;

        // Group snapshots by date
        const groups = new Map<string, Snapshot[]>();
        for (const s of history) {
            const dateStr = new Date(s.timestamp).toLocaleDateString();
            if (!groups.has(dateStr)) groups.set(dateStr, []);
            groups.get(dateStr)!.push(s);
        }

        const items = Array.from(groups.keys()).map(date => ({
            label: date,
            description: `${groups.get(date)!.length} snapshots`
        }));

        const selected = await vscode.window.showQuickPick(items, {
            placeHolder: 'Select a date to generate a briefing for'
        });

        if (selected) {
            const daySnapshots = groups.get(selected.label)!;
            await this.generateBriefingForSnapshots(daySnapshots, selected.label);
        }
    }

    /** Selection labels quote the file, so a credentials file's are not sent. */
    private sendableLabel(snapshot: Snapshot): string {
        return (!isSensitivePath(snapshot.filePath) && snapshot.label) || 'Modified';
    }

    private async generateBriefingForSnapshots(snapshots: Snapshot[], title: string) {
        if (snapshots.length < 1) return;

        const summaryData = snapshots.slice(0, 20).map(s => `- ${s.filePath}: ${this.sendableLabel(s)}`).join('\n');
        
        const briefing = await this.aiService.generateDailyBriefing(summaryData);
        if (briefing) {
            const channel = vscode.window.createOutputChannel(`Chronos Brief: ${title}`);
            channel.appendLine(`📅 Chronos Progress Briefing - ${title}`);
            channel.appendLine("==================================");
            channel.appendLine("");
            channel.appendLine(briefing);
            channel.show(true);
        }
    }

    public async generateChangelog() {
        if (!this.aiService.isConfigured()) {
            vscode.window.showErrorMessage('Chronos: AI feature is not configured. Please add your Gemini API Key in Settings.', 'Open Settings').then(selection => {
                if (selection === 'Open Settings') {
                    vscode.commands.executeCommand('workbench.action.openSettings', 'chronos.ai.apiKey');
                }
            });
            return;
        }

        const history = await this.storage.getProjectHistory();
        if (history.length === 0) return;

        const presets = [
            { label: 'Last 24 Hours', value: 24 * 60 * 60 * 1000 },
            { label: 'Last 7 Days', value: 7 * 24 * 60 * 60 * 1000 },
            { label: 'Last 30 Days', value: 30 * 24 * 60 * 60 * 1000 },
            { label: 'Custom Range...', value: -1 }
        ];

        const selected = await vscode.window.showQuickPick(presets, { placeHolder: 'Select time range for Changelog' });
        if (!selected) return;

        let startTime = Date.now() - selected.value;
        let endTime = Date.now();

        if (selected.value === -1) {
            const snapshots = history.map(s => ({
                label: new Date(s.timestamp).toLocaleString(),
                description: s.label || s.filePath,
                timestamp: s.timestamp
            }));

            const start = await vscode.window.showQuickPick(snapshots, { title: 'Select START point' });
            if (!start) return;
            const end = await vscode.window.showQuickPick(snapshots, { title: 'Select END point' });
            if (!end) return;

            startTime = Math.min(start.timestamp, end.timestamp);
            endTime = Math.max(start.timestamp, end.timestamp);
        }

        const filtered = history.filter(s => s.timestamp >= startTime && s.timestamp <= endTime && s.eventType === 'save');
        if (filtered.length === 0) {
            vscode.window.showInformationMessage('No changes found in the selected range.');
            return;
        }

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: "Generating Changelog Draft...",
            cancellable: false
        }, async () => {
            const activityData = filtered.slice(0, 50).map(s => `- ${s.filePath}: ${this.sendableLabel(s)}`).join('\n');
            const changelog = await this.aiService.generateChangelog(activityData);
            
            if (changelog) {
                const doc = await vscode.workspace.openTextDocument({ content: changelog, language: 'markdown' });
                await vscode.window.showTextDocument(doc);
            }
        });
    }
    
    public async startExperiment(name: string) {
        if (!vscode.workspace.getConfiguration('chronos').get('experiments', true)) {
            vscode.window.showWarningMessage('Experiments feature is disabled in settings.');
            return;
        }
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            vscode.window.showErrorMessage('Open a file to start an experiment.');
            return;
        }
        
        const snapshot = await this.storage.saveSnapshot(editor.document, 'label', `Experiment Start: ${name}`);
        if (snapshot) {
            const uri = editor.document.uri;
            const start = await this.storage.preserveContent(
                uri, new TextEncoder().encode(editor.document.getText()), 'Experiment baseline', true);
            this.activeExperiment = { 
                name, 
                snapshotId: snapshot.id, 
                filePath: vscode.workspace.asRelativePath(uri),
                baselines: { [uri.fsPath]: { snapshotId: start.id, pinnedHere: start.pinnedHere } }
            };
            // Unsaved work already there is what a discard returns to, not the disk.
            for (const doc of vscode.workspace.textDocuments || []) {
                if (!doc.isDirty || doc.uri.fsPath === uri.fsPath || !this.isTrackable(doc.uri)) continue;
                if (await this.skips(doc.uri, vscode.workspace.asRelativePath(doc.uri, false))) continue;
                const held = await this.storage.preserveContent(
                    doc.uri, new TextEncoder().encode(doc.getText()), 'Experiment baseline', true);
                this.activeExperiment.baselines[doc.uri.fsPath] = { snapshotId: held.id, pinnedHere: held.pinnedHere };
            }
            await this.persistExperiment();
            this.updateStatusBar();
            vscode.window.showInformationMessage(`Experiment "${name}" started.`);
        }
    }
    
    public async stopExperiment(keep: boolean) {
        if (!this.activeExperiment) return;
        
        if (this.aiService.isEnabled('experimentPostMortem')) {
            try {
                let fileUri: vscode.Uri | undefined;
                if (this.activeExperiment.filePath) {
                    if (path.isAbsolute(this.activeExperiment.filePath)) {
                        fileUri = vscode.Uri.file(this.activeExperiment.filePath);
                    } else if (vscode.workspace.workspaceFolders) {
                        fileUri = vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, this.activeExperiment.filePath);
                    }
                }
                
                if (fileUri) {
                    const history = await this.storage.getHistoryForFile(fileUri);
                    const startSnapshot = history.find(s => s.id === this.activeExperiment!.snapshotId);
                    
                    if (startSnapshot) {
                        const startPath = (await this.storage.getSnapshotUri(startSnapshot, fileUri)).fsPath;
                        const diff = await this.gitService.getDiff(startPath, fileUri.fsPath);
                        
                        const summary = await this.aiService.experimentPostMortem(diff, keep);
                        if (summary) {
                            if (keep) {
                                const doc = await vscode.workspace.openTextDocument({ content: summary, language: 'markdown' });
                                await vscode.window.showTextDocument(doc);
                            } else {
                                vscode.window.showInformationMessage(`AI Note: ${summary}`, { modal: true });
                            }
                        }
                    }
                }
            } catch (e) {
                console.error("Experiment Post-Mortem failed", e);
            }
        }

        if (!keep) {
            const failed = await discardExperiment(this.storage, this.activeExperiment);
            await this.persistExperiment();
            if (failed.length > 0) {
                // Stays active, holding what is left to revert.
                vscode.window.showErrorMessage(`Chronos: could not revert ${failed.join(', ')}. The experiment is still active.`);
                return;
            }
        }
        
        await releaseExperiment(this.storage, this.activeExperiment);
        this.activeExperiment = null;
        await this.persistExperiment();
        this.updateStatusBar();
    }
    
    private updateStatusBar() {
        if (this.activeExperiment) {
            this.statusBarItem.text = `$(beaker) Exp: ${this.activeExperiment.name}`;
            this.statusBarItem.command = 'chronos.manageExperiment';
            this.statusBarItem.show();
        } else {
            this.statusBarItem.hide();
        }
    }

    /**
     * Whether a URI is a user file Chronos may record at all.
     *
     * Two guards that look alike and are not interchangeable:
     *
     * - The scheme test drops every document VS Code synthesises for its own
     *   UI — `git:`, `output:`, `untitled:`, a diff's right-hand side — which
     *   has no file on disk to have a history of.
     * - The temp-folder test drops Chronos's own diff temporaries, and those
     *   *are* `file:` documents: `createTempFile()` writes them to disk and
     *   `vscode.diff` opens them as ordinary files, so the scheme test sees
     *   nothing wrong with them. They are then deleted, so every one of them
     *   became an entry in "Deleted Files" offering the user back a file
     *   Chronos had invented.
     *
     * `isExcluded()` cannot cover either case: it matches the path *relative to
     * the workspace*, and these files are outside it.
     */
    private isTrackable(uri: vscode.Uri): boolean {
        if (uri.scheme !== 'file') return false;
        if (isChronosTempPath(uri.fsPath)) return false;
        return true;
    }

    /** `exclude` globs are workspace-relative; .gitignore needs the full path. */
    private isExcluded(relativePath: string, fullPath: string = relativePath): boolean {
        if (this.config.exclude.some(pattern => minimatch(relativePath, pattern))) {
            return true;
        }
        return !!this.config.respectGitIgnore && this.gitIgnoreService.isPathIgnored(fullPath);
    }

    /** `isExcluded`, once the .gitignore rules it consults are loaded. */
    private async skips(uri: vscode.Uri, relativePath: string): Promise<boolean> {
        if (this.config.respectGitIgnore) await this.gitIgnoreService.refreshGitIgnorePatterns();
        return this.isExcluded(relativePath, uri.fsPath);
    }

    private async onOpen(doc: vscode.TextDocument) {
        if (!this.config.enabled || !this.isTrackable(doc.uri)) return;
        const relativePath = vscode.workspace.asRelativePath(doc.uri, false);
        if (await this.skips(doc.uri, relativePath)) return;

        try {
            const history = await this.storage.getHistoryForFile(doc.uri);
            if (history.filter(s => s.eventType !== 'label').length === 0) {
                await this.storage.saveSnapshot(doc, 'manual', 'Initial Baseline');
            }
        } catch (e) {
            console.error('[HistoryManager] onOpen failed:', e);
        }
    }

    private async onSave(doc: vscode.TextDocument) {
        if (doc.uri.fsPath.endsWith('.gitignore') && this.config.respectGitIgnore) {
            await this.gitIgnoreService.refreshGitIgnorePatterns(true);
        }
        if (!this.config.enabled || !this.isTrackable(doc.uri)) return;
        const relativePath = vscode.workspace.asRelativePath(doc.uri, false);
        if (await this.skips(doc.uri, relativePath)) return;

        try {
            let changes = '';
            let magnitude = { added: 0, deleted: 0 };
            
            const history = await this.storage.getHistoryForFile(doc.uri);
            // Labels store no content, so they cannot be diffed against. The newest
            // entry is often a label (they are matched for every file), and asking
            // for its content threw, which silently aborted every save.
            const prev = history.find(s => !!s.storagePath && !s.contentMissing);
            if (prev) {
                // The diff only describes the change. Whether there is one is for
                // saveSnapshot to say: with nothing to compare against, or a
                // failed diff, an empty result used to drop the save.
                try {
                    const prevPath = (await this.storage.getSnapshotUri(prev, doc.uri)).fsPath;
                    const diff = await this.gitService.getDiff(prevPath, doc.fileName);
                    if (diff && diff.trim().length > 0) {
                        magnitude = this.parseMagnitude(diff);
                        changes = diff;
                    }
                } catch (e) {
                    console.error('[HistoryManager] Could not diff against the previous snapshot:', e);
                }
            }

            const result = await this.storage.saveSnapshot(
                doc,
                'save',
                undefined,
                undefined,
                magnitude.added,
                magnitude.deleted
            );

            if (result) {
                vscode.window.setStatusBarMessage(`Snapshot: ${relativePath}`, 3000);
                if (changes && this.aiService.isEnabled('smartSummaries')) {
                    // Not awaited: the content is recorded, and the label
                    // follows whenever the network answers.
                    void this.labelWithSummary(result.id, changes);
                }
            }
        } catch (e) {
            console.error('[HistoryManager] Save failed:', e);
        }
    }

    private async labelWithSummary(snapshotId: string, diff: string): Promise<void> {
        try {
            const label = await this.aiService.summarizeDiff(diff);
            if (!label) return;
            await this.storage.setLabel(snapshotId, label);
            vscode.window.setStatusBarMessage(`Snapshot: ${label}`, 3000);
        } catch (e) {
            console.error('[HistoryManager] Could not label the snapshot:', e);
        }
    }

    private parseMagnitude(diff: string): { added: number, deleted: number } {
        let added = 0;
        let deleted = 0;
        const lines = diff.split('\n');
        for (const line of lines) {
            if (line.startsWith('+') && !line.startsWith('+++')) added++;
            else if (line.startsWith('-') && !line.startsWith('---')) deleted++;
        }
        return { added, deleted };
    }

    public async generateCommitDraft(): Promise<string> {
        if (!vscode.workspace.workspaceFolders) return "";
        const folder = vscode.workspace.workspaceFolders[0];
        const root = folder.uri.fsPath;
        const lastCommitTime = await this.gitService.getLastCommitTimestamp(root);

        const history = await this.storage.getFolderHistory(folder.uri);
        const files = new Set(history
            .filter(s => s.timestamp > lastCommitTime && s.eventType === 'save' && !path.isAbsolute(s.filePath))
            .map(s => s.filePath));

        let aggregateDiff = "";
        for (const file of files) {
            try {
                const diff = await this.diffSinceCommit(root, file);
                if (diff.trim()) aggregateDiff += `\nFile: ${file}\n${diff}\n`;
            } catch (e) {
                console.error(`[HistoryManager] Could not diff ${file}:`, e);
            }
        }

        if (!aggregateDiff) return "No changes since last commit.";
        return await this.aiService.generateCommitMessage(aggregateDiff);
    }

    /**
     * A file's changes relative to the last commit. The oldest snapshot since
     * then already contains the first edit, so it cannot be the baseline.
     */
    private async diffSinceCommit(root: string, file: string): Promise<string> {
        const listed = async (args: string[]) => (await this.gitService.runGit(['ls-files', ...args, '--', file], root)).stdout.trim() !== '';
        const fullPath = path.join(root, file);
        const nullPath = process.platform === 'win32' ? 'NUL' : '/dev/null';

        if (await listed([])) {
            try {
                return (await this.gitService.runGit(['-c', 'color.ui=false', 'diff', 'HEAD', '--', file], root)).stdout;
            } catch (e) {
                // No commit yet: everything is new.
                return this.gitService.getDiff(nullPath, fullPath);
            }
        }
        // Untracked and not ignored. Ignored files are left out.
        if (await listed(['--others', '--exclude-standard'])) {
            return this.gitService.getDiff(nullPath, fullPath);
        }
        return '';
    }

    /** `within` narrows the search to a list already on screen. */
    public async semanticSearch(query: string, within?: Snapshot[]): Promise<Snapshot[]> {
        const snapshots = within ?? await this.storage.getProjectHistory();
        const data = snapshots.slice(0, 100).map(s => ({
            id: s.id, 
            label: isSensitivePath(s.filePath) ? s.eventType : (s.label || s.eventType), 
            path: s.filePath, 
            date: new Date(s.timestamp).toLocaleString() 
        }));
        
        const result = await this.aiService.semanticSearch(query, JSON.stringify(data));
        try {
            // More robust extraction of JSON array
            const match = result.match(/\[[\s\S]*\]/); 
            if (match) {
                const ids = JSON.parse(match[0]);
                return snapshots.filter(s => ids.includes(s.id));
            }
        } catch (e) {
            console.error('[HistoryManager] Semantic search parse failed:', e);
        }
        return [];
    }

    public clusterSnapshots(snapshots: Snapshot[]): (Snapshot | { type: 'cluster', items: Snapshot[], timestamp: number })[] {
        if (snapshots.length < 2) return snapshots;
        
        const result: (Snapshot | { type: 'cluster', items: Snapshot[], timestamp: number })[] = [];
        let currentCluster: Snapshot[] = [snapshots[0]];
        const WINDOW = 5 * 60 * 1000; 

        for (let i = 1; i < snapshots.length; i++) {
            const prev = snapshots[i-1];
            const curr = snapshots[i];
            
            if (Math.abs(prev.timestamp - curr.timestamp) < WINDOW) {
                currentCluster.push(curr);
            } else {
                if (currentCluster.length > 2) {
                    result.push({ type: 'cluster', items: currentCluster, timestamp: currentCluster[0].timestamp });
                } else {
                    result.push(...currentCluster);
                }
                currentCluster = [curr];
            }
        }
        
        if (currentCluster.length > 2) {
            result.push({ type: 'cluster', items: currentCluster, timestamp: currentCluster[0].timestamp });
        } else {
            result.push(...currentCluster);
        }
        
        return result;
    }

    private async onRename(e: vscode.FileRenameEvent) {
        if (!this.config.enabled) return;
        for (const file of e.files) {
            try {
                if (!this.isTrackable(file.newUri)) continue;
                const doc = await vscode.workspace.openTextDocument(file.newUri);
                const relativePath = vscode.workspace.asRelativePath(file.newUri, false);
                if (await this.skips(file.newUri, relativePath)) continue;
                await this.storage.saveSnapshot(doc, 'rename');
            } catch (err) {
                console.error('[HistoryManager] onRename failed:', err);
            }
        }
    }

    private async onDelete(e: vscode.FileDeleteEvent) {
        if (!this.config.enabled) return;
        for (const uri of e.files) {
            try {
                if (!this.isTrackable(uri)) continue;
                const relativePath = vscode.workspace.asRelativePath(uri, false);
                if (await this.skips(uri, relativePath)) continue;
                const history = await this.storage.getHistoryForFile(uri);
                if (history.length > 0) {
                    await this.storage.createLabel(`Deleted: ${relativePath}`, undefined, undefined, uri);
                }
            } catch (err) {
                console.error('[HistoryManager] onDelete failed:', err);
            }
        }
    }

    public async putLabel(name: string, description?: string, document?: vscode.TextDocument, filePath?: string) {
        if (!document && filePath) {
            const fileUri = vscode.Uri.file(filePath);
            await this.storage.createLabel(name, description, undefined, fileUri);
        } else {
            await this.storage.createLabel(name, description, document);
        }
    }

    /** The newest entry of a file whose content can actually be opened. */
    public async getLatestContent(fileUri: vscode.Uri): Promise<{ snapshot: Snapshot, uri: vscode.Uri } | undefined> {
        const history = await this.storage.getHistoryForFile(fileUri);
        // Not simply the newest entry: deleting a file records a label on top.
        const snapshot = history.find(s => !!s.storagePath && !s.contentMissing);
        if (!snapshot) return undefined;
        return { snapshot, uri: await this.storage.getSnapshotUri(snapshot, fileUri) };
    }

    /** Writes a deleted file back. False when no content was ever kept for it. */
    public async restoreDeletedFile(fileUri: vscode.Uri): Promise<boolean> {
        const latest = await this.getLatestContent(fileUri);
        if (!latest) return false;
        const content = await vscode.workspace.fs.readFile(latest.uri);

        // The list may be stale and the file back already; keep what it holds.
        let current: Uint8Array | undefined;
        try {
            current = await vscode.workspace.fs.readFile(fileUri);
        } catch {
            current = undefined;
        }
        if (current) await this.storage.preserveContent(fileUri, current, 'Before restore');

        await vscode.workspace.fs.writeFile(fileUri, content);
        return true;
    }

    /**
     * Where a deleted file's relative path points: the folder whose history
     * holds it and where it is missing, which need not be the first one.
     */
    public async resolveDeleted(relativePath: string): Promise<vscode.Uri | undefined> {
        const folders = vscode.workspace.workspaceFolders || [];
        for (const folder of folders) {
            const history = await this.storage.getFolderHistory(folder.uri);
            if (!history.some(s => s.filePath === relativePath && !!s.storagePath)) continue;
            const uri = vscode.Uri.joinPath(folder.uri, relativePath);
            try {
                await vscode.workspace.fs.stat(uri);
            } catch {
                return uri;
            }
        }
        return undefined;
    }

    public async getDeletedFiles(force: boolean = false): Promise<string[]> {
        const snapshots = await this.storage.getProjectHistory(force);
        const allPaths = new Set<string>();
        snapshots.forEach(s => {
            if (s.filePath && s.filePath.trim() !== '') {
                allPaths.add(s.filePath);
            }
        });

        const deletedFiles: string[] = [];
        if (!vscode.workspace.workspaceFolders) return [];
        
        for (const relativePath of allPaths) {
            let exists = false;
            for (const folder of vscode.workspace.workspaceFolders) {
                const uri = vscode.Uri.joinPath(folder.uri, relativePath);
                try {
                    await vscode.workspace.fs.stat(uri);
                    exists = true;
                    break;
                } catch {}
            }
            if (!exists) {
                deletedFiles.push(relativePath);
            }
        }
        return deletedFiles;
    }
}