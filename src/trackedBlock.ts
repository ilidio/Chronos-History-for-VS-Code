import * as vscode from 'vscode';
import { LineRange } from './utils/rangeMapper';

interface TextChange {
    range: { start: { line: number, character: number }, end: { line: number, character: number } };
    text: string;
}

/**
 * Where a line range sits after an edit, or nothing when the edit crossed one
 * of its edges and there is no telling any more which lines belong to it.
 *
 * Every change of one event is written against the text before the event, so
 * all of them are compared with the original range and the shifts added up.
 * `opensBelow` says a line break typed at the range's last line left nothing of
 * that line behind it: new lines under the block, not part of it.
 */
export function shiftRange(range: LineRange, changes: readonly TextChange[], opensBelow = false): LineRange | undefined {
    const { startLine: first, endLine: last } = range;
    let start = first;
    let end = last;

    for (const { range: { start: from, end: to }, text } of changes) {
        const added = text.split(/\r\n|\r|\n/).length - 1;
        const delta = added - (to.line - from.line);
        const wholeLines = from.character === 0 && to.character === 0 && (text === '' || /[\r\n]$/.test(text));

        if (to.line < first || (to.line === first && wholeLines)) {
            start += delta;
            end += delta;
        } else if (from.line > last || (opensBelow && from.line === last && to.line === last)) {
            continue;
        } else if (from.line >= first && (to.line <= last || (to.line === last + 1 && wholeLines))) {
            end += delta;
        } else {
            return undefined;
        }
    }
    return end < start ? undefined : { startLine: start, endLine: end };
}

/**
 * The block a history list was opened for, followed while the list stays open.
 *
 * The list does not block the editor, so by the time "Restore Selection" is
 * pressed the lines may have moved, or an earlier restore may have changed how
 * many there are. Writing over the numbers from the original selection would
 * then overwrite somebody else's lines.
 */
export class TrackedBlock {
    private range: LineRange | undefined;
    /** What the document held when it was closed; it can change unseen until reopened. */
    private closedText: string | undefined;
    private readonly listeners: vscode.Disposable[];

    constructor(private readonly uri: vscode.Uri, range: LineRange) {
        this.range = range;
        this.listeners = [
            vscode.workspace.onDidChangeTextDocument(e => {
                if (!this.range || !this.isMine(e.document) || e.contentChanges.length === 0) return;
                this.range = shiftRange(this.range, e.contentChanges, opensBelow(e.document, e.contentChanges));
            }),
            vscode.workspace.onDidCloseTextDocument(document => {
                if (this.isMine(document)) this.closedText = document.getText();
            }),
            vscode.workspace.onDidOpenTextDocument(document => {
                if (this.isMine(document)) this.checkReopened(document);
            })
        ];
    }

    /** The block's lines in `document` now, or nothing when they were lost. */
    locate(document: vscode.TextDocument): LineRange | undefined {
        this.checkReopened(document);
        return this.range && this.range.endLine < document.lineCount ? this.range : undefined;
    }

    /**
     * Where a restore put the block. The change event alone cannot always tell:
     * filling a single empty line looks the same as pressing Enter under it.
     */
    placedAt(range: LineRange) {
        if (this.range) this.range = range;
    }

    dispose() {
        for (const listener of this.listeners) listener.dispose();
    }

    private isMine(document: vscode.TextDocument): boolean {
        return document.uri.toString() === this.uri.toString();
    }

    private checkReopened(document: vscode.TextDocument) {
        if (this.closedText === undefined) return;
        if (document.getText() !== this.closedText) this.range = undefined;
        this.closedText = undefined;
    }
}

/** Whether a single insertion broke the line at its very end. */
function opensBelow(document: vscode.TextDocument, changes: readonly TextChange[]): boolean {
    if (changes.length !== 1 || !/^\r?\n/.test(changes[0].text)) return false;
    const { range, text } = changes[0];
    if (range.start.line !== range.end.line || range.start.character !== range.end.character) return false;
    const inserted = text.split(/\r\n|\r|\n/);
    const tail = range.start.line + inserted.length - 1;
    return tail < document.lineCount && document.lineAt(tail).text === inserted[inserted.length - 1];
}

/**
 * Puts one version's lines back in place of the block, leaving the rest of the
 * file as it is. An ordinary unsaved edit, so undo takes it back.
 */
export async function restoreBlock(
    document: vscode.TextDocument,
    block: TrackedBlock,
    versionText: string,
    versionRange: { start: number, end: number }
): Promise<'restored' | 'lost' | 'rejected'> {
    const target = block.locate(document);
    if (!target) return 'lost';

    const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    const lines = versionText.split(/\r?\n/).slice(versionRange.start, versionRange.end + 1);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(document.uri, new vscode.Range(
        target.startLine, 0,
        target.endLine, document.lineAt(target.endLine).text.length
    ), lines.join(eol));
    if (!await vscode.workspace.applyEdit(edit)) return 'rejected';

    // Unless something else was typed in the meantime, which the events followed.
    const placed = { startLine: target.startLine, endLine: target.startLine + lines.length - 1 };
    if (placed.endLine < document.lineCount && lines.every((line, i) => document.lineAt(placed.startLine + i).text === line)) {
        block.placedAt(placed);
    }
    return 'restored';
}
