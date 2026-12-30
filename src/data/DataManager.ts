import { FSRS, Rating, State, createEmptyCard, type Card as FSRSCard } from 'ts-fsrs';
import { Notice, TFile, type CachedMetadata } from 'obsidian';
import type { Card, Deck, DeckSettings, FSRSData, FSRSParameters, Gamification, NoteReviewData, PluginData, ReviewLog } from './types';
import { DEFAULT_SETTINGS, isRecord, cyrb53hex, LEGACY_DATABASE_NAME, getDocsWritten, getErrorMessage, buildAuthenticatedUrl, sanitizeErrorForDisplay, sanitizeUrlForDisplay } from './constants';
import { PouchDBManager } from '../database/PouchDBManager';
import { buildBackup, parseCard, parseReviewLogEntry, type BackupContent } from './backup';
import { buildDeckFolders, buildDeckTagGroups } from './deckFolders';

type FSRSFlashcardsPlugin = import('../plugin/main').FSRSFlashcardsPlugin;

function getErrorStatus(error: unknown): number | undefined {
    if (typeof error !== 'object' || error === null || !('status' in error)) return undefined;
    const status = (error as { status?: unknown }).status;
    return typeof status === 'number' ? status : undefined;
}

function matchCodeFenceStart(trimmed: string): { char: string; length: number } | null {
    const match = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
    if (!match) return null;
    const marker = match[1];
    const info = match[2] ?? '';
    if (marker[0] === '`' && info.includes('`')) return null;
    return { char: marker[0], length: marker.length };
}

function isClosingCodeFence(trimmed: string, fence: { char: string; length: number }): boolean {
    if (trimmed.length < fence.length || trimmed[0] !== fence.char) return false;
    for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i];
        if (ch !== fence.char) {
            for (let j = i; j < trimmed.length; j++) {
                if (trimmed[j] !== ' ' && trimmed[j] !== '\t') return false;
            }
            return i >= fence.length;
        }
    }
    return true;
}

function skipCodeOrMath(text: string, i: number): number | null {
    const ch = text[i];
    if (ch === '`') {
        let ticks = 1;
        while (text[i + ticks] === '`') ticks++;
        let j = i + ticks;
        while (j < text.length) {
            if (text[j] === '`') {
                let closeTicks = 1;
                while (text[j + closeTicks] === '`') closeTicks++;
                if (closeTicks === ticks) return j + closeTicks;
                j += closeTicks;
            } else {
                j++;
            }
        }
        return i + ticks;
    }
    if (ch === '$') {
        const isDouble = text[i + 1] === '$';
        const delim = isDouble ? '$$' : '$';
        const closeIdx = text.indexOf(delim, i + delim.length);
        if (closeIdx !== -1 && (isDouble || !text.slice(i + 1, closeIdx).includes('\n'))) {
            return closeIdx + delim.length;
        }
    }
    return null;
}

function findSeparatorOutsideCodeAndMath(text: string, sep: ':::' | '::'): number {
    let i = 0;
    while (i < text.length) {
        if (text[i] === '\\' && i + 1 < text.length) {
            i += 2;
            continue;
        }
        const jumped = skipCodeOrMath(text, i);
        if (jumped !== null) {
            i = jumped;
            continue;
        }
        if (text.startsWith(sep, i)) {
            if (sep === '::' && text[i + 2] === ':') {
                i += 3;
                continue;
            }
            return i;
        }
        i++;
    }
    return -1;
}

function parseClozeSpans(paragraph: string): Array<{ start: number; end: number; num: string; body: string }> {
    const spans: Array<{ start: number; end: number; num: string; body: string }> = [];
    let i = 0;
    while (i < paragraph.length) {
        if (paragraph[i] === '`' || paragraph[i] === '$') {
            const jumped = skipCodeOrMath(paragraph, i);
            if (jumped !== null) {
                i = jumped;
                continue;
            }
        }
        if (paragraph.startsWith('==c', i)) {
            const headerMatch = paragraph.slice(i).match(/^==c(\d+)::/);
            if (headerMatch) {
                let cursor = i + headerMatch[0].length;
                let closeIdx = -1;
                while (cursor < paragraph.length) {
                    if (paragraph[cursor] === '\\' && cursor + 1 < paragraph.length) {
                        cursor += 2;
                        continue;
                    }
                    if (paragraph[cursor] === '`' || paragraph[cursor] === '$') {
                        const jumped = skipCodeOrMath(paragraph, cursor);
                        if (jumped !== null) {
                            cursor = jumped;
                            continue;
                        }
                    }
                    if (paragraph[cursor] === '=' && paragraph[cursor + 1] === '=') {
                        closeIdx = cursor;
                        break;
                    }
                    cursor++;
                }
                if (closeIdx !== -1) {
                    spans.push({
                        start: i,
                        end: closeIdx + 2,
                        num: headerMatch[1],
                        body: paragraph.slice(i + headerMatch[0].length, closeIdx),
                    });
                    i = closeIdx + 2;
                    continue;
                }
            }
        }
        i++;
    }
    return spans;
}

function siblingKeysForCard(card: Card): string[] {
    const keys: string[] = [];
    if (card.originalText) {
        keys.push(`t:${card.filePath}\0${card.originalText}`);
    }
    if (card.type === 'cloze' && card.id.includes('::')) {
        keys.push(`c:${card.filePath}\0${card.id.replace(/-\d+(?:~\d+)?$/, '')}`);
    }
    return keys;
}

