import PouchDB from 'pouchdb-browser';
import { Card as FSRSCard, Rating } from 'ts-fsrs';
import type { ReviewLog } from '../data/types';

// --- Database Document Interfaces ---

export interface CardStateDoc {
    _id: string;  // cardId
    _rev?: string;  // PouchDB revision
    _conflicts?: string[];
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
const BULK_CHUNK_SIZE = 500;
const CARD_RANGES = [
    { endkey: 'review_', inclusive_end: false },
    { startkey: 'review_\ufff0' },
] as const;

import { getErrorMessage, sanitizeErrorForDisplay, sanitizeUrlForDisplay, splitRemoteUrlAuth } from '../data/constants';

function toFsrsCard(doc: CardStateDoc): FSRSCard {
    return {
        due: new Date(doc.due),
        stability: doc.stability,
        difficulty: doc.difficulty,
        elapsed_days: doc.elapsed_days,
        scheduled_days: doc.scheduled_days,
        reps: doc.reps,
        lapses: doc.lapses,
        state: doc.state,
        last_review: doc.last_review ? new Date(doc.last_review) : undefined,
    };
}

function parseTimestampMs(value?: string): number {
    if (!value) return 0;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : 0;
}

function pickWinningCardState(docs: CardStateDoc[]): CardStateDoc {
    return docs.reduce((best, candidate) => {
        if (candidate.reps !== best.reps) {
            return candidate.reps > best.reps ? candidate : best;
        }
        const candidateUpdated = parseTimestampMs(candidate.updated_at);
        const bestUpdated = parseTimestampMs(best.updated_at);
        if (candidateUpdated !== bestUpdated) {
            return candidateUpdated > bestUpdated ? candidate : best;
        }
        const candidateLast = parseTimestampMs(candidate.last_review);
        const bestLast = parseTimestampMs(best.last_review);
        if (candidateLast !== bestLast) {
            return candidateLast > bestLast ? candidate : best;
        }
        return (candidate._rev ?? '') > (best._rev ?? '') ? candidate : best;
    });
}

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
    private liveRemoteDb: PouchDB.Database | null = null;
    private manualSyncHandler: PouchDB.Replication.Sync<object> | null = null;
    private remoteUrl: string | null = null;
    private syncing: boolean = false;
    private closed: boolean = false;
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

    private createRemoteDb(remoteUrl: string): PouchDB.Database {
        const { url, auth } = splitRemoteUrlAuth(remoteUrl);
        return new PouchDB(url, auth ? { auth } : undefined);
    }

    private async bulkDocsChunked(
        docs: Array<CardStateDoc | ReviewLogDoc | { _id: string; _rev?: string; _deleted: true }>,
    ): Promise<Array<PouchDB.Core.Response | PouchDB.Core.Error>> {
        const allResults: Array<PouchDB.Core.Response | PouchDB.Core.Error> = [];
        for (let i = 0; i < docs.length; i += BULK_CHUNK_SIZE) {
            const chunk = docs.slice(i, i + BULK_CHUNK_SIZE);
            const results = await this.db.bulkDocs(chunk);
            allResults.push(...results);
        }
        return allResults;
    }

    private async existingRevsByKeys(keys: string[]): Promise<Map<string, string>> {
        const revs = new Map<string, string>();
        for (let i = 0; i < keys.length; i += BULK_CHUNK_SIZE) {
            const chunk = keys.slice(i, i + BULK_CHUNK_SIZE);
            const result = await this.db.allDocs({ keys: chunk });
            for (const row of result.rows) {
                if ('value' in row && row.value?.rev) {
                    revs.set(row.key, row.value.rev);
                }
            }
        }
        return revs;
    }

