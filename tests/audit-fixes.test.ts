import { describe, it, expect, vi, afterEach } from 'vitest';
import { Rating, State, createEmptyCard, generatorParameters } from 'ts-fsrs';

vi.hoisted(() => {
    Object.assign(globalThis, { self: globalThis });
});

import 'fake-indexeddb/auto';

vi.mock('obsidian', () => ({
    Notice: class { hide() {} },
    TFile: class {},
}));

import { DataManager } from '../src/data/DataManager';
import { DataMigration, type LegacyPluginData } from '../src/database/DataMigration';
import { PouchDBManager } from '../src/database/PouchDBManager';
import { buildSequences, computeLossForWeights, optimize } from '../src/data/FsrsOptimizer';
import { convertToLemma } from '../src/data/importCards';
import { parseBackup } from '../src/data/backup';
import { DEFAULT_SETTINGS, buildAuthenticatedUrl } from '../src/data/constants';

let dbIdx = 0;
const openedDbs: PouchDBManager[] = [];

afterEach(async () => {
    await Promise.all(openedDbs.splice(0).map(db => db.close()));
});

function createManager(content: string, path = 'Deck.md', extraSettings: Record<string, unknown> = {}) {
    const file = { path, basename: path.replace(/\.md$/, ''), stat: { mtime: 1 } };
    const plugin = {
        app: {
            vault: {
                getMarkdownFiles: () => [file],
                read: async () => content,
                getAbstractFileByPath: (p: string) => (p === file.path ? file : null),
            },
            metadataCache: {
                getFileCache: () => ({ frontmatter: { tags: ['flashcards'] } }),
            },
        },
        settings: { ...DEFAULT_SETTINGS, gamification: { ...DEFAULT_SETTINGS.gamification }, usePouchDB: false, ...extraSettings },
        loadData: async () => null,
        saveData: async () => undefined,
    };
    return { dm: new DataManager(plugin as never), file, plugin };
}

describe('Parser and scheduling fixes', () => {
    it('skips YAML frontmatter, fenced code blocks, math blocks, and inline code colons', async () => {
        const md = [
            '---',
            'tags: [flashcards]',
            'url: https://example.com',
            'note::not-a-card',
            '---',
            '',
            '```cpp',
            'std::vector<int> v;',
            '---card---',
            'fake::card',
            '---',
            'fake back',
            '---end---',
            '==c1::hidden in code==',
            '```',
            '',
            '$$',
            'f::A -> B',
            '==c1::hidden in math==',
            '$$',
            '',
            'Use `std::map` for ordered lookups.',
            'Real question::Real answer',
        ].join('\n');

        const { dm } = createManager(md);
        await dm.buildIndex();
        const cards = dm.getAllCards();
        expect(cards).toHaveLength(1);
        expect(cards[0].front).toBe('Real question');
        expect(cards[0].back).toBe('Real answer');
    });

    it('does not treat math exponents like e^x as block IDs', async () => {
        const md = [
            '---card---',
            'Derivative of e^x',
            '---',
            'e^x',
            '---end---',
            '',
            'What is ==c1::e^x== and ==c2::2^n==',
        ].join('\n');

        const { dm } = createManager(md);
        await dm.buildIndex();
        const cards = dm.getAllCards();
        expect(cards).toHaveLength(3);
        const basic = cards.find(c => c.type === 'basic')!;
        expect(basic.front).toBe('Derivative of e^x');
        expect(basic.id).not.toContain('::x');
        expect(cards.every(c => !c.id.endsWith('::n-1'))).toBe(true);
    });

    it('does not bury non-cloze cards sharing a ^prefix-N block ID', async () => {
        const md = [
            'Question 1::Answer 1 ^fact-1',
            'Question 2::Answer 2 ^fact-2',
        ].join('\n');
        const { dm } = createManager(md, 'Deck.md', { burySiblings: true });
        await dm.buildIndex();
        const [c1, c2] = dm.getAllCards();
        expect(dm.areSiblings(c1, c2)).toBe(false);
        expect(dm.getReviewQueue(dm.getDecks()[0].id)).toHaveLength(2);
    });

    it('updates undoStack card IDs after renaming a deck note', async () => {
        const { dm, file } = createManager('Question::Answer', 'Old.md');
        await dm.buildIndex();
        const card = dm.getAllCards()[0];
        dm.updateCard(card, Rating.Good);

        file.path = 'New.md';
        await dm.renameDeck(file as never, 'Old.md');

        const renamedCard = dm.getAllCards()[0];
        expect(renamedCard.fsrsData?.reps).toBe(1);
        dm.undoLastRating();
        expect(dm.getAllCards()[0].fsrsData).toBeUndefined();
        expect(dm.getReviewHistory()).toHaveLength(0);
    });

    it('classifies card maturity using State.Review only and handles duplicate backup logs', async () => {
        const { dm } = createManager('Q1::A1 ^c1\nQ2::A2 ^c2');
        await dm.buildIndex();
        const [c1, c2] = dm.getAllCards();
        const store = (dm as unknown as { fsrsDataStore: Record<string, ReturnType<typeof createEmptyCard>> }).fsrsDataStore;

        const learningHighStability = createEmptyCard();
        learningHighStability.state = State.Learning;
        learningHighStability.stability = 30;
        store[c1.id] = learningHighStability;

        const newCardEntry = createEmptyCard();
        newCardEntry.state = State.New;
        store[c2.id] = newCardEntry;

        const stats = dm.getStats();
        expect(stats.maturity).toEqual({ mature: 0, young: 0, learning: 1, new: 1 });

        const dupBackup = parseBackup(JSON.stringify({
            cardData: {
                'note::Journal.md': {
                    due: '2026-06-01T00:00:00Z',
                    last_review: '2026-05-01T00:00:00Z',
                    stability: 3,
                    difficulty: 5,
                    elapsed_days: 1,
                    scheduled_days: 3,
                    reps: 1,
                    lapses: 0,
                    state: State.Review,
                },
            },
            reviewHistory: [
                { cardId: c1.id, timestamp: 1700000000000, rating: 3 },
                { cardId: c1.id, timestamp: 1700000000000, rating: 3 },
            ],
        }));
        const res = await dm.importBackup(dupBackup);
        expect(res.reviews).toBe(1);
        expect(dm.getGamificationStats().totalCardsReviewed).toBe(1);
    });
});

