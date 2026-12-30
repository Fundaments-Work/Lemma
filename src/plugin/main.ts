import { Editor, Notice, Plugin, TFile, addIcon, debounce, setIcon } from 'obsidian';
import { DataManager } from '../data/DataManager';
import { VIEW_TYPE_DASHBOARD, VIEW_ICON_NAME, STATUS_ICON_NAME, DEFAULT_SETTINGS, generateBlockId, resolveDatabaseName, getErrorMessage, getDocCount, LEMMA_ICON_ID, LEMMA_ICON_SVG, sanitizeUrlForDisplay } from '../data/constants';
import type { FSRSSettings, PluginData } from '../data/types';
import { DashboardView } from '../ui/DashboardView';
import { FSRSSettingsTab } from '../ui/FSRSSettingsTab';
import { ResetProgressModal } from '../ui/ResetProgressModal';
import { CreateCardModal } from '../ui/CreateCardModal';
import { CreateDeckModal } from '../ui/CreateDeckModal';
import { ImportBackupModal } from '../ui/ImportBackupModal';
import { ImportCardsModal } from '../ui/ImportCardsModal';
import { updateNoteStudyActions } from '../ui/noteStudyAction';

function nextClozeNumber(line: string): number {
    let max = 0;
    for (const match of line.matchAll(/==c(\d+)::/g)) {
        const num = parseInt(match[1], 10);
        if (num > max) max = num;
    }
    return max + 1;
}

class FSRSFlashcardsPlugin extends Plugin {
    settings: FSRSSettings;
    dataManager: DataManager;
    private databaseNameIsNew = false;
    private cleanupDebouncers: Array<() => void> = [];
    private pendingModifiedFiles = new Set<TFile>();
    private isProcessingPending = false;
    private rerunPending = false;

    async onload() {
        addIcon(LEMMA_ICON_ID, LEMMA_ICON_SVG);
        await this.loadSettings();
        this.dataManager = new DataManager(this);

        const debouncedRefresh = debounce(() => {
            this.dataManager.recalculateAllDeckStats();
            this.refreshDashboardView();
        }, 500, true);
        const flushPendingFiles = async () => {
            if (this.isProcessingPending) {
                this.rerunPending = true;
                return;
            }
            this.isProcessingPending = true;
            try {
                do {
                    this.rerunPending = false;
                    if (this.pendingModifiedFiles.size === 0) continue;
                    const filesToProcess = Array.from(this.pendingModifiedFiles);
                    this.pendingModifiedFiles.clear();

                    let anyDeckUpdated = false;
                    for (const file of filesToProcess) {
                        if (this.app.vault.getAbstractFileByPath(file.path) !== file) continue;
                        try {
                            const changed = await this.dataManager.updateFile(file);
                            if (changed) anyDeckUpdated = true;
                            if (this.app.vault.getAbstractFileByPath(file.path) !== file) {
                                await this.dataManager.removePath(file.path);
                                anyDeckUpdated = true;
                            }
                        } catch (e) {
                            console.error('Failed to update file:', e);
                        }
                    }

                    if (anyDeckUpdated) {
                        this.dataManager.recalculateAllDeckStats();
                        this.refreshDashboardView();
                    }
                } while (this.rerunPending || this.pendingModifiedFiles.size > 0);
            } finally {
                this.isProcessingPending = false;
            }
        };
        const processPendingFiles = debounce(() => {
            void flushPendingFiles();
        }, 350, true);
        this.cleanupDebouncers.push(
            () => debouncedRefresh.cancel(),
            () => processPendingFiles.cancel(),
        );

        this.app.workspace.onLayoutReady(async () => {
            await this.dataManager.load();
            if (this.databaseNameIsNew) await this.saveSettings();

            await this.dataManager.initializeSync();

            const enqueueFile = (file: TFile) => {
                if (!this.dataManager.isDataLoaded()) return;
                this.pendingModifiedFiles.add(file);
                processPendingFiles();
            };

            this.registerEvent(this.app.vault.on('create', (file) => {
                if (file instanceof TFile && file.extension === 'md') {
                    enqueueFile(file);
                }
            }));
            this.registerEvent(this.app.vault.on('modify', (file) => {
                if (file instanceof TFile && file.extension === 'md') {
                    enqueueFile(file);
                }
            }));
            this.registerEvent(this.app.metadataCache.on('changed', (file) => {
                if (file.extension === 'md') {
                    enqueueFile(file);
                }
            }));
            this.registerEvent(this.app.vault.on('delete', (file) => {
                if (!this.dataManager.isDataLoaded()) return;
                if (file instanceof TFile && file.extension !== 'md') return;
                for (const pending of this.pendingModifiedFiles) {
                    if (pending.path === file.path || pending.path.startsWith(`${file.path}/`)) {
                        this.pendingModifiedFiles.delete(pending);
                    }
                }
                void this.dataManager.removePath(file.path).then(debouncedRefresh).catch((error: unknown) => {
                    new Notice(`Could not finish deleting progress: ${getErrorMessage(error)}`, 7000);
                });
            }));
            this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
                if (!this.dataManager.isDataLoaded()) return;
                if (file instanceof TFile && (file.extension === 'md' || oldPath.endsWith('.md'))) {
                    void (async () => {
                        try {
                            await this.dataManager.renameDeck(file, oldPath);
                            debouncedRefresh();
                        } catch (e: unknown) {
                            console.error('Failed to rename deck:', e);
                        }
                    })();
                }
            }));

