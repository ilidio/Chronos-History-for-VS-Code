import * as vscode from 'vscode';

export interface ViewSettings {
    jetBrains: boolean;
    preview: boolean;
    layout: 'side-by-side' | 'unified';
    position: 'top' | 'bottom' | 'right';
    sync: boolean;
    /** What a click on a row does. */
    clickAction: 'preview' | 'openDiff';
    explain: boolean;
}

function oneOf<T extends string>(value: unknown, allowed: T[]): T {
    return allowed.includes(value as T) ? value as T : allowed[0];
}

export function readViewSettings(): ViewSettings {
    const config = vscode.workspace.getConfiguration('chronos');
    const preview = config.get<boolean>('diff.enableHtmlPreview', true) !== false;
    // `showDiffSideBySide: false` asks for diffs inside the view, which only the
    // preview can do.
    const native = config.get<boolean>('showDiffSideBySide', true) !== false
        && oneOf(config.get<string>('diff.defaultAction', 'openDiff'), ['openDiff', 'preview']) === 'openDiff';
    return {
        jetBrains: config.get<boolean>('ui.useJetBrainsStyle', true) !== false,
        preview,
        layout: oneOf(config.get<string>('diff.htmlPreviewLayout', 'side-by-side'), ['side-by-side', 'unified']),
        position: oneOf(config.get<string>('diff.htmlPreviewPosition', 'top'), ['top', 'bottom', 'right']),
        sync: config.get<boolean>('diff.syncScroll', true) !== false,
        clickAction: preview && !native ? 'preview' : 'openDiff',
        explain: config.get<boolean>('ai.explainChanges', false) === true
    };
}
