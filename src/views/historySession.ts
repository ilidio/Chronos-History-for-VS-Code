import { Snapshot, GitCommit } from '../types';
import { TrackedBlock } from '../trackedBlock';
import { withAnchoringLabels } from '../utils/rangeLabel';

export type HistoryMode = 'local' | 'git';

export interface ViewSelection {
    startLine: number;
    endLine: number;
    bufferStartLine?: number;
    bufferEndLine?: number;
}

/** What a history view is currently showing. */
export interface HistorySession {
    mode: HistoryMode;
    /** Flat list, newest first. */
    items: any[];
    /** Absolute path of the file, or '' for a project-wide list. */
    filePath: string;
    selection?: ViewSelection;
    /** The selected lines as they are now; set when the list is about a block. */
    block?: TrackedBlock;
}

export function localSession(entries: any[], filePath: string, selection?: any, block?: TrackedBlock): HistorySession {
    const items: Snapshot[] = [];
    for (const entry of withAnchoringLabels(entries)) {
        if (entry?.type === 'cluster') items.push(...entry.items);
        else items.push(entry);
    }
    return { mode: 'local', items, filePath, selection: toViewSelection(selection), block };
}

export function gitSession(commits: GitCommit[], filePath: string, selection?: any): HistorySession {
    return { mode: 'git', items: commits, filePath, selection: toViewSelection(selection) };
}

/** Accepts both `{startLine, endLine}` and a `vscode.Range`. */
function toViewSelection(selection: any): ViewSelection | undefined {
    if (!selection) return undefined;
    if (typeof selection.startLine === 'number') return selection;
    if (typeof selection.start?.line === 'number') return { startLine: selection.start.line, endLine: selection.end.line };
    return undefined;
}

export function itemId(item: any): string {
    return item?.id ?? item?.hash;
}

export interface DiffPreview {
    diff: string;
    title: string;
    tag: string;
    path: string;
    target?: { start: number, end: number };
    /** Opens the same comparison in a native diff editor, when there is one. */
    openNative?: () => unknown;
}

/**
 * Everything a view can ask of the extension. The views only route messages;
 * what each action means is decided outside them.
 */
export interface HistoryActions {
    fileFor(session: HistorySession, item: any): string;
    openNative(session: HistorySession, item: any): unknown;
    preview(session: HistorySession, item: any): Promise<DiffPreview>;
    compare(session: HistorySession, first: any, second: any): Promise<DiffPreview | undefined>;
    compareWithCurrent(session: HistorySession, item: any): unknown;
    compareWithActive(item: Snapshot): unknown;
    compareWithBranch(session: HistorySession, item: any): Promise<DiffPreview | undefined>;
    compareWithVersion(session: HistorySession, item: any): unknown;
    restore(session: HistorySession, item: Snapshot): unknown;
    share(item: Snapshot): unknown;
    togglePin(item: Snapshot): Promise<boolean>;
    /** Asks for a name; returns the list to show afterwards, if one was added. */
    putLabel(session: HistorySession, item: Snapshot | undefined): Promise<any[] | undefined>;
    explain(session: HistorySession, item: any): Promise<string>;
    /** Why Explain cannot run; undefined when it can. */
    explainUnavailable(): string | undefined;
    search(session: HistorySession, query: string, content: boolean): Promise<Snapshot[]>;
    semanticSearch(session: HistorySession, query: string): Promise<Snapshot[]>;
    /** Why semantic search cannot run; undefined when it can. */
    semanticUnavailable(): string | undefined;
    savePatch(diff: string): unknown;
}
