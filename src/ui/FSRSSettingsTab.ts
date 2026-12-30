import { App, PluginSettingTab, Setting, Notice } from 'obsidian';
import { generatorParameters } from 'ts-fsrs';
import { getDocCount, getErrorMessage, buildAuthenticatedUrl, sanitizeErrorForDisplay, usesInsecureHttp } from '../data/constants';
import { DataMigration, type LegacyPluginData } from '../database/DataMigration';
import { ResetProgressModal } from './ResetProgressModal';

type FSRSFlashcardsPlugin = import('../plugin/main').FSRSFlashcardsPlugin;

export class FSRSSettingsTab extends PluginSettingTab {
    plugin: FSRSFlashcardsPlugin;
    private activeTab = 'general';
    private deckTagTimer: number | null = null;
    private weightsTimer: number | null = null;
    private syncToggleToken = 0;
    constructor(app: App, plugin: FSRSFlashcardsPlugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    getSettingDefinitions(): unknown[] {
        return [];
    }

    display(): void {
        const { containerEl } = this;
        containerEl.empty();

        const tabNav = containerEl.createDiv({ cls: 'lemma-tab-nav' });
        const tabContent = containerEl.createDiv({ cls: 'lemma-tab-content' });

        const tabs = [
            { id: 'general', label: 'General' },
            { id: 'sync', label: 'Sync' },
            { id: 'advanced', label: 'Advanced' },
            { id: 'about', label: 'About' },
        ];

        const showTab = (tabId: string) => {
            this.activeTab = tabId;
            tabContent.empty();
            tabNav.querySelectorAll('.lemma-tab-button').forEach(b => b.removeClass('active'));
            tabNav.querySelector(`[data-tab="${tabId}"]`)?.addClass('active');
            switch (tabId) {
                case 'general': this.renderGeneralTab(tabContent); break;
                case 'sync': this.renderSyncTab(tabContent); break;
                case 'advanced': this.renderAdvancedTab(tabContent); break;
                case 'about': this.renderAboutTab(tabContent); break;
            }
        };

        tabs.forEach(tab => {
            const btn = tabNav.createEl('button', { cls: 'lemma-tab-button', text: tab.label });
            btn.setAttribute('data-tab', tab.id);
            btn.addEventListener('click', () => showTab(tab.id));
        });

        showTab(this.activeTab);
    }

    private renderGeneralTab(containerEl: HTMLElement) {
        new Setting(containerEl).setName('Review defaults').setHeading();

        new Setting(containerEl)
            .setName('Max new cards per day')
            .setDesc('Default limit of new cards to introduce each day per deck. You can override this per note using frontmatter (e.g. newCardsPerDay: 15).')
            .addText((text) => text
                .setValue(this.plugin.settings.newCardsPerDay.toString())
                .onChange(async (value) => {
                    const num = parseInt(value, 10);
                    if (!isNaN(num) && num >= 0) {
                        this.plugin.settings.newCardsPerDay = num;
                        await this.plugin.saveSettings();
                    }
                }));

        new Setting(containerEl)
            .setName('Max reviews per day')
            .setDesc('Default limit of review cards per day per deck. You can override this per note using frontmatter (e.g. reviewsPerDay: 50).')
            .addText((text) => text
                .setValue(this.plugin.settings.reviewsPerDay.toString())
                .onChange(async (value) => {
                    const num = parseInt(value, 10);
                    if (!isNaN(num) && num >= 0) {
                        this.plugin.settings.reviewsPerDay = num;
                        await this.plugin.saveSettings();
                    }
                }));

        new Setting(containerEl)
            .setName('Bury siblings until next day')
            .setDesc('When studying, defer sibling cards (such as other cloze deletions from the same note) until the next day to prevent recall cues.')
            .addToggle((toggle) => toggle
                .setValue(this.plugin.settings.burySiblings ?? true)
                .onChange(async (value) => {
                    this.plugin.settings.burySiblings = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Leech threshold')
            .setDesc('Number of lapses (forgetting a card) before displaying a leech warning during review and browsing. Set to 0 to disable.')
            .addText((text) => text
                .setValue((this.plugin.settings.leechThreshold ?? 8).toString())
                .onChange(async (value) => {
                    const num = parseInt(value, 10);
                    if (!isNaN(num) && num >= 0) {
                        this.plugin.settings.leechThreshold = num;
                        await this.plugin.saveSettings();
                    }
                }));

        new Setting(containerEl).setName('Deck organization').setHeading();

        new Setting(containerEl)
            .setName('Deck tag')
            .setDesc('The tag used to identify deck notes (e.g. "flashcards" for #flashcards). Any note with this tag is recognized as a deck.')
            .addText((text) => text
                .setPlaceholder('Flashcards')
                .setValue(this.plugin.settings.deckTag)
                .onChange((value) => {
                    this.plugin.settings.deckTag = value.trim();
                    if (this.deckTagTimer !== null) window.clearTimeout(this.deckTagTimer);
                    this.deckTagTimer = window.setTimeout(() => {
                        this.deckTagTimer = null;
                        void (async () => {
                            try {
                                await this.plugin.saveSettings();
                                await this.plugin.dataManager.buildIndex();
                                this.plugin.refreshDashboardView();
                            } catch (error: unknown) {
                                console.error('Failed to update deck tag:', error);
                            }
                        })();
                    }, 350);
                }));

        new Setting(containerEl)
            .setName('Group dashboard decks by')
            .setDesc('Organize decks in the dashboard by the second tag in each flashcard note or by vault folder.')
            .addDropdown((dd) => dd
                .addOption('tag', 'Second tag')
                .addOption('folder', 'Folder')
                .setValue(this.plugin.settings.dashboardGrouping ?? 'tag')
                .onChange(async (value) => {
                    if (value === 'tag' || value === 'folder') {
                        this.plugin.settings.dashboardGrouping = value;
                        await this.plugin.saveSettings();
                        this.plugin.refreshDashboardView();
                    }
                }));

        new Setting(containerEl).setName('Appearance').setHeading();

        new Setting(containerEl)
            .setName('Review font size')
            .setDesc('Text font size in the flashcard review window.')
            .addSlider((slider) => slider
                .setLimits(12, 32, 1)
                .setValue(this.plugin.settings.fontSize)
                .setDynamicTooltip()
                .onChange(async (value) => {
                    this.plugin.settings.fontSize = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl).setName('Storage and database').setHeading();

        new Setting(containerEl)
            .setName('Use PouchDB (IndexedDB)')
            .setDesc('Keep an IndexedDB copy of review progress for CouchDB sync. Settings, schedules, history, XP, and streaks are also saved automatically in the plugin’s data.json file in your vault.')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.usePouchDB)
                .onChange(async (value) => {
                    this.plugin.settings.usePouchDB = value;
                    await this.plugin.saveSettings();
                    this.display();
                    new Notice('Please reload Obsidian for this change to take effect');
                }));

        new Setting(containerEl)
            .setName('Migrate to PouchDB')
            .setDesc('Convert your existing data.json to PouchDB format (requires PouchDB to be enabled).')
            .addButton(btn => btn
                .setButtonText('Migrate now')
                .setCta()
                .setDisabled(!this.plugin.settings.usePouchDB)
                .onClick(async () => {
                    await this.migrateData();
                }));

        new Setting(containerEl).setName('Reset progress').setHeading();

        new Setting(containerEl)
            .setName('Reset all card progress')
            .setDesc('Permanently delete all review history and start from scratch.')
            .addButton(btn => btn
                .setButtonText('Reset progress')
                .setWarning()
                .onClick(() => new ResetProgressModal(this.app, this.plugin).open()));
    }

    private renderSyncTab(containerEl: HTMLElement) {
        new Setting(containerEl).setName('Sync').setHeading();

        new Setting(containerEl)
            .setName('Enable sync')
            .setDesc('Sync your flashcard data with a CouchDB server')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.syncEnabled)
                .onChange(async (value) => {
                    const token = ++this.syncToggleToken;
                    this.plugin.settings.syncEnabled = value;
                    await this.plugin.saveSettings();
                    if (token !== this.syncToggleToken) return;

                    const pouchDB = this.plugin.dataManager.getPouchDB();
                    if (value && pouchDB) {
                        await this.setupSync();
                        if (token !== this.syncToggleToken && !this.plugin.settings.syncEnabled) {
                            await pouchDB.stopSync();
                        }
                    } else if (!value && pouchDB) {
                        await pouchDB.stopSync();
                        new Notice('Sync disabled');
                    }
                    if (token === this.syncToggleToken) {
                        this.display();
                    }
                }));

        new Setting(containerEl)
            .setName('CouchDB server URL')
            .setDesc('Your CouchDB server URL (for example, https://example.com:5984/db)')
            .addText(text => text
                .setPlaceholder('Enter server URL (for example, https://example.com:5984/db)')
                .setValue(this.plugin.settings.syncUrl)
                .onChange(async (value) => {
                    this.plugin.settings.syncUrl = value.trim();
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Database name')
            .setDesc('The name of the database on your CouchDB server')
            .addText(text => text
                .setPlaceholder('Lemma')
                .setValue(this.plugin.settings.syncDbName)
                .onChange(async (value) => {
                    this.plugin.settings.syncDbName = value.trim() || 'lemma';
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Username')
            .setDesc('CouchDB username for authentication')
            .addText(text => text
                .setPlaceholder('Admin')
                .setValue(this.plugin.settings.syncUsername)
                .onChange(async (value) => {
                    this.plugin.settings.syncUsername = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Password')
            .setDesc('CouchDB password (saved in this vault\'s plugin data file)')
            .addText(text => {
                text.setPlaceholder('Enter password')
                    .setValue(this.plugin.settings.syncPassword)
                    .onChange(async (value) => {
                        this.plugin.settings.syncPassword = value;
                        await this.plugin.saveSettings();
                    });
                text.inputEl.type = 'password';
                return text;
            });

        new Setting(containerEl)
            .setName('Test sync')
            .setDesc('Validate connection and run a one-time sync check from settings')
            .addButton((btn) => btn
                .setButtonText('Run test')
                .setDisabled(!this.plugin.settings.usePouchDB)
                .onClick(async () => {
                    await this.testSyncConnection();
                }));

        if (this.plugin.settings.syncEnabled && this.plugin.dataManager.getPouchDB()) {
            new Setting(containerEl)
                .setName('Sync status')
                .setDesc('Check your current sync status')
                .addButton(btn => btn
                    .setButtonText('Check status')
                    .onClick(async () => {
                        const pouchDB = this.plugin.dataManager.getPouchDB();
                        if (pouchDB) {
                            const status = await pouchDB.getSyncStatus();
                            const info = await pouchDB.getDatabaseInfo();
                            const docCount = getDocCount(info);
                            new Notice(`Sync status: ${status.enabled ? 'Active' : 'Inactive'}\nDocs: ${docCount}\nLast sync: ${status.lastSyncTime || 'Never'}`, 10000);
                        }
                    }));
        }
    }

    private renderAdvancedTab(containerEl: HTMLElement) {
        new Setting(containerEl).setName('FSRS parameters').setHeading();
        containerEl.createEl('p', {
            text: 'These settings control the scheduling algorithm. Change them only if you know what you are doing.',
            cls: 'setting-item-description',
        });

        new Setting(containerEl)
            .setName('Reset FSRS parameters')
            .setDesc('Reset to FSRS defaults.')
            .addButton((btn) => btn
                .setButtonText('Reset')
                .setWarning()
                .onClick(async () => {
                    this.plugin.settings.fsrsParams = generatorParameters();
                    await this.plugin.saveSettings();
                    this.plugin.dataManager.updateFsrsParameters(this.plugin.settings.fsrsParams);
                    this.display();
                }));

        new Setting(containerEl)
            .setName('Request retention')
            .setDesc('Target recall probability when a card is due (0.7 to 0.99). Higher values (e.g. 0.90 = 90%) create shorter intervals and more frequent reviews; lower values yield longer intervals. Override per note via frontmatter (e.g. requestRetention: 0.85).')
            .addText((text) => text
                .setValue(this.plugin.settings.fsrsParams.request_retention.toString())
                .onChange(async (value) => {
                    const num = parseFloat(value);
                    if (!isNaN(num) && num > 0 && num < 1) {
                        this.plugin.settings.fsrsParams.request_retention = num;
                        await this.plugin.saveSettings();
                        this.plugin.dataManager.updateFsrsParameters(this.plugin.settings.fsrsParams);
                    }
                }));

        new Setting(containerEl)
            .setName('Maximum interval')
            .setDesc('The maximum scheduling interval in days between reviews (default: 36500 days = 100 years).')
            .addText((text) => text
                .setValue(this.plugin.settings.fsrsParams.maximum_interval.toString())
                .onChange(async (value) => {
                    const num = parseInt(value, 10);
                    if (!isNaN(num) && num > 0) {
                        this.plugin.settings.fsrsParams.maximum_interval = num;
                        await this.plugin.saveSettings();
                        this.plugin.dataManager.updateFsrsParameters(this.plugin.settings.fsrsParams);
                    }
                }));

        new Setting(containerEl)
            .setName('FSRS weights')
            .setDesc('FSRS model parameters (19 numbers) determining memory stability and difficulty. Can be automatically tuned with the optimizer below.')
            .addTextArea((text) => {
                text.setValue(this.plugin.settings.fsrsParams.w.join(', '))
                    .onChange((value) => {
                        if (this.weightsTimer !== null) window.clearTimeout(this.weightsTimer);
                        this.weightsTimer = window.setTimeout(() => {
                            this.weightsTimer = null;
                            void (async () => {
                                try {
                                    const weights = value.split(',').map((entry) => parseFloat(entry.trim()));
                                    if ((weights.length === 19 || weights.length === 17) && weights.every((weight) => Number.isFinite(weight))) {
                                        this.plugin.settings.fsrsParams.w = weights;
                                        await this.plugin.saveSettings();
                                        this.plugin.dataManager.updateFsrsParameters(this.plugin.settings.fsrsParams);
                                    }
                                } catch (error: unknown) {
                                    console.error('Invalid FSRS weights format', error);
                                }
                            })();
                        }, 350);
                    });
                text.inputEl.rows = 5;
                text.inputEl.addClass('fsrs-weights-textarea');
            });

        new Setting(containerEl).setName('Optimization').setHeading();
        new Setting(containerEl)
            .setName('Optimize FSRS weights')
            .setDesc('Automatically tune FSRS weights to your review history for more accurate scheduling.')
            .addButton(btn => btn
                .setButtonText('Run optimizer')
                .setCta()
                .onClick(async () => {
                    const { OptimizerModal } = await import('./OptimizerModal');
                    new OptimizerModal(this.app, this.plugin).open();
                }));
    }

    private renderAboutTab(containerEl: HTMLElement) {
        new Setting(containerEl).setName('About').setHeading();

        new Setting(containerEl)
            .setName('Lemma')
            .setDesc(`v${this.plugin.manifest.version} by Fundaments Work — FSRS spaced repetition flashcards for Obsidian.`);

        new Setting(containerEl)
            .setName('Support development')
            .setDesc('Support continuous development and upcoming features.')
            .addButton((btn) => btn
                .setButtonText('Buy me a momo')
                .setCta()
                .onClick(() => {
                    activeWindow.open('https://buymemomo.com/usefundaments', '_blank');
                }));

        new Setting(containerEl)
            .setName('Documentation and guide')
            .setDesc('Open the interactive flashcard authoring guide and tips.')
            .addButton((btn) => btn
                .setButtonText('Open guide')
                .onClick(async () => {
                    const { HelpModal } = await import('./HelpModal');
                    new HelpModal(this.app, this.plugin).open();
                }));

        new Setting(containerEl)
            .setName('GitHub repository')
            .setDesc('View source code, report issues, and follow releases on GitHub.')
            .addButton((btn) => btn
                .setButtonText('Open repository')
                .onClick(() => {
                    activeWindow.open('https://github.com/Fundaments-Work/Lemma', '_blank');
                }));

        new Setting(containerEl)
            .setName('License')
            .setDesc(`Released under the MIT license, copyright 2025-2026 ${this.plugin.manifest.author}.`)
            .addButton((btn) => btn
                .setButtonText('View license')
                .onClick(() => {
                    activeWindow.open('https://github.com/Fundaments-Work/Lemma/blob/main/LICENSE', '_blank');
                }));

        new Setting(containerEl).setName('Quick card cheatsheet').setHeading();

        const cardBox = containerEl.createDiv({ cls: 'lemma-about-cheatsheet' });
        const cardGrid = cardBox.createDiv({ cls: 'lemma-about-grid' });
        const cardFormats: [string, string][] = [
            ['Basic block', '---card--- ^id \n Question \n --- \n Answer \n ---end---'],
            ['Single-line', 'Question::Answer ^id'],
            ['Reversed', 'Question:::Answer ^id (back -> front)'],
            ['Cloze deletion', 'Sentence with ==c1::hidden text=='],
            ['Image occlusion', '![[mask.png]]::![[reveal.png]] (in-place)'],
            ['Type-in answer', '?type Question::Answer'],
            ['Whole-note', 'Tag note with #review for full-page study'],
        ];
        for (const [key, desc] of cardFormats) {
            cardGrid.createSpan({ cls: 'lemma-about-key', text: key });
            cardGrid.createSpan({ cls: 'lemma-about-val', text: desc });
        }

        new Setting(containerEl).setName('Review shortcuts').setHeading();

        const shortcutBox = containerEl.createDiv({ cls: 'lemma-about-cheatsheet' });
        const shortcutGrid = shortcutBox.createDiv({ cls: 'lemma-about-grid' });
        const shortcuts: [string, string][] = [
            ['Space / Enter', 'Reveal answer or toggle peek'],
            ['1 / 2 / 3 / 4', 'Rate card: Again (1), Hard (2), Good (3), Easy (4)'],
            ['Esc', 'Close session and save progress'],
            ['Swipe gestures', 'Left: Again · Down: Hard · Right: Good · Up: Easy'],
        ];
        for (const [key, desc] of shortcuts) {
            shortcutGrid.createSpan({ cls: 'lemma-about-key', text: key });
            shortcutGrid.createSpan({ cls: 'lemma-about-val', text: desc });
        }
    }

    async migrateData() {
        const pouchDB = this.plugin.dataManager.getPouchDB();
        if (!pouchDB) {
            new Notice('PouchDB is not enabled');
            return;
        }

        try {
            new Notice('Starting migration... This may take a while for large collections.');

            const rawData = (await this.plugin.loadData()) as Partial<LegacyPluginData> | null;
            if (!rawData) {
                new Notice('No legacy data found to migrate');
                return;
            }
            const fallbackSettings = this.plugin.settings;
            const legacyData: LegacyPluginData = {
                settings: rawData.settings ?? {
                    deckTag: fallbackSettings.deckTag,
                    newCardsPerDay: fallbackSettings.newCardsPerDay,
                    reviewsPerDay: fallbackSettings.reviewsPerDay,
                    fontSize: fallbackSettings.fontSize,
                    fsrsParams: {
                        request_retention: fallbackSettings.fsrsParams.request_retention,
                        maximum_interval: fallbackSettings.fsrsParams.maximum_interval,
                        w: [...fallbackSettings.fsrsParams.w],
                    },
                },
                cardData: rawData.cardData ?? {},
                reviewHistory: Array.isArray(rawData.reviewHistory) ? rawData.reviewHistory : [],
            };

            const deckMapping: Record<string, { deckId: string; filePath: string }> = {};
            for (const card of this.plugin.dataManager.getAllCards()) {
                deckMapping[card.id] = {
                    deckId: card.deckId,
                    filePath: card.filePath,
                };
            }
            for (const note of this.plugin.dataManager.getAllReviewNotes()) {
                deckMapping[`note::${note.filePath}`] = {
                    deckId: '',
                    filePath: note.filePath,
                };
            }

            const migration = new DataMigration(pouchDB);
            await migration.migrateFromLegacy(legacyData, deckMapping);

            const verification = await migration.verifyMigration(legacyData, deckMapping);

            if (verification.success) {
                new Notice(`Migration successful! Migrated ${verification.stats.migratedCards} cards and ${verification.stats.migratedLogs} reviews.`);
                this.plugin.settings.usePouchDB = true;
                await this.plugin.saveSettings();
                this.display();
            } else {
                new Notice(`Migration completed with errors: ${verification.errors.join(', ')}`, 10000);
            }

        } catch (error) {
            console.error('Migration failed:', error);
            new Notice(`Migration failed: ${getErrorMessage(error)}`);
        }
    }

    async setupSync() {
        const pouchDB = this.plugin.dataManager.getPouchDB();
        if (!pouchDB) {
            new Notice('PouchDB is not enabled');
            return;
        }

        if (!this.plugin.settings.syncUrl) {
            new Notice('Please enter a CouchDB server URL first');
            return;
        }

        if (!this.plugin.settings.syncUsername || !this.plugin.settings.syncPassword) {
            new Notice('Please enter both username and password');
            return;
        }

        try {
            new Notice('Setting up sync...');
            if (usesInsecureHttp(this.plugin.settings.syncUrl)) {
                new Notice('Warning: this sync URL uses http. Credentials and review data will be sent unencrypted.', 8000);
            }
            const syncUrl = buildAuthenticatedUrl(
                this.plugin.settings.syncUrl,
                this.plugin.settings.syncDbName,
                this.plugin.settings.syncUsername,
                this.plugin.settings.syncPassword,
            );
            await pouchDB.setupSync(syncUrl);
            new Notice('Sync enabled successfully!');
        } catch (error) {
            console.error('Sync setup failed:', sanitizeErrorForDisplay(error));
            new Notice(`Sync setup failed: ${sanitizeErrorForDisplay(error)}`);
            this.plugin.settings.syncEnabled = false;
            await this.plugin.saveSettings();
        }
    }

    async testSyncConnection() {
        const pouchDB = this.plugin.dataManager.getPouchDB();
        if (!pouchDB) {
            new Notice('PouchDB is not enabled');
            return;
        }

        if (!this.plugin.settings.syncUrl) {
            new Notice('Please enter a CouchDB server URL first');
            return;
        }

        try {
            new Notice('Testing sync connection...');
            if (usesInsecureHttp(this.plugin.settings.syncUrl)) {
                new Notice('Warning: this sync URL uses http. Credentials and review data will be sent unencrypted.', 8000);
            }
            const syncUrl = buildAuthenticatedUrl(
                this.plugin.settings.syncUrl,
                this.plugin.settings.syncDbName,
                this.plugin.settings.syncUsername,
                this.plugin.settings.syncPassword,
            );

            const { remoteInfo, localInfo } = await pouchDB.testConnection(syncUrl);
            const localDocCount = getDocCount(localInfo);
            const remoteDocCount = getDocCount(remoteInfo);

            let syncMessage = 'Connection check only (sync is disabled).';
            if (this.plugin.settings.syncEnabled) {
                await pouchDB.setupSync(syncUrl);
                await pouchDB.manualSync();
                syncMessage = 'Manual sync check passed.';
            }

            new Notice(
                `Sync test passed.\nLocal docs: ${localDocCount}\nRemote docs: ${remoteDocCount}\n${syncMessage}`,
                10000,
            );
        } catch (error) {
            console.error('Sync test failed:', sanitizeErrorForDisplay(error));
            new Notice(`Sync test failed: ${sanitizeErrorForDisplay(error)}`, 8000);
        }
    }

}
