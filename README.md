# Chronos History

**Comprehensive history management for VS Code.**

Chronos History provides a robust safety net by automatically tracking local snapshots of your work, independent of Git. Effortlessly restore previous versions, use specialized Git views, and leverage AI to understand your project's evolution.

---

## 📖 Features & Usage

Access all features via the context menu (right-click) in your editor or explorer:

```text
Chronos History
 ├─ Show History              (File-specific timeline)
 ├─ Show History for Selection (History for selected lines)
 ├─ Show History for Context   (History for the enclosing function/class)
 ├───────────────────────────
 ├─ Show Git History          (Git commits for current file)
 ├─ Git History for Selection  (Git commits for selected lines)
 ├─ Git History for Context    (Git commits for the enclosing function/class)
 ├───────────────────────────
 ├─ Show Project History      (Global timeline of all changes)
 ├─ Show History Graph        (Interactive visualization)
 ├─ Show Recent Changes       (Quick view of latest modifications)
 ├─ Toggle Code Heatmap       (Line-level activity visualization)
 ├─ Put Label                 (Create a named checkpoint)
 ├─ Generate Commit Message   (AI draft based on local history)
 ├───────────────────────────
 ├─ Export History            (Backup to ZIP)
 ├─ Import History            (Restore from ZIP)
```

## 🚀 Advanced Comparison & Git Deep Dive

Chronos now features an intuitive, two-step comparison model and advanced Git integration similar to professional IDE tools. 

### 1. The "Select for Compare" Workflow:
1.  **Step 1 (Select Source):** Hover over any snapshot or commit and click the **`↔`** button. The item will be highlighted as the **Source**, and a blue banner will appear at the top.
2.  **Step 2 (Select Target):** Click the **`↔`** button on any *other* item. 
3.  **Result:** Chronos immediately generates a **Range Diff** showing the cumulative changes between those two points in time.
*   *To exit comparison mode, simply click **Cancel** in the top banner.*

### 2. New Comparison Capabilities:
*   **Compare Branch:** Instantly see differences between your current work and the HEAD of any branch.
*   **Compare Version:** Select any branch and then pick a specific commit from its history to compare against.

---

## 🎨 User Interface & Experience

### 1. Revamped HTML Preview ("Context Bar")
Our HTML previews and diff views now feature a professional **Context Bar**. This bar automatically extracts and displays version details (like `COMMIT 7a2b3c` or `BRANCH main`) and the full file path, keeping the code area clean and focused on your work.

### 2. UI/UX Enhancements
*   **Safe Editing:** Side-by-side diffs against the **"Current"** version now use the actual workspace file. This allows you to **edit and save directly** from the diff editor while viewing changes.
*   **Reliable Branch Selection:** The branch selection menu now works seamlessly, even when the extension panel or focused views are active.

### 3. UI Styles (Configurable)
Chronos offers two distinct UI experiences, configurable via `chronos.ui.useJetBrainsStyle`:

### 1. JetBrains Style (Default)
A high-density, **table-based UI** mimicking the professional experience of IntelliJ or WebStorm.
*   **Table View:** Multi-column layout with Time, Event, and Message.
*   **Details Pane:** A side panel opens on selection to show full metadata and actions.
*   **Best for:** Power users and those accustomed to JetBrains IDEs.

### 2. Standard VS Code Style
A modern, **card-based list** that feels native to VS Code's aesthetic.
*   **List View:** Vertical cards with time badges and line change magnitudes (+/-).
*   **Top Header:** Actions appear at the top of the view when an item is selected.

---

## 📂 Sidebar Views

Chronos adds a dedicated icon to your Activity Bar (the "Black Hole" icon) with two essential views:

*   **Deleted Files:** A list of files you've recently deleted. You can **Preview** their content or **Restore** them with a single click.
*   **Recent Activity:** A quick-access feed of the files you've worked on in the last 24 hours.

---

## 🛠 Detailed Menu Reference

#### 1. Show History (with Session Replay)
**The File-specific "Time Machine".**
This opens a timeline of every automatic snapshot taken for the **currently active file**. Use this when you want to see how a specific file has evolved over the last few hours or days, compare versions side-by-side, or restore the file to a previous state.
*   **🎬 Session Replay ("Code Cinema"):** Use the player controls (`◀` back, `▶`/`⏸` play and pause, `⏭` forward) to watch your code evolve from the oldest version to the newest. Each step is shown in the inline preview, so the controls appear when `chronos.diff.enableHtmlPreview` is on.
*   **🔎 Search:** The search box filters the list; tick **Deep** to search inside the stored content.

