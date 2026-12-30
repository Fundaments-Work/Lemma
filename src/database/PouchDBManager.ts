import PouchDB from 'pouchdb-browser';
import { Card as FSRSCard, Rating } from 'ts-fsrs';
import type { ReviewLog } from '../data/types';

// --- Database Document Interfaces ---

export interface CardStateDoc {
    _id: string;  // cardId
    _rev?: string;  // PouchDB revision
    type: 'card_state';
    cardId: string;
    deckId: string;
    filePath: string;
    
    // FSRS Data
    due: string;  // ISO date string
    stability: number;
    difficulty: number;
    elapsed_days: number;
    scheduled_days: number;
    reps: number;
    lapses: number;
    state: number;  // State enum value
    last_review?: string;  // ISO date string
    
    // Timestamps
    created_at: string;
    updated_at: string;
}

export interface ReviewLogDoc {
    _id: string;  // timestamp-cardId
    _rev?: string;
    type: 'review_log';
    cardId: string;
    timestamp: number;
    rating: Rating;
    xp?: number;
    created_at: string;
}

export interface SettingsDoc {
    _id: 'settings';
    _rev?: string;
    type: 'settings';
    deckTag: string;
    newCardsPerDay: number;
    reviewsPerDay: number;
    fontSize: number;
    fsrsParams: {
        request_retention: number;
        maximum_interval: number;
        w: number[];
    };
    updated_at: string;
}

export interface SyncMetaDoc {
    _id: string;
    _rev?: string;
    type: 'sync_meta';
    lastSyncTime: string;
    remoteUrl?: string;
    syncEnabled: boolean;
}

const LOCAL_SYNC_META_ID = '_local/sync_meta';

import { getErrorMessage, sanitizeUrlForDisplay } from '../data/constants';

function getErrorStatus(error: unknown): number | undefined {
    if (typeof error !== 'object' || error === null || !('status' in error)) {
        return undefined;
    }

    const status = error.status;
    return typeof status === 'number' ? status : undefined;
}

function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(getErrorMessage(error));
}

async function runWithConflictRetry<T>(fn: () => Promise<T>, maxAttempts = 4): Promise<T> {
    let attempt = 0;
    for (;;) {
        attempt++;
        try {
            return await fn();
        } catch (err: unknown) {
            if (getErrorStatus(err) === 409 && attempt < maxAttempts) {
                continue;
            }
            throw err;
        }
    }
}

async function closeRemoteDb(db: PouchDB.Database): Promise<void> {
    const closable = db as PouchDB.Database & { close?: () => Promise<void> | void };
    if (typeof closable.close === 'function') {
        await closable.close();
    }
}

// --- PouchDB Manager Class ---

export class PouchDBManager {
    private db: PouchDB.Database;
    private syncHandler: PouchDB.Replication.Sync<object> | null = null;
    private remoteUrl: string | null = null;
    private syncing: boolean = false;
    private retryCount: number = 0;
    private maxRetries: number = 5;
    private syncEventHandlers: {
        onChange?: (info: unknown) => void;
        onPaused?: (err: unknown) => void;
        onActive?: () => void;
        onError?: (err: unknown) => void;
        onComplete?: (info: unknown) => void;
    } = {};

    constructor(dbName: string = 'lemma_local') {
        this.db = new PouchDB(dbName);
        console.debug('PouchDB initialized:', dbName);
    }
    
    isSyncing(): boolean {
        return this.syncing;
    }

    hasRemoteUrl(): boolean {
        return Boolean(this.remoteUrl);
    }
    
    onSyncChange(handler: (info: unknown) => void) {
        this.syncEventHandlers.onChange = handler;
    }
    
    onSyncError(handler: (err: unknown) => void) {
        this.syncEventHandlers.onError = handler;
    }
    
    onSyncActive(handler: () => void) {
        this.syncEventHandlers.onActive = handler;
    }
    
    onSyncPaused(handler: (err: unknown) => void) {
        this.syncEventHandlers.onPaused = handler;
    }
    
    onSyncComplete(handler: (info: unknown) => void) {
        this.syncEventHandlers.onComplete = handler;
    }

    // --- Card State Operations ---