type DetailedStatsCache = {
    reviewRevision: number;
    fsrsKey: string;
    dayKey: string;
    retentionCurve: { date: string; predicted: number; actual: number }[];
    heatmapData: { date: string; count: number }[];
    intervalBuckets: { label: string; count: number }[];
};

export class DataManager {
    private plugin: FSRSFlashcardsPlugin;
    private fsrs: FSRS;
    private fsrsByRetention = new Map<number, FSRS>();
    private decks: Map<string, Deck> = new Map();
    private cards: Map<string, Card> = new Map();
    private fsrsDataStore: Record<string, FSRSData> = {};
    private noteReviews: Map<string, NoteReviewData> = new Map();
    private reviewHistory: ReviewLog[] = [];
    private pouchDB: PouchDBManager | null = null;
    private migrationCompleted: boolean = false;
    private isLoaded: boolean = false;
    private loadPromise: Promise<void> | null = null;
    private fileMtimes: Map<string, number> = new Map();
    private indexedEmptyDecks = new Set<string>();
    private fileUpdateLocks = new Map<string, Promise<boolean>>();
    private indexQueue: Promise<void> = Promise.resolve();
    private firstReviewAt: Map<string, number> | null = null;
    private undoStack: Array<{ card: Card; previous: FSRSData | undefined; timestamp: number; gamification: Gamification }> = [];
    private backgroundTasks = new Set<Promise<unknown>>();
    private pouchQueue: Promise<void> = Promise.resolve();
    private maintenanceQueue: Promise<void> = Promise.resolve();
    private saveQueue: Promise<void> = Promise.resolve();
    private syncRefreshQueue: Promise<void> | null = null;
    private syncRevision = 0;
    private reviewRevision = 0;
    private lastLogTimestamp = 0;
    private saveError: string | null = null;
    private databaseError: string | null = null;
    private saveFailureNotice: Notice | null = null;
    private dashboardScrollTop = 0;
    private detailedStatsCache: DetailedStatsCache | null = null;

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

    private enqueuePouch<T>(task: () => Promise<T>): Promise<T> {
        const pending = this.pouchQueue.then(task);
        this.pouchQueue = pending.then(() => undefined, () => undefined);
        return this.trackOperation(pending);
    }

    private enqueueMaintenance<T>(task: () => Promise<T>): Promise<T> {
        const pending = this.maintenanceQueue.then(async () => {
            await this.ensureLoadedIfPending();
            await this.pouchQueue;
            return task();
        });
        this.maintenanceQueue = pending.then(() => undefined, () => undefined);
        return this.trackOperation(pending);
    }

    private async ensureLoadedIfPending(): Promise<void> {
        if (!this.isLoaded && this.loadPromise) {
            await this.loadPromise.catch(() => {});
        }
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
                console.error('Failed to initialize sync:', sanitizeErrorForDisplay(error));
                new Notice(`Sync initialization failed: ${sanitizeErrorForDisplay(error)}`);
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
        while (this.backgroundTasks.size > 0 || this.syncRefreshQueue) {
            const pending: Promise<unknown>[] = [...this.backgroundTasks];
            if (this.syncRefreshQueue) pending.push(this.syncRefreshQueue);
            await Promise.allSettled(pending);
        }
        await this.maintenanceQueue;
        await this.pouchQueue;
        await this.saveQueue;
        if (this.pouchDB) {
            await this.pouchDB.close();
        }
    }

    load(): Promise<void> {
        if (this.loadPromise) return this.loadPromise;
        this.loadPromise = this.performLoad();
        return this.loadPromise;
    }

