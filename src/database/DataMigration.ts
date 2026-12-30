import { PouchDBManager } from './PouchDBManager';
import { Card as FSRSCard, Rating } from 'ts-fsrs';

export interface LegacyPluginData {
    settings: {
        deckTag: string;
        newCardsPerDay: number;
        reviewsPerDay: number;
        fontSize: number;
        fsrsParams: {
            request_retention: number;
            maximum_interval: number;
            w: number[];
        };
    };
    cardData: Record<string, FSRSCard>;
    reviewHistory: Array<{
        cardId: string;
        timestamp: number;
        rating: Rating;
        xp?: number;
    }>;
}

function coerceFsrsDates(fsrsData: FSRSCard): FSRSCard {
    const due = fsrsData.due instanceof Date ? fsrsData.due : new Date(fsrsData.due);
    if (Number.isNaN(due.getTime())) {
        throw new Error('Invalid due date in legacy card data');
    }
    const rawLast = fsrsData.last_review;
    const lastReview = rawLast === undefined || rawLast === null
        ? undefined
        : (rawLast instanceof Date ? rawLast : new Date(rawLast));
    if (lastReview && Number.isNaN(lastReview.getTime())) {
        throw new Error('Invalid last_review date in legacy card data');
    }
    return {
        ...fsrsData,
        due,
        ...(lastReview ? { last_review: lastReview } : {}),
    };
}

export class DataMigration {
    private pouchDB: PouchDBManager;
    private skippedCardIds = new Set<string>();

    constructor(pouchDB: PouchDBManager) {
        this.pouchDB = pouchDB;
    }

    /**
     * Migrate from legacy data.json format to PouchDB
     */
    async migrateFromLegacy(legacyData: LegacyPluginData, deckMapping: Record<string, { deckId: string; filePath: string }>): Promise<void> {
        console.debug('Starting migration from legacy data.json to PouchDB...');
        this.skippedCardIds.clear();

        try {
            // 1. Migrate Settings
            if (legacyData.settings) {
                console.debug('Migrating settings...');
                await this.pouchDB.saveSettings(legacyData.settings);
            }

            // 2. Migrate Card States
            const cardEntries = Object.entries(legacyData.cardData ?? {});
            console.debug(`Migrating ${cardEntries.length} card states...`);
            let migratedCards = 0;
            let skippedCards = 0;
            let failedCards = 0;
            let firstError: unknown = null;

            for (const [cardId, fsrsData] of cardEntries) {
                const mapping = deckMapping[cardId] ?? (cardId.startsWith('note::')
                    ? { deckId: '', filePath: cardId.slice(6) }
                    : undefined);

                if (!mapping) {
                    console.debug(`No deck mapping found for card: ${cardId} (orphaned)`);
                    this.skippedCardIds.add(cardId);
                    skippedCards++;
                    continue;
                }

                try {
                    await this.pouchDB.saveCardState(
                        cardId,
                        mapping.deckId,
                        mapping.filePath,
                        coerceFsrsDates(fsrsData)
                    );
                    migratedCards++;
                } catch (error) {
                    console.error(`Failed to migrate card ${cardId}:`, error);
                    failedCards++;
                    if (!firstError) firstError = error;
                }
            }

            console.debug(`Card states migrated: ${migratedCards}, skipped: ${skippedCards}, failed: ${failedCards}`);
            if (failedCards > 0) {
                throw firstError instanceof Error ? firstError : new Error(`Failed to migrate ${failedCards} card states`);
            }

            // 3. Migrate Review History
            const history = Array.isArray(legacyData.reviewHistory) ? legacyData.reviewHistory : [];
            console.debug(`Migrating ${history.length} review logs...`);
            let migratedLogs = 0;
            let failedLogs = 0;

            for (const log of history) {
                try {
                    await this.pouchDB.addReviewLog(log.cardId, log.timestamp, log.rating, log.xp);
                    migratedLogs++;
                } catch (error) {
                    console.error('Failed to migrate review log:', error);
                    failedLogs++;
                    if (!firstError) firstError = error;
                }
            }

            if (failedLogs > 0) {
                throw firstError instanceof Error ? firstError : new Error(`Failed to migrate ${failedLogs} review logs`);
            }

            console.debug(`Review logs migrated: ${migratedLogs}`);
            console.debug('Migration completed successfully!');

        } catch (error) {
            console.error('Migration failed:', error);
            throw error;
        }
    }

    /**
     * Export current PouchDB data to legacy format (for backup)
     */
    async exportToLegacyFormat(): Promise<LegacyPluginData> {
        console.debug('Exporting PouchDB data to legacy format...');

        const settings = await this.pouchDB.getSettings();
        const cardStates = await this.pouchDB.getAllCardStates();
        const reviewHistory = await this.pouchDB.getReviewHistory();

        if (!settings) {
            throw new Error('Settings not found in database');
        }

        return {
            settings,
            cardData: cardStates,
            reviewHistory
        };
    }

    /**
     * Verify migration integrity
     */
    async verifyMigration(
        legacyData: LegacyPluginData,
        deckMapping?: Record<string, { deckId: string; filePath: string }>,
    ): Promise<{
        success: boolean;
        errors: string[];
        stats: {
            totalCards: number;
            migratedCards: number;
            totalLogs: number;
            migratedLogs: number;
        };
    }> {
        console.debug('Verifying migration...');
        const errors: string[] = [];

        // Check settings when legacy settings exist
        if (legacyData.settings) {
            const settings = await this.pouchDB.getSettings();
            if (!settings) {
                errors.push('Settings not migrated');
            }
        }

        // Check non-skipped card states
        const cardStates = await this.pouchDB.getAllCardStates();
        const rawCardIds = Object.keys(legacyData.cardData ?? {});
        const expectedCardIds = rawCardIds.filter((cardId) => {
            if (deckMapping) {
                return Boolean(deckMapping[cardId]) || cardId.startsWith('note::');
            }
            return !this.skippedCardIds.has(cardId);
        });
        const totalCards = expectedCardIds.length;
        const migratedCards = expectedCardIds.filter((id) => Boolean(cardStates[id])).length;

        if (migratedCards < totalCards) {
            errors.push(`Only ${migratedCards}/${totalCards} cards migrated`);
        }

        // Check review logs
        const reviewHistory = await this.pouchDB.getReviewHistory();
        const expectedLogs = Array.isArray(legacyData.reviewHistory) ? legacyData.reviewHistory : [];
        const migratedLogKeys = new Set(reviewHistory.map((log) => `${log.timestamp}_${log.cardId}`));
        const totalLogs = expectedLogs.length;
        const migratedLogs = expectedLogs.filter((log) => migratedLogKeys.has(`${log.timestamp}_${log.cardId}`)).length;

        if (migratedLogs < totalLogs) {
            errors.push(`Only ${migratedLogs}/${totalLogs} review logs migrated`);
        }

        return {
            success: errors.length === 0,
            errors,
            stats: {
                totalCards,
                migratedCards,
                totalLogs,
                migratedLogs
            }
        };
    }
}