    async saveCardState(cardId: string, deckId: string, filePath: string, fsrsData: FSRSCard): Promise<void> {
        try {
            await runWithConflictRetry(async () => {
                let doc: CardStateDoc;

                try {
                    const existing = await this.db.get<CardStateDoc>(cardId);
                    doc = {
                        ...existing,
                        deckId,
                        filePath,
                        due: fsrsData.due.toISOString(),
                        stability: fsrsData.stability,
                        difficulty: fsrsData.difficulty,
                        elapsed_days: fsrsData.elapsed_days,
                        scheduled_days: fsrsData.scheduled_days,
                        reps: fsrsData.reps,
                        lapses: fsrsData.lapses,
                        state: fsrsData.state,
                        last_review: fsrsData.last_review?.toISOString(),
                        updated_at: new Date().toISOString()
                    };
                } catch (err: unknown) {
                    if (getErrorStatus(err) === 404) {
                        doc = {
                            _id: cardId,
                            type: 'card_state',
                            cardId,
                            deckId,
                            filePath,
                            due: fsrsData.due.toISOString(),
                            stability: fsrsData.stability,
                            difficulty: fsrsData.difficulty,
                            elapsed_days: fsrsData.elapsed_days,
                            scheduled_days: fsrsData.scheduled_days,
                            reps: fsrsData.reps,
                            lapses: fsrsData.lapses,
                            state: fsrsData.state,
                            last_review: fsrsData.last_review?.toISOString(),
                            created_at: new Date().toISOString(),
                            updated_at: new Date().toISOString()
                        };
                    } else {
                        throw err;
                    }
                }

                await this.db.put(doc);
            });
        } catch (error) {
            console.error('Error saving card state:', error);
            throw error;
        }
    }

    async getCardState(cardId: string): Promise<FSRSCard | null> {
        try {
            const doc = await this.db.get<CardStateDoc>(cardId);
            
            if (doc.type !== 'card_state') return null;

            return {
                due: new Date(doc.due),
                stability: doc.stability,
                difficulty: doc.difficulty,
                elapsed_days: doc.elapsed_days,
                scheduled_days: doc.scheduled_days,
                reps: doc.reps,
                lapses: doc.lapses,
                state: doc.state,
                last_review: doc.last_review ? new Date(doc.last_review) : undefined
            };
        } catch (err: unknown) {
            if (getErrorStatus(err) === 404) {
                return null;
            }
            throw err;
        }
    }

    async getAllCardStates(): Promise<Record<string, FSRSCard>> {
        try {
            // Card IDs have no fixed prefix (deckId::blockId, a bare hash, or legacy fsrs-*),
            // so read everything except the review log range and filter by document type.
            const ranges = [
                { endkey: 'review_', inclusive_end: false },
                { startkey: 'review_\ufff0' }
            ];
            const cardStates: Record<string, FSRSCard> = {};

            for (const range of ranges) {
                const result = await this.db.allDocs<CardStateDoc>({
                    include_docs: true,
                    ...range
                });

                for (const row of result.rows) {
                    if (row.doc && row.doc.type === 'card_state') {
                        cardStates[row.doc.cardId] = {
                            due: new Date(row.doc.due),
                            stability: row.doc.stability,
                            difficulty: row.doc.difficulty,
                            elapsed_days: row.doc.elapsed_days,
                            scheduled_days: row.doc.scheduled_days,
                            reps: row.doc.reps,
                            lapses: row.doc.lapses,
                            state: row.doc.state,
                            last_review: row.doc.last_review ? new Date(row.doc.last_review) : undefined
                        };
                    }
                }
            }

            return cardStates;
        } catch (error) {
            console.error('Error getting all card states:', error);
            throw error;
        }
    }

    async deleteCardState(cardId: string): Promise<void> {
        try {
            await runWithConflictRetry(async () => {
                const doc = await this.db.get(cardId);
                await this.db.remove(doc);
            });
        } catch (err: unknown) {
            if (getErrorStatus(err) !== 404) {
                throw err;
            }
        }
    }

