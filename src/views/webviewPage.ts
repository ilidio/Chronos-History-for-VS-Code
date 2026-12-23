import * as vscode from 'vscode';
import * as crypto from 'crypto';

/**
 * The page shell shared by the webviews: a strict CSP, one stylesheet and one
 * script, both real files under `resources/webview/`.
 *
 * Nothing from a workspace is ever written into executable code. Data travels
 * as messages, or as JSON in a non-executing script element (`data`).
 */
export function webviewPage(
    webview: vscode.Webview,
    extensionUri: vscode.Uri,
    options: { title: string, body: string, scripts: string[], styles: string[], data?: unknown, bodyClass?: string }
): string {
    const nonce = crypto.randomBytes(16).toString('hex');
    const source = (webview as any).cspSource ?? '';
    const uri = (file: string) => {
        const target = vscode.Uri.joinPath(extensionUri, 'resources', ...file.split('/'));
        return webview.asWebviewUri ? webview.asWebviewUri(target).toString() : target.toString();
    };
    const data = options.data === undefined ? '' :
        `<script type="application/json" id="data">${JSON.stringify(options.data).replace(/</g, '\\u003c')}</script>`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${source} data:; style-src ${source} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${options.title}</title>
${options.styles.map(s => `<link rel="stylesheet" href="${uri(s)}">`).join('\n')}
</head>
<body class="${options.bodyClass ?? ''}">
${options.body}
${data}
${options.scripts.map(s => `<script nonce="${nonce}" src="${uri(s)}"></script>`).join('\n')}
</body>
</html>`;
}
