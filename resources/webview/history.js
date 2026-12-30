/* The history view: list, preview, search, compare and replay.
 * Everything taken from a file, a commit or the model is set as text. */
(function () {
    const vscode = acquireVsCodeApi();
    const $ = id => document.getElementById(id);

    const state = {
        mode: 'local', items: [], results: null, filePath: '', block: false, settings: {},
        explainUnavailable: null, semanticUnavailable: null,
        selected: null, source: null, sort: { column: 'time', direction: 'desc' },
        layout: 'side-by-side', sync: true, diff: null, timer: null
    };

    const idOf = item => item.id || item.hash;
    const timeOf = item => item.timestamp || Date.parse(item.date) || 0;
    const itemById = id => state.items.find(i => idOf(i) === id);
    // Labels and lost blobs have nothing to show, restore or compare.
    const hasContent = item => state.mode === 'git' || (!!item.storagePath && !item.contentMissing);
    const send = (command, extra) => vscode.postMessage(Object.assign({ command }, extra));

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function describe(item) {
        if (state.mode === 'git') return item.message;
        const name = item.label || String(item.filePath || '').split(/[\\/]/).pop();
        return (item.pinned ? '📌 ' : '') + name + (item.availabilityLabel ? ' (' + item.availabilityLabel + ')' : '');
    }

    // ── list ──────────────────────────────────────────────────────────────
    const COLUMNS = {
        local: [['time', 'Time'], ['type', 'Type'], ['description', 'Description']],
        git: [['version', 'Version'], ['time', 'Date'], ['author', 'Author'], ['description', 'Commit Message']]
    };
    const VALUE = {
        time: timeOf,
        type: i => i.eventType,
        version: i => i.hash,
        author: i => i.author || '',
        description: describe
    };
    const CELL = {
        time: i => state.mode === 'git' ? i.date : new Date(i.timestamp).toLocaleString(),
        type: i => i.eventType,
        version: i => String(i.hash).substring(0, 7),
        author: i => i.author,
        description: describe
    };

    function visibleItems() {
        const list = (state.results || state.items).slice();
        const { column, direction } = state.sort;
        const sign = direction === 'asc' ? 1 : -1;
        return list.sort((a, b) => {
            const x = VALUE[column](a), y = VALUE[column](b);
            return x < y ? -sign : x > y ? sign : 0;
        });
    }

    function compareButton(item) {
        const button = el('button', 'btn-compare', '↔');
        button.title = state.source ? 'Compare with the selected source' : 'Select for Compare';
        button.addEventListener('click', event => {
            event.stopPropagation();
            pickForCompare(idOf(item));
        });
        return button;
    }

    function decorate(node, item) {
        node.classList.add('row');
        node.dataset.id = idOf(item);
        node.tabIndex = 0;
        if (idOf(item) === state.selected) node.classList.add('selected');
        if (idOf(item) === state.source) node.classList.add('source');
        if (item.anchoringLabel) node.title = item.anchoringLabel;
        node.addEventListener('click', () => { stopReplay(); select(idOf(item), {}); });
    }

    function renderTable(items) {
        const headers = $('headers');
        headers.textContent = '';
        for (const [column, label] of COLUMNS[state.mode]) {
            const active = state.sort.column === column;
            const th = el('th', 'col-' + column, label + (active ? (state.sort.direction === 'asc' ? ' ↑' : ' ↓') : ''));
            th.addEventListener('click', () => {
                state.sort = { column, direction: active && state.sort.direction === 'desc' ? 'asc' : active ? 'desc' : column === 'time' ? 'desc' : 'asc' };
                renderList();
            });
            headers.appendChild(th);
        }
        headers.appendChild(el('th', 'col-compare'));
        for (const item of items) {
            const tr = el('tr');
            decorate(tr, item);
            for (const [column] of COLUMNS[state.mode]) tr.appendChild(el('td', '', CELL[column](item)));
            const td = el('td');
            if (hasContent(item)) td.appendChild(compareButton(item));
            tr.appendChild(td);
            $('rows').appendChild(tr);
        }
    }

    function renderCards(items) {
        for (const item of items) {
            const card = el('div', 'card');
            decorate(card, item);
            const head = el('div', 'card-head');
            head.appendChild(el('span', 'badge', state.mode === 'git' ? String(item.hash).substring(0, 7) : item.eventType));
            head.appendChild(el('span', '', CELL.time(item)));
            if (state.mode === 'git') head.appendChild(el('span', '', item.author));
            if (item.linesAdded) head.appendChild(el('span', 'plus', '+' + item.linesAdded));
            if (item.linesDeleted) head.appendChild(el('span', 'minus', '-' + item.linesDeleted));
            head.appendChild(el('span', 'spacer'));
            if (hasContent(item)) head.appendChild(compareButton(item));
            card.appendChild(head);
            card.appendChild(el('div', '', describe(item)));
            $('cards').appendChild(card);
        }
    }

    function renderList(notice) {
        const items = visibleItems();
        $('rows').textContent = '';
        $('cards').textContent = '';
        $('table').hidden = !state.settings.jetBrains || !items.length;
        $('cards').hidden = !!state.settings.jetBrains;
        if (state.settings.jetBrains) renderTable(items); else renderCards(items);
        const message = notice || (items.length ? '' : state.results ? 'Nothing matched.' : 'No history found.');
        $('notice').textContent = message;
        $('notice').hidden = !message;
        $('btnClear').hidden = !state.results;
        document.body.classList.toggle('comparing', !!state.source);
    }

    function markSelected() {
        for (const row of document.querySelectorAll('.row')) row.classList.toggle('selected', row.dataset.id === state.selected);
    }

    function select(id, options) {
        state.selected = id;
        markSelected();
        closeExplanation();
        renderActions();
        send('open', { id, replay: !!options.replay });
    }

    // ── actions ───────────────────────────────────────────────────────────
    function renderActions() {
        const item = state.selected && itemById(state.selected);
        const bar = $('actions');
        bar.hidden = !item;
        document.body.classList.toggle('has-selection', !!item);
        if (!item) return;
        const git = state.mode === 'git';
        const stored = hasContent(item);
        $('info').textContent = git ? CELL.version(item) + ' - ' + item.author : new Date(item.timestamp).toLocaleString();
        for (const button of bar.querySelectorAll('button[data-command]')) {
            const command = button.dataset.command;
            let visible = true, enabled = stored, title = '';
            if (['restore', 'compareWithActive', 'label', 'pin', 'share'].includes(command)) visible = !git;
            if (command === 'restore') button.textContent = state.block && item.relevantRange ? 'Restore Selection' : 'Restore';
            if (command === 'compareWithCurrent') visible = git;
            if (command === 'label') enabled = !!(state.filePath || item.filePath);
            if (command === 'pin') { enabled = true; button.textContent = item.pinned ? 'Unpin' : 'Pin'; }
            if (command === 'explain') {
                visible = !!state.settings.explain;
                button.textContent = '✨ Explain';
                if (state.explainUnavailable) { enabled = false; title = state.explainUnavailable; }
            }
            button.hidden = !visible;
            button.disabled = !enabled;
            button.title = title || (!enabled ? 'This entry has no stored content' : '');
        }
    }

    for (const button of document.querySelectorAll('#actions button[data-command]')) {
        button.addEventListener('click', () => {
            if (button.dataset.command === 'explain') button.textContent = 'Thinking...';
            send(button.dataset.command, { id: state.selected });
        });
    }

    function closeExplanation() { $('explanation').hidden = true; }

    // ── select for compare ────────────────────────────────────────────────
    function pickForCompare(id) {
        stopReplay();
        if (!state.source) {
            state.source = id;
        } else {
            if (state.source !== id) send('compare', { first: state.source, second: id });
            state.source = null;
        }
        renderBanner();
        renderList();
    }

    function renderBanner() {
        const item = state.source && itemById(state.source);
        $('banner').hidden = !item;
        if (item) $('bannerText').textContent = 'Source: ' + CELL.time(item) + ' — ' + describe(item) + '. Click ↔ on another entry to compare.';
    }

    // ── search ────────────────────────────────────────────────────────────
    function search(semantic) {
        const query = $('query').value.trim();
        if (!query) return clearSearch();
        stopReplay();
        if (state.mode === 'git') {
            const needle = query.toLowerCase();
            state.results = state.items.filter(c => [c.message, c.author, c.hash, c.date].join('\n').toLowerCase().includes(needle));
            renderList();
            return;
        }
        $('notice').textContent = 'Searching...';
        $('notice').hidden = false;
        send('search', { query, content: $('deep').checked, semantic });
    }

    function clearSearch() {
        $('query').value = '';
        state.results = null;
        renderList();
    }

    // ── session replay ────────────────────────────────────────────────────
    function steps() {
        return (state.results || state.items)
            .filter(hasContent)
            .sort((a, b) => timeOf(a) - timeOf(b));
    }

    /** Moves through the history oldest to newest; false at either end. */
    function step(direction) {
        const list = steps();
        if (!list.length) return false;
        const at = list.findIndex(i => idOf(i) === state.selected);
        const next = at < 0 ? (direction > 0 ? 0 : list.length - 1) : at + direction;
        if (next < 0 || next >= list.length) return false;
        select(idOf(list[next]), { replay: true });
        $('replayPos').textContent = (next + 1) + '/' + list.length;
        return true;
    }

    function stopReplay() {
        if (state.timer) clearInterval(state.timer);
        state.timer = null;
        $('btnPlay').textContent = '▶';
    }

    function togglePlay() {
        if (state.timer) return stopReplay();
        const list = steps();
        if (!list.length) return;
        // Playing from the last step starts over.
        if (idOf(list[list.length - 1]) === state.selected) state.selected = null;
        step(1);
        $('btnPlay').textContent = '⏸';
        state.timer = setInterval(() => { if (!step(1)) stopReplay(); }, 1500);
    }

    // ── diff preview ──────────────────────────────────────────────────────
    /** Header lines only exist before a file's first hunk; inside one, `---` is a
     *  removed line that happens to start with `--`. */
    function parseDiff(text) {
        const rows = [];
        let inHunk = false, left = 0, right = 0;
        const lines = text.split('\n');
        if (lines[lines.length - 1] === '') lines.pop();
        for (const line of lines) {
            const hunk = line.match(/^@@+ -(\d+)(?:,\d+)? (?:-\d+(?:,\d+)? )*\+(\d+)/);
            if (hunk) {
                inHunk = true;
                left = Number(hunk[1]) - 1;
                right = Number(hunk[2]) - 1;
                rows.push({ kind: 'hunk', text: line });
            } else if (line.startsWith('diff --git ')) {
                inHunk = false;
            } else if (!inHunk || line.startsWith('\\')) {
                continue;
            } else if (line.startsWith('+')) {
                rows.push({ kind: 'added', text: line.substring(1), right: ++right });
            } else if (line.startsWith('-')) {
                rows.push({ kind: 'removed', text: line.substring(1), left: ++left, at: right });
            } else {
                rows.push({ kind: 'context', text: line.substring(1), left: ++left, right: ++right });
            }
        }
        return rows;
    }

    function diffLine(kind, numbers, text, newLine) {
        const row = el('div', 'line ' + kind);
        for (const number of numbers) row.appendChild(el('div', 'num', number === undefined ? '' : String(number)));
        row.appendChild(el('div', 'text', text));
        if (newLine !== undefined) row.setAttribute('data-new-line', String(newLine));
        return row;
    }

    function renderDiff() {
        const content = $('diffContent');
        content.textContent = '';
        const data = state.diff;
        if (!data) return;
        const rows = parseDiff(data.diff || '');
        if (!rows.length) {
            // Not a diff: either nothing changed or a message saying why.
            const message = data.diff && !/^diff --git /m.test(data.diff) ? data.diff.trim() : '';
            content.appendChild(el('div', 'note', message || 'No differences found.'));
            return;
        }
        if (state.layout === 'unified') {
            for (const r of rows) {
                if (r.kind === 'hunk') content.appendChild(diffLine('hunk', ['', ''], r.text));
                else content.appendChild(diffLine(r.kind, [r.left, r.right], (r.kind === 'added' ? '+' : r.kind === 'removed' ? '-' : ' ') + r.text, r.right !== undefined ? r.right : r.at));
            }
            revealDiffTarget(content, data.target);
            return;
        }
        const wrapper = el('div', 'sbs');
        const before = el('div', 'side'), after = el('div', 'side');
        before.appendChild(el('div', 'side-title', 'Original'));
        after.appendChild(el('div', 'side-title', 'Modified'));
        for (const r of rows) {
            if (r.kind === 'hunk') {
                before.appendChild(diffLine('hunk', [''], r.text));
                after.appendChild(diffLine('hunk', [''], r.text));
            } else if (r.kind === 'removed') {
                before.appendChild(diffLine('removed', [r.left], r.text));
                after.appendChild(diffLine('empty', [''], '', r.at));
            } else if (r.kind === 'added') {
                before.appendChild(diffLine('empty', [''], ''));
                after.appendChild(diffLine('added', [r.right], r.text, r.right));
            } else {
                before.appendChild(diffLine('context', [r.left], r.text));
                after.appendChild(diffLine('context', [r.right], r.text, r.right));
            }
        }
        wrapper.appendChild(before);
        wrapper.appendChild(after);
        content.appendChild(wrapper);
        before.addEventListener('scroll', () => { if (state.sync) { after.scrollTop = before.scrollTop; after.scrollLeft = before.scrollLeft; } });
        after.addEventListener('scroll', () => { if (state.sync) { before.scrollTop = after.scrollTop; before.scrollLeft = after.scrollLeft; } });
        revealDiffTarget(after, data.target);
    }

    /** Scrolls to the range the diff is about, or else to its first change. */
    function revealDiffTarget(scroller, target) {
        let row = null;
        if (target) row = [...scroller.querySelectorAll('[data-new-line]')].find(r => Number(r.getAttribute('data-new-line')) >= target.start + 1) || null;
        row = row || scroller.querySelector('.added, .removed');
        if (!row) return;
        row.classList.add('diff-target');
        // scrollIntoView would also move the page, which scrolls itself when the
        // panel is short, so the diff is scrolled on its own.
        scroller.scrollTop += row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientHeight / 2;
        bringDiffOnScreen(row);
    }

    /** Moves the page only when the row is off screen, and never past the diff's header. */
    function bringDiffOnScreen(row) {
        const page = document.scrollingElement || document.documentElement;
        const at = row.getBoundingClientRect(), diff = $('diff').getBoundingClientRect();
        if (at.top < 0) page.scrollTop += diff.top;
        else if (at.bottom > page.clientHeight) page.scrollTop += Math.min(diff.top, diff.bottom - page.clientHeight);
    }

    function showDiff(data) {
        state.diff = data;
        $('diff').hidden = false;
        document.body.classList.add('has-diff');
        $('diffTitle').textContent = data.title;
        $('diffTag').textContent = data.tag;
        $('diffPath').textContent = data.path;
        $('btnNative').hidden = !data.hasNative;
        renderDiffButtons();
        renderDiff();
    }

    function closeDiff() {
        stopReplay();
        state.diff = null;
        $('diff').hidden = true;
        document.body.classList.remove('has-diff');
    }

    function renderDiffButtons() {
        $('btnSbs').classList.toggle('active', state.layout === 'side-by-side');
        $('btnUnified').classList.toggle('active', state.layout === 'unified');
        $('btnSync').textContent = 'Sync: ' + (state.sync ? 'ON' : 'OFF');
        $('btnSync').classList.toggle('active', state.sync);
    }

    function setLayout(layout) {
        state.layout = layout;
        renderDiffButtons();
        renderDiff();
        send('setLayout', { layout });
    }

    // ── wiring ────────────────────────────────────────────────────────────
    $('btnSbs').addEventListener('click', () => setLayout('side-by-side'));
    $('btnUnified').addEventListener('click', () => setLayout('unified'));
    $('btnSync').addEventListener('click', () => { state.sync = !state.sync; renderDiffButtons(); send('setSync', { sync: state.sync }); });
    $('btnPatch').addEventListener('click', () => send('savePatch'));
    $('btnNative').addEventListener('click', () => send('openNative'));
    $('btnCloseDiff').addEventListener('click', closeDiff);
    $('btnCloseExplanation').addEventListener('click', closeExplanation);
    $('btnCancelCompare').addEventListener('click', () => { state.source = null; renderBanner(); renderList(); });
    $('btnSearch').addEventListener('click', () => search(false));
    $('btnSemantic').addEventListener('click', () => search(true));
    $('btnClear').addEventListener('click', clearSearch);
    $('query').addEventListener('keydown', e => { if (e.key === 'Enter') search(false); });
    $('btnPrev').addEventListener('click', () => { stopReplay(); step(-1); });
    $('btnNext').addEventListener('click', () => { stopReplay(); step(1); });
    $('btnPlay').addEventListener('click', togglePlay);

    window.addEventListener('keydown', e => {
        if (e.target && e.target.tagName === 'INPUT') return;
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        e.preventDefault();
        const list = visibleItems();
        if (!list.length) return;
        const at = list.findIndex(i => idOf(i) === state.selected);
        const next = Math.min(list.length - 1, Math.max(0, at + (e.key === 'ArrowDown' ? 1 : -1)));
        if (next === at) return;
        stopReplay();
        select(idOf(list[next]), {});
        const row = document.querySelector('.row.selected');
        if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
    });

    window.addEventListener('message', event => {
        const message = event.data;
        if (message.command === 'load') {
            state.mode = message.mode;
            state.items = message.items || [];
            state.filePath = message.filePath;
            state.block = !!message.block;
            state.settings = message.settings;
            state.explainUnavailable = message.explainUnavailable;
            state.semanticUnavailable = message.semanticUnavailable;
            state.layout = message.settings.layout;
            state.sync = message.settings.sync;
            if (message.reset) {
                closeDiff();
                closeExplanation();
                state.selected = null;
                state.source = null;
                state.results = null;
                state.sort = { column: 'time', direction: 'desc' };
                $('query').value = '';
                $('replayPos').textContent = '';
            } else if (state.results) {
                state.results = state.results.map(r => itemById(idOf(r)) || r);
            }
            document.body.classList.remove('pos-top', 'pos-bottom', 'pos-right');
            document.body.classList.add('pos-' + message.settings.position);
            const git = state.mode === 'git';
            $('deepLabel').hidden = git;
            $('btnSemantic').hidden = git;
            $('btnSemantic').title = state.semanticUnavailable || 'Describe what you are looking for';
            $('replay').hidden = !message.settings.preview;
            renderBanner();
            renderList();
            renderActions();
        } else if (message.command === 'results') {
            state.results = message.items;
            const known = new Set(state.items.map(idOf));
            state.items = state.items.concat(message.items.filter(i => !known.has(idOf(i))));
            renderList(message.notice);
        } else if (message.command === 'diff') {
            showDiff(message);
        } else if (message.command === 'explanation') {
            if (message.id !== state.selected) return;
            $('explanationText').textContent = message.text;
            $('explanation').hidden = false;
            renderActions();
        }
    });

    send('ready');
})();