    async rekeyCards(renames: Array<{ oldId: string; newId: string; deckId: string; filePath: string }>): Promise<void> {
        const byOldId = new Map(renames.map((r) => [r.oldId, r]));

        for (const { oldId, newId, deckId, filePath } of renames) {
            await runWithConflictRetry(async () => {
                let oldDoc: CardStateDoc;
                try {
                    oldDoc = await this.db.get<CardStateDoc>(oldId);
                } catch (err: unknown) {
                    if (getErrorStatus(err) === 404) return;
                    throw err;
                }

                let newRev: string | undefined;
                try {
                    newRev = (await this.db.get(newId))._rev;
                } catch (err: unknown) {
                    if (getErrorStatus(err) !== 404) throw err;
                }

                await this.db.put({
                    ...oldDoc,
                    _id: newId,
                    _rev: newRev,
                    cardId: newId,
                    deckId,
                    filePath,
                    updated_at: new Date().toISOString()
                });
                await this.db.remove(oldDoc._id, oldDoc._rev as string);
            });
        }

        const logs = await this.db.allDocs<ReviewLogDoc>({
            include_docs: true,
            startkey: 'review_',
            endkey: 'review_\ufff0'
        });
        const pendingLogs: Array<{ doc: ReviewLogDoc; newId: string; targetId: string }> = [];
        for (const row of logs.rows) {
            const doc = row.doc;
            const rename = doc && doc.type === 'review_log' ? byOldId.get(doc.cardId) : undefined;
            if (!doc || !rename) continue;
            pendingLogs.push({ doc, newId: rename.newId, targetId: `review_${doc.timestamp}_${rename.newId}` });
        }
        if (pendingLogs.length > 0) {
            const targetExisting = await this.db.allDocs({ keys: pendingLogs.map(item => item.targetId) });
            const targetRevs = new Map<string, string>();
            for (const row of targetExisting.rows) {
                if ('value' in row && row.value && !('deleted' in row.value && row.value.deleted)) {
                    targetRevs.set(row.key, row.value.rev);
                }
            }
            const writes: Array<ReviewLogDoc | { _id: string; _rev: string; _deleted: true }> = [];
            for (const { doc, newId, targetId } of pendingLogs) {
                writes.push({
                    _id: targetId,
                    _rev: targetRevs.get(targetId),
                    type: 'review_log',
                    cardId: newId,
                    timestamp: doc.timestamp,
                    rating: doc.rating,
                    xp: doc.xp,
                    created_at: doc.created_at
                });
                writes.push({ _id: doc._id, _rev: doc._rev as string, _deleted: true });
            }
            const results = await this.db.bulkDocs(writes);
            const error = results.find(result => 'error' in result);
            if (error) {
                throw new Error(`Could not rekey review logs: ${getErrorMessage(error)}`);
            }
        }
    }

    // --- Review Log Operations ---

    async addReviewLog(cardId: string, timestamp: number, rating: Rating, xp?: number): Promise<void> {
        try {
            const doc: ReviewLogDoc = {
                _id: `review_${timestamp}_${cardId}`,
                type: 'review_log',
                cardId,
                timestamp,
                rating,
                xp,
                created_at: new Date().toISOString()
            };

            await this.db.put(doc);
        } catch (error) {
            console.error('Error adding review log:', error);
            throw error;
        }
    }

    async recordReview(
        cardId: string,
        deckId: string,
        filePath: string,
        fsrsData: FSRSCard,
        timestamp: number,
        rating: Rating,
        xp?: number
    ): Promise<void> {
        await runWithConflictRetry(async () => {
            const now = new Date().toISOString();
            let cardDoc: CardStateDoc;
            try {
                const existing = await this.db.get<CardStateDoc>(cardId);
                cardDoc = {
                    ...existing,
                    deckId,
                    filePath,
                    due: fsrsData.due.toISOString(),
                    stability: fsrsData.stability,
                    difficulty: fsrsData.difficulty,
                    elapsed_days: fsrsData.elapsed_days,
                    scheduled_days: fsrsData.scheduled_days,
                    reps: fsrsData.reps,
                    lapses: fsrsData.lapses,
                    state: fsrsData.state,
                    last_review: fsrsData.last_review?.toISOString(),
                    updated_at: now
                };
            } catch (err: unknown) {
                if (getErrorStatus(err) === 404) {
                    cardDoc = {
                        _id: cardId,
                        type: 'card_state',
                        cardId,
                        deckId,
                        filePath,
                        due: fsrsData.due.toISOString(),
                        stability: fsrsData.stability,
                        difficulty: fsrsData.difficulty,
                        elapsed_days: fsrsData.elapsed_days,
                        scheduled_days: fsrsData.scheduled_days,
                        reps: fsrsData.reps,
                        lapses: fsrsData.lapses,
                        state: fsrsData.state,
                        last_review: fsrsData.last_review?.toISOString(),
                        created_at: now,
                        updated_at: now
                    };
                } else {
                    throw err;
                }
            }

            const logDoc: ReviewLogDoc = {
                _id: `review_${timestamp}_${cardId}`,
                type: 'review_log',
                cardId,
                timestamp,
                rating,
                xp,
                created_at: now
            };

            const results = await this.db.bulkDocs([cardDoc, logDoc]);
            const error = results.find(result => 'error' in result);
            if (error) {
                const status = getErrorStatus(error);
                if (status === 409) {
                    throw Object.assign(new Error(getErrorMessage(error)), { status: 409 });
                }
                throw new Error(`Could not record review: ${getErrorMessage(error)}`);
            }
        });
    }

