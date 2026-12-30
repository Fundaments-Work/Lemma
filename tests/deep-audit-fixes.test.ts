import { describe, it, expect, vi, afterEach } from 'vitest';
import { Rating, State, createEmptyCard, generatorParameters } from 'ts-fsrs';

vi.hoisted(() => {
    Object.assign(globalThis, { self: globalThis });
});

import 'fake-indexeddb/auto';
import PouchDB from 'pouchdb-browser';

vi.mock('obsidian', () => {
    class MockNotice {
        hide() {}
    }
    class MockTFile {
        path: string;
        basename: string;
        extension = 'md';
        stat = { mtime: 1 };
        constructor(path: string, basename?: string) {
            this.path = path;
            this.basename = basename || path.split('/').pop()?.replace(/\.md$/, '') || 'untitled';
        }
    }
    class MockComponent {
        unload() {}
        load() {}
    }
    class MockButtonComponent {
        buttonEl = {
            hide() {},
            show() {},
            addClass() {},
            createEl: () => ({}),
        };
        setButtonText() { return this; }
        setCta() { return this; }
        setIcon() { return this; }
        setTooltip() { return this; }
        setDisabled() { return this; }
        onClick() { return this; }
    }
    class MockModal {
        app: unknown;
        contentEl = makeMockEl();
        containerEl = makeMockEl();
        modalEl = makeMockEl();
        titleEl = makeMockEl();
        scope = { register: () => {} };
        constructor(app: unknown) { this.app = app; }
        open() {}
        close() {}
    }
    function makeMockEl(): any {
        const classes = new Set<string>();
        const el: any = {
            style: {},
            children: [],
            classList: { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c), contains: (c: string) => classes.has(c) },
            addClass: (c: string) => { classes.add(c); return el; },
            removeClass: (...cs: string[]) => { cs.forEach((c) => classes.delete(c)); return el; },
            empty: () => { el.children = []; },
            hide: () => { el.style.display = 'none'; },
            show: () => { el.style.display = ''; },
            setText: (t: string) => { el.textContent = t; },
            setCssProps: () => {},
            setAttribute: () => {},
            createDiv: () => makeMockEl(),
            createSpan: () => makeMockEl(),
            createEl: () => makeMockEl(),
            querySelector: () => makeMockEl(),
            addEventListener: () => {},
            removeEventListener: () => {},
            setPointerCapture: () => {},
            hasPointerCapture: () => false,
            releasePointerCapture: () => {},
            focus: () => {},
        };
        return el;
    }
    return {
        Notice: MockNotice,
        TFile: MockTFile,
        Component: MockComponent,
        ButtonComponent: MockButtonComponent,
        Modal: MockModal,
        MarkdownRenderer: { render: () => Promise.resolve() },
        setIcon: () => {},
        debounce: (fn: (...args: unknown[]) => unknown) => Object.assign(fn, { cancel: () => {} }),
        Platform: { isDesktop: true, isMobile: false },
    };
});

import { DataManager } from '../src/data/DataManager';
import { PouchDBManager } from '../src/database/PouchDBManager';
import { DataMigration, type LegacyPluginData } from '../src/database/DataMigration';
import { parseBackup } from '../src/data/backup';
import { buildSequences, computeLossForWeights, optimize, optimizeAsync } from '../src/data/FsrsOptimizer';
import { convertToLemma } from '../src/data/importCards';
import { DEFAULT_SETTINGS, buildAuthenticatedUrl, splitRemoteUrlAuth } from '../src/data/constants';
import { ReviewModal } from '../src/ui/ReviewModal';

let dbSeq = 0;
const openManagers: Array<PouchDBManager | DataManager> = [];

afterEach(async () => {
    for (const item of openManagers.splice(0)) {
        if (item instanceof DataManager) {
            await item.shutdown();
        } else {
            await item.close();
        }
    }
});

