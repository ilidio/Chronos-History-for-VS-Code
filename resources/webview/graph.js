(function () {
    const vscode = acquireVsCodeApi();
    const snapshots = JSON.parse(document.getElementById('data').textContent);
    const palette = ['#4a9eff', '#ff4a4a', '#4aff4a', '#ff9e4a', '#e94aff', '#4affef', '#ffef4a', '#a2ff4a'];
    // A canvas cannot resolve CSS variables, so they are read once here.
    const theme = getComputedStyle(document.body);
    const foreground = theme.getPropertyValue('--vscode-editor-foreground').trim() || '#cccccc';
    const background = theme.getPropertyValue('--vscode-editor-background').trim() || '#1e1e1e';

    // vis-network shows a string title as text, so markup has to be an element.
    function tooltip(s) {
        const el = document.createElement('div');
        el.className = 'tip';
        el.textContent = [
            'File: ' + s.filePath,
            'Time: ' + new Date(s.timestamp).toLocaleString(),
            'Type: ' + s.eventType,
            'Changes: +' + (s.linesAdded || 0) + ' -' + (s.linesDeleted || 0)
        ].join('\n');
        return el;
    }

    const nodes = [];
    const edges = [];
    const previous = new Map();
    const colours = new Map();
    snapshots.slice().sort((a, b) => a.timestamp - b.timestamp).forEach(s => {
        if (!colours.has(s.filePath)) colours.set(s.filePath, palette[colours.size % palette.length]);
        const colour = colours.get(s.filePath);
        const time = new Date(s.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const first = !previous.has(s.filePath);
        nodes.push({
            id: s.id,
            label: s.label || (first ? String(s.filePath).split(/[\\/]/).pop() : time),
            title: tooltip(s),
            shape: s.label ? 'diamond' : 'dot',
            size: s.label ? 15 : 10,
            color: { background: colour, border: s.pinned ? '#ffd700' : colour, highlight: { border: '#ffffff', background: colour } },
            borderWidth: s.pinned ? 3 : 1,
            font: { color: foreground, size: 12, strokeWidth: 2, strokeColor: background }
        });
        if (!first) edges.push({ from: previous.get(s.filePath), to: s.id, arrows: 'to', color: { color: colour, opacity: 0.4 }, width: 2 });
        previous.set(s.filePath, s.id);
    });

    const network = new vis.Network(document.getElementById('network'), { nodes: new vis.DataSet(nodes), edges: new vis.DataSet(edges) }, {
        physics: { stabilization: true, barnesHut: { gravitationalConstant: -2000, centralGravity: 0.3, springLength: 150 } },
        interaction: { hover: true, tooltipDelay: 200 },
        nodes: { shadow: true },
        edges: { smooth: { type: 'continuous' } }
    });
    network.on('doubleClick', params => {
        if (params.nodes.length === 1) vscode.postMessage({ command: 'openDiff', id: params.nodes[0] });
    });
    document.getElementById('btnReset').addEventListener('click', () => network.fit());
    // Reached only if the library and this script ran under the page's policy.
    vscode.postMessage({ command: 'ready' });
})();