    async importData(
        states: Array<{ cardId: string; deckId: string; filePath: string; fsrs: FSRSCard }>,
        logs: ReviewLog[]
    ): Promise<void> {
        const now = new Date().toISOString();
        const existing = await this.db.allDocs({ keys: [
            ...states.map(s => s.cardId), ...logs.map(log => `review_${log.timestamp}_${log.cardId}`),
        ] });
        const revs = new Map<string, string>();
        for (const row of existing.rows) {
            if ('value' in row && row.value && !('deleted' in row.value && row.value.deleted)) revs.set(row.key, row.value.rev);
        }

        const docs: Array<CardStateDoc | ReviewLogDoc> = states.map(({ cardId, deckId, filePath, fsrs }) => ({
            _id: cardId,
            _rev: revs.get(cardId),
            type: 'card_state',
            cardId,
            deckId,
            filePath,
            due: fsrs.due.toISOString(),
            stability: fsrs.stability,
            difficulty: fsrs.difficulty,
            elapsed_days: fsrs.elapsed_days,
            scheduled_days: fsrs.scheduled_days,
            reps: fsrs.reps,
            lapses: fsrs.lapses,
            state: fsrs.state,
            last_review: fsrs.last_review?.toISOString(),
            created_at: now,
            updated_at: now
        }));
        for (const log of logs) {
            docs.push({
                _id: `review_${log.timestamp}_${log.cardId}`,
                _rev: revs.get(`review_${log.timestamp}_${log.cardId}`),
                type: 'review_log',
                cardId: log.cardId,
                timestamp: log.timestamp,
                rating: log.rating,
                xp: log.xp,
                created_at: now
            });
        }
        if (docs.length > 0) {
            const results = await this.db.bulkDocs(docs);
            const error = results.find(result => 'error' in result);
            if (error) throw new Error(`Could not import progress: ${getErrorMessage(error)}`);
        }
    }

    async deleteReviewLog(cardId: string, timestamp: number): Promise<void> {
        try {
            await runWithConflictRetry(async () => {
                const doc = await this.db.get(`review_${timestamp}_${cardId}`);
                await this.db.remove(doc);
            });
        } catch (err: unknown) {
            if (getErrorStatus(err) !== 404) throw err;
        }
    }

    async getReviewHistory(limit?: number): Promise<ReviewLog[]> {
        try {
            const result = await this.db.allDocs<ReviewLogDoc>({
                include_docs: true,
                startkey: 'review_\ufff0',
                endkey: 'review_',
                limit,
                descending: true
            });

            return result.rows
                .flatMap((row) => {
                    if (!row.doc || row.doc.type !== 'review_log') {
                        return [];
                    }
                    return [{
                        cardId: row.doc.cardId,
                        timestamp: row.doc.timestamp,
                        rating: row.doc.rating,
                        ...(typeof row.doc.xp === 'number' && Number.isFinite(row.doc.xp) && row.doc.xp >= 0 ? { xp: row.doc.xp } : {}),
                    }];
                });
        } catch (error) {
            console.error('Error getting review history:', error);
            throw error;
        }
    }

    async getReviewHistoryForCard(cardId: string): Promise<Array<{ timestamp: number; rating: Rating }>> {
        try {
            const result = await this.db.allDocs<ReviewLogDoc>({
                include_docs: true,
                startkey: 'review_',
                endkey: 'review_\ufff0'
            });

            return result.rows
                .flatMap((row) => {
                    if (!row.doc || row.doc.type !== 'review_log' || row.doc.cardId !== cardId) {
                        return [];
                    }
                    return [{
                        timestamp: row.doc.timestamp,
                        rating: row.doc.rating
                    }];
                })
                .sort((a, b) => b.timestamp - a.timestamp);
        } catch (error) {
            console.error('Error getting review history for card:', error);
            return [];
        }
    }

    // --- Settings Operations ---