function createVaultManager(
    files: Array<{ path: string; content: string; frontmatter?: Record<string, unknown> }>,
    options: { usePouchDB?: boolean; dbName?: string; saved?: unknown; onSave?: (data: unknown) => void } = {},
) {
    const fileObjs = files.map((f) => ({
        path: f.path,
        basename: f.path.split('/').pop()?.replace(/\.md$/, '') ?? 'Deck',
        extension: 'md',
        stat: { mtime: 1 },
    }));
    const contentMap = new Map(files.map((f) => [f.path, f.content]));
    const fmMap = new Map(files.map((f) => [f.path, f.frontmatter ?? { tags: ['flashcards'] }]));

    const plugin = {
        app: {
            vault: {
                getMarkdownFiles: () => fileObjs,
                getAbstractFileByPath: (p: string) => fileObjs.find((f) => f.path === p) ?? null,
                read: async (file: { path: string }) => contentMap.get(file.path) ?? '',
            },
            metadataCache: {
                getFileCache: (file: { path: string }) => ({ frontmatter: fmMap.get(file.path) ?? { tags: ['flashcards'] } }),
            },
        },
        settings: {
            ...DEFAULT_SETTINGS,
            usePouchDB: options.usePouchDB ?? false,
            databaseName: options.dbName ?? `deep_audit_${++dbSeq}`,
            gamification: { ...DEFAULT_SETTINGS.gamification },
        },
        manifest: { version: '1.2.2' },
        loadData: async () => options.saved ?? null,
        saveData: async (data: unknown) => {
            options.onSave?.(data);
        },
        refreshDashboardView: () => {},
    };
    const dm = new DataManager(plugin as never);
    (plugin as { dataManager?: DataManager }).dataManager = dm;
    openManagers.push(dm);
    return { dm, plugin };
}

describe('Persistence, deadlock, and sync reliability fixes', () => {
    it('completes removeDeck(deckId, true) and shutdown() without self-deadlock', async () => {
        let saved: unknown = null;
        const dbName = `no_deadlock_${++dbSeq}`;
        const { dm } = createVaultManager(
            [{ path: 'Decks/Alpha.md', content: 'Front::Back ^a1\n' }],
            { usePouchDB: true, dbName, onSave: (d) => { saved = d; } },
        );
        await dm.load();
        const card = dm.getAllCards()[0];
        dm.updateCard(card, Rating.Good);

        const deckId = dm.getDeckId('Decks/Alpha.md');
        dm.removeDeck(deckId, true);

        const shutDone = Promise.race([
            dm.shutdown().then(() => 'closed'),
            new Promise<string>((_, reject) => setTimeout(() => reject(new Error('Deadlocked on shutdown')), 1500)),
        ]);
        await expect(shutDone).resolves.toBe('closed');
        expect((saved as { cardData: Record<string, unknown> }).cardData[card.id]).toBeUndefined();

        const checkDb = new PouchDBManager(dbName);
        openManagers.push(checkDb);
        expect(await checkDb.getAllCardStates()).toEqual({});
    });

    it('resolves _conflicts deterministically in PouchDB card states', async () => {
        const nameA = `conflict_a_${++dbSeq}`;
        const nameB = `conflict_b_${++dbSeq}`;
        const rawA = new PouchDB(nameA);
        const rawB = new PouchDB(nameB);
        const earlier = createEmptyCard(new Date('2026-01-01T00:00:00Z'));
        earlier.reps = 1;
        earlier.due = new Date('2026-01-02T00:00:00Z');
        const newer = createEmptyCard(new Date('2026-01-05T00:00:00Z'));
        newer.reps = 5;
        newer.due = new Date('2026-01-20T00:00:00Z');

        await rawA.put({
            _id: 'c1',
            type: 'card_state',
            cardId: 'c1',
            deckId: 'd1',
            filePath: 'Deck.md',
            due: earlier.due.toISOString(),
            stability: earlier.stability,
            difficulty: earlier.difficulty,
            elapsed_days: 0,
            scheduled_days: 1,
            reps: 1,
            lapses: 0,
            state: State.Review,
            updated_at: '2026-01-01T00:00:00.000Z',
            created_at: '2026-01-01T00:00:00.000Z',
        });
        await rawB.put({
            _id: 'c1',
            type: 'card_state',
            cardId: 'c1',
            deckId: 'd1',
            filePath: 'Deck.md',
            due: newer.due.toISOString(),
            stability: newer.stability,
            difficulty: newer.difficulty,
            elapsed_days: 4,
            scheduled_days: 15,
            reps: 5,
            lapses: 0,
            state: State.Review,
            updated_at: '2026-01-05T00:00:00.000Z',
            created_at: '2026-01-01T00:00:00.000Z',
        });
        await rawA.replicate.from(rawB);
        await rawA.close();
        await rawB.close();

        const manager = new PouchDBManager(nameA);
        openManagers.push(manager);
        const state = await manager.getCardState('c1');
        expect(state?.reps).toBe(5);
        expect(state?.due.toISOString()).toBe('2026-01-20T00:00:00.000Z');
    });

    it('rejects empty or non-http(s) sync URLs and separates credentials via splitRemoteUrlAuth', () => {
        expect(() => buildAuthenticatedUrl('', 'lemma', 'u', 'p')).toThrow();
        expect(() => buildAuthenticatedUrl('not a url', 'lemma', 'u', 'p')).toThrow();
        expect(() => buildAuthenticatedUrl('ftp://couch.example.com', 'lemma', 'u', 'p')).toThrow();

        const full = buildAuthenticatedUrl('https://couch.example.com:5984', 'lemma', 'alice', 'p@ss%20word');
        const split = splitRemoteUrlAuth(full);
        expect(split.url).toBe('https://couch.example.com:5984/lemma');
        expect(split.auth).toEqual({ username: 'alice', password: 'p@ss%20word' });
    });

    it('does not resurrect wiped progress from stale data.json when IndexedDB has reset tombstones', async () => {
        const dbName = `tombstone_guard_${++dbSeq}`;
        let saved: unknown = null;

        const first = createVaultManager(
            [{ path: 'Deck.md', content: 'Q1::A1 ^k1\n' }],
            { usePouchDB: true, dbName, onSave: (d) => { saved = d; } },
        );
        await first.dm.load();
        first.dm.updateCard(first.dm.getAllCards()[0], Rating.Good);
        await first.dm.shutdown();
        openManagers.pop();

        // Simulate reset cleared IndexedDB via tombstones, while stale data.json was synced back externally.
        const staleSnapshot = JSON.parse(JSON.stringify(saved));
        const wiper = new PouchDBManager(dbName);
        await wiper.clearReviewProgress();
        await wiper.close();

        const reloaded = createVaultManager(
            [{ path: 'Deck.md', content: 'Q1::A1 ^k1\n' }],
            { usePouchDB: true, dbName, saved: staleSnapshot },
        );
        await reloaded.dm.load();
        expect(reloaded.dm.getAllCards()[0].fsrsData).toBeUndefined();
        expect(reloaded.dm.getReviewHistory()).toHaveLength(0);
    });

    it('skips malformed legacy card entries without crashing load()', async () => {
        const dbName = `malformed_legacy_${++dbSeq}`;
        const badLegacy = {
            settings: { ...DEFAULT_SETTINGS },
            cardData: {
                bad: { due: 'not-a-date', stability: 1, difficulty: 5, elapsed_days: 0, scheduled_days: 1, reps: 1, lapses: 0, state: State.Review },
                [`${cyrbKey('Deck.md')}::good`]: {
                    due: '2026-07-01T00:00:00.000Z',
                    stability: 5,
                    difficulty: 4,
                    elapsed_days: 1,
                    scheduled_days: 5,
                    reps: 1,
                    lapses: 0,
                    state: State.Review,
                },
            },
            reviewHistory: [],
        };
        function cyrbKey(p: string) {
            return createVaultManager([]).dm.getDeckId(p);
        }
        const { dm } = createVaultManager(
            [{ path: 'Deck.md', content: 'Good::Answer ^good\n' }],
            { usePouchDB: true, dbName, saved: badLegacy },
        );
        await dm.load();
        expect(dm.isDataLoaded()).toBe(true);
        expect(dm.getAllCards()[0].fsrsData?.reps).toBe(1);
    });

    it('handles omitted fields and orphaned cards during DataMigration verification', async () => {
        const db = new PouchDBManager(`mig_orphan_${++dbSeq}`);
        openManagers.push(db);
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
                orphanedCard: createEmptyCard(),
                liveCard: createEmptyCard(),
            },
        } as unknown as LegacyPluginData;

        await migration.migrateFromLegacy(legacy, { liveCard: { deckId: 'd1', filePath: 'Deck.md' } });
        const verification = await migration.verifyMigration(legacy);
        expect(verification.success).toBe(true);
        expect(verification.stats.totalCards).toBe(1);
        expect(verification.stats.migratedCards).toBe(1);
    });
});