    private async resolveCardConflicts(doc: CardStateDoc): Promise<CardStateDoc> {
        const conflicts = doc._conflicts;
        if (!conflicts || conflicts.length === 0) return doc;

        const candidates: CardStateDoc[] = [doc];
        for (const rev of conflicts) {
            try {
                const branch = await this.db.get<CardStateDoc>(doc._id, { rev });
                if (branch.type === 'card_state') {
                    candidates.push(branch);
                }
            } catch (err: unknown) {
                if (getErrorStatus(err) !== 404) throw err;
            }
        }

        const winner = pickWinningCardState(candidates);
        const losingRevs = candidates
            .filter((candidate) => candidate._rev && candidate._rev !== doc._rev && candidate._rev !== winner._rev)
            .map((candidate) => candidate._rev as string);

        const writes: Array<CardStateDoc | { _id: string; _rev: string; _deleted: true }> = [];
        let cleanedWinner: CardStateDoc = { ...winner };
        delete cleanedWinner._conflicts;

        if (winner._rev !== doc._rev) {
            cleanedWinner = {
                ...winner,
                _id: doc._id,
                _rev: doc._rev,
                updated_at: new Date().toISOString(),
            };
            delete cleanedWinner._conflicts;
            writes.push(cleanedWinner);
            if (winner._rev) losingRevs.push(winner._rev);
        }
        for (const rev of losingRevs) {
            writes.push({ _id: doc._id, _rev: rev, _deleted: true });
        }

        if (writes.length > 0) {
            await this.db.bulkDocs(writes).catch((err: unknown) => {
                if (getErrorStatus(err) !== 409) {
                    console.error('Failed to resolve card state conflicts:', sanitizeErrorForDisplay(err));
                }
            });
        }
        return cleanedWinner;
    }

    // --- Card State Operations ---