    async saveSettings(settings: Omit<SettingsDoc, '_id' | '_rev' | 'type' | 'updated_at'>): Promise<void> {
        try {
            await runWithConflictRetry(async () => {
                let doc: SettingsDoc;

                try {
                    const existing = await this.db.get<SettingsDoc>('settings');
                    doc = {
                        ...existing,
                        ...settings,
                        updated_at: new Date().toISOString()
                    };
                } catch (err: unknown) {
                    if (getErrorStatus(err) === 404) {
                        doc = {
                            _id: 'settings',
                            type: 'settings',
                            ...settings,
                            updated_at: new Date().toISOString()
                        };
                    } else {
                        throw err;
                    }
                }

                await this.db.put(doc);
            });
        } catch (error) {
            console.error('Error saving settings:', error);
            throw error;
        }
    }

    async getSettings(): Promise<Omit<SettingsDoc, '_id' | '_rev' | 'type' | 'updated_at'> | null> {
        try {
            const doc = await this.db.get<SettingsDoc>('settings');
            
            if (doc.type !== 'settings') return null;

            return {
                deckTag: doc.deckTag,
                newCardsPerDay: doc.newCardsPerDay,
                reviewsPerDay: doc.reviewsPerDay,
                fontSize: doc.fontSize,
                fsrsParams: doc.fsrsParams
            };
        } catch (err: unknown) {
            if (getErrorStatus(err) === 404) {
                return null;
            }
            throw err;
        }
    }

    // --- Sync Operations ---

    private async writeSyncMeta(update: Partial<Omit<SyncMetaDoc, '_id' | '_rev' | 'type'>>): Promise<void> {
        await runWithConflictRetry(async () => {
            let syncMeta: SyncMetaDoc;
            try {
                const existing = await this.db.get<SyncMetaDoc>(LOCAL_SYNC_META_ID);
                syncMeta = {
                    ...existing,
                    ...update,
                };
            } catch (err: unknown) {
                if (getErrorStatus(err) === 404) {
                    syncMeta = {
                        _id: LOCAL_SYNC_META_ID,
                        type: 'sync_meta',
                        syncEnabled: false,
                        lastSyncTime: new Date().toISOString(),
                        ...update,
                    };
                } else {
                    throw err;
                }
            }
            await this.db.put(syncMeta);
        });
    }

    async setupSync(remoteUrl: string): Promise<void> {
        const remoteDb = new PouchDB(remoteUrl);
        try {
            this.retryCount = 0;
            // Validate remote DB before mutating local sync metadata or tearing down existing sync.
            await remoteDb.info();

            this.remoteUrl = remoteUrl;
            const safeRemoteUrl = sanitizeUrlForDisplay(remoteUrl);
            await this.writeSyncMeta({
                remoteUrl: safeRemoteUrl,
                syncEnabled: true,
                lastSyncTime: new Date().toISOString(),
            });

            if (this.syncHandler) {
                this.syncHandler.cancel();
                this.syncHandler = null;
            }

            this.syncHandler = this.db.sync(remoteDb, {
                live: true,
                retry: true
            })
            .on('change', (info: unknown) => {
                console.debug('Sync change:', info);
                this.retryCount = 0; // Reset retry count on successful change
                if (this.syncEventHandlers.onChange) {
                    this.syncEventHandlers.onChange(info);
                }
            })
            .on('paused', (err: unknown) => {
                console.debug('Sync paused:', err);
                
                // Check for fatal errors (404 Not Found, 401 Unauthorized, 403 Forbidden)
                const status = getErrorStatus(err);
                if (status === 404 || status === 401 || status === 403) {
                    console.error('Sync fatal error, stopping:', err);
                    this.syncHandler?.cancel();
                    this.syncHandler = null;
                    // Notify error handler
                    if (this.syncEventHandlers.onError) {
                        this.syncEventHandlers.onError(err);
                    }
                    return;
                }

                // Only count pauses with actual errors toward retry limit
                // PouchDB emits paused with err=undefined for idle pauses (no changes to sync)
                if (!err) return;

                this.retryCount++;
                if (this.retryCount > this.maxRetries) {
                     console.error(`Max retries (${this.maxRetries}) reached. Stopping sync.`);
                     this.syncHandler?.cancel();
                     this.syncHandler = null;
                     if (this.syncEventHandlers.onError) {
                         this.syncEventHandlers.onError(new Error(`Max retries (${this.maxRetries}) reached. Check your connection and URL.`));
                     }
                     return;
                }

                if (this.syncEventHandlers.onPaused) {
                    this.syncEventHandlers.onPaused(err);
                }
            })
            .on('active', () => {
                console.debug('Sync resumed');
                // We don't reset retryCount here immediately because 'active' happens during retry attempts too.
                // Only reset on 'change' (successful data transfer) or maybe after a long period of being active?
                // Actually, if it becomes active, it means it connected.
                // But in the loop it goes active -> paused -> active -> paused.
                // So we should NOT reset retryCount on active if we want to catch the loop.
                
                if (this.syncEventHandlers.onActive) {
                    this.syncEventHandlers.onActive();
                }
            })
            .on('error', (err: unknown) => {
                console.error('Sync error:', err);
                if (this.syncEventHandlers.onError) {
                    this.syncEventHandlers.onError(err);
                }
            })
            .on('complete', (info: unknown) => {
                console.debug('Sync complete:', info);
                if (this.syncEventHandlers.onComplete) {
                    this.syncEventHandlers.onComplete(info);
                }
            });

        } catch (error) {
            await closeRemoteDb(remoteDb).catch(() => {});
            console.error('Error setting up sync:', error);
            throw error;
        }
    }