describe('Parser, scheduling, stats, optimizer, and UI reliability fixes', () => {
    it('supports space-separated tags strings and parses inline code/math separators correctly', async () => {
        const content = [
            '```ts',
            'not::a card',
            '~~~',
            'still::ignored because tilde does not close backtick',
            '```',
            '',
            '`std::vector`::dynamic array',
            '$f::A \\to B$::function signature',
            '',
            'Sentence with ==c1::`std::map`== container',
            '',
            '---card--- ^b1',
            'Question line',
            '```md',
            '---',
            '---end---',
            '```',
            '---',
            'Real back',
            '---end---',
            '',
            '$$',
            'unclosed math must not drop cards below',
            'Trailing::CardAfterUnclosedMath',
        ].join('\n');

        const { dm } = createVaultManager([
            { path: 'CS.md', content, frontmatter: { tags: 'flashcards programming' } },
        ]);
        await dm.buildIndex();

        const decks = dm.getDecks();
        expect(decks).toHaveLength(1);
        expect(decks[0].groupTag).toBe('programming');

        const cards = dm.getAllCards();
        const vec = cards.find((c) => c.front.includes('`std::vector`') && c.type === 'basic');
        expect(vec?.back).toBe('dynamic array');

        const mathCard = cards.find((c) => c.front.includes('$f::A \\to B$'));
        expect(mathCard?.back).toBe('function signature');

        const cloze = cards.find((c) => c.type === 'cloze');
        expect(cloze?.back).toContain('`std::map`');
        expect(cloze?.front).toBe('Sentence with [...] container');

        const block = cards.find((c) => c.id.endsWith('::b1'));
        expect(block?.back).toBe('Real back');

        const trailing = cards.find((c) => c.front === 'Trailing');
        expect(trailing?.back).toBe('CardAfterUnclosedMath');
    });

    it('updates deck stats on updateCard and counts Rating.Hard as recall in getDetailedStats()', async () => {
        const { dm } = createVaultManager([
            { path: 'D.md', content: 'Q1::A1 ^c1\n' },
        ]);
        await dm.buildIndex();
        const card = dm.getAllCards()[0];
        expect(dm.getDecks()[0].stats.new).toBe(1);

        dm.updateCard(card, Rating.Hard);
        expect(dm.getDecks()[0].stats.new).toBe(0);

        const stats = dm.getDetailedStats();
        expect(stats.retentionCurve).toHaveLength(1);
        expect(stats.retentionCurve[0].actual).toBe(1);
    });

    it('rejects arrays for cardData in parseBackup and strips # in convertToLemma frontmatter', () => {
        expect(() => parseBackup(JSON.stringify({ cardData: [], reviewHistory: [] }))).toThrow();
        const imported = convertToLemma('Q::A\n', '#flashcards');
        expect(imported.markdown).toContain('tags: [flashcards]');
        expect(imported.markdown).not.toContain('tags: [#flashcards]');
    });

    it('handles 17-weight FSRS-4.5 arrays cleanly and supports aborted optimizeAsync()', async () => {
        const seq = buildSequences([
            { cardId: 'c1', timestamp: Date.now() - 5 * 86400_000, rating: Rating.Good },
            { cardId: 'c1', timestamp: Date.now() - 4 * 86400_000, rating: Rating.Hard },
            { cardId: 'c1', timestamp: Date.now() - 2 * 86400_000, rating: Rating.Good },
        ]);
        const w17 = generatorParameters().w.slice(0, 17);
        const loss = computeLossForWeights([...w17], seq, 0.9, 36500, 0.01);
        expect(Number.isFinite(loss)).toBe(true);
        const opt = optimize(seq, w17, 0.9, 36500, { populationSize: 4, generations: 2 });
        expect(Number.isFinite(opt.loss)).toBe(true);

        let aborted = false;
        const canceled = await optimizeAsync(seq, w17, 0.9, 36500, {
            populationSize: 4,
            generations: 10,
            isAborted: () => aborted,
            onProgress: () => { aborted = true; },
        });
        expect(canceled).toBeNull();
    });

    it('ignores shortcuts for cross-window input targets and keeps sibling buried on requeued card undo', () => {
        const { dm, plugin } = createVaultManager([
            { path: 'S.md', content: 'A ==c1::x== ==c2::y== ^s1\n\nB::Two ^s2\n' },
        ]);
        return dm.buildIndex().then(() => {
            const cards = dm.getAllCards();
            const c1 = cards.find((c) => c.id.endsWith('s1-1'))!;
            const c2 = cards.find((c) => c.id.endsWith('s1-2'))!;
            const b = cards.find((c) => c.id.endsWith('s2'))!;

            const modal = new ReviewModal(plugin.app as never, plugin as never, [c1, c2, b], 'S') as any;
            modal.state = 'question';
            let prevented = false;
            modal.handleKeyPress({
                key: ' ',
                altKey: false,
                target: { tagName: 'INPUT' },
                preventDefault: () => { prevented = true; },
            });
            expect(prevented).toBe(false);
            expect(modal.state).toBe('question');

            // Step 0: rate c1 Again -> requeues c1 AND buries sibling c2
            modal.state = 'answer';
            modal.showNextCard = () => Promise.resolve();
            modal.handleRating(Rating.Again);
            expect(modal.queue).toEqual([c1, b, c1]);
            expect(modal.buriedStack).toHaveLength(1);
            expect(modal.buriedStack[0].index).toBe(0);

            // Step 1: rate b, Step 2: rate requeued c1 -> undo Step 2 must NOT unbury c2
            modal.state = 'answer';
            modal.handleRating(Rating.Good);
            modal.state = 'answer';
            modal.handleRating(Rating.Good);
            modal.undoRating();
            expect(modal.queue).not.toContain(c2);

            // Undo Step 1 (b) then Step 0 (c1) -> NOW c2 is restored!
            modal.undoRating();
            modal.undoRating();
            expect(modal.queue).toContain(c2);
        });
    });
});