#### 2. Show History for Selection (Chronos History)
**A local "Time Machine" for your uncommitted work.**
This is unique to the Chronos extension. It tracks changes locally on your machine, completely independent of Git.
*   **How it works:** It filters your local Chronos snapshots to find only those where the selected lines were modified. The range is followed backwards through each snapshot's diff and, in Context mode, checked against the block's signature line — so a function that was moved or that drifted as the lines above it changed is found again where it actually is. When the block does not exist that far back, the trail stops at the snapshot where it first appears, and when no snapshot touched those lines Chronos says so instead of quietly showing the whole file's history.
*   **Side-by-Side View:** By default, clicking a snapshot opens VS Code's native side-by-side diff editor on the whole file, scrolled to the lines you asked about and with them selected — so you keep the context around the block and its real line numbers. The same applies to the Git views and to the inline HTML preview: opening an entry never leaves you at the top of the file hunting for the change.
*   **Restore Selection:** Puts back only the lines you selected, as they were in that version, and leaves the rest of the file alone. The block is followed while the list is open, so lines you add above it are safe; if you edit across its edges, Chronos restores nothing and asks you to select again. It is an ordinary unsaved edit, so undo takes it back. To restore the whole file, use **Show History**.
*   **Nothing selected:** The history is the one of the line under the cursor.
*   **🎯 Show History for Context:** The same thing without selecting anything first — just put the cursor inside a function, a method or a class and Chronos resolves the enclosing block for you. It asks VS Code's own language providers for the block, so it works in every language you have an extension for (TypeScript, Python, Rust, Go, Java, C#, PHP…), and falls back to code folding when a language has no symbol provider. If you do have a selection that spans several functions, it widens to the smallest block that contains all of it. The resolved block is shown in the status bar, e.g. `Chronos: history for Method MyClass.render (lines 120-168)`.