    private async performLoad(): Promise<void> {
        let restorePouchDB = false;
        if (this.plugin.settings.usePouchDB && this.pouchDB) {
            await this.loadFromPouchDB();
            if (Object.keys(this.fsrsDataStore).length === 0 && this.reviewHistory.length === 0) {
                const hasHistory = typeof this.pouchDB.hasDocumentHistory === 'function'
                    ? await this.pouchDB.hasDocumentHistory()
                    : false;
                if (!hasHistory) {
                    await this.loadFromLegacyJSON();
                    restorePouchDB = Object.keys(this.fsrsDataStore).length > 0 || this.reviewHistory.length > 0;
                }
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
            await this.ensureLoadedIfPending();
            if (!this.pouchDB) return;
            for (;;) {
                await this.maintenanceQueue;
                await this.pouchQueue;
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
                const prevG = this.plugin.settings.gamification;
                const totalXp = Math.max(0, prevG.totalXp + gained - removed);
                this.fsrsDataStore = states;
                this.reviewHistory = logs.slice().sort((a, b) => a.timestamp - b.timestamp);
                this.firstReviewAt = null;
                this.detailedStatsCache = null;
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
        const validatedCards: Record<string, FSRSData> = {};
        if (isRecord(data?.cardData)) {
            for (const [cardId, rawCard] of Object.entries(data.cardData)) {
                const parsed = parseCard(rawCard);
                if (parsed) {
                    validatedCards[cardId] = parsed;
                } else {
                    console.warn(`Skipping malformed card state in legacy data: ${cardId}`);
                }
            }
        }
        this.fsrsDataStore = validatedCards;
        const validatedHistory: ReviewLog[] = [];
        if (Array.isArray(data?.reviewHistory)) {
            for (const entry of data.reviewHistory) {
                const parsed = parseReviewLogEntry(entry);
                if (parsed) validatedHistory.push(parsed);
            }
        }
        this.reviewHistory = validatedHistory.sort((a, b) => a.timestamp - b.timestamp);
        this.firstReviewAt = null;
        this.detailedStatsCache = null;
    }

    save(): Promise<void> {
        const s = this.plugin.settings;
        const snapshot: PluginData = {
            settings: {
                ...s,
                fsrsParams: {
                    ...s.fsrsParams,
                    w: [...s.fsrsParams.w],
                },
                gamification: { ...s.gamification },
            },
            cardData: { ...this.fsrsDataStore },
            reviewHistory: this.reviewHistory.slice(),
        };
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
        return this.enqueueMaintenance(() => this.retrySaveProgress());
    }

    private async retrySaveProgress(): Promise<void> {
        if (this.databaseError && this.pouchDB) {
            const states = Object.entries(this.fsrsDataStore).map(([cardId, fsrs]) => {
                const card = this.cards.get(cardId);
                return { cardId, fsrs, deckId: card?.deckId ?? '', filePath: card?.filePath ?? (cardId.startsWith('note::') ? cardId.slice(6) : '') };
            });
            await this.enqueuePouch(() => this.pouchDB!.replaceReviewProgress(states, this.reviewHistory));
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
        return this.enqueueMaintenance(() => this.importBackupProgress(content));
    }

    private async importBackupProgress(content: BackupContent): Promise<{ cards: number; matched: number; reviews: number; skipped: number }> {
        this.reviewRevision++;
        this.detailedStatsCache = null;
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
            this.detailedStatsCache = null;
            this.firstReviewAt = null;
            this.reviewHistory = [...this.reviewHistory, ...logs].sort((a, b) => a.timestamp - b.timestamp);
        }

        const g = content.gamification;
        if (g && g.totalCardsReviewed > this.plugin.settings.gamification.totalCardsReviewed) {
            Object.assign(this.plugin.settings.gamification, g);
        }
        this.reconcileGamification();

        if (this.plugin.settings.usePouchDB && this.pouchDB) {
            await this.enqueuePouch(() => this.pouchDB!.importData(states, logs));
        }
        await this.save();
        this.recalculateAllDeckStats();
        return { cards: states.length, matched, reviews: logs.length, skipped: content.skipped };
    }

    updateFsrsParameters(params: FSRSParameters) {
        this.fsrs = new FSRS(params);
        this.fsrsByRetention.clear();
        this.detailedStatsCache = null;
    }

    buildIndex(): Promise<void> {
        const pending = this.indexQueue.then(async () => {
            console.debug('FSRS: Building index...');
            this.decks.clear();
            this.cards.clear();
            this.noteReviews.clear();
            this.fileMtimes.clear();
            this.indexedEmptyDecks.clear();
            for (const file of this.plugin.app.vault.getMarkdownFiles()) {
                try {
                    await this.updateFile(file);
                } catch (error: unknown) {
                    console.error(`Failed to index file ${file.path}:`, error);
                }
            }
            this.recalculateAllDeckStats();
            console.debug(`FSRS: Index complete. Found ${this.decks.size} decks and ${this.cards.size} cards.`);
        });
        this.indexQueue = pending.catch(() => {});
        return pending;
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
                const parts = trimmed.includes(',') ? trimmed.split(',') : trimmed.split(/\s+/);
                for (let i = 0; i < parts.length; i++) {
                    const p = parts[i].trim();
                    if (p === bareTag || p === hashTag) return true;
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

    private findFrontmatterEnd(lines: string[]): number {
        if (lines.length === 0 || lines[0].trim() !== '---') return -1;
        for (let i = 1; i < lines.length; i++) {
            const trimmed = lines[i].trim();
            if (trimmed === '---' || trimmed === '...') return i;
        }
        return -1;
    }

    private findMathBlockEnd(lines: string[], startLine: number): number {
        for (let i = startLine + 1; i < lines.length; i++) {
            const trimmed = lines[i].trim();
            if (trimmed === '$$' || trimmed.endsWith('$$')) return i;
        }
        return -1;
    }

    private buildHeadingBreadcrumbs(lines: string[]): (string | undefined)[] {
        const breadcrumbs = new Array<string | undefined>(lines.length);
        const headingStack: string[] = [];
        const frontmatterEnd = this.findFrontmatterEnd(lines);
        let inCodeFence: { char: string; length: number } | null = null;

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const trimmed = line.trim();

            if (i <= frontmatterEnd) {
                breadcrumbs[i] = undefined;
                continue;
            }

            if (inCodeFence) {
                if (isClosingCodeFence(trimmed, inCodeFence)) {
                    inCodeFence = null;
                }
                breadcrumbs[i] = headingStack.length > 0 ? headingStack.join(' > ') : undefined;
                continue;
            }

            const fenceStart = matchCodeFenceStart(trimmed);
            if (fenceStart) {
                inCodeFence = fenceStart;
                breadcrumbs[i] = headingStack.length > 0 ? headingStack.join(' > ') : undefined;
                continue;
            }

            const headingMatch = line.match(/^(#{1,6})\s+(.+)/);
            if (headingMatch) {
                const level = headingMatch[1].length;
                const text = headingMatch[2].trim();
                while (headingStack.length >= level) {
                    headingStack.pop();
                }
                headingStack.push(text);
            }

            breadcrumbs[i] = headingStack.length > 0 ? headingStack.join(' > ') : undefined;
        }

        return breadcrumbs;
    }

    updateFile(file: TFile): Promise<boolean> {
        const path = file.path;
        const previous = this.fileUpdateLocks.get(path) ?? Promise.resolve(false);
        const next = previous.catch(() => false).then(() => this.performUpdateFile(file));
        this.fileUpdateLocks.set(path, next);
        void next.finally(() => {
            if (this.fileUpdateLocks.get(path) === next) {
                this.fileUpdateLocks.delete(path);
            }
        });
        return next;
    }

    private async performUpdateFile(file: TFile): Promise<boolean> {
        const deckId = this.getDeckId(file.path);
        const cache = this.plugin.app.metadataCache.getFileCache(file);
        const deckTag = `#${this.plugin.settings.deckTag}`;
        const reviewTag = '#review';

        const isDeck = this.hasTag(cache, deckTag);
        const isReview = this.hasTag(cache, reviewTag);

        const hadDeck = this.decks.has(deckId);
        const wasDeckNote = hadDeck || this.indexedEmptyDecks.has(file.path);
        const hadReview = this.noteReviews.has(file.path);

        if (!isDeck && !isReview) {
            if (!wasDeckNote && !hadReview) {
                return false;
            }
            if (hadDeck) this.removeDeck(deckId, false);
            this.indexedEmptyDecks.delete(file.path);
            if (hadReview) this.noteReviews.delete(file.path);
            this.fileMtimes.delete(file.path);
            return true;
        }

        const currentMtime = file.stat?.mtime ?? 0;
        const previousMtime = this.fileMtimes.get(file.path);
        if (currentMtime > 0 && previousMtime === currentMtime && (wasDeckNote === isDeck) && (hadReview === isReview)) {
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
            const multilineClozeLines = this.computeMultilineClozeLines(lines, inBasicCard, ignoredLines);
            this.parseSingleLineCards(lines, breadcrumbs, file.path, deckId, newDeck, inBasicCard, ignoredLines, multilineClozeLines);
            this.parseClozeCards(content, lines, breadcrumbs, file.path, deckId, newDeck, inBasicCard, ignoredLines);

            if (newDeck.cardIds.size > 0) {
                this.decks.set(deckId, newDeck);
                this.indexedEmptyDecks.delete(file.path);
            } else {
                this.indexedEmptyDecks.add(file.path);
            }
            stateChanged = true;
        } else if (wasDeckNote) {
            if (hadDeck) this.removeDeck(deckId, false);
            this.indexedEmptyDecks.delete(file.path);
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
            let cached = this.fsrsByRetention.get(retention);
            if (!cached) {
                cached = new FSRS({
                    ...this.plugin.settings.fsrsParams,
                    request_retention: retention,
                });
                this.fsrsByRetention.set(retention, cached);
            }
            return cached;
        }
        return this.fsrs;
    }

    private computeIgnoredLines(lines: string[]): boolean[] {
        const ignored = new Array<boolean>(lines.length).fill(false);
        const frontmatterEnd = this.findFrontmatterEnd(lines);
        let inCodeFence: { char: string; length: number } | null = null;
        let mathEndLine = -1;

        for (let i = 0; i < lines.length; i++) {
            const trimmed = lines[i].trim();

            if (i <= frontmatterEnd) {
                ignored[i] = true;
                continue;
            }

            if (inCodeFence) {
                ignored[i] = true;
                if (isClosingCodeFence(trimmed, inCodeFence)) {
                    inCodeFence = null;
                }
                continue;
            }

            const fenceStart = matchCodeFenceStart(trimmed);
            if (fenceStart) {
                inCodeFence = fenceStart;
                ignored[i] = true;
                continue;
            }

            if (i <= mathEndLine) {
                ignored[i] = true;
                continue;
            }

            if (trimmed.startsWith('$$')) {
                const closeInSameLine = trimmed.indexOf('$$', 2);
                if (closeInSameLine !== -1) {
                    // Only ignore standalone $$...$$ display math lines; preserve card lines like $$E=mc^2$$::Energy
                    if (closeInSameLine === trimmed.length - 2) {
                        ignored[i] = true;
                    }
                } else {
                    const end = this.findMathBlockEnd(lines, i);
                    if (end !== -1) {
                        ignored[i] = true;
                        mathEndLine = end;
                    }
                }
            }
        }

        return ignored;
    }

    private computeMultilineClozeLines(lines: string[], inBasicCard: boolean[], ignoredLines: boolean[]): boolean[] {
        const clozeLine = new Array<boolean>(lines.length).fill(false);
        let paraLines: number[] = [];
        const flush = () => {
            if (paraLines.length === 0) return;
            const text = paraLines.map((idx) => lines[idx]).join('\n');
            const spans = parseClozeSpans(text);
            if (spans.length > 0) {
                const lineOffsets: number[] = [];
                let offset = 0;
                for (const idx of paraLines) {
                    lineOffsets.push(offset);
                    offset += lines[idx].length + 1;
                }
                for (const span of spans) {
                    let startPos = 0;
                    let endPos = 0;
                    for (let k = 0; k < lineOffsets.length; k++) {
                        if (lineOffsets[k] <= span.start) startPos = k;
                        if (lineOffsets[k] < span.end) endPos = k;
                    }
                    if (endPos > startPos) {
                        for (let k = startPos; k <= endPos; k++) {
                            clozeLine[paraLines[k]] = true;
                        }
                    }
                }
            }
            paraLines = [];
        };

        for (let i = 0; i < lines.length; i++) {
            const trimmed = lines[i].trim();
            if (inBasicCard[i] || ignoredLines[i] || !trimmed || /^---\s*(?:end|card-end|card)\s*---$/i.test(trimmed) || trimmed === '---') {
                flush();
            } else {
                paraLines.push(i);
            }
        }
        flush();
        return clozeLine;
    }

    private uniqueCardId(baseId: string, newDeck: Deck): string {
        if (!newDeck.cardIds.has(baseId)) return baseId;
        let suffix = 2;
        while (newDeck.cardIds.has(`${baseId}~${suffix}`)) suffix++;
        return `${baseId}~${suffix}`;
    }

    private parseSingleLineCards(
        lines: string[],
        breadcrumbs: (string | undefined)[],
        filePath: string,
        deckId: string,
        newDeck: Deck,
        inBasicCard?: boolean[],
        ignoredLines?: boolean[],
        multilineClozeLines?: boolean[],
    ) {
        for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
            if (inBasicCard && inBasicCard[lineIdx]) continue;
            if (ignoredLines && ignoredLines[lineIdx]) continue;
            if (multilineClozeLines && multilineClozeLines[lineIdx]) continue;
            const line = lines[lineIdx];
            const trimmed = line.trim();
            if (!trimmed) continue;

            // Skip lines that are part of card delimiters
            if (trimmed.startsWith('---card---') || trimmed.startsWith('---end---') || trimmed.startsWith('---card-end---') || trimmed === '---') continue;

            // Skip lines that contain cloze syntax (==c#::)
            if (/==c\d+::/.test(trimmed)) continue;

            const reversedIdxCheck = findSeparatorOutsideCodeAndMath(trimmed, ':::');
            const basicIdxCheck = reversedIdxCheck === -1 ? findSeparatorOutsideCodeAndMath(trimmed, '::') : -1;
            if (reversedIdxCheck === -1 && basicIdxCheck === -1) continue;

            // Extract optional block ID from end of line: ^identifier
            const blockIdMatch = trimmed.match(/\s+\^([a-zA-Z0-9-]+)\s*$/);
            const blockId = blockIdMatch ? blockIdMatch[1] : null;
            let cardText = blockIdMatch ? trimmed.slice(0, blockIdMatch.index).trim() : trimmed;

            // Detect ?type flag at end/start and strip it
            const isTypeIn = /(?:^|\s)\?type(?:\s|$)/.test(cardText);
            cardText = cardText.replace(/(?:^|\s)\?type(?=\s|$)/g, ' ').trim();

            // Reversed single-line: Q:::A (matched outside inline code & math spans)
            const reversedIdx = findSeparatorOutsideCodeAndMath(cardText, ':::');
            if (reversedIdx > 0) {
                const front = cardText.slice(0, reversedIdx).trim();
                const back = cardText.slice(reversedIdx + 3).trim();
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

            // Basic single-line: Q::A (matched outside inline code & math spans)
            const basicIdx = findSeparatorOutsideCodeAndMath(cardText, '::');
            if (basicIdx > 0) {
                const front = cardText.slice(0, basicIdx).trim();
                const back = cardText.slice(basicIdx + 2).trim();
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
            const isIgnored = Boolean(ignoredLines && ignoredLines[i]);

            if (isIgnored) {
                if (currentStart !== -1) {
                    inBasicCard[i] = true;
                    currentCardLines.push(line);
                }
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
            const firstLine = block.lines[0] ?? '';
            const match = firstLine.match(/^[ \t]*---\s*card\s*---[ \t]*(.*)$/i);
            if (!match) continue;

            let afterCardHeader = match[1].trim();
            let headerBlockId: string | null = null;
            const headerIdMatch = afterCardHeader.match(/(?:^|\s)\^([a-zA-Z0-9-]+)\s*$/);
            if (headerIdMatch) {
                headerBlockId = headerIdMatch[1];
                afterCardHeader = afterCardHeader.slice(0, headerIdMatch.index).trim();
            }

            const bodyLines = block.lines.slice(1);
            if (bodyLines.length > 0 && /^[ \t]*---\s*(?:end|card-end)\s*---[ \t]*$/i.test(bodyLines[bodyLines.length - 1])) {
                bodyLines.pop();
            }
            if (afterCardHeader) bodyLines.unshift(afterCardHeader);

            let dividerLineIdx = -1;
            let fence: { char: string; length: number } | null = null;
            for (let k = 0; k < bodyLines.length; k++) {
                const t = bodyLines[k].trim();
                if (fence) {
                    if (isClosingCodeFence(t, fence)) fence = null;
                    continue;
                }
                const startFence = matchCodeFenceStart(t);
                if (startFence) {
                    fence = startFence;
                    continue;
                }
                if (t === '---') {
                    dividerLineIdx = k;
                    break;
                }
            }
            if (dividerLineIdx === -1) continue;

            const frontPart = bodyLines.slice(0, dividerLineIdx).join('\n');
            const backPart = bodyLines.slice(dividerLineIdx + 1).join('\n');

            const isTypeIn = /(?:^|\s)\?type(?:\s|$)/.test(frontPart);
            const cleanFront = frontPart.replace(/(?:^|\s)\?type(?=\s|$)/g, ' ').trim();

            const blockIdMatch = headerBlockId ? null : cleanFront.match(/(?:^|\s)\^([a-zA-Z0-9-]+)\s*$/);
            const resolvedBlockId = headerBlockId ?? (blockIdMatch ? blockIdMatch[1] : null);
            let rawCardId: string;
            let front = cleanFront;

            if (resolvedBlockId) {
                rawCardId = `${deckId}::${resolvedBlockId}`;
                if (blockIdMatch) {
                    front = cleanFront.slice(0, blockIdMatch.index).trim();
                }
            } else {
                rawCardId = cyrb53hex(filePath + '::' + front);
            }

            const back = backPart.trim();
            if (!front || !back) continue;

            const cardId = this.uniqueCardId(rawCardId, newDeck);
            const context = breadcrumbs[block.startLine];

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
            const spans = parseClozeSpans(paragraph);

            if (spans.length === 0) continue;

            const blockIdMatch = paragraph.match(/(?:^|\s)\^([a-zA-Z0-9-]+)\s*$/);
            const context = breadcrumbs[startLine];

            // Deduplicate cloze numbers (e.g. multiple ==c1::...== share the same card)
            const clozeNumbers = [...new Set(spans.map(s => s.num))];

            clozeNumbers.forEach(clozeNum => {
                let rawCardId: string;
                if (blockIdMatch) {
                    rawCardId = `${deckId}::${blockIdMatch[1]}-${clozeNum}`;
                } else {
                    rawCardId = cyrb53hex(`${filePath}::${paragraph}::${clozeNum}`);
                }
                const cardId = this.uniqueCardId(rawCardId, newDeck);

                let frontOut = '';
                let backOut = '';
                let cursor = 0;
                for (const span of spans) {
                    const plain = paragraph.slice(cursor, span.start);
                    frontOut += plain;
                    backOut += plain;
                    const colonIdx = findSeparatorOutsideCodeAndMath(span.body, '::');
                    const answer = colonIdx !== -1 ? span.body.slice(0, colonIdx) : span.body;
                    const hint = colonIdx !== -1 ? span.body.slice(colonIdx + 2) : '';
                    frontOut += span.num === clozeNum ? (hint ? `[${hint}]` : '[...]') : answer;
                    backOut += answer;
                    cursor = span.end;
                }
                frontOut += paragraph.slice(cursor);
                backOut += paragraph.slice(cursor);
                const front = frontOut.trim();
                const back = backOut.trim();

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
            void this.removePath(deck.filePath).catch((error: unknown) => {
                console.error('Failed to remove deck progress:', error);
                this.databaseError = getErrorMessage(error);
                this.showSaveFailure();
            });
        } else {
            this.fileMtimes.delete(deck.filePath);
            this.indexedEmptyDecks.delete(deck.filePath);
            this.dropDeckCards(deckId);
        }
    }

    removePath(path: string): Promise<void> {
        return this.enqueueMaintenance(() => this.removePathProgress(path));
    }

    private async removePathProgress(path: string): Promise<void> {
        this.reviewRevision++;
        this.detailedStatsCache = null;
        const matches = (filePath: string) => filePath === path || filePath.startsWith(`${path}/`);
        const ids = new Set<string>();
        for (const deck of this.decks.values()) {
            if (!matches(deck.filePath)) continue;
            for (const id of deck.cardIds) ids.add(id);
            this.fileMtimes.delete(deck.filePath);
            this.indexedEmptyDecks.delete(deck.filePath);
            this.dropDeckCards(deck.id);
        }
        for (const indexedPath of this.indexedEmptyDecks) {
            if (matches(indexedPath)) {
                this.indexedEmptyDecks.delete(indexedPath);
                this.fileMtimes.delete(indexedPath);
            }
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
        try {
            if (this.pouchDB) {
                const db = this.pouchDB;
                const removed = await this.enqueuePouch(() => db.deleteFileStates(path, [...ids]));
                for (const id of removed) delete this.fsrsDataStore[id];
            }
        } catch (error: unknown) {
            this.databaseError = getErrorMessage(error);
            this.showSaveFailure();
            throw error;
        } finally {
            this.reviewRevision++;
            this.detailedStatsCache = null;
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
        const oldDeckId = this.getDeckId(oldPath);

        if (this.decks.has(oldDeckId)) {
            const content = await this.plugin.app.vault.read(file);
            const oldIds = this.collectCardIds(content, oldPath);
            const newIds = this.collectCardIds(content, file.path);
            const newDeckId = this.getDeckId(file.path);
            const newBySuffix = new Map<string, string>();
            for (const nid of newIds) {
                if (nid.startsWith(`${newDeckId}::`)) {
                    newBySuffix.set(nid.slice(newDeckId.length), nid);
                }
            }
            oldIds.forEach((oldId, i) => {
                const matchedBySuffix = oldId.startsWith(`${oldDeckId}::`)
                    ? newBySuffix.get(oldId.slice(oldDeckId.length))
                    : undefined;
                const newId = matchedBySuffix ?? newIds[i];
                if (!newId || newId === oldId || !this.fsrsDataStore[oldId]) return;
                const existingTarget = this.fsrsDataStore[newId];
                const sourceLast = this.fsrsDataStore[oldId].last_review?.getTime() ?? -1;
                const targetLast = existingTarget?.last_review?.getTime() ?? -1;
                if (existingTarget && targetLast > sourceLast) return;
                renames.push({ oldId, newId, deckId: newDeckId, filePath: file.path });
            });
        }

        const oldNoteKey = `note::${oldPath}`;
        const newNoteKey = `note::${file.path}`;
        if (this.noteReviews.delete(oldPath) && this.fsrsDataStore[oldNoteKey]) {
            const existingTarget = this.fsrsDataStore[newNoteKey];
            const sourceLast = this.fsrsDataStore[oldNoteKey].last_review?.getTime() ?? -1;
            const targetLast = existingTarget?.last_review?.getTime() ?? -1;
            if (!existingTarget || targetLast <= sourceLast) {
                renames.push({ oldId: oldNoteKey, newId: newNoteKey, deckId: '', filePath: file.path });
            }
        }
        if (renames.length === 0) return;

        const idMap = new Map<string, string>();
        for (const { oldId, newId } of renames) {
            this.fsrsDataStore[newId] = this.fsrsDataStore[oldId];
            delete this.fsrsDataStore[oldId];
            idMap.set(oldId, newId);
        }
        this.reviewHistory = this.reviewHistory.map((log) => {
            const newId = idMap.get(log.cardId);
            return newId ? { ...log, cardId: newId } : log;
        });
        for (const entry of this.undoStack) {
            const newId = idMap.get(entry.card.id);
            if (newId) {
                entry.card = { ...entry.card, id: newId, deckId: this.getDeckId(file.path), filePath: file.path };
            }
        }
        this.firstReviewAt = null;
        this.detailedStatsCache = null;

        if (this.plugin.settings.usePouchDB && this.pouchDB) {
            const db = this.pouchDB;
            await this.enqueuePouch(() => db.rekeyCards(renames));
        }
    }

    renameDeck(file: TFile, oldPath: string): Promise<void> {
        return this.enqueueMaintenance(() => this.renameDeckProgress(file, oldPath));
    }

    private async renameDeckProgress(file: TFile, oldPath: string): Promise<void> {
        this.reviewRevision++;
        this.detailedStatsCache = null;
        const oldDeckId = this.getDeckId(oldPath);
        try {
            await this.rekeyRenamedFile(file, oldPath);
        } catch (error: unknown) {
            this.databaseError = getErrorMessage(error);
            this.showSaveFailure();
            throw error;
        } finally {
            this.removeDeck(oldDeckId, false);
            this.fileMtimes.delete(oldPath);
            this.indexedEmptyDecks.delete(oldPath);
            await this.updateFile(file);
            await this.save();
        }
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

    private getTodayLogs(todayStartMs?: number): ReviewLog[] {
        let start = todayStartMs;
        if (start === undefined) {
            const todayStart = new Date();
            todayStart.setHours(0, 0, 0, 0);
            start = todayStart.getTime();
        }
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

    private getReviewedTodayCount(deckId: string, todayMs?: number, todayLogs?: ReviewLog[]): number {
        let startMs = todayMs;
        if (startMs === undefined) {
            const todayStart = new Date();
            todayStart.setHours(0, 0, 0, 0);
            startMs = todayStart.getTime();
        }
        const logs = todayLogs ?? this.getTodayLogs(startMs);
        const firstReviewAt = this.getFirstReviewAt();
        const seen = new Set<string>();
        for (const log of logs) {
            if (this.cards.get(log.cardId)?.deckId !== deckId) continue;
            const first = firstReviewAt.get(log.cardId);
            if (first !== undefined && first >= startMs) continue;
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
        const todayMs = todayStart.getTime();
        const todayLogs = this.getTodayLogs(todayMs);

        const firstReviewAt = this.getFirstReviewAt();

        const newIntroducedToday = allCards.filter(c => {
            const first = firstReviewAt.get(c.id);
            return first !== undefined && first >= todayMs;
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

        const reviewsRemaining = Math.max(0, deckMaxReviews - this.getReviewedTodayCount(deckId, todayMs, todayLogs));
        const newCardsRemaining = Math.max(0, deckMaxNew - newIntroducedToday);

        if (!this.plugin.settings.burySiblings) {
            return [
                ...dueCards.slice(0, reviewsRemaining),
                ...newCards.slice(0, newCardsRemaining),
            ];
        }

        const buriedOwnersByKey = new Map<string, string[]>();
        const markSiblingsBuried = (card: Card) => {
            for (const key of siblingKeysForCard(card)) {
                const owners = buriedOwnersByKey.get(key);
                if (!owners) {
                    buriedOwnersByKey.set(key, [card.id]);
                } else if (owners.length === 1 && owners[0] !== card.id) {
                    owners.push(card.id);
                }
            }
        };
        const hasBuriedSibling = (card: Card) => {
            for (const key of siblingKeysForCard(card)) {
                const owners = buriedOwnersByKey.get(key);
                if (!owners) continue;
                if (owners.length > 1 || owners[0] !== card.id) return true;
            }
            return false;
        };

        for (const l of todayLogs) {
            const c = this.cards.get(l.cardId);
            if (c) markSiblingsBuried(c);
        }

        const selectedDue: Card[] = [];
        for (const card of dueCards) {
            if (selectedDue.length >= reviewsRemaining) break;
            if (hasBuriedSibling(card)) continue;
            selectedDue.push(card);
            markSiblingsBuried(card);
        }

        const selectedNew: Card[] = [];
        for (const card of newCards) {
            if (selectedNew.length >= newCardsRemaining) break;
            if (hasBuriedSibling(card)) continue;
            selectedNew.push(card);
            markSiblingsBuried(card);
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
        this.detailedStatsCache = null;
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
            this.runInBackground(async () => {
                await (previous ? db.saveCardState(card.id, card.deckId, card.filePath, previous) : db.deleteCardState(card.id));
                await db.deleteReviewLog(card.id, timestamp);
            }, 'Failed to undo card review in database:');
        }
        this.saveInBackground();
        this.recalculateAllDeckStats();
        return card;
    }

    updateCard(card: Card, rating: Rating) {
        this.reviewRevision++;
        this.detailedStatsCache = null;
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
        const live = this.cards.get(card.id);
        if (live && live !== card) live.fsrsData = newFsrsData;

        const reviewLog: ReviewLog = { cardId: card.id, timestamp, rating };
        this.reviewHistory.push(reviewLog);
        reviewLog.xp = this.updateGamification(now, rating, newFsrsData);
        if (this.firstReviewAt && !this.firstReviewAt.has(card.id)) this.firstReviewAt.set(card.id, timestamp);
        this.recalculateAllDeckStats();

        if (this.plugin.settings.usePouchDB && this.pouchDB) {
            const db = this.pouchDB;
            this.runInBackground(async () => {
                await db.saveCardState(card.id, card.deckId, card.filePath, newFsrsData);
                await db.addReviewLog(card.id, timestamp, rating, reviewLog.xp);
            }, 'Failed to save card review:');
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
        const dayMs = 1000 * 60 * 60 * 24;
        const cutoffMs = todayStart - 29 * dayMs;
        let reviewsToday = 0;
        const activity: number[] = Array.from({ length: 30 }, () => 0);

        for (let i = this.reviewHistory.length - 1; i >= 0; i--) {
            const log = this.reviewHistory[i];
            if (log.timestamp < cutoffMs) break;
            if (log.timestamp >= todayStart) {
                reviewsToday++;
            }
            const logDate = new Date(log.timestamp);
            const logDayStart = new Date(logDate.getFullYear(), logDate.getMonth(), logDate.getDate()).getTime();
            const daysAgo = Math.round((todayStart - logDayStart) / dayMs);
            if (daysAgo >= 0 && daysAgo < 30) {
                activity[29 - daysAgo]++;
            }
        }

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
            const daysForward = Math.max(0, Math.round((dueDay - todayStart) / dayMs));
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
            reviewsToday,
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
        const dayKey = this.toLocalDateString(now);
        const fsrsKey = `${this.plugin.settings.fsrsParams.request_retention}|${this.plugin.settings.fsrsParams.maximum_interval}|${this.plugin.settings.fsrsParams.w.join(',')}`;

        let cached = this.detailedStatsCache;
        if (!cached || cached.reviewRevision !== this.reviewRevision || cached.dayKey !== dayKey || cached.fsrsKey !== fsrsKey) {
            const dailyBuckets = new Map<string, { predictedSum: number; actualSum: number; count: number }>();
            const dayCounts = new Map<string, number>();
            const byCard = new Map<string, { timestamp: number; rating: Rating; dateKey: string }[]>();

            for (const log of this.reviewHistory) {
                const dateKey = this.toLocalDateString(new Date(log.timestamp));
                dayCounts.set(dateKey, (dayCounts.get(dateKey) || 0) + 1);
                if (log.cardId.startsWith('note::')) continue;
                let list = byCard.get(log.cardId);
                if (!list) {
                    list = [];
                    byCard.set(log.cardId, list);
                }
                list.push({ timestamp: log.timestamp, rating: log.rating, dateKey });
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

            for (const reviews of byCard.values()) {
                reviews.sort((a, b) => a.timestamp - b.timestamp);
                let state: import('ts-fsrs').Card | null = null;

                for (let i = 0; i < reviews.length; i++) {
                    const review = reviews[i];
                    let bucket = dailyBuckets.get(review.dateKey);
                    if (!bucket) {
                        bucket = { predictedSum: 0, actualSum: 0, count: 0 };
                        dailyBuckets.set(review.dateKey, bucket);
                    }

                    if (state && i > 0) {
                        const elapsedDays = (review.timestamp - reviews[i - 1].timestamp) / (1000 * 60 * 60 * 24);
                        const stability = state.stability;
                        const predictedR = Math.pow(1 + (Math.pow(0.9, 1 / -0.5) - 1) * Math.max(elapsedDays, 0) / Math.max(stability, 0.01), -0.5);
                        bucket.predictedSum += predictedR;

                        for (let bIdx = 0; bIdx < buckets.length; bIdx++) {
                            if (elapsedDays < buckets[bIdx].max) {
                                intervalBuckets[bIdx].count++;
                                break;
                            }
                        }
                    } else {
                        bucket.predictedSum += 1;
                    }

                    const reviewDate = new Date(review.timestamp);
                    const repeatCard: FSRSCard = state ?? createEmptyCard(reviewDate);
                    const schedulingCards = this.fsrs.repeat(repeatCard, reviewDate);
                    const rating = review.rating as Exclude<Rating, Rating.Manual>;
                    state = schedulingCards[rating].card;

                    const actualR = review.rating >= Rating.Hard ? 1 : 0;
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

            const heatmapData: { date: string; count: number }[] = [];
            for (let i = 364; i >= 0; i--) {
                const d = new Date(now);
                d.setDate(d.getDate() - i);
                const date = this.toLocalDateString(d);
                heatmapData.push({ date, count: dayCounts.get(date) || 0 });
            }

            cached = {
                reviewRevision: this.reviewRevision,
                fsrsKey,
                dayKey,
                retentionCurve,
                heatmapData,
                intervalBuckets,
            };
            this.detailedStatsCache = cached;
        }

        const perDeckStats = this.getDecks().map(d => ({
            name: d.title,
            new: d.stats.new,
            due: d.stats.due,
            learning: d.stats.learning,
        }));

        return {
            ...base,
            retentionCurve: cached.retentionCurve,
            heatmapData: cached.heatmapData,
            intervalBuckets: cached.intervalBuckets,
            perDeckStats,
        };
    }

    resetAllProgress(): Promise<void> {
        return this.enqueueMaintenance(() => this.resetProgress());
    }

    private async resetProgress(): Promise<void> {
        console.debug('Nuclear option: Resetting all card progress...');

        if (this.plugin.settings.usePouchDB && this.pouchDB) {
            const db = this.pouchDB;
            await this.enqueuePouch(() => db.clearReviewProgress());
        }

        this.reviewRevision++;
        this.detailedStatsCache = null;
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
        this.detailedStatsCache = null;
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
            this.runInBackground(async () => {
                await db.saveCardState(noteKey, '', filePath, newFsrsData);
                await db.addReviewLog(noteKey, timestamp, rating, reviewLog.xp);
            }, 'Failed to save note review:');
        }

        this.saveInBackground();
    }
}