describe('FsrsOptimizer Rating 1..4 alignment', () => {
    it('differentiates Again (1) lapses from Good/Easy recall and excludes note:: logs', () => {
        const now = Date.now();
        const day = 24 * 3600 * 1000;
        const sequences = buildSequences([
            { cardId: 'note::Ignored.md', timestamp: now - 5 * day, rating: Rating.Good },
            { cardId: 'note::Ignored.md', timestamp: now - 2 * day, rating: Rating.Good },
            { cardId: 'c1', timestamp: now - 10 * day, rating: Rating.Good },
            { cardId: 'c1', timestamp: now - 5 * day, rating: Rating.Again },
            { cardId: 'c1', timestamp: now - 4 * day, rating: Rating.Easy },
        ]);
        expect(sequences).toHaveLength(1);
        expect(sequences[0].cardId).toBe('c1');

        const w = [...generatorParameters().w];
        const lossWithAgain = computeLossForWeights(w, sequences, 0.9, 36500, 0);
        const goodOnlySeq = buildSequences([
            { cardId: 'c1', timestamp: now - 10 * day, rating: Rating.Good },
            { cardId: 'c1', timestamp: now - 5 * day, rating: Rating.Good },
            { cardId: 'c1', timestamp: now - 4 * day, rating: Rating.Easy },
        ]);
        const lossWithoutAgain = computeLossForWeights(w, goodOnlySeq, 0.9, 36500, 0);
        expect(Number.isFinite(lossWithAgain)).toBe(true);
        expect(lossWithAgain).toBeGreaterThan(lossWithoutAgain);

        const result = optimize(sequences, w, 0.9, 36500, { populationSize: 5, generations: 2, gamma: 0 });
        expect(result.weights[7]).toBeLessThanOrEqual(0.75);
    });
});

describe('DataMigration, importCards, and URL encoding fixes', () => {
    it('coerces ISO date strings and preserves #review notes and XP during migration', async () => {
        const db = new PouchDBManager(`migration_fix_${++dbIdx}`);
        openedDbs.push(db);
        const migration = new DataMigration(db);

        const legacy = {
            settings: {
                deckTag: 'flashcards',
                newCardsPerDay: 20,
                reviewsPerDay: 200,
                fontSize: 18,
                fsrsParams: { request_retention: 0.9, maximum_interval: 36500, w: [...generatorParameters().w] },
            },
            cardData: {
                c1: {
                    due: '2026-07-01T00:00:00.000Z',
                    last_review: '2026-06-25T00:00:00.000Z',
                    stability: 5,
                    difficulty: 4,
                    elapsed_days: 1,
                    scheduled_days: 6,
                    reps: 2,
                    lapses: 0,
                    state: State.Review,
                    learning_steps: 0,
                },
                'note::Journal.md': {
                    due: '2026-07-02T00:00:00.000Z',
                    stability: 2,
                    difficulty: 5,
                    elapsed_days: 0,
                    scheduled_days: 2,
                    reps: 1,
                    lapses: 0,
                    state: State.Review,
                    learning_steps: 0,
                },
            },
            reviewHistory: [
                { cardId: 'c1', timestamp: 1700000000000, rating: Rating.Good, xp: 30 },
            ],
        } as unknown as LegacyPluginData;

        await migration.migrateFromLegacy(legacy, { c1: { deckId: 'd1', filePath: 'Deck.md' } });
        const verification = await migration.verifyMigration(legacy);
        expect(verification.success).toBe(true);
        expect(verification.stats.migratedCards).toBe(2);
        expect((await db.getReviewHistory())[0].xp).toBe(30);
    });

    it('preserves # lines inside multiline quoted CSV cells', () => {
        const csv = '"# Python heading\nprint(1)","Code example"\nPlainQ,PlainA\n';
        const out = convertToLemma(csv, 'flashcards', () => `fsrs-${Math.random().toString(36).slice(2, 8)}`);
        expect(out.cards).toBe(2);
        expect(out.markdown).toContain('# Python heading');
    });

    it('percent-encodes literal %20 in passwords when building authenticated CouchDB URLs', () => {
        const url = buildAuthenticatedUrl('https://db.example.com:5984', 'lemma', 'alice', 'pass%20word');
        const parsed = new URL(url);
        expect(decodeURIComponent(parsed.password)).toBe('pass%20word');
    });
});