    async testConnection(remoteUrl: string): Promise<{ remoteInfo: unknown; localInfo: unknown }> {
        const remoteDb = new PouchDB(remoteUrl);

        try {
            const [remoteInfo, localInfo] = await Promise.all([
                remoteDb.info(),
                this.db.info()
            ]);

            return { remoteInfo, localInfo };
        } finally {
            await closeRemoteDb(remoteDb);
        }
    }

    async manualSync(): Promise<void> {
        if (!this.remoteUrl) {
            throw new Error('No remote URL configured');
        }

        if (this.syncing) {
            throw new Error('Sync already in progress');
        }

        this.syncing = true;
        const remoteDb = new PouchDB(this.remoteUrl);

        try {
            return await new Promise((resolve, reject) => {
                void this.db.sync(remoteDb)
                    .on('change', (info: unknown) => {
                        console.debug('Manual sync change:', info);
                        if (this.syncEventHandlers.onChange) {
                            this.syncEventHandlers.onChange(info);
                        }
                    })
                    .on('complete', (info: unknown) => {
                        console.debug('Manual sync complete:', info);
                        void (async () => {
                            try {
                                await this.writeSyncMeta({ lastSyncTime: new Date().toISOString() }).catch((err: unknown) => {
                                    console.error('Failed to update sync time:', err);
                                });
                                if (this.syncEventHandlers.onComplete) {
                                    this.syncEventHandlers.onComplete(info);
                                }
                                resolve();
                            } catch (err: unknown) {
                                reject(toError(err));
                            }
                        })();
                    })
                    .on('error', (err: unknown) => {
                        console.error('Manual sync error:', err);
                        if (this.syncEventHandlers.onError) {
                            this.syncEventHandlers.onError(err);
                        }
                        reject(toError(err));
                    });
            });
        } finally {
            this.syncing = false;
            await closeRemoteDb(remoteDb).catch(() => {});
        }
    }

    async stopSync(): Promise<void> {
        if (this.syncHandler) {
            this.syncHandler.cancel();
            this.syncHandler = null;
        }

        try {
            await runWithConflictRetry(async () => {
                const syncMeta = await this.db.get<SyncMetaDoc>(LOCAL_SYNC_META_ID);
                syncMeta.syncEnabled = false;
                if (syncMeta.remoteUrl) {
                    syncMeta.remoteUrl = sanitizeUrlForDisplay(syncMeta.remoteUrl);
                }
                await this.db.put(syncMeta);
            });
        } catch (err: unknown) {
            if (getErrorStatus(err) !== 404) {
                throw err;
            }
        }
    }