#### 3. Git History for Selection
**Works like JetBrains' "Show History for Selection".** It lists the commits that changed the selected lines; unlike the JetBrains window, it has no separate "Local Changes" row for what is not committed yet.
This feature integrates deeply with Git to track the evolution of specific lines of code.
*   **How it works:** It runs a `git log -L` command on the selected lines, or on the line under the cursor when nothing is selected.
*   **Diff View:** Select any commit to see exactly how those lines changed in that specific version (vs. its parent).
*   **📝 Compare with Current:** A dedicated button to compare a specific commit's version of the lines with your current work-in-progress.
*   **🎯 Git History for Context:** The same `git log -L`, but on the enclosing function or class resolved from your cursor instead of a manual selection.
*   **Line numbers vs. HEAD:** `git log -L` resolves line numbers against the last commit, so Chronos first maps your editor's lines back through everything that changed since then — **including edits you have not saved**. Type thirty lines above a function, select it where it now sits, and you still get that function's history rather than the history of whatever HEAD holds at those line numbers.
*   **Lines not committed yet:** If every selected line is new since the last commit, Chronos says so and offers the local history, instead of showing the history of the lines next to them.
*   **When the trail is cut short:** `git log -L` follows lines by diff arithmetic, so a block that changed position reads as newly written and the walk stops there. Chronos notices when that happens — the lines look new but the file is older — and says so instead of presenting a fragment as the whole history. If the trail ends with the file's own first commit, the code came from somewhere else: Chronos searches the repository by the block's name, lists what it finds after the tracked commits, and tells you that part came from a name search (which cannot see edits to the block's body).
*   **When `-L` cannot follow:** if the block is too new, or the file moved in a way Git cannot trace, Chronos searches the file's history for the block's name instead (`git log -S`, then the broader `-G`) and tells you the result came from a name search rather than from line tracking.
*   **When Git cannot answer:** a file that is not committed yet, a repository with no commits, or a range that does not exist in the committed version are each reported for what they are, instead of looking like "no history".

#### 4. Show Project History (with Deep Search)
**The Global Activity Feed.**
This provides a bird's-eye view of changes across your **entire workspace**. It lists snapshots from all files, sorted chronologically.
*   **🔍 Deep Content Search:** Search through the **actual content** of historical snapshots. Tick **Deep** next to the search box to find functions or code blocks you deleted days ago, even if you don't remember the filename.

#### 5. Show History Graph
**Interactive Visualization.**
A graphical view of your history that helps visualize parallel changes and experiments.
*   **🚀 How to Use Show History Graph:**
    1. Open the Command Palette (`Cmd+Shift+P` / `Ctrl+Shift+P`).
    2. Run **"Chronos: Show History Graph"**.
    3. A new editor tab will open displaying the graph.
        * **Zoom/Pan:** Use mouse wheel and drag to navigate.
        * **Inspect:** Hover over nodes for details (Timestamp, Event Type, Label).
        * **Compare:** Double-click a node to see what changed in that snapshot.

#### 6. Show Recent Changes
**The "What just happened?" view.**
A streamlined, high-priority view of the most recent modifications—helping you remember the last few files you touched before a break.

#### 7. Toggle Code Heatmap
**🌡️ Visualize Churn.**
Instantly see which parts of your file are the most active. Chronos color-codes your lines based on their age:
*   🔴 **Hot:** Changed in the last 24 hours.
*   🟠 **Warm:** Changed in the last 7 days.
*   🟡 **Lukewarm:** Changed in the last 30 days.

#### 8. Put Label (with Smart Pinning)
**Manual Checkpoints.**
Chronos takes snapshots automatically, but sometimes you want to mark a specific moment (e.g., *"Right before the big API refactor"*).
*   **📌 Snapshot Pinning:** Important snapshots can be **Pinned**. Pinned snapshots are **never** removed by the automatic pruning logic (`maxDays`).

#### 9. Restore Project to...
**Global Time Travel.**
Restore your entire workspace to a specific point in time. This acts as a "Soft Undo" for the whole project.
*   **How to Use:** Run "Chronos: Restore Project to..." from the Command Palette, and select a timestamp from the list. Files with history from that moment are reverted to it, and their current content is saved to history first. Files with no history from then, and files with unsaved changes, are left as they are.

#### 10. Generate Commit Message
**AI-Powered Drafts.**
Let Gemini analyze your local changes and draft a commit message for you.
*   **Context Aware:** Uses the diff of your current changes to generate a relevant summary.

#### 11. Export & Import History
**Backup and Share.**
Move your history between machines or keep safety backups.
*   **Export:** Saves your entire history to a `.zip` file.
*   **Import:** Merges a backup file into your current history.

---

## 🌟 New Features

### 📝 Automatic Changelog Generator
Save hours of manual documentation. Chronos can analyze your project history between any two points in time and generate a clean, formatted `CHANGELOG.md` draft categorized by Features, Bug Fixes, and Refactorings.
*   **How to Use:** Run "Chronos: Generate Changelog (AI)..." from the Command Palette and select your desired range (Presets or Custom).

### 🤝 Collaborative Sharing
Share specific moments of your work with teammates.
*   **Share:** In the History View, select a snapshot and click **Share**. This creates a `.chronos` file you can send via Slack, Email, or Teams.
*   **Receive:** Your teammate can run **"Chronos: Import Shared Snapshot..."** to add your snapshot to their local history for comparison or restoration.

### ✨ AI-Powered Insights (Gemini)
Chronos now integrates with Google Gemini to provide intelligent analysis of your code history.
*   **🌅 Daily Progress Briefing:** Wake up to a summary of your work. When you start VS Code, Chronos analyzes your last session and provides a concise briefing of your achievements—perfect for stand-ups!
*   **🧠 Semantic Search:** Don't just search for text—search for *intent*. "Show me where I fixed the auth bug" will find relevant snapshots even if the word "auth" isn't in the message. Type what you are looking for and click **Semantic** (needs an API key).
*   **✨ Explain Changes:** A button in the history views that gives an AI explanation of the *intent* and *logic* behind a snapshot or commit. Turn it on with `chronos.ai.explainChanges`; it needs an API key.
*   **📈 Smart Summaries:** Automatically generates concise labels for your snapshots as you work.

### 🧪 Local Experiments (Safe Mode)
Safely try out risky refactors without Git branches.
*   **Start:** Use the Command Palette (`Cmd+Shift+P`) -> `Chronos: Start Experiment`.
*   **Manage:** Use the Status Bar item or Command Palette to "Keep" or "Discard" the experiment.
*   **Discard:** Reverts the files changed in VS Code during the experiment. Changes made outside VS Code are not reverted.

---

## 🗄️ Storage Health & Moving Your History

Chronos keeps two things side by side: an index of your snapshots, and the
snapshot content itself. They can come apart — a storage path that changed, a
drive that was not mounted, a folder cleaned out by hand — leaving entries that
are listed but have nothing to open.

*   **Run Diagnostics** (`Chronos: Run Diagnostics`) now reports **orphaned
    entries**: how many entries point at content that is no longer on disk, and
    which files they belong to.
*   **Remove Orphaned History Entries...** clears those entries from the index.
    It tells you how many and from which files first, asks you to confirm, and
    never touches a snapshot of your own files whose content is still there —
    each one is re-checked against disk immediately before it is dropped.
    Projects other than the ones you have open are reported but left alone.
*   The same command also clears entries that record **Chronos's own temporary
    diff files** rather than files of yours. Earlier versions snapshotted the
    throwaway files Chronos writes to show a diff; because those are deleted
    straight after, they filled the **Deleted Files** view with `/var/folders/…`
    paths. Chronos no longer records them, and the command removes the ones
    already in your history, with their content. They are identified by their
    path, so nothing of yours is affected.
*   **Show History for Context / for Selection** separates "none of your
    snapshots changed this block" from "these versions cannot be read". If some
    versions have lost their content, you get the ones that are still readable
    plus a note about the rest; if none can be read, Chronos says that, with a
    shortcut to the diagnostics — it no longer claims the block was never
    touched.
*   In the history view, an entry whose content is missing is shown as
    *content unavailable* instead of being offered as a diff. That is a judgement
    made each time the list is read, never written into the index: if the content
    comes back, so does the entry.

**Changing where history is stored** (`Chronos: Use External Shared Storage`, or
editing `chronos.customStoragePath` by hand) does not move anything by itself —
everything recorded under the old location simply stops being found. Chronos now
tells you how many snapshots are at the old location and offers to **copy them
across**. The copy is verified file by file and the original is never deleted, so
a failed migration costs nothing; removing the old folder is left to you.

---

## ⚙️ Configuration

| Setting | Default | Description |
| :--- | :--- | :--- |
| `chronos.ui.useJetBrainsStyle` | `true` | Toggle between Table and Card UI styles. |
| `chronos.viewMode` | `panel` | Display history in a main `editor` tab or a bottom `panel`. |
| `chronos.ai.apiKey` | `""` | Your Google Gemini API Key. |
| `chronos.ai.language` | `English` | Language for AI summaries and briefings. |
| `chronos.showDiffSideBySide` | `true` | Open comparisons in the native side-by-side diff editor. When off, diffs are shown inside the history view. |
| `chronos.maxDays` | `30` | Days to keep history before pruning (skips pinned snapshots). |
| `chronos.saveInProjectFolder` | `false` | Save history in `.history/` inside your project. |
| `chronos.customStoragePath` | `""` | Global folder for all history (e.g. `~/.chronos-history`). Changing it offers to copy existing history across; nothing is moved or deleted without asking. |

---

## 🛡️ Data & Privacy
**Your code stays yours.** All history is stored locally. If AI features are enabled, only the relevant code diffs are sent to Google Gemini for analysis. No data is ever persisted by the extension on any remote server.

---

## 🤝 Integrations

### Chronos History Diff Desktop App
Enhance your history tracking experience with the **[Chronos History Diff Desktop App](https://github.com/ilidio/Chronos-History-Diff-App)**. This standalone application works in synergy with the VS Code extension to provide:
*   A dedicated, high-performance desktop interface for navigating Chronos local history.
*   Editable side-by-side Monaco diffs for deep version comparison.
*   Advanced comparison tools and full-screen visualization of your local history.

Use it standalone or pair it with this VS Code extension to unlock local file snapshots and leverage a powerful comparison environment.

---

**[Developer Guide & Testing](devel_readme.md)** | **[Contributing Guide](CONTRIBUTING.md)** | **[License](LICENSE)**
