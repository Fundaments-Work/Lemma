import { FSRS, Rating, State, createEmptyCard, type Card as FSRSCard } from 'ts-fsrs';
import { Notice, TFile, type CachedMetadata } from 'obsidian';
import type { Card, Deck, DeckSettings, FSRSData, FSRSParameters, Gamification, NoteReviewData, PluginData, ReviewLog } from './types';
import { DEFAULT_SETTINGS, isRecord, cyrb53hex, LEGACY_DATABASE_NAME, getDocsWritten, getErrorMessage, buildAuthenticatedUrl, sanitizeUrlForDisplay } from './constants';
import { PouchDBManager } from '../database/PouchDBManager';
import { buildBackup, type BackupContent } from './backup';
import { buildDeckFolders, buildDeckTagGroups } from './deckFolders';

type FSRSFlashcardsPlugin = import('../plugin/main').FSRSFlashcardsPlugin;

function getErrorStatus(error: unknown): number | undefined {
    if (typeof error !== 'object' || error === null || !('status' in error)) return undefined;
    const status = (error as { status?: unknown }).status;
    return typeof status === 'number' ? status : undefined;
}

function stripInlineCode(line: string): string {
    return line.replace(/`+[^`]*`+/g, '');
}

export class DataManager {
    private plugin: FSRSFlashcardsPlugin;
    private fsrs: FSRS;
    private decks: Map<string, Deck> = new Map();
    private cards: Map<string, Card> = new Map();
    private fsrsDataStore: Record<string, FSRSData> = {};
    private noteReviews: Map<string, NoteReviewData> = new Map();
    private reviewHistory: ReviewLog[] = [];
    private pouchDB: PouchDBManager | null = null;
    private migrationCompleted: boolean = false;
    private isLoaded: boolean = false;
    private fileMtimes: Map<string, number> = new Map();
    private lineStartsCache: { content: string; starts: number[] } | null = null;
    private firstReviewAt: Map<string, number> | null = null;
    private undoStack: Array<{ card: Card; previous: FSRSData | undefined; timestamp: number; gamification: Gamification }> = [];
    private backgroundTasks = new Set<Promise<unknown>>();
    private pouchQueue: Promise<void> = Promise.resolve();
    private saveQueue: Promise<void> = Promise.resolve();
    private syncRefreshQueue: Promise<void> | null = null;
    private syncRevision = 0;
    private reviewRevision = 0;
    private lastLogTimestamp = 0;
    private saveError: string | null = null;
    private databaseError: string | null = null;
    private saveFailureNotice: Notice | null = null;
    private dashboardScrollTop = 0;

    constructor(plugin: FSRSFlashcardsPlugin) {
        this.plugin = plugin;
        this.fsrs = new FSRS(plugin.settings.fsrsParams);
        if (plugin.settings.usePouchDB) {
            this.pouchDB = new PouchDBManager(this.databaseName());
        }
    }

    private runInBackground(task: () => Promise<unknown> | undefined, message: string, persistence = true): void {
        const execute = async () => {
            try {
                await task();
            } catch (error: unknown) {
                console.error(message, error);
                if (persistence) {
                    this.databaseError = getErrorMessage(error);
                    this.showSaveFailure();
                }
            }
        };
        if (persistence) {
            const chained = this.pouchQueue.then(execute);
            this.pouchQueue = chained.catch(() => {});
            void this.trackOperation(chained);
        } else {
            void this.trackOperation(execute());
        }
    }

    private nextLogTimestamp(nowMs: number): number {
        const ts = Math.max(nowMs, this.lastLogTimestamp + 1);
        this.lastLogTimestamp = ts;
        return ts;
    }

    private trackOperation<T>(pending: Promise<T>): Promise<T> {
        this.backgroundTasks.add(pending);
        void pending.then(() => this.backgroundTasks.delete(pending), () => this.backgroundTasks.delete(pending));
        return pending;
    }

    private databaseName(): string {
        return this.plugin.settings.databaseName || LEGACY_DATABASE_NAME;
    }

    getPouchDB(): PouchDBManager | null {
        return this.pouchDB;
    }

    async initializeSync() {
        if (this.pouchDB) {
            await this.pouchDB.sanitizeSyncMeta();
        }

        if (this.plugin.settings.syncEnabled
            && this.plugin.settings.syncUrl
            && this.pouchDB) {
            try {
                const syncUrl = buildAuthenticatedUrl(
                    this.plugin.settings.syncUrl,
                    this.plugin.settings.syncDbName,
                    this.plugin.settings.syncUsername,
                    this.plugin.settings.syncPassword,
                );
                console.debug('Initializing sync with:', sanitizeUrlForDisplay(syncUrl));

                this.pouchDB.onSyncChange((info) => {
                    const docsWritten = getDocsWritten(info);
                    console.debug('Synced changes:', info);
                    if (docsWritten > 0) {
                        new Notice(`Synced ${docsWritten} changes`, 2000);
                    }
                    const change = isRecord(info) && isRecord(info.change) ? info.change : null;
                    const docs: unknown[] | null = change && Array.isArray(change.docs) ? change.docs : null;
                    const hasReviewChanges = !docs || docs.some(doc => isRecord(doc) && doc._id !== 'settings' && doc._id !== 'sync_meta' && doc._id !== '_local/sync_meta');
                    if (isRecord(info) && info.direction === 'pull' && hasReviewChanges) {
                        void this.refreshFromSync().catch((error: unknown) => {
                            new Notice(`Could not apply synced progress: ${getErrorMessage(error)}`, 7000);
                        });
                    }
                });

                this.pouchDB.onSyncError((err) => {
                    const message = sanitizeUrlForDisplay(getErrorMessage(err));
                    console.error('Sync error:', message);
                    new Notice(`Sync error: ${message}`, 5000);

                    const status = getErrorStatus(err);
                    if (status === 401 || status === 403 || status === 404) {
                        new Notice('Sync stopped due to authentication or missing database. Check sync settings.', 7000);
                        this.runInBackground(() => this.pouchDB?.stopSync(), 'Failed to stop sync after fatal error:', false);
                    }
                });

                this.pouchDB.onSyncActive(() => {
                    console.debug('Sync active');
                });

                this.pouchDB.onSyncPaused((err) => {
                    if (err) {
                        console.debug('Sync paused with error:', err);
                    }
                });

                await this.pouchDB.setupSync(syncUrl);
                new Notice('Sync initialized successfully');
            } catch (error) {
                console.error('Failed to initialize sync:', error);
                new Notice(`Sync initialization failed: ${getErrorMessage(error)}`);
            }
        }
    }

    async stopSync() {
        if (this.pouchDB) {
            await this.pouchDB.stopSync();
        }
    }

    async shutdown() {
        this.saveFailureNotice?.hide();
        this.saveFailureNotice = null;
        await this.stopSync();
        await Promise.allSettled(this.backgroundTasks);
        await this.saveQueue;
        if (this.pouchDB) {
            await this.pouchDB.close();
        }
    }

    async load() {
        let restorePouchDB = false;
        if (this.plugin.settings.usePouchDB && this.pouchDB) {
            await this.loadFromPouchDB();
            if (Object.keys(this.fsrsDataStore).length === 0 && this.reviewHistory.length === 0) {
                await this.loadFromLegacyJSON();
                restorePouchDB = true;
            }
        } else {
            await this.loadFromLegacyJSON();
        }
        await this.buildIndex();
        if (restorePouchDB && this.pouchDB) {
            const states = Object.entries(this.fsrsDataStore).map(([cardId, fsrs]) => {
                const card = this.cards.get(cardId);
                return {
                    cardId, fsrs,
                    deckId: card?.deckId ?? '',
                    filePath: card?.filePath ?? (cardId.startsWith('note::') ? cardId.slice(6) : ''),
                };
            });
            await this.pouchDB.importData(states, this.reviewHistory);
        }
        this.reconcileGamification();
        this.isLoaded = true;
        await this.save().catch((error: unknown) => console.error('Failed to save loaded progress:', error));
    }

    isDataLoaded() {
        return this.isLoaded;
    }

    refreshFromSync(): Promise<void> {
        this.syncRevision++;
        if (this.syncRefreshQueue) return this.syncRefreshQueue;
        const pending = Promise.resolve().then(async () => {
            if (!this.pouchDB) return;
            for (;;) {
                await Promise.allSettled(this.backgroundTasks);
                if (this.databaseError) throw new Error('Retry saving local progress before applying sync changes.');
                const revision = this.reviewRevision;
                const syncRevision = this.syncRevision;
                const [states, logs] = await Promise.all([
                    this.pouchDB.getAllCardStates(), this.pouchDB.getReviewHistory(),
                ]);
                // A review made during the reads must reach IndexedDB before replacing memory.
                if (revision !== this.reviewRevision || syncRevision !== this.syncRevision) continue;
                const oldKeys = new Set(this.reviewHistory.map(log => `${log.cardId}|${log.timestamp}`));
                const newKeys = new Set(logs.map(log => `${log.cardId}|${log.timestamp}`));
                const logXp = (log: ReviewLog) => log.xp ?? 10 * log.rating;
                const gained = logs.filter(log => !oldKeys.has(`${log.cardId}|${log.timestamp}`)).reduce((sum, log) => sum + logXp(log), 0);
                const removed = this.reviewHistory.filter(log => !newKeys.has(`${log.cardId}|${log.timestamp}`)).reduce((sum, log) => sum + logXp(log), 0);
                const totalXp = Math.max(0, this.plugin.settings.gamification.totalXp + gained - removed);
                this.fsrsDataStore = states;
                this.reviewHistory = logs.slice().sort((a, b) => a.timestamp - b.timestamp);
                this.firstReviewAt = null;
                this.undoStack = [];
                for (const card of this.cards.values()) card.fsrsData = states[card.id];
                for (const note of this.noteReviews.values()) note.fsrsData = states[`note::${note.filePath}`];
                this.plugin.settings.gamification = { ...DEFAULT_SETTINGS.gamification, totalXp: logs.length ? totalXp : 0 };
                this.reconcileGamification();
                this.recalculateAllDeckStats();
                await this.save();
                if (syncRevision !== this.syncRevision) continue;
                this.plugin.refreshDashboardView?.();
                return;
            }
        });
        this.syncRefreshQueue = pending;
        const clear = () => { this.syncRefreshQueue = null; };
        void pending.then(clear, clear);
        return pending;
    }

    private async loadFromPouchDB() {
        if (!this.pouchDB) return;

        console.debug('Loading data from PouchDB...');

        this.fsrsDataStore = await this.pouchDB.getAllCardStates();

        this.reviewHistory = (await this.pouchDB.getReviewHistory()).slice().sort((a, b) => a.timestamp - b.timestamp);
        this.firstReviewAt = null;

        console.debug(`Loaded ${Object.keys(this.fsrsDataStore).length} cards and ${this.reviewHistory.length} reviews from PouchDB`);
    }

    private async loadFromLegacyJSON() {
        console.debug('Loading data from legacy JSON...');
        const data = (await this.plugin.loadData()) as PluginData | null;
        const cardData = data?.cardData || {};
        for (const cardId in cardData) {
            const card = cardData[cardId];
            if (card.due) card.due = new Date(card.due);
            if (card.last_review) card.last_review = new Date(card.last_review);
        }
        this.fsrsDataStore = cardData;
        this.reviewHistory = (data?.reviewHistory || []).slice().sort((a, b) => a.timestamp - b.timestamp);
        this.firstReviewAt = null;
    }

    save(): Promise<void> {
        const snapshot = JSON.parse(JSON.stringify({
            settings: this.plugin.settings,
            cardData: this.fsrsDataStore,
            reviewHistory: this.reviewHistory,
        })) as PluginData;
        // Serialize independent saves so an older write cannot overwrite newer review progress.
        const pending = this.saveQueue.then(async () => {
            try {
                await this.plugin.saveData(snapshot);
                const hadError = this.saveError !== null;
                this.saveError = null;
                if (hadError) this.updateSaveFeedback();
            } catch (error: unknown) {
                this.saveError = getErrorMessage(error);
                this.showSaveFailure();
                throw error;
            }
        });
        this.saveQueue = pending.catch(() => {});
        return pending;
    }

    private saveInBackground(): void {
        this.runInBackground(() => this.save(), 'Failed to save vault progress:', false);
    }

    getSaveError(): string | null {
        return this.saveError ?? this.databaseError;
    }

    private showSaveFailure(): void {
        if (!this.saveFailureNotice) {
            this.saveFailureNotice = new Notice('Lemma could not save progress. Open the dashboard and select retry save.', 0);
        }
        this.plugin.refreshDashboardView?.();
    }

    private updateSaveFeedback(): void {
        if (!this.getSaveError()) {
            this.saveFailureNotice?.hide();
            this.saveFailureNotice = null;
        }
        this.plugin.refreshDashboardView?.();
    }

    retrySave(): Promise<void> {
        return this.trackOperation(this.retrySaveProgress());
    }

    private async retrySaveProgress(): Promise<void> {
        await Promise.allSettled(this.backgroundTasks);
        if (this.databaseError && this.pouchDB) {
            const states = Object.entries(this.fsrsDataStore).map(([cardId, fsrs]) => {
                const card = this.cards.get(cardId);
                return { cardId, fsrs, deckId: card?.deckId ?? '', filePath: card?.filePath ?? (cardId.startsWith('note::') ? cardId.slice(6) : '') };
            });
            await this.pouchDB.replaceReviewProgress(states, this.reviewHistory);
            this.databaseError = null;
        }
        await this.save();
        this.updateSaveFeedback();
    }

    getDashboardScrollTop(): number { return this.dashboardScrollTop; }
    setDashboardScrollTop(value: number): void { this.dashboardScrollTop = Math.max(0, value); }

    exportBackup(): string {
        return buildBackup(this.fsrsDataStore, this.reviewHistory, this.plugin.settings.gamification, this.plugin.manifest?.version ?? '');
    }

    importBackup(content: BackupContent): Promise<{ cards: number; matched: number; reviews: number; skipped: number }> {
        return this.trackOperation(this.importBackupProgress(content));
    }

    private async importBackupProgress(content: BackupContent): Promise<{ cards: number; matched: number; reviews: number; skipped: number }> {
        this.reviewRevision++;
        await Promise.allSettled(this.backgroundTasks);
        const states: Array<{ cardId: string; deckId: string; filePath: string; fsrs: FSRSData }> = [];
        let matched = 0;
        for (const [cardId, data] of Object.entries(content.cardData)) {
            const existing = this.fsrsDataStore[cardId];
            const incoming = data.last_review?.getTime() ?? 0;
            if (existing && (existing.last_review?.getTime() ?? 0) >= incoming) continue;
            this.fsrsDataStore[cardId] = data;
            const card = this.cards.get(cardId);
            if (card) {
                card.fsrsData = data;
                matched++;
            } else if (cardId.startsWith('note::')) {
                const notePath = cardId.slice(6);
                const note = this.noteReviews.get(notePath);
                if (note) {
                    note.fsrsData = data;
                    matched++;
                }
            }
            states.push({
                cardId,
                deckId: card?.deckId ?? '',
                filePath: card?.filePath ?? (cardId.startsWith('note::') ? cardId.slice(6) : ''),
                fsrs: data,
            });
        }

        const known = new Set(this.reviewHistory.map(log => `${log.cardId}|${log.timestamp}`));
        const logs: ReviewLog[] = [];
        for (const log of content.reviewHistory) {
            const key = `${log.cardId}|${log.timestamp}`;
            if (known.has(key)) continue;
            known.add(key);
            logs.push(log);
        }
        if (logs.length > 0) {
            this.reviewHistory = [...this.reviewHistory, ...logs].sort((a, b) => a.timestamp - b.timestamp);
            this.firstReviewAt = null;
        }

        const g = content.gamification;
        if (g && g.totalCardsReviewed > this.plugin.settings.gamification.totalCardsReviewed) {
            Object.assign(this.plugin.settings.gamification, g);
        }
        this.reconcileGamification();

        if (this.plugin.settings.usePouchDB && this.pouchDB) {
            await this.pouchDB.importData(states, logs);
        }
        await this.save();
        this.recalculateAllDeckStats();
        return { cards: states.length, matched, reviews: logs.length, skipped: content.skipped };
    }

    updateFsrsParameters(params: FSRSParameters) {
        this.fsrs = new FSRS(params);
    }

    async buildIndex() {
        console.debug('FSRS: Building index...');
        this.decks.clear();
        this.cards.clear();
        this.noteReviews.clear();
        this.fileMtimes.clear();
        for (const file of this.plugin.app.vault.getMarkdownFiles()) {
            try {
                await this.updateFile(file);
            } catch (error: unknown) {
                console.error(`Failed to index file ${file.path}:`, error);
            }
        }
        this.recalculateAllDeckStats();
        console.debug(`FSRS: Index complete. Found ${this.decks.size} decks and ${this.cards.size} cards.`);
    }

    getDeckId(path: string): string {
        return cyrb53hex(path);
    }

    public hasTag(cache: CachedMetadata | null | undefined, tagWithHash: string): boolean {
        if (!cache) return false;
        const normalized = tagWithHash.toLowerCase();
        const bareTag = normalized.startsWith('#') ? normalized.slice(1) : normalized;
        const hashTag = '#' + bareTag;

        const frontmatter = isRecord(cache.frontmatter) ? cache.frontmatter : null;
        if (frontmatter) {
            const fmTags = frontmatter.tags ?? frontmatter.tag;
            if (typeof fmTags === 'string') {
                const trimmed = fmTags.toLowerCase().trim();
                if (trimmed === bareTag || trimmed === hashTag) return true;
                if (trimmed.includes(',')) {
                    const parts = trimmed.split(',');
                    for (let i = 0; i < parts.length; i++) {
                        const p = parts[i].trim();
                        if (p === bareTag || p === hashTag) return true;
                    }
                }
            } else if (Array.isArray(fmTags)) {
                for (let i = 0; i < fmTags.length; i++) {
                    const item: unknown = fmTags[i];
                    if (typeof item === 'string') {
                        const trimmed = item.toLowerCase().trim();
                        if (trimmed === bareTag || trimmed === hashTag) return true;
                    }
                }
            }
        }

        if (cache.tags) {
            for (let i = 0; i < cache.tags.length; i++) {
                const t = cache.tags[i].tag.toLowerCase();
                if (t === hashTag || t === bareTag) return true;
            }
        }

        return false;
    }

    private extractSecondaryTag(cache: CachedMetadata | null | undefined): string | undefined {
        if (!cache) return undefined;
        const rawDeckTag = this.plugin.settings.deckTag.toLowerCase().trim();
        const bareDeckTag = rawDeckTag.startsWith('#') ? rawDeckTag.slice(1) : rawDeckTag;

        const ordered: string[] = [];
        const seen = new Set<string>();
        const pushTag = (raw: string) => {
            const clean = raw.trim().replace(/^#/, '');
            if (!clean) return;
            const lower = clean.toLowerCase();
            if (seen.has(lower)) return;
            seen.add(lower);
            ordered.push(clean);
        };

        const frontmatter = isRecord(cache.frontmatter) ? cache.frontmatter : null;
        if (frontmatter) {
            const fmTags = frontmatter.tags ?? frontmatter.tag;
            if (typeof fmTags === 'string') {
                const parts = fmTags.includes(',') ? fmTags.split(',') : fmTags.split(/\s+/);
                for (const part of parts) pushTag(part);
            } else if (Array.isArray(fmTags)) {
                for (const item of fmTags) {
                    if (typeof item === 'string') pushTag(item);
                }
            }
        }

        if (cache.tags) {
            for (const item of cache.tags) {
                pushTag(item.tag);
            }
        }

        return ordered.find(tag => tag.toLowerCase() !== bareDeckTag);
    }

    private buildHeadingBreadcrumbs(lines: string[]): (string | undefined)[] {
        const breadcrumbs = new Array<string | undefined>(lines.length);
        const headingStack: string[] = [];
        let inFrontmatter = false;
        let inCodeBlock = false;

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const trimmed = line.trim();

            if (i === 0 && trimmed === '---') {
                inFrontmatter = true;
                breadcrumbs[i] = undefined;
                continue;
            }
            if (inFrontmatter) {
                if (trimmed === '---') {
                    inFrontmatter = false;
                }
                breadcrumbs[i] = undefined;
                continue;
            }

            if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
                inCodeBlock = !inCodeBlock;
                breadcrumbs[i] = headingStack.length > 0 ? headingStack.join(' > ') : undefined;
                continue;
            }

            if (!inCodeBlock) {
                const headingMatch = line.match(/^(#{1,6})\s+(.+)/);
                if (headingMatch) {
                    const level = headingMatch[1].length;
                    const text = headingMatch[2].trim();
                    while (headingStack.length >= level) {
                        headingStack.pop();
                    }
                    headingStack.push(text);
                }
            }

            breadcrumbs[i] = headingStack.length > 0 ? headingStack.join(' > ') : undefined;
        }

        return breadcrumbs;
    }

    private findCardContext(content: string, breadcrumbs: (string | undefined)[], searchText: string): string | undefined {
        const idx = content.indexOf(searchText);
        if (idx < 0) return undefined;
        if (this.lineStartsCache?.content !== content) {
            const starts = [0];
            for (let i = content.indexOf('\n'); i >= 0; i = content.indexOf('\n', i + 1)) starts.push(i + 1);
            this.lineStartsCache = { content, starts };
        }
        const starts = this.lineStartsCache.starts;
        let lo = 0;
        let hi = starts.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (starts[mid] <= idx) lo = mid; else hi = mid - 1;
        }
        return lo < breadcrumbs.length ? breadcrumbs[lo] : undefined;
    }

    async updateFile(file: TFile): Promise<boolean> {
        const deckId = this.getDeckId(file.path);
        const cache = this.plugin.app.metadataCache.getFileCache(file);
        const deckTag = `#${this.plugin.settings.deckTag}`;
        const reviewTag = '#review';

        const isDeck = this.hasTag(cache, deckTag);
        const isReview = this.hasTag(cache, reviewTag);

        const hadDeck = this.decks.has(deckId);
        const hadReview = this.noteReviews.has(file.path);

        if (!isDeck && !isReview) {
            if (!hadDeck && !hadReview) {
                return false;
            }
            if (hadDeck) this.removeDeck(deckId, false);
            if (hadReview) this.noteReviews.delete(file.path);
            this.fileMtimes.delete(file.path);
            return true;
        }

        const currentMtime = file.stat?.mtime ?? 0;
        const previousMtime = this.fileMtimes.get(file.path);
        if (currentMtime > 0 && previousMtime === currentMtime && (hadDeck === isDeck) && (hadReview === isReview)) {
            return false;
        }

        let stateChanged = false;

        if (isDeck) {
            const rawContent = await this.plugin.app.vault.read(file);
            if (typeof this.plugin.app.vault.getAbstractFileByPath === 'function'
                && this.plugin.app.vault.getAbstractFileByPath(file.path) !== file) {
                return false;
            }
            this.dropDeckCards(deckId);
            const frontmatter = isRecord(cache?.frontmatter) ? cache.frontmatter : null;
            const title = frontmatter && typeof frontmatter.title === 'string' ? frontmatter.title : file.basename;
            const settings = this.parseDeckSettings(frontmatter);
            const groupTag = this.extractSecondaryTag(cache);
            const newDeck: Deck = { id: deckId, title, filePath: file.path, cardIds: new Set(), stats: { new: 0, due: 0, learning: 0 }, settings, groupTag };
            const content = rawContent.replace(/\r\n/g, '\n');
            const lines = content.split('\n');
            const breadcrumbs = this.buildHeadingBreadcrumbs(lines);
            const ignoredLines = this.computeIgnoredLines(lines);

            const inBasicCard = this.parseBasicCards(content, lines, breadcrumbs, file.path, deckId, newDeck, ignoredLines);
            this.parseSingleLineCards(lines, breadcrumbs, file.path, deckId, newDeck, inBasicCard, ignoredLines);
            this.parseClozeCards(content, lines, breadcrumbs, file.path, deckId, newDeck, inBasicCard, ignoredLines);

            if (newDeck.cardIds.size > 0) this.decks.set(deckId, newDeck);
            stateChanged = true;
        } else if (hadDeck) {
            this.removeDeck(deckId, false);
            stateChanged = true;
        }

        if (isReview) {
            const existing = this.noteReviews.get(file.path);
            this.noteReviews.set(file.path, {
                filePath: file.path,
                fsrsData: existing?.fsrsData || this.fsrsDataStore[`note::${file.path}`],
            });
            if (!hadReview) stateChanged = true;
        } else if (hadReview) {
            this.noteReviews.delete(file.path);
            stateChanged = true;
        }

        if (currentMtime > 0) {
            this.fileMtimes.set(file.path, currentMtime);
        } else {
            this.fileMtimes.delete(file.path);
        }

        return stateChanged;
    }

    public isFileDeck(file: TFile): boolean {
        const cache = this.plugin.app.metadataCache.getFileCache(file);
        return this.hasTag(cache, `#${this.plugin.settings.deckTag}`);
    }

    public async ensureDeckTag(file: TFile): Promise<boolean> {
        if (this.isFileDeck(file)) return false;

        const deckTagName = this.plugin.settings.deckTag.replace(/^#/, '');
        if (this.plugin.app.fileManager?.processFrontMatter) {
            await this.plugin.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
                const currentTags = fm.tags;
                if (Array.isArray(currentTags)) {
                    if (!currentTags.includes(deckTagName)) {
                        currentTags.push(deckTagName);
                    }
                } else if (typeof currentTags === 'string') {
                    fm.tags = [currentTags, deckTagName];
                } else {
                    fm.tags = [deckTagName];
                }
            });
        }
        new Notice(`Tagged note as #${deckTagName} deck`);
        return true;
    }

    private parseDeckSettings(frontmatter: Record<string, unknown> | null): DeckSettings | undefined {
        if (!frontmatter) return undefined;

        let newCardsPerDay: number | undefined;
        let reviewsPerDay: number | undefined;
        let requestRetention: number | undefined;

        const rawNew = frontmatter.newCardsPerDay ?? frontmatter['new-cards-per-day'] ?? frontmatter.new_cards_per_day ?? frontmatter.newLimit;
        if (typeof rawNew === 'number' && Number.isFinite(rawNew) && Number.isInteger(rawNew) && rawNew >= 0) {
            newCardsPerDay = rawNew;
        } else if (typeof rawNew === 'string' && /^\d+$/.test(rawNew.trim())) {
            newCardsPerDay = parseInt(rawNew.trim(), 10);
        }

        const rawReviews = frontmatter.reviewsPerDay ?? frontmatter['reviews-per-day'] ?? frontmatter.reviews_per_day ?? frontmatter.reviewLimit;
        if (typeof rawReviews === 'number' && Number.isFinite(rawReviews) && Number.isInteger(rawReviews) && rawReviews >= 0) {
            reviewsPerDay = rawReviews;
        } else if (typeof rawReviews === 'string' && /^\d+$/.test(rawReviews.trim())) {
            reviewsPerDay = parseInt(rawReviews.trim(), 10);
        }

        const rawRetention = frontmatter.requestRetention ?? frontmatter['request-retention'] ?? frontmatter.request_retention ?? frontmatter.retention ?? frontmatter['fsrs-retention'];
        if (typeof rawRetention === 'number' && Number.isFinite(rawRetention) && rawRetention > 0 && rawRetention < 1) {
            requestRetention = rawRetention;
        } else if (typeof rawRetention === 'string') {
            const parsed = parseFloat(rawRetention);
            if (Number.isFinite(parsed) && parsed > 0 && parsed < 1) requestRetention = parsed;
        }

        if (newCardsPerDay === undefined && reviewsPerDay === undefined && requestRetention === undefined) {
            return undefined;
        }

        return { newCardsPerDay, reviewsPerDay, requestRetention };
    }

    private getFsrsForCard(card?: Card): FSRS {
        if (!card) return this.fsrs;
        const deck = this.decks.get(card.deckId);
        const retention = deck?.settings?.requestRetention;
        if (retention !== undefined && retention !== this.plugin.settings.fsrsParams.request_retention) {
            return new FSRS({
                ...this.plugin.settings.fsrsParams,
                request_retention: retention,
            });
        }
        return this.fsrs;
    }

    private computeIgnoredLines(lines: string[]): boolean[] {
        const ignored = new Array<boolean>(lines.length).fill(false);
        let inFrontmatter = false;
        let inCodeFence: string | null = null;
        let inMathBlock = false;

        for (let i = 0; i < lines.length; i++) {
            const trimmed = lines[i].trim();

            if (i === 0 && trimmed === '---') {
                inFrontmatter = true;
                ignored[i] = true;
                continue;
            }
            if (inFrontmatter) {
                ignored[i] = true;
                if (trimmed === '---') {
                    inFrontmatter = false;
                }
                continue;
            }

            if (inCodeFence) {
                ignored[i] = true;
                if (trimmed.startsWith(inCodeFence)) {
                    inCodeFence = null;
                }
                continue;
            }

            if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
                inCodeFence = trimmed.slice(0, 3);
                ignored[i] = true;
                continue;
            }

            if (inMathBlock) {
                ignored[i] = true;
                if (trimmed.startsWith('$$') || trimmed.endsWith('$$')) {
                    inMathBlock = false;
                }
                continue;
            }

            if (trimmed.startsWith('$$')) {
                ignored[i] = true;
                if (trimmed.length === 2 || !trimmed.endsWith('$$')) {
                    inMathBlock = true;
                }
            }
        }

        return ignored;
    }

    private uniqueCardId(baseId: string, newDeck: Deck): string {
        if (!newDeck.cardIds.has(baseId)) return baseId;
        let suffix = 2;
        while (newDeck.cardIds.has(`${baseId}~${suffix}`)) suffix++;
        return `${baseId}~${suffix}`;
    }

    private parseSingleLineCards(lines: string[], breadcrumbs: (string | undefined)[], filePath: string, deckId: string, newDeck: Deck, inBasicCard?: boolean[], ignoredLines?: boolean[]) {
        for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
            if (inBasicCard && inBasicCard[lineIdx]) continue;
            if (ignoredLines && ignoredLines[lineIdx]) continue;
            const line = lines[lineIdx];
            const trimmed = line.trim();
            if (!trimmed) continue;

            // Skip lines that are part of card delimiters
            if (trimmed.startsWith('---card---') || trimmed.startsWith('---end---') || trimmed.startsWith('---card-end---') || trimmed === '---') continue;

            // Skip lines that contain cloze syntax (==c#::)
            if (/==c\d+::/.test(trimmed)) continue;

            // Ignore :: inside inline code spans when detecting single-line cards
            if (!stripInlineCode(trimmed).includes('::')) continue;

            // Extract optional block ID from end of line: ^identifier
            const blockIdMatch = trimmed.match(/\s+\^([a-zA-Z0-9-]+)\s*$/);
            const blockId = blockIdMatch ? blockIdMatch[1] : null;
            let cardText = blockIdMatch ? trimmed.slice(0, blockIdMatch.index).trim() : trimmed;

            // Detect ?type flag at end/start and strip it
            const isTypeIn = /(?:^|\s)\?type(?:\s|$)/.test(cardText);
            cardText = cardText.replace(/(?:^|\s)\?type(?=\s|$)/g, ' ').trim();

            // Reversed single-line: Q:::A
            const reversedMatch = cardText.match(/^([^:].*?):::(.*)$/);
            if (reversedMatch) {
                const front = reversedMatch[1].trim();
                const back = reversedMatch[2].trim();
                if (!front || !back) continue;

                const rType = isTypeIn ? 'typein' : 'reversed';
                const rawCardId = blockId
                    ? `${deckId}::${blockId}`
                    : cyrb53hex(`${filePath}::${trimmed}::${rType}`);
                const cardId = this.uniqueCardId(rawCardId, newDeck);
                const card: Card = {
                    id: cardId,
                    deckId,
                    filePath,
                    type: rType,
                    originalText: trimmed,
                    front: back,
                    back: front,
                    context: breadcrumbs[lineIdx],
                    fsrsData: this.fsrsDataStore[cardId],
                };
                this.cards.set(cardId, card);
                newDeck.cardIds.add(cardId);
                continue;
            }

            // Basic single-line: Q::A
            const basicMatch = cardText.match(/^([^:].*?)::(?!:)(.*)$/);
            if (basicMatch) {
                const front = basicMatch[1].trim();
                const back = basicMatch[2].trim();
                if (!front || !back) continue;

                const bType = isTypeIn ? 'typein' : 'basic';
                const rawCardId = blockId
                    ? `${deckId}::${blockId}`
                    : cyrb53hex(`${filePath}::${trimmed}`);
                const cardId = this.uniqueCardId(rawCardId, newDeck);
                const card: Card = {
                    id: cardId,
                    deckId,
                    filePath,
                    type: bType,
                    originalText: trimmed,
                    front,
                    back,
                    context: breadcrumbs[lineIdx],
                    fsrsData: this.fsrsDataStore[cardId],
                };
                this.cards.set(cardId, card);
                newDeck.cardIds.add(cardId);
            }
        }
    }

    private parseBasicCards(content: string, lines: string[], breadcrumbs: (string | undefined)[], filePath: string, deckId: string, newDeck: Deck, ignoredLines?: boolean[]): boolean[] {
        const inBasicCard = new Array<boolean>(lines.length).fill(false);
        const cardBlocks: Array<{ startLine: number; endLine: number; lines: string[] }> = [];

        let currentStart = -1;
        let currentCardLines: string[] = [];

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const trimmed = line.trim();

            if (currentStart === -1 && ignoredLines && ignoredLines[i]) {
                continue;
            }

            if (/^---\s*card\s*---/i.test(trimmed)) {
                if (currentStart !== -1) {
                    cardBlocks.push({ startLine: currentStart, endLine: i - 1, lines: currentCardLines });
                    currentCardLines = [];
                }
                currentStart = i;
                inBasicCard[i] = true;
                currentCardLines.push(line);
            } else if (currentStart !== -1) {
                inBasicCard[i] = true;
                currentCardLines.push(line);
                if (/^---\s*(?:end|card-end)\s*---$/i.test(trimmed)) {
                    cardBlocks.push({ startLine: currentStart, endLine: i, lines: currentCardLines });
                    currentStart = -1;
                    currentCardLines = [];
                }
            }
        }
        if (currentStart !== -1 && currentCardLines.length > 0) {
            cardBlocks.push({ startLine: currentStart, endLine: lines.length - 1, lines: currentCardLines });
        }

        for (const block of cardBlocks) {
            const blockText = block.lines.join('\n');
            const match = blockText.match(/^[ \t]*---\s*card\s*---[ \t]*(.*)$/im);
            if (!match) continue;

            const afterCardHeader = match[1].trim();
            const restOfBlock = blockText.slice(match.index! + match[0].length);
            const cardBody = afterCardHeader ? (afterCardHeader + '\n' + restOfBlock) : restOfBlock;

            const dividerMatch = cardBody.match(/(?:^|\r?\n)[ \t]*---[ \t]*(?:\r?\n|$)/);
            if (!dividerMatch || dividerMatch.index === undefined) continue;

            const frontPart = cardBody.slice(0, dividerMatch.index);
            let backPart = cardBody.slice(dividerMatch.index + dividerMatch[0].length);

            const endMatch = backPart.match(/(?:^|\r?\n)[ \t]*---\s*(?:end|card-end)\s*---[ \t]*(?:\r?\n|$)/i);
            if (endMatch && endMatch.index !== undefined) {
                backPart = backPart.slice(0, endMatch.index);
            }

            const isTypeIn = /(?:^|\s)\?type(?:\s|$)/.test(frontPart);
            const cleanFront = frontPart.replace(/(?:^|\s)\?type(?=\s|$)/g, ' ').trim();

            const blockIdMatch = cleanFront.match(/(?:^|\s)\^([a-zA-Z0-9-]+)\s*$/m);
            let rawCardId: string;
            let front = cleanFront.trim();

            if (blockIdMatch) {
                rawCardId = `${deckId}::${blockIdMatch[1]}`;
                front = cleanFront.replace(/(?:^|\s)\^([a-zA-Z0-9-]+)\s*$/m, '').trim();
            } else {
                rawCardId = cyrb53hex(filePath + '::' + front);
            }

            const back = backPart.trim();
            if (!front || !back) continue;

            const cardId = this.uniqueCardId(rawCardId, newDeck);
            const context = breadcrumbs[block.startLine] ?? this.findCardContext(content, breadcrumbs, blockText);

            const card: Card = {
                id: cardId,
                deckId,
                filePath,
                type: isTypeIn ? 'typein' : 'basic',
                originalText: blockText,
                front,
                back,
                context,
                fsrsData: this.fsrsDataStore[cardId],
            };
            this.cards.set(cardId, card);
            newDeck.cardIds.add(cardId);
        }

        return inBasicCard;
    }

    private parseClozeCards(content: string, lines: string[], breadcrumbs: (string | undefined)[], filePath: string, deckId: string, newDeck: Deck, inBasicCard?: boolean[], ignoredLines?: boolean[]) {
        const nonBasicParagraphs: Array<{ text: string; startLine: number }> = [];
        let curParaLines: string[] = [];
        let curParaStart = -1;

        for (let i = 0; i < lines.length; i++) {
            if ((inBasicCard && inBasicCard[i]) || (ignoredLines && ignoredLines[i])) {
                if (curParaLines.length > 0) {
                    nonBasicParagraphs.push({ text: curParaLines.join('\n'), startLine: curParaStart });
                    curParaLines = [];
                    curParaStart = -1;
                }
                continue;
            }
            const line = lines[i];
            const trimmed = line.trim();
            if (!trimmed || /^---\s*(?:end|card-end|card)\s*---$/i.test(trimmed) || trimmed === '---') {
                if (curParaLines.length > 0) {
                    nonBasicParagraphs.push({ text: curParaLines.join('\n'), startLine: curParaStart });
                    curParaLines = [];
                    curParaStart = -1;
                }
            } else {
                if (curParaLines.length === 0) curParaStart = i;
                curParaLines.push(line);
            }
        }
        if (curParaLines.length > 0) {
            nonBasicParagraphs.push({ text: curParaLines.join('\n'), startLine: curParaStart });
        }

        for (const { text: paragraph, startLine } of nonBasicParagraphs) {
            const clozeRegex = /==c(\d+)::(.*?)==/gs;
            const clozes = [...paragraph.matchAll(clozeRegex)];

            if (clozes.length === 0) continue;

            const blockIdMatch = paragraph.match(/(?:^|\s)\^([a-zA-Z0-9-]+)\s*$/);
            const context = breadcrumbs[startLine] ?? this.findCardContext(content, breadcrumbs, paragraph);

            // Deduplicate cloze numbers (e.g. multiple ==c1::...== share the same card)
            const clozeNumbers = [...new Set(clozes.map(m => m[1]))];

            clozeNumbers.forEach(clozeNum => {
                let rawCardId: string;
                if (blockIdMatch) {
                    rawCardId = `${deckId}::${blockIdMatch[1]}-${clozeNum}`;
                } else {
                    rawCardId = cyrb53hex(`${filePath}::${paragraph}::${clozeNum}`);
                }
                const cardId = this.uniqueCardId(rawCardId, newDeck);

                const front = paragraph.replace(/==c(\d+)::(.*?)==/gs, (_match: string, num: string, body: string): string => {
                    const colonIdx = body.indexOf('::');
                    const answer = colonIdx !== -1 ? body.slice(0, colonIdx) : body;
                    const hint = colonIdx !== -1 ? body.slice(colonIdx + 2) : '';
                    if (num === clozeNum) {
                        return hint ? `[${hint}]` : '[...]';
                    }
                    return answer;
                }).trim();

                const back = paragraph.replace(/==c\d+::(.*?)==/gs, (_match: string, body: string): string => {
                    const colonIdx = body.indexOf('::');
                    return colonIdx !== -1 ? body.slice(0, colonIdx) : body;
                }).trim();

                const card: Card = {
                    id: cardId,
                    deckId,
                    filePath,
                    type: 'cloze',
                    originalText: paragraph,
                    front,
                    back,
                    context,
                    fsrsData: this.fsrsDataStore[cardId],
                };
                this.cards.set(cardId, card);
                newDeck.cardIds.add(cardId);
            });
        }
    }

    private dropDeckCards(deckId: string) {
        const deck = this.decks.get(deckId);
        if (!deck) return;
        deck.cardIds.forEach(cardId => this.cards.delete(cardId));
        this.decks.delete(deckId);
    }

    removeDeck(deckId: string, fullDelete: boolean = true) {
        const deck = this.decks.get(deckId);
        if (!deck) return;
        if (fullDelete) {
            this.runInBackground(() => this.removePath(deck.filePath), 'Failed to remove deck progress:');
        } else {
            this.fileMtimes.delete(deck.filePath);
            this.dropDeckCards(deckId);
        }
    }

    removePath(path: string): Promise<void> {
        return this.trackOperation(this.removePathProgress(path));
    }

    private async removePathProgress(path: string): Promise<void> {
        this.reviewRevision++;
        const matches = (filePath: string) => filePath === path || filePath.startsWith(`${path}/`);
        const ids = new Set<string>();
        for (const deck of this.decks.values()) {
            if (!matches(deck.filePath)) continue;
            for (const id of deck.cardIds) ids.add(id);
            this.fileMtimes.delete(deck.filePath);
            this.dropDeckCards(deck.id);
        }
        for (const filePath of this.noteReviews.keys()) {
            if (matches(filePath)) {
                ids.add(`note::${filePath}`);
                this.noteReviews.delete(filePath);
                this.fileMtimes.delete(filePath);
            }
        }
        for (const id of Object.keys(this.fsrsDataStore)) {
            if (id.startsWith('note::') && matches(id.slice(6))) ids.add(id);
        }
        for (const id of ids) delete this.fsrsDataStore[id];
        this.undoStack = this.undoStack.filter(entry => !matches(entry.card.filePath));
        await Promise.allSettled(this.backgroundTasks);
        try {
            if (this.pouchDB) {
                const removed = await this.pouchDB.deleteFileStates(path, [...ids]);
                for (const id of removed) delete this.fsrsDataStore[id];
            }
        } catch (error: unknown) {
            this.databaseError = getErrorMessage(error);
            this.showSaveFailure();
            throw error;
        } finally {
            this.reviewRevision++;
            await this.save();
        }
    }

    private collectCardIds(content: string, filePath: string): string[] {
        const normalized = content.replace(/\r\n/g, '\n');
        const deckId = this.getDeckId(filePath);
        const scratch: Deck = { id: deckId, title: '', filePath, cardIds: new Set(), stats: { new: 0, due: 0, learning: 0 } };
        const lines = normalized.split('\n');
        const breadcrumbs = this.buildHeadingBreadcrumbs(lines);
        const ignoredLines = this.computeIgnoredLines(lines);

        const realCards = this.cards;
        this.cards = new Map();
        try {
            const inBasicCard = this.parseBasicCards(normalized, lines, breadcrumbs, filePath, deckId, scratch, ignoredLines);
            this.parseSingleLineCards(lines, breadcrumbs, filePath, deckId, scratch, inBasicCard, ignoredLines);
            this.parseClozeCards(normalized, lines, breadcrumbs, filePath, deckId, scratch, inBasicCard, ignoredLines);
        } finally {
            this.cards = realCards;
        }
        return Array.from(scratch.cardIds);
    }

    private async rekeyRenamedFile(file: TFile, oldPath: string) {
        const renames: Array<{ oldId: string; newId: string; deckId: string; filePath: string }> = [];

        if (this.decks.has(this.getDeckId(oldPath))) {
            const content = await this.plugin.app.vault.read(file);
            const oldIds = this.collectCardIds(content, oldPath);
            const newIds = this.collectCardIds(content, file.path);
            const newDeckId = this.getDeckId(file.path);
            oldIds.forEach((oldId, i) => {
                const newId = newIds[i];
                if (!newId || newId === oldId || !this.fsrsDataStore[oldId] || this.fsrsDataStore[newId]) return;
                renames.push({ oldId, newId, deckId: newDeckId, filePath: file.path });
            });
        }

        const oldNoteKey = `note::${oldPath}`;
        const newNoteKey = `note::${file.path}`;
        if (this.noteReviews.delete(oldPath) && this.fsrsDataStore[oldNoteKey] && !this.fsrsDataStore[newNoteKey]) {
            renames.push({ oldId: oldNoteKey, newId: newNoteKey, deckId: '', filePath: file.path });
        }
        if (renames.length === 0) return;

        const idMap = new Map<string, string>();
        for (const { oldId, newId } of renames) {
            this.fsrsDataStore[newId] = this.fsrsDataStore[oldId];
            delete this.fsrsDataStore[oldId];
            idMap.set(oldId, newId);
        }
        for (const log of this.reviewHistory) {
            const newId = idMap.get(log.cardId);
            if (newId) log.cardId = newId;
        }
        for (const entry of this.undoStack) {
            const newId = idMap.get(entry.card.id);
            if (newId) {
                entry.card = { ...entry.card, id: newId, deckId: this.getDeckId(file.path), filePath: file.path };
            }
        }
        this.firstReviewAt = null;

        if (this.plugin.settings.usePouchDB && this.pouchDB) {
            await this.pouchDB.rekeyCards(renames);
        }
    }

    renameDeck(file: TFile, oldPath: string): Promise<void> {
        return this.trackOperation(this.renameDeckProgress(file, oldPath));
    }

    private async renameDeckProgress(file: TFile, oldPath: string): Promise<void> {
        this.reviewRevision++;
        await Promise.allSettled(this.backgroundTasks);
        const oldDeckId = this.getDeckId(oldPath);
        await this.rekeyRenamedFile(file, oldPath);
        this.removeDeck(oldDeckId, false);
        this.fileMtimes.delete(oldPath);
        await this.updateFile(file);
        await this.save();
    }

    recalculateAllDeckStats() {
        const now = new Date();
        for (const deck of this.decks.values()) {
            deck.stats = { new: 0, due: 0, learning: 0 };
            for (const cardId of deck.cardIds) {
                const card = this.cards.get(cardId);
                if (!card || card.deckId !== deck.id) continue;

                const fsrsData = this.fsrsDataStore[cardId];
                if (!fsrsData || fsrsData.state === State.New) {
                    deck.stats.new++;
                } else {
                    if (fsrsData.state === State.Learning || fsrsData.state === State.Relearning) deck.stats.learning++;
                    if (fsrsData.due <= now) deck.stats.due++;
                }
            }
        }
    }

    getDecks(): Deck[] {
        return Array.from(this.decks.values()).sort((a, b) => a.title.localeCompare(b.title));
    }

    getDeckFolders() {
        return buildDeckFolders(this.getDecks());
    }

    getDeckGroups() {
        const grouping = this.plugin.settings.dashboardGrouping ?? 'tag';
        const decks = this.getDecks();
        return grouping === 'tag' ? buildDeckTagGroups(decks) : buildDeckFolders(decks);
    }

    isDashboardFolderExpanded(path: string): boolean {
        return this.plugin.settings.expandedDashboardFolders?.includes(path) ?? false;
    }

    async setDashboardFolderExpanded(path: string, expanded: boolean): Promise<void> {
        const paths = new Set(this.plugin.settings.expandedDashboardFolders ?? []);
        if (expanded) paths.add(path);
        else paths.delete(path);
        this.plugin.settings.expandedDashboardFolders = [...paths];
        await this.plugin.saveSettings();
    }

    getAllCards(): Card[] {
        return Array.from(this.cards.values());
    }

    getReviewHistory(): ReviewLog[] {
        return this.reviewHistory;
    }

    getCardsByDeck(deckId: string): Card[] {
        const deck = this.decks.get(deckId);
        if (!deck) return [];
        return Array.from(deck.cardIds)
            .map(id => this.cards.get(id))
            .filter((card): card is Card => {
                return card !== undefined && card !== null && card.deckId === deckId;
            });
    }

    private getTodayLogs(): ReviewLog[] {
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);
        const start = todayStart.getTime();
        let i = this.reviewHistory.length;
        while (i > 0 && this.reviewHistory[i - 1].timestamp >= start) i--;
        return this.reviewHistory.slice(i);
    }

    private getFirstReviewAt(): Map<string, number> {
        if (!this.firstReviewAt) {
            const map = new Map<string, number>();
            for (const log of this.reviewHistory) {
                const seen = map.get(log.cardId);
                if (seen === undefined || log.timestamp < seen) map.set(log.cardId, log.timestamp);
            }
            this.firstReviewAt = map;
        }
        return this.firstReviewAt;
    }

    private getReviewedTodayCount(deckId: string): number {
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);
        const todayMs = todayStart.getTime();
        const firstReviewAt = this.getFirstReviewAt();
        const seen = new Set<string>();
        for (const log of this.getTodayLogs()) {
            if (this.cards.get(log.cardId)?.deckId !== deckId) continue;
            const first = firstReviewAt.get(log.cardId);
            if (first !== undefined && first >= todayMs) continue;
            seen.add(log.cardId);
        }
        return seen.size;
    }

    areSiblings(cardA: Card, cardB: Card): boolean {
        if (cardA.id === cardB.id) return false;
        if (cardA.filePath !== cardB.filePath) return false;

        if (cardA.originalText && cardB.originalText && cardA.originalText === cardB.originalText) {
            return true;
        }

        if (cardA.type === 'cloze' && cardB.type === 'cloze' && cardA.id.includes('::') && cardB.id.includes('::')) {
            const baseA = cardA.id.replace(/-\d+(?:~\d+)?$/, '');
            const baseB = cardB.id.replace(/-\d+(?:~\d+)?$/, '');
            if (baseA === baseB) return true;
        }

        return false;
    }

    isLeech(card: Card): boolean {
        const threshold = this.plugin.settings.leechThreshold ?? 8;
        if (threshold <= 0) return false;
        return (card.fsrsData?.lapses ?? 0) >= threshold;
    }

    getReviewQueue(deckId: string): Card[] {
        const deck = this.decks.get(deckId);
        if (!deck) return [];
        const now = new Date();
        const allCards = Array.from(deck.cardIds)
            .map(id => this.cards.get(id))
            .filter((card): card is Card => card !== undefined && card !== null && card.deckId === deckId);

        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);

        const firstReviewAt = this.getFirstReviewAt();

        const newIntroducedToday = allCards.filter(c => {
            const first = firstReviewAt.get(c.id);
            return first !== undefined && first >= todayStart.getTime();
        }).length;

        const dueCards = allCards.filter(c =>
            c.fsrsData && c.fsrsData.state !== State.New && c.fsrsData.due <= now
        )
            .sort((a, b) => a.fsrsData!.due.getTime() - b.fsrsData!.due.getTime());

        const newCards = allCards.filter(c =>
            !c.fsrsData || c.fsrsData.state === State.New
        );

        const deckMaxReviews = deck.settings?.reviewsPerDay ?? this.plugin.settings.reviewsPerDay;
        const deckMaxNew = deck.settings?.newCardsPerDay ?? this.plugin.settings.newCardsPerDay;

        const reviewsRemaining = Math.max(0, deckMaxReviews - this.getReviewedTodayCount(deckId));
        const newCardsRemaining = Math.max(0, deckMaxNew - newIntroducedToday);

        if (!this.plugin.settings.burySiblings) {
            return [
                ...dueCards.slice(0, reviewsRemaining),
                ...newCards.slice(0, newCardsRemaining),
            ];
        }

        const reviewedTodayCards = this.getTodayLogs()
            .map(l => this.cards.get(l.cardId))
            .filter((c): c is Card => c !== undefined);

        const selectedDue: Card[] = [];
        for (const card of dueCards) {
            if (selectedDue.length >= reviewsRemaining) break;
            if (reviewedTodayCards.some(s => this.areSiblings(card, s))) continue;
            if (selectedDue.some(q => this.areSiblings(card, q))) continue;
            selectedDue.push(card);
        }

        const selectedNew: Card[] = [];
        for (const card of newCards) {
            if (selectedNew.length >= newCardsRemaining) break;
            if (reviewedTodayCards.some(s => this.areSiblings(card, s))) continue;
            if (selectedDue.some(q => this.areSiblings(card, q))) continue;
            if (selectedNew.some(q => this.areSiblings(card, q))) continue;
            selectedNew.push(card);
        }

        return [...selectedDue, ...selectedNew];
    }

    getFolderReviewQueue(path: string): Card[] {
        if (path.startsWith('tag:')) {
            const tagKey = path.slice(4).toLowerCase();
            return this.getDecks()
                .filter(deck => {
                    const deckTag = (deck.groupTag?.replace(/^#/, '').trim() ?? '').toLowerCase();
                    return tagKey === '' ? deckTag === '' : deckTag === tagKey || deckTag.startsWith(`${tagKey}/`);
                })
                .flatMap(deck => this.getReviewQueue(deck.id));
        }
        return this.getDecks()
            .filter(deck => {
                const slash = deck.filePath.lastIndexOf('/');
                const folder = slash < 0 ? '' : deck.filePath.slice(0, slash);
                return path === '' ? folder === '' : folder === path || folder.startsWith(`${path}/`);
            })
            .flatMap(deck => this.getReviewQueue(deck.id));
    }

    getAllCardsForStudy(deckId: string): Card[] {
        const deck = this.decks.get(deckId);
        if (!deck) return [];
        const now = new Date();
        const allCards = Array.from(deck.cardIds)
            .map(id => this.cards.get(id))
            .filter((card): card is Card => card !== undefined && card !== null && card.deckId === deckId);
        const dueCards = allCards.filter(c =>
            c.fsrsData && c.fsrsData.state !== State.New && c.fsrsData.due <= now
        ).sort((a, b) => a.fsrsData!.due.getTime() - b.fsrsData!.due.getTime());
        const newCards = allCards.filter(c => !c.fsrsData || c.fsrsData.state === State.New);
        return [...dueCards, ...newCards];
    }

    canUndo(): boolean {
        return this.undoStack.length > 0;
    }

    undoLastRating(): Card | null {
        this.reviewRevision++;
        const entry = this.undoStack.pop();
        if (!entry) return null;
        const { card, previous, timestamp, gamification } = entry;

        let logIndex = -1;
        for (let i = this.reviewHistory.length - 1; i >= 0; i--) {
            if (this.reviewHistory[i].cardId === card.id && this.reviewHistory[i].timestamp === timestamp) {
                logIndex = i;
                break;
            }
        }
        if (logIndex >= 0) this.reviewHistory.splice(logIndex, 1);
        this.firstReviewAt = null;

        if (previous) {
            this.fsrsDataStore[card.id] = previous;
        } else {
            delete this.fsrsDataStore[card.id];
        }
        card.fsrsData = previous;
        const live = this.cards.get(card.id);
        if (live) live.fsrsData = previous;
        Object.assign(this.plugin.settings.gamification, gamification);

        if (this.plugin.settings.usePouchDB && this.pouchDB) {
            const db = this.pouchDB;
            this.runInBackground(
                () => previous ? db.saveCardState(card.id, card.deckId, card.filePath, previous) : db.deleteCardState(card.id),
                'Failed to restore card state:',
            );
            this.runInBackground(() => db.deleteReviewLog(card.id, timestamp), 'Failed to remove review log:');
        }
        this.saveInBackground();
        this.recalculateAllDeckStats();
        return card;
    }

    updateCard(card: Card, rating: Rating) {
        this.reviewRevision++;
        const now = new Date();
        const timestamp = this.nextLogTimestamp(now.getTime());
        this.undoStack.push({
            card,
            previous: this.fsrsDataStore[card.id],
            timestamp,
            gamification: { ...this.plugin.settings.gamification },
        });
        if (this.undoStack.length > 100) this.undoStack.shift();
        const fsrsCard: FSRSData = card.fsrsData ?? createEmptyCard<FSRSCard>(now);
        const fsrs = this.getFsrsForCard(card);
        const schedulingCards = fsrs.repeat(fsrsCard, now);
        const newFsrsData = schedulingCards[rating as Exclude<Rating, Rating.Manual>].card;
        this.fsrsDataStore[card.id] = newFsrsData;
        card.fsrsData = newFsrsData;

        const reviewLog: ReviewLog = { cardId: card.id, timestamp, rating };
        this.reviewHistory.push(reviewLog);
        reviewLog.xp = this.updateGamification(now, rating, newFsrsData);
        if (this.firstReviewAt && !this.firstReviewAt.has(card.id)) this.firstReviewAt.set(card.id, timestamp);

        if (this.plugin.settings.usePouchDB && this.pouchDB) {
            const db = this.pouchDB;
            this.runInBackground(() => db.saveCardState(card.id, card.deckId, card.filePath, newFsrsData), 'Failed to save card state:');
            this.runInBackground(() => db.addReviewLog(card.id, timestamp, rating, reviewLog.xp), 'Failed to save review log:');
        }

        this.saveInBackground();
    }

    private toLocalDateString(date: Date): string {
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    }

    private updateGamification(now: Date, rating: Rating, fsrsData: import('ts-fsrs').Card) {
        const g = this.plugin.settings.gamification;
        const today = this.toLocalDateString(now);

        // Streak
        if (g.lastReviewDate) {
            if (g.lastReviewDate !== today) {
                const prev = new Date(g.lastReviewDate + 'T12:00:00').getTime();
                const curr = new Date(today + 'T12:00:00').getTime();
                const diffDays = Math.round((curr - prev) / (1000 * 60 * 60 * 24));
                if (diffDays === 1) {
                    g.currentStreak++;
                } else if (diffDays > 1) {
                    g.currentStreak = 1;
                }
            }
        } else {
            g.currentStreak = 1;
        }
        g.lastReviewDate = today;
        if (g.currentStreak > g.longestStreak) {
            g.longestStreak = g.currentStreak;
        }

        // XP: base 10 × rating multiplier × interval multiplier (at least 1x)
        const ratingMult = rating === Rating.Again ? 1 : rating === Rating.Hard ? 2 : rating === Rating.Good ? 3 : 4;
        const intervalDays = Math.max(fsrsData.scheduled_days || 0, 1);
        const xpGained = Math.round(10 * ratingMult * Math.max(1, Math.min(intervalDays / 7, 3)));
        g.totalXp += xpGained;

        // Total cards reviewed
        g.totalCardsReviewed++;

        // Most reviews in a day
        const reviewsToday = this.getTodayLogs().length;
        if (reviewsToday > g.mostReviewsInDay) {
            g.mostReviewsInDay = reviewsToday;
        }
        return xpGained;
    }

    reconcileGamification() {
        if (!this.reviewHistory || this.reviewHistory.length === 0) return;

        const g = this.plugin.settings.gamification;
        g.totalCardsReviewed = Math.max(g.totalCardsReviewed, this.reviewHistory.length);

        const reviewsPerDay: Record<string, number> = {};
        let totalHistoricalXp = 0;

        for (const log of this.reviewHistory) {
            const dateStr = this.toLocalDateString(new Date(log.timestamp));
            reviewsPerDay[dateStr] = (reviewsPerDay[dateStr] || 0) + 1;

            const ratingMult = log.rating === Rating.Again ? 1 : log.rating === Rating.Hard ? 2 : log.rating === Rating.Good ? 3 : 4;
            totalHistoricalXp += log.xp ?? Math.round(10 * ratingMult);
        }

        if (g.totalXp === 0 && this.reviewHistory.length > 0) {
            g.totalXp = totalHistoricalXp;
        }

        let maxReviewsInDay = g.mostReviewsInDay;
        for (const count of Object.values(reviewsPerDay)) {
            if (count > maxReviewsInDay) maxReviewsInDay = count;
        }
        g.mostReviewsInDay = maxReviewsInDay;

        const uniqueDates = Object.keys(reviewsPerDay).sort();
        if (uniqueDates.length === 0) return;

        const dayDiff = (d1: string, d2: string): number => {
            const ms1 = new Date(d1 + 'T12:00:00').getTime();
            const ms2 = new Date(d2 + 'T12:00:00').getTime();
            return Math.round((ms2 - ms1) / (1000 * 60 * 60 * 24));
        };

        // Longest streak
        let longest = 1;
        let chain = 1;
        for (let i = 1; i < uniqueDates.length; i++) {
            if (dayDiff(uniqueDates[i - 1], uniqueDates[i]) === 1) {
                chain++;
                if (chain > longest) longest = chain;
            } else {
                chain = 1;
            }
        }
        if (longest > g.longestStreak) g.longestStreak = longest;

        // Current streak
        const now = new Date();
        const todayStr = this.toLocalDateString(now);
        const yesterday = new Date(now);
        yesterday.setDate(yesterday.getDate() - 1);
        const yesterdayStr = this.toLocalDateString(yesterday);

        const lastReviewDate = uniqueDates[uniqueDates.length - 1];
        g.lastReviewDate = lastReviewDate;

        if (lastReviewDate !== todayStr && lastReviewDate !== yesterdayStr) {
            g.currentStreak = 0;
        } else {
            let currentStreak = 1;
            for (let i = uniqueDates.length - 1; i > 0; i--) {
                if (dayDiff(uniqueDates[i - 1], uniqueDates[i]) === 1) {
                    currentStreak++;
                } else {
                    break;
                }
            }
            g.currentStreak = currentStreak;
        }

        if (g.currentStreak > g.longestStreak) g.longestStreak = g.currentStreak;
    }

    getGamificationStats(): Gamification {
        return { ...this.plugin.settings.gamification };
    }

    getNextReviewIntervals(card: Card): Record<number, string> {
        const now = new Date();
        const fsrsCard: FSRSData = card.fsrsData ?? createEmptyCard<FSRSCard>(now);
        const fsrs = this.getFsrsForCard(card);
        const schedulingCards = fsrs.repeat(fsrsCard, now);
        const formatInterval = (days: number): string => {
            if (days < 1) return '<1d';
            if (days < 30) return `${Math.round(days)}d`;
            if (days < 365) return `${(days / 30).toFixed(1)}m`;
            return `${(days / 365).toFixed(1)}y`;
        };
        return {
            [Rating.Again]: formatInterval(schedulingCards[Rating.Again].card.scheduled_days),
            [Rating.Hard]: formatInterval(schedulingCards[Rating.Hard].card.scheduled_days),
            [Rating.Good]: formatInterval(schedulingCards[Rating.Good].card.scheduled_days),
            [Rating.Easy]: formatInterval(schedulingCards[Rating.Easy].card.scheduled_days),
        };
    }

    getStats() {
        const now = new Date();
        const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
        const reviewsToday = this.reviewHistory.filter((log) => log.timestamp >= todayStart);
        const activity: number[] = Array.from({ length: 30 }, () => 0);

        this.reviewHistory.forEach((log) => {
            const logDate = new Date(log.timestamp);
            const logDayStart = new Date(logDate.getFullYear(), logDate.getMonth(), logDate.getDate()).getTime();
            const daysAgo = Math.round((todayStart - logDayStart) / (1000 * 60 * 60 * 24));
            if (daysAgo >= 0 && daysAgo < 30) {
                activity[29 - daysAgo]++;
            }
        });

        const forecast: number[] = Array.from({ length: 7 }, () => 0);
        let mature = 0;
        let learning = 0;
        let young = 0;
        let total = 0;

        for (const card of this.cards.values()) {
            const data = this.fsrsDataStore[card.id];
            if (!data || data.state === State.New) {
                continue;
            }

            total++;

            const dueDay = new Date(data.due.getFullYear(), data.due.getMonth(), data.due.getDate()).getTime();
            const daysForward = Math.max(0, Math.round((dueDay - todayStart) / (1000 * 60 * 60 * 24)));
            if (daysForward < 7) {
                forecast[daysForward]++;
            }

            if (data.state === State.Review) {
                if (data.stability >= 21) {
                    mature++;
                } else {
                    young++;
                }
            } else {
                learning++;
            }
        }

        return {
            reviewsToday: reviewsToday.length,
            activity,
            forecast,
            maturity: {
                mature,
                young,
                learning,
                new: this.cards.size - total,
            },
        };
    }

    getDetailedStats(): {
        reviewsToday: number;
        activity: number[];
        forecast: number[];
        maturity: { mature: number; young: number; learning: number; new: number };
        retentionCurve: { date: string; predicted: number; actual: number }[];
        heatmapData: { date: string; count: number }[];
        intervalBuckets: { label: string; count: number }[];
        perDeckStats: { name: string; new: number; due: number; learning: number }[];
    } {
        const base = this.getStats();
        const now = new Date();

        // Retention curve: replay review sequences to compute predicted R vs actual recall
        const dailyBuckets = new Map<string, { predictedSum: number; actualSum: number; count: number }>();
        const byCard = new Map<string, { timestamp: number; rating: Rating }[]>();
        for (const log of this.reviewHistory) {
            if (log.cardId.startsWith('note::')) continue;
            if (!byCard.has(log.cardId)) byCard.set(log.cardId, []);
            byCard.get(log.cardId)!.push({ timestamp: log.timestamp, rating: log.rating });
        }

        for (const reviews of byCard.values()) {
            reviews.sort((a, b) => a.timestamp - b.timestamp);
            let state: import('ts-fsrs').Card | null = null;

            for (let i = 0; i < reviews.length; i++) {
                const review = reviews[i];
                const dateKey = this.toLocalDateString(new Date(review.timestamp));

                if (!dailyBuckets.has(dateKey)) {
                    dailyBuckets.set(dateKey, { predictedSum: 0, actualSum: 0, count: 0 });
                }
                const bucket = dailyBuckets.get(dateKey)!;

                if (state && i > 0) {
                    const elapsedDays = (review.timestamp - reviews[i - 1].timestamp) / (1000 * 60 * 60 * 24);
                    const stability = state.stability;
                    const predictedR = Math.pow(1 + (Math.pow(0.9, 1 / -0.5) - 1) * Math.max(elapsedDays, 0) / Math.max(stability, 0.01), -0.5);
                    bucket.predictedSum += predictedR;
                } else {
                    bucket.predictedSum += 1;
                }

                const repeatCard: FSRSCard = state ?? createEmptyCard(new Date(review.timestamp));
                const schedulingCards = this.fsrs.repeat(repeatCard, new Date(review.timestamp));
                const rating = review.rating as Exclude<Rating, Rating.Manual>;
                state = schedulingCards[rating].card;

                const actualR = review.rating >= Rating.Good ? 1 : 0;
                bucket.actualSum += actualR;
                bucket.count++;
            }
        }

        const retentionCurve: { date: string; predicted: number; actual: number }[] = [];
        const sortedDates = [...dailyBuckets.keys()].sort().slice(-60);
        for (const date of sortedDates) {
            const b = dailyBuckets.get(date)!;
            retentionCurve.push({
                date,
                predicted: +(b.predictedSum / b.count).toFixed(3),
                actual: +(b.actualSum / b.count).toFixed(3),
            });
        }

        // Heatmap data: last 365 days
        const heatmapData: { date: string; count: number }[] = [];
        const dayCounts = new Map<string, number>();
        for (const log of this.reviewHistory) {
            const date = this.toLocalDateString(new Date(log.timestamp));
            dayCounts.set(date, (dayCounts.get(date) || 0) + 1);
        }
        for (let i = 364; i >= 0; i--) {
            const d = new Date(now);
            d.setDate(d.getDate() - i);
            const date = this.toLocalDateString(d);
            heatmapData.push({ date, count: dayCounts.get(date) || 0 });
        }

        // Interval distribution
        const intervalDeltas: number[] = [];
        for (const reviews of byCard.values()) {
            reviews.sort((a, b) => a.timestamp - b.timestamp);
            for (let i = 1; i < reviews.length; i++) {
                const deltaDays = (reviews[i].timestamp - reviews[i - 1].timestamp) / (1000 * 60 * 60 * 24);
                intervalDeltas.push(deltaDays);
            }
        }

        const buckets = [
            { max: 1, label: '<1d' },
            { max: 2, label: '1d' },
            { max: 3, label: '2d' },
            { max: 4, label: '3d' },
            { max: 7, label: '4-6d' },
            { max: 14, label: '1-2w' },
            { max: 30, label: '2-4w' },
            { max: Infinity, label: '>30d' },
        ];
        const intervalBuckets = buckets.map(b => ({ label: b.label, count: 0 }));
        for (const d of intervalDeltas) {
            for (let i = 0; i < buckets.length; i++) {
                if (d < buckets[i].max) {
                    intervalBuckets[i].count++;
                    break;
                }
            }
        }

        // Per-deck stats
        const perDeckStats = this.getDecks().map(d => ({
            name: d.title,
            new: d.stats.new,
            due: d.stats.due,
            learning: d.stats.learning,
        }));

        return {
            ...base,
            retentionCurve,
            heatmapData,
            intervalBuckets,
            perDeckStats,
        };
    }

    resetAllProgress(): Promise<void> {
        return this.trackOperation(this.resetProgress());
    }

    private async resetProgress(): Promise<void> {
        console.debug('Nuclear option: Resetting all card progress...');

        await Promise.allSettled(this.backgroundTasks);
        if (this.plugin.settings.usePouchDB && this.pouchDB) {
            await this.pouchDB.clearReviewProgress();
        }

        this.reviewRevision++;
        this.fsrsDataStore = {};
        this.reviewHistory = [];
        this.firstReviewAt = null;
        this.undoStack = [];
        this.plugin.settings.gamification = { ...DEFAULT_SETTINGS.gamification };

        for (const card of this.cards.values()) {
            card.fsrsData = undefined;
        }

        for (const note of this.noteReviews.values()) {
            note.fsrsData = undefined;
        }

        await this.save();

        this.recalculateAllDeckStats();

        console.debug('All progress has been reset');
    }

    getDueNotes(): NoteReviewData[] {
        const now = new Date();
        return Array.from(this.noteReviews.values())
            .filter(n => {
                const data = n.fsrsData;
                return !data || data.state === State.New || data.due <= now;
            })
            .sort((a, b) => {
                const aDue = a.fsrsData?.due?.getTime() ?? 0;
                const bDue = b.fsrsData?.due?.getTime() ?? 0;
                return aDue - bDue;
            });
    }

    getAllReviewNotes(): NoteReviewData[] {
        return Array.from(this.noteReviews.values());
    }

    rateNote(filePath: string, rating: Rating) {
        this.reviewRevision++;
        const now = new Date();
        const timestamp = this.nextLogTimestamp(now.getTime());
        const existing = this.noteReviews.get(filePath);
        const fsrsCard: FSRSData = existing?.fsrsData ?? createEmptyCard<FSRSCard>(now);
        const schedulingCards = this.fsrs.repeat(fsrsCard, now);
        const newFsrsData = schedulingCards[rating as Exclude<Rating, Rating.Manual>].card;

        const noteKey = `note::${filePath}`;
        this.fsrsDataStore[noteKey] = newFsrsData;
        this.noteReviews.set(filePath, { filePath, fsrsData: newFsrsData });

        const reviewLog: ReviewLog = { cardId: noteKey, timestamp, rating };
        this.reviewHistory.push(reviewLog);
        reviewLog.xp = this.updateGamification(now, rating, newFsrsData);

        if (this.plugin.settings.usePouchDB && this.pouchDB) {
            const db = this.pouchDB;
            this.runInBackground(() => db.saveCardState(noteKey, '', filePath, newFsrsData), 'Failed to save note review state:');
            this.runInBackground(() => db.addReviewLog(noteKey, timestamp, rating, reviewLog.xp), 'Failed to save note review log:');
        }

        this.saveInBackground();
    }
}