    async sanitizeSyncMeta(): Promise<void> {
        try {
            // Migrate/clean any legacy replicated sync_meta document so credentials/state never leak across devices.
            try {
                const legacy = await this.db.get<SyncMetaDoc>('sync_meta');
                if (legacy.remoteUrl) {
                    const safeUrl = sanitizeUrlForDisplay(legacy.remoteUrl);
                    await this.writeSyncMeta({
                        remoteUrl: safeUrl,
                        syncEnabled: legacy.syncEnabled,
                        lastSyncTime: legacy.lastSyncTime,
                    });
                }
                await this.db.remove(legacy._id, legacy._rev);
            } catch (err: unknown) {
                if (getErrorStatus(err) !== 404) {
                    console.error('Failed to clean legacy sync metadata:', err);
                }
            }

            const syncMeta = await this.db.get<SyncMetaDoc>(LOCAL_SYNC_META_ID);
            if (!syncMeta.remoteUrl) return;
            const safeRemoteUrl = sanitizeUrlForDisplay(syncMeta.remoteUrl);
            if (safeRemoteUrl !== syncMeta.remoteUrl) {
                await this.writeSyncMeta({ remoteUrl: safeRemoteUrl });
            }
        } catch (err: unknown) {
            if (getErrorStatus(err) !== 404) {
                console.error('Failed to sanitize sync metadata:', err);
            }
        }
    }

    async getSyncStatus(): Promise<{ enabled: boolean; remoteUrl?: string; lastSyncTime?: string }> {
        await this.sanitizeSyncMeta();
        try {
            const syncMeta = await this.db.get<SyncMetaDoc>(LOCAL_SYNC_META_ID);
            return {
                enabled: syncMeta.syncEnabled,
                remoteUrl: syncMeta.remoteUrl,
                lastSyncTime: syncMeta.lastSyncTime
            };
        } catch (err: unknown) {
            if (getErrorStatus(err) === 404) {
                return { enabled: false };
            }
            throw err;
        }
    }

    // --- Utility Operations ---

    async compact(): Promise<void> {
        await this.db.compact();
    }

    async close(): Promise<void> {
        if (this.syncHandler) {
            this.syncHandler.cancel();
            this.syncHandler = null;
        }
        await this.db.close();
    }

    async replaceReviewProgress(
        states: Array<{ cardId: string; deckId: string; filePath: string; fsrs: FSRSCard }>,
        logs: ReviewLog[],
    ): Promise<void> {
        await this.importData(states, logs);
        const desired = new Set([...states.map(state => state.cardId), ...logs.map(log => `review_${log.timestamp}_${log.cardId}`)]);
        const result = await this.db.allDocs<CardStateDoc | ReviewLogDoc>({ include_docs: true });
        const deletions = result.rows.flatMap(({ doc }) =>
            doc && (doc.type === 'card_state' || doc.type === 'review_log') && !desired.has(doc._id)
                ? [{ _id: doc._id, _rev: doc._rev, _deleted: true }] : []);
        if (deletions.length > 0) {
            const results = await this.db.bulkDocs(deletions);
            const error = results.find(result => 'error' in result);
            if (error) throw new Error(`Could not repair progress: ${getErrorMessage(error)}`);
        }
    }

    async deleteFileStates(path: string, cardIds: string[]): Promise<string[]> {
        const ids = new Set(cardIds);
        const result = await this.db.allDocs<CardStateDoc>({ include_docs: true });
        const docs = result.rows.flatMap(({ doc }) =>
            doc?.type === 'card_state' && (ids.has(doc.cardId) || doc.filePath === path || doc.filePath.startsWith(`${path}/`))
                ? [doc] : []);
        if (docs.length > 0) {
            const results = await this.db.bulkDocs(docs.map(doc => ({ _id: doc._id, _rev: doc._rev, _deleted: true })));
            const error = results.find(result => 'error' in result);
            if (error) throw new Error(`Could not delete schedules: ${getErrorMessage(error)}`);
        }
        return docs.map(doc => doc.cardId);
    }

    async clearReviewProgress(): Promise<void> {
        const result = await this.db.allDocs<CardStateDoc | ReviewLogDoc>({ include_docs: true });
        const deletions = result.rows.flatMap(({ doc }) =>
            doc && (doc.type === 'card_state' || doc.type === 'review_log')
                ? [{ _id: doc._id, _rev: doc._rev, _deleted: true as const }]
                : []);
        // Keep deletion revisions so sync removes remote progress instead of downloading it again.
        if (deletions.length > 0) {
            const results = await this.db.bulkDocs(deletions);
            const error = results.find(result => 'error' in result);
            if (error) throw new Error(`Could not clear review progress: ${getErrorMessage(error)}`);
        }
    }

    async destroy(): Promise<void> {
        if (this.syncHandler) {
            this.syncHandler.cancel();
        }
        await this.db.destroy();
    }

    async getDatabaseInfo(): Promise<unknown> {
        return await this.db.info();
    }
}
