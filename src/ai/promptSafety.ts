/**
 * What may be sent to the model, and how much of it. Pure, so it can be tested
 * without the API.
 */

const SENSITIVE_NAME = [
    /^\.env($|\.)/i, /\.env$/i,
    /\.(pem|key|p12|pfx|jks|keystore|ppk)$/i,
    /^id_(rsa|dsa|ecdsa|ed25519)/i,
    /^\.(npmrc|netrc|pypirc|htpasswd)$/i,
    /^(credentials|secrets?)(\.[\w-]+)?$/i,
    /secrets?[\w.-]*\.(json|ya?ml|toml|ini|properties)$/i,
    /^\.gemini\.test\.json$/i
];

/** True when a file is of a kind that holds credentials: never sent. */
export function isSensitivePath(filePath: string): boolean {
    const name = filePath.split(/[\\/]/).pop() || '';
    return SENSITIVE_NAME.some(pattern => pattern.test(name));
}

const SECRET_VALUES = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    /AIza[0-9A-Za-z_-]{30,}/g,
    /\bsk-[A-Za-z0-9_-]{20,}/g,
    /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
    /\bgithub_pat_\w{30,}/g,
    /\bAKIA[0-9A-Z]{16}\b/g,
    /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
    /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/g
];

// Quoted literals only: `token = getToken()` is code, not a secret.
const SECRET_ASSIGNMENT = /((?:password|passwd|secret|token|api[_-]?key|private[_-]?key)[\w.-]*["']?\s*[:=]\s*)(["'])[^"'\n]{6,}\2/gi;

/** Blanks values that look like credentials, wherever they appear. */
export function redactSecrets(text: string): string {
    let result = SECRET_VALUES.reduce((t, pattern) => t.replace(pattern, '[REDACTED]'), text);
    result = result.replace(SECRET_ASSIGNMENT, '$1$2[REDACTED]$2');
    return result;
}

interface Chunk {
    file: string;
    text: string;
    changed: number;
    order: number;
}

const CONTEXT = 3;

/**
 * Reduces a diff to its changed lines and a little context, within `budget`
 * characters.
 *
 * Chronos diffs carry the whole file as context, so cutting the text at a fixed
 * length sent the top of the file and often none of the change. When the
 * changes alone do not fit, the largest ones are kept. Files that hold
 * credentials are left out entirely. Returns '' when nothing is left to send.
 *
 * Accepts `git diff` output, several of them separated by `File: <name>` lines,
 * and `git log -L` output.
 */
export function compactDiff(diff: string, budget: number): string {
    const lines = diff.split('\n');
    const chunks: Chunk[] = [];
    const withheld = new Set<string>();
    let label = '';
    let oldName = '';
    let file = '';
    let sensitive = false;

    const clean = (header: string) => header.slice(4).split('\t')[0].replace(/^"|"$/g, '').replace(/^[ab]\//, '');

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.startsWith('File: ')) {
            label = file = line.slice(6).trim();
            sensitive = isSensitivePath(file);
        } else if (line.startsWith('diff ')) {
            file = label;
            sensitive = !!label && isSensitivePath(label);
        } else if (line.startsWith('--- ')) {
            oldName = clean(line);
        } else if (line.startsWith('+++ ')) {
            const newName = clean(line);
            const real = newName === '/dev/null' || newName === 'NUL' ? oldName : newName;
            file = label || real.split(/[\\/]/).pop() || real;
            sensitive = isSensitivePath(real) || isSensitivePath(file);
        }

        const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
        if (!header) continue;

        // Consume the hunk by its line counts: inside it, "--- x" is a removed
        // line, not a file header.
        let oldLeft = header[1] === undefined ? 1 : Number(header[1]);
        let newLeft = header[2] === undefined ? 1 : Number(header[2]);
        const body: string[] = [];
        while (i + 1 < lines.length && (oldLeft > 0 || newLeft > 0 || lines[i + 1].startsWith('\\'))) {
            const next = lines[++i];
            body.push(next);
            if (next.startsWith('-')) oldLeft--;
            else if (next.startsWith('+')) newLeft--;
            else if (!next.startsWith('\\')) { oldLeft--; newLeft--; }
        }

        if (sensitive) {
            withheld.add(file);
            continue;
        }

        const changed = body.map((l, n) => (l.startsWith('+') || l.startsWith('-')) ? n : -1).filter(n => n >= 0);
        for (let c = 0; c < changed.length;) {
            const from = Math.max(0, changed[c] - CONTEXT);
            let to = changed[c] + CONTEXT;
            let count = 0;
            while (c < changed.length && changed[c] - CONTEXT <= to + 1) {
                to = changed[c] + CONTEXT;
                count++;
                c++;
            }
            chunks.push({ file, text: '@@\n' + body.slice(from, to + 1).join('\n'), changed: count, order: chunks.length });
        }
    }

    const picked: Chunk[] = [];
    let used = 0;
    for (const chunk of [...chunks].sort((a, b) => b.changed - a.changed || a.order - b.order)) {
        const cost = chunk.text.length + chunk.file.length + 8;
        if (used + cost > budget) continue;
        picked.push(chunk);
        used += cost;
    }
    if (picked.length === 0 && chunks.length > 0) {
        const largest = chunks.reduce((a, b) => b.changed > a.changed ? b : a);
        picked.push({ ...largest, text: largest.text.slice(0, budget) });
    }

    const out: string[] = [];
    let current: string | undefined;
    for (const chunk of picked.sort((a, b) => a.order - b.order)) {
        if (chunk.file !== current && chunk.file) out.push(`File: ${chunk.file}`);
        current = chunk.file;
        out.push(chunk.text);
    }
    if (out.length === 0) return '';

    const omitted = chunks.length - picked.length;
    if (omitted > 0) out.push(`[${omitted} smaller change(s) omitted]`);
    if (withheld.size > 0) out.push(`[${withheld.size} file(s) holding credentials withheld]`);
    return out.join('\n');
}