            this.refreshDashboardView();
        });

        this.addSettingTab(new FSRSSettingsTab(this.app, this));
        this.registerView(VIEW_TYPE_DASHBOARD, (leaf) => new DashboardView(leaf, this));
        this.registerEvent(this.app.workspace.on('file-open', () => updateNoteStudyActions(this)));
        this.registerEvent(this.app.workspace.on('layout-change', () => updateNoteStudyActions(this)));

        const ribbonIconEl = this.addRibbonIcon(VIEW_ICON_NAME, 'Open Lemma dashboard', (evt: MouseEvent) => {
            void this.activateView();
        });
        ribbonIconEl.addClass('lemma-ribbon-icon');

        const statusButton = this.addStatusBarItem();
        statusButton.addClass('lemma-status-button');
        statusButton.setAttribute('aria-label', 'Open Lemma dashboard');
        statusButton.setAttribute('title', 'Open Lemma dashboard');
        const statusIcon = statusButton.createSpan({ cls: 'lemma-status-icon' });
        setIcon(statusIcon, STATUS_ICON_NAME);
        statusButton.createSpan({ text: 'Lemma', cls: 'lemma-status-label' });
        this.registerDomEvent(statusButton, 'click', () => {
            void this.activateView();
        });
        this.addCommand({
            id: 'create-card-modal',
            name: 'Create card (guided modal)',
            callback: () => {
                new CreateCardModal(this.app, this).open();
            },
        });
        this.addCommand({
            id: 'create-deck',
            name: 'Create new deck',
            callback: () => {
                new CreateDeckModal(this.app, this).open();
            },
        });
        this.addCommand({
            id: 'tag-note-as-deck',
            name: 'Tag current note as flashcard deck',
            checkCallback: (checking: boolean) => {
                const activeFile = this.app.workspace.getActiveFile();
                if (!activeFile) return false;
                if (!checking) {
                    void this.dataManager.ensureDeckTag(activeFile);
                }
                return true;
            },
        });
        this.addCommand({
            id: 'add-fsrs-flashcard',
            name: 'Add a new flashcard',
            editorCallback: (editor: Editor) => {
                const activeFile = this.app.workspace.getActiveFile();
                if (activeFile) void this.dataManager.ensureDeckTag(activeFile);
                const blockId = generateBlockId();
                const template = `\n\n---card--- ^${blockId}\nQuestion: \n---\nAnswer: \n---end---\n\n`;
                const cursor = editor.getCursor();
                editor.replaceRange(template, cursor);
                editor.setCursor({ line: cursor.line + 3, ch: 10 });
            },
        });
        this.addCommand({
            id: 'add-single-line-card',
            name: 'Add a single-line card',
            editorCallback: (editor: Editor) => {
                const activeFile = this.app.workspace.getActiveFile();
                if (activeFile) void this.dataManager.ensureDeckTag(activeFile);
                const blockId = generateBlockId();
                const template = `\nQuestion::Answer ^${blockId}`;
                const cursor = editor.getCursor();
                editor.replaceRange(template, cursor);
                editor.setSelection({ line: cursor.line + 1, ch: 0 }, { line: cursor.line + 1, ch: 8 });
            },
        });
        this.addCommand({
            id: 'add-reversed-card',
            name: 'Add a reversed card',
            editorCallback: (editor: Editor) => {
                const activeFile = this.app.workspace.getActiveFile();
                if (activeFile) void this.dataManager.ensureDeckTag(activeFile);
                const blockId = generateBlockId();
                const template = `\nQuestion:::Answer ^${blockId}`;
                const cursor = editor.getCursor();
                editor.replaceRange(template, cursor);
                editor.setSelection({ line: cursor.line + 1, ch: 0 }, { line: cursor.line + 1, ch: 8 });
            },
        });
        this.addCommand({
            id: 'add-cloze-card',
            name: 'Add a cloze card',
            editorCallback: (editor: Editor) => {
                const activeFile = this.app.workspace.getActiveFile();
                if (activeFile) void this.dataManager.ensureDeckTag(activeFile);
                const template = `\nSentence with ==c1::hidden text==.`;
                const cursor = editor.getCursor();
                editor.replaceRange(template, cursor);
                editor.setSelection({ line: cursor.line + 1, ch: 19 }, { line: cursor.line + 1, ch: 30 });
            },
        });
        this.addCommand({
            id: 'cloze-from-selection',
            name: 'Create cloze from selection',
            editorCallback: (editor: Editor) => {
                const activeFile = this.app.workspace.getActiveFile();
                if (activeFile) void this.dataManager.ensureDeckTag(activeFile);
                const selection = editor.getSelection();
                if (selection) {
                    const existing = editor.getLine(editor.getCursor().line);
                    const nextNum = nextClozeNumber(existing);
                    editor.replaceSelection(`==c${nextNum}::${selection}==`);
                } else {
                    const template = `==c1::text==`;
                    editor.replaceSelection(template);
                    const cursor = editor.getCursor();
                    editor.setCursor({ line: cursor.line, ch: cursor.ch - 2 });
                }
            },
        });
        this.addCommand({
            id: 'add-typein-card',
            name: 'Add a type-in card',
            editorCallback: (editor: Editor) => {
                const activeFile = this.app.workspace.getActiveFile();
                if (activeFile) void this.dataManager.ensureDeckTag(activeFile);
                const blockId = generateBlockId();
                const template = `\n\n---card--- ?type ^${blockId}\nQuestion: \n---\nAnswer: \n---end---\n\n`;
                const cursor = editor.getCursor();
                editor.replaceRange(template, cursor);
                editor.setCursor({ line: cursor.line + 3, ch: 10 });
            },
        });
        this.addCommand({
            id: 'add-typein-single-line',
            name: 'Add a type-in single-line card',
            editorCallback: (editor: Editor) => {
                const activeFile = this.app.workspace.getActiveFile();
                if (activeFile) void this.dataManager.ensureDeckTag(activeFile);
                const blockId = generateBlockId();
                const template = `\nQuestion::Answer ?type ^${blockId}`;
                const cursor = editor.getCursor();
                editor.replaceRange(template, cursor);
                editor.setSelection({ line: cursor.line + 1, ch: 0 }, { line: cursor.line + 1, ch: 8 });
            },
        });
        this.addCommand({
            id: 'open-fsrs-dashboard',
            name: 'Open dashboard',
            callback: () => {
                void this.activateView();
            },
        });

        if (this.settings.usePouchDB) {
            this.addCommand({
                id: 'sync-now',
                name: 'Sync now',
                callback: async () => {
                    if (!this.settings.syncEnabled) {
                        new Notice('Sync is not enabled. Enable it in settings.');
                        return;
                    }
                    if (!this.settings.syncUrl) {
                        new Notice('Sync URL not configured. Set it in settings.');
                        return;
                    }
                    new Notice('Syncing...');
                    const pouchDB = this.dataManager.getPouchDB();
                    if (pouchDB && pouchDB.hasRemoteUrl()) {
                        try {
                            await pouchDB.manualSync();
                            new Notice('Sync completed!', 3000);
                        } catch (error: unknown) {
                            new Notice(`Sync failed: ${getErrorMessage(error)}`, 5000);
                        }
                    } else {
                        await this.dataManager.initializeSync();
                    }
                },
            });

            this.addCommand({
                id: 'check-sync-status',
                name: 'Check sync status',
                callback: async () => {
                    const pouchDB = this.dataManager.getPouchDB();
                    if (!pouchDB) {
                        new Notice('PouchDB is not enabled');
                        return;
                    }
                    const status = await pouchDB.getSyncStatus();
                    const info = await pouchDB.getDatabaseInfo();
                    const docCount = getDocCount(info);
                    new Notice(`Sync status:\n${status.enabled ? '✓ Active' : '✗ Inactive'}\nURL: ${status.remoteUrl ? sanitizeUrlForDisplay(status.remoteUrl) : 'Not set'}\nDocuments: ${docCount}\nLast sync: ${status.lastSyncTime ? new Date(status.lastSyncTime).toLocaleString() : 'Never'}`, 10000);
                },
            });
        }

        this.addCommand({
            id: 'review-notes',
            name: 'Review due notes',
            callback: async () => {
                const dueNotes = this.dataManager.getDueNotes();
                if (dueNotes.length === 0) {
                    new Notice('No notes due for review.');
                    return;
                }
                const { ReviewNoteModal } = await import('../ui/ReviewNoteModal');
                new ReviewNoteModal(this.app, this, dueNotes).open();
            },
        });

        this.addCommand({
            id: 'import-cards',
            name: 'Import cards from file',
            callback: () => {
                new ImportCardsModal(this.app, this).open();
            },
        });

        this.addCommand({
            id: 'export-review-data',
            name: 'Export review data (backup)',
            callback: async () => {
                if (!this.dataManager.isDataLoaded()) {
                    new Notice('Lemma is still loading. Try again in a moment.');
                    return;
                }
                const now = new Date();
                const pad = (n: number) => String(n).padStart(2, '0');
                const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}-${pad(now.getMinutes())}`;
                try {
                    const file = await this.app.vault.create(`Lemma backup ${stamp}.json`, this.dataManager.exportBackup());
                    new Notice(`Backup saved to ${file.path}`, 8000);
                } catch (error: unknown) {
                    new Notice(`Backup failed: ${getErrorMessage(error)}`, 8000);
                }
            },
        });

        this.addCommand({
            id: 'import-review-data',
            name: 'Import review data from backup',
            callback: () => {
                new ImportBackupModal(this.app, this).open();
            },
        });

        this.addCommand({
            id: 'reset-all-card-progress',
            name: 'Reset all card progress (nuclear option)',
            callback: async () => {
                new ResetProgressModal(this.app, this).open();
            },
        });

        this.registerEvent(this.app.workspace.on('editor-menu', (menu, editor) => {
            const selection = editor.getSelection();
            if (selection) {
                menu.addItem((item) => {
                    item.setTitle('Create cloze from selection')
                        .setIcon('highlighter')
                        .onClick(() => {
                            const activeFile = this.app.workspace.getActiveFile();
                            if (activeFile) void this.dataManager.ensureDeckTag(activeFile);
                            const line = editor.getLine(editor.getCursor().line);
                            const nextNum = nextClozeNumber(line);
                            editor.replaceSelection(`==c${nextNum}::${selection}==`);
                        });
                });
            }
        }));

        this.refreshDashboardView();
    }

    onunload() {
        this.pendingModifiedFiles.clear();
        this.rerunPending = false;
        for (const cancel of this.cleanupDebouncers) cancel();
        this.cleanupDebouncers = [];
        void (async () => {
            try {
                await this.dataManager.shutdown();
            } catch (error: unknown) {
                console.error('Failed to shut down data manager during unload:', error);
            }
        })();
    }

    async loadSettings() {
        const data = (await this.loadData()) as PluginData | null;
        this.settings = Object.assign({}, DEFAULT_SETTINGS, data?.settings);
        this.settings.fsrsParams = Object.assign({}, DEFAULT_SETTINGS.fsrsParams, this.settings.fsrsParams);
        this.settings.gamification = Object.assign({}, DEFAULT_SETTINGS.gamification, this.settings.gamification);
        this.databaseNameIsNew = !data?.settings?.databaseName;
        const appId = (this.app as unknown as { appId?: unknown }).appId;
        const vaultKey = typeof appId === 'string' && appId ? appId : this.app.vault.getName();
        this.settings.databaseName = resolveDatabaseName(data?.settings?.databaseName, data !== null, vaultKey);
    }

    async saveSettings() {
        await this.dataManager.save();
    }

    async activateView() {
        const { workspace } = this.app;
        const leaves = workspace.getLeavesOfType(VIEW_TYPE_DASHBOARD);
        let leaf = leaves.length > 0 ? leaves[0] : null;

        if (leaf) {
            const root = leaf.getRoot();
            const isSidebar = root === workspace.leftSplit || root === workspace.rightSplit;
            if (isSidebar) {
                leaf.detach();
                leaf = null;
            } else {
                await workspace.revealLeaf(leaf);
                return;
            }
        }

        if (!leaf) {
            leaf = workspace.getLeaf('tab') || workspace.getLeaf(true);
            await leaf.setViewState({ type: VIEW_TYPE_DASHBOARD, active: true });
        }

        await workspace.revealLeaf(leaf);
    }

    refreshDashboardView() {
        updateNoteStudyActions(this);
        for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_DASHBOARD)) {
            if (leaf.view instanceof DashboardView) leaf.view.render();
        }
    }
}

export default FSRSFlashcardsPlugin;
export { FSRSFlashcardsPlugin };