    async saveCardState(cardId: string, deckId: string, filePath: string, fsrsData: FSRSCard): Promise<void> {
        try {
            await runWithConflictRetry(async () => {
                let doc: CardStateDoc;
                const losingRevs: string[] = [];

                try {
                    const existing = await this.db.get<CardStateDoc>(cardId, { conflicts: true });
                    if (existing._conflicts?.length) {
                        losingRevs.push(...existing._conflicts);
                    }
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
                    delete doc._conflicts;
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

                if (losingRevs.length > 0) {
                    const results = await this.db.bulkDocs([
                        doc,
                        ...losingRevs.map((rev) => ({ _id: cardId, _rev: rev, _deleted: true as const })),
                    ]);
                    const error = results.find((result) => 'error' in result);
                    if (error) {
                        throw Object.assign(new Error(getErrorMessage(error)), { status: getErrorStatus(error) ?? 409 });
                    }
                } else {
                    await this.db.put(doc);
                }
            });
        } catch (error) {
            console.error('Error saving card state:', error);
            throw error;
        }
    }

    async getCardState(cardId: string): Promise<FSRSCard | null> {
        try {
            const doc = await this.db.get<CardStateDoc>(cardId, { conflicts: true });

            if (doc.type !== 'card_state') return null;

            const resolved = doc._conflicts?.length ? await this.resolveCardConflicts(doc) : doc;
            return toFsrsCard(resolved);
        } catch (err: unknown) {
            if (getErrorStatus(err) === 404) {
                return null;
            }
            throw err;
        }
    }

    async getAllCardStates(): Promise<Record<string, FSRSCard>> {
        try {
            const cardStates: Record<string, FSRSCard> = {};

            for (const range of CARD_RANGES) {
                const result = await this.db.allDocs<CardStateDoc>({
                    include_docs: true,
                    conflicts: true,
                    ...range,
                });

                for (const row of result.rows) {
                    if (row.doc && row.doc.type === 'card_state') {
                        const resolved = row.doc._conflicts?.length
                            ? await this.resolveCardConflicts(row.doc)
                            : row.doc;
                        cardStates[resolved.cardId] = toFsrsCard(resolved);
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
        if (renames.length === 0) return;
        const byOldId = new Map(renames.map((r) => [r.oldId, r]));

        await runWithConflictRetry(async () => {
            const oldKeys = renames.map((r) => r.oldId);
            const newKeys = renames.map((r) => r.newId);
            const [oldResult, newRevs] = await Promise.all([
                this.db.allDocs<CardStateDoc>({ keys: oldKeys, include_docs: true, conflicts: true }),
                this.existingRevsByKeys(newKeys),
            ]);

            const writes: Array<CardStateDoc | { _id: string; _rev?: string; _deleted: true }> = [];
            const now = new Date().toISOString();

            for (const row of oldResult.rows) {
                const rawDoc = 'doc' in row ? row.doc : null;
                if (!rawDoc || rawDoc.type !== 'card_state' || !rawDoc._rev) continue;
                const oldDoc = rawDoc._conflicts?.length ? await this.resolveCardConflicts(rawDoc) : rawDoc;
                const rename = byOldId.get(oldDoc._id);
                if (!rename) continue;

                const nextDoc: CardStateDoc = {
                    ...oldDoc,
                    _id: rename.newId,
                    _rev: newRevs.get(rename.newId),
                    cardId: rename.newId,
                    deckId: rename.deckId,
                    filePath: rename.filePath,
                    updated_at: now,
                };
                delete nextDoc._conflicts;
                writes.push(nextDoc);
                writes.push({ _id: oldDoc._id, _rev: oldDoc._rev, _deleted: true });
            }

            if (writes.length > 0) {
                const results = await this.bulkDocsChunked(writes);
                const error = results.find((result) => 'error' in result);
                if (error) {
                    const status = getErrorStatus(error);
                    if (status === 409) {
                        throw Object.assign(new Error(getErrorMessage(error)), { status: 409 });
                    }
                    throw new Error(`Could not rekey cards: ${getErrorMessage(error)}`);
                }
            }
        });

        await runWithConflictRetry(async () => {
            const logs = await this.db.allDocs<ReviewLogDoc>({
                include_docs: true,
                startkey: 'review_',
                endkey: 'review_\ufff0'
            });
            const pendingLogs: Array<{ doc: ReviewLogDoc; newId: string; targetId: string }> = [];
            for (const row of logs.rows) {
                const doc = row.doc;
                const rename = doc && doc.type === 'review_log' ? byOldId.get(doc.cardId) : undefined;
                if (!doc || !rename || !doc._rev) continue;
                pendingLogs.push({ doc, newId: rename.newId, targetId: `review_${doc.timestamp}_${rename.newId}` });
            }
            if (pendingLogs.length === 0) return;

            const targetRevs = await this.existingRevsByKeys(pendingLogs.map((item) => item.targetId));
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
            const results = await this.bulkDocsChunked(writes);
            const error = results.find((result) => 'error' in result);
            if (error) {
                const status = getErrorStatus(error);
                if (status === 409) {
                    throw Object.assign(new Error(getErrorMessage(error)), { status: 409 });
                }
                throw new Error(`Could not rekey review logs: ${getErrorMessage(error)}`);
            }
        });
    }

    // --- Review Log Operations ---

    async addReviewLog(cardId: string, timestamp: number, rating: Rating, xp?: number): Promise<void> {
        const logId = `review_${timestamp}_${cardId}`;
        try {
            await runWithConflictRetry(async () => {
                let existingRev: string | undefined;
                try {
                    const existing = await this.db.get<ReviewLogDoc>(logId);
                    existingRev = existing._rev;
                } catch (err: unknown) {
                    if (getErrorStatus(err) !== 404) throw err;
                }
                const doc: ReviewLogDoc = {
                    _id: logId,
                    ...(existingRev ? { _rev: existingRev } : {}),
                    type: 'review_log',
                    cardId,
                    timestamp,
                    rating,
                    xp,
                    created_at: new Date().toISOString()
                };

                await this.db.put(doc);
            });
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
            const losingRevs: string[] = [];
            try {
                const existing = await this.db.get<CardStateDoc>(cardId, { conflicts: true });
                if (existing._conflicts?.length) {
                    losingRevs.push(...existing._conflicts);
                }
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
                delete cardDoc._conflicts;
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

            const logId = `review_${timestamp}_${cardId}`;
            let existingLogRev: string | undefined;
            try {
                existingLogRev = (await this.db.get<ReviewLogDoc>(logId))._rev;
            } catch (err: unknown) {
                if (getErrorStatus(err) !== 404) throw err;
            }

            const logDoc: ReviewLogDoc = {
                _id: logId,
                ...(existingLogRev ? { _rev: existingLogRev } : {}),
                type: 'review_log',
                cardId,
                timestamp,
                rating,
                xp,
                created_at: now
            };

            const results = await this.db.bulkDocs([
                cardDoc,
                logDoc,
                ...losingRevs.map((rev) => ({ _id: cardId, _rev: rev, _deleted: true as const })),
            ]);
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
        const keys = [
            ...states.map(s => s.cardId),
            ...logs.map(log => `review_${log.timestamp}_${log.cardId}`),
        ];
        const revs = await this.existingRevsByKeys(keys);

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
            const results = await this.bulkDocsChunked(docs);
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

    private async cancelLiveSync(): Promise<void> {
        if (this.syncHandler) {
            this.syncHandler.cancel();
            this.syncHandler = null;
        }
        if (this.liveRemoteDb) {
            const prevRemote = this.liveRemoteDb;
            this.liveRemoteDb = null;
            await closeRemoteDb(prevRemote).catch(() => {});
        }
    }

    async setupSync(remoteUrl: string): Promise<void> {
        const remoteDb = this.createRemoteDb(remoteUrl);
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

            await this.cancelLiveSync();
            this.liveRemoteDb = remoteDb;

            this.syncHandler = this.db.sync(remoteDb, {
                live: true,
                retry: true
            })
            .on('change', (info: unknown) => {
                console.debug('Sync change:', info);
                this.retryCount = 0;
                if (this.syncEventHandlers.onChange) {
                    this.syncEventHandlers.onChange(info);
                }
            })
            .on('paused', (err: unknown) => {
                console.debug('Sync paused:', err ? sanitizeErrorForDisplay(err) : undefined);

                // Check for fatal errors (404 Not Found, 401 Unauthorized, 403 Forbidden)
                const status = getErrorStatus(err);
                if (status === 404 || status === 401 || status === 403) {
                    console.error('Sync fatal error, stopping:', sanitizeErrorForDisplay(err));
                    void this.cancelLiveSync();
                    if (this.syncEventHandlers.onError) {
                        this.syncEventHandlers.onError(err);
                    }
                    return;
                }

                // Idle paused (err == null) indicates a healthy cycle; reset backoff error counter.
                if (!err) {
                    this.retryCount = 0;
                    return;
                }

                this.retryCount++;
                if (this.retryCount > this.maxRetries) {
                     console.error(`Max retries (${this.maxRetries}) reached. Stopping sync.`);
                     void this.cancelLiveSync();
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
                if (this.syncEventHandlers.onActive) {
                    this.syncEventHandlers.onActive();
                }
            })
            .on('error', (err: unknown) => {
                console.error('Sync error:', sanitizeErrorForDisplay(err));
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
            console.error('Error setting up sync:', sanitizeErrorForDisplay(error));
            throw error;
        }
    }

    async testConnection(remoteUrl: string): Promise<{ remoteInfo: unknown; localInfo: unknown }> {
        const remoteDb = this.createRemoteDb(remoteUrl);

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

    async manualSync(timeoutMs = 30000): Promise<void> {
        if (!this.remoteUrl) {
            throw new Error('No remote URL configured');
        }

        if (this.syncing) {
            throw new Error('Sync already in progress');
        }

        this.syncing = true;
        const remoteDb = this.createRemoteDb(this.remoteUrl);

        try {
            return await new Promise((resolve, reject) => {
                let settled = false;
                let timer: number | undefined;
                const finish = (err?: unknown) => {
                    if (settled) return;
                    settled = true;
                    if (timer !== undefined && typeof window !== 'undefined') window.clearTimeout(timer);
                    this.manualSyncHandler = null;
                    if (err !== undefined) reject(toError(err));
                    else resolve();
                };

                const handler = this.db.sync(remoteDb);
                this.manualSyncHandler = handler;

                if (timeoutMs > 0 && typeof window !== 'undefined') {
                    timer = window.setTimeout(() => {
                        handler.cancel();
                        finish(new Error('Sync request timed out'));
                    }, timeoutMs);
                }

                void handler
                    .on('change', (info: unknown) => {
                        console.debug('Manual sync change:', info);
                        if (this.syncEventHandlers.onChange) {
                            this.syncEventHandlers.onChange(info);
                        }
                    })
                    .on('denied', (err: unknown) => {
                        console.error('Manual sync denied:', sanitizeErrorForDisplay(err));
                        if (this.syncEventHandlers.onError) {
                            this.syncEventHandlers.onError(err);
                        }
                        finish(new Error(sanitizeErrorForDisplay(err) || 'Sync denied by remote database'));
                    })
                    .on('paused', (err: unknown) => {
                        if (!err) return;
                        console.error('Manual sync paused with error:', sanitizeErrorForDisplay(err));
                        handler.cancel();
                        if (this.syncEventHandlers.onError) {
                            this.syncEventHandlers.onError(err);
                        }
                        finish(err);
                    })
                    .on('complete', (info: unknown) => {
                        console.debug('Manual sync complete:', info);
                        void (async () => {
                            try {
                                await this.writeSyncMeta({ lastSyncTime: new Date().toISOString() }).catch((err: unknown) => {
                                    console.error('Failed to update sync time:', sanitizeErrorForDisplay(err));
                                });
                                if (this.syncEventHandlers.onComplete) {
                                    this.syncEventHandlers.onComplete(info);
                                }
                                finish();
                            } catch (err: unknown) {
                                finish(err);
                            }
                        })();
                    })
                    .on('error', (err: unknown) => {
                        console.error('Manual sync error:', sanitizeErrorForDisplay(err));
                        if (this.syncEventHandlers.onError) {
                            this.syncEventHandlers.onError(err);
                        }
                        finish(err);
                    });
            });
        } finally {
            if (this.manualSyncHandler) {
                this.manualSyncHandler.cancel();
                this.manualSyncHandler = null;
            }
            this.syncing = false;
            await closeRemoteDb(remoteDb).catch(() => {});
        }
    }

    async stopSync(): Promise<void> {
        if (this.manualSyncHandler) {
            this.manualSyncHandler.cancel();
            this.manualSyncHandler = null;
        }
        await this.cancelLiveSync();
        if (this.closed) return;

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

    async hasDocumentHistory(): Promise<boolean> {
        const changes = await this.db.changes({ limit: 1 });
        return changes.results.length > 0;
    }

    async compact(): Promise<void> {
        await this.db.compact();
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        if (this.manualSyncHandler) {
            this.manualSyncHandler.cancel();
            this.manualSyncHandler = null;
        }
        await this.cancelLiveSync();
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
            doc && (doc.type === 'card_state' || doc.type === 'review_log') && !desired.has(doc._id) && doc._rev
                ? [{ _id: doc._id, _rev: doc._rev, _deleted: true as const }] : []);
        if (deletions.length > 0) {
            const results = await this.bulkDocsChunked(deletions);
            const error = results.find(result => 'error' in result);
            if (error) throw new Error(`Could not repair progress: ${getErrorMessage(error)}`);
        }
    }

    async deleteFileStates(path: string, cardIds: string[]): Promise<string[]> {
        const ids = new Set(cardIds);
        const docs: CardStateDoc[] = [];
        for (const range of CARD_RANGES) {
            const result = await this.db.allDocs<CardStateDoc>({ include_docs: true, ...range });
            for (const { doc } of result.rows) {
                if (doc?.type === 'card_state' && (ids.has(doc.cardId) || doc.filePath === path || doc.filePath.startsWith(`${path}/`))) {
                    docs.push(doc);
                }
            }
        }
        if (docs.length > 0) {
            const deletions = docs
                .filter((doc): doc is CardStateDoc & { _rev: string } => typeof doc._rev === 'string')
                .map(doc => ({ _id: doc._id, _rev: doc._rev, _deleted: true as const }));
            const results = await this.bulkDocsChunked(deletions);
            const error = results.find(result => 'error' in result);
            if (error) throw new Error(`Could not delete schedules: ${getErrorMessage(error)}`);
        }
        return docs.map(doc => doc.cardId);
    }

    async clearReviewProgress(): Promise<void> {
        const result = await this.db.allDocs<CardStateDoc | ReviewLogDoc>({ include_docs: true });
        const deletions = result.rows.flatMap(({ doc }) =>
            doc && (doc.type === 'card_state' || doc.type === 'review_log') && doc._rev
                ? [{ _id: doc._id, _rev: doc._rev, _deleted: true as const }]
                : []);
        // Keep deletion revisions so sync removes remote progress instead of downloading it again.
        if (deletions.length > 0) {
            const results = await this.bulkDocsChunked(deletions);
            const error = results.find(result => 'error' in result);
            if (error) throw new Error(`Could not clear review progress: ${getErrorMessage(error)}`);
        }
    }

    async destroy(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        if (this.manualSyncHandler) {
            this.manualSyncHandler.cancel();
            this.manualSyncHandler = null;
        }
        await this.cancelLiveSync();
        await this.db.destroy();
    }

    async getDatabaseInfo(): Promise<unknown> {
        return await this.db.info();
    }
}
