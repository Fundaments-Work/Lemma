import { App, Modal, ButtonComponent, Notice, Component, setIcon, MarkdownRenderer, TFile } from 'obsidian';
import { Rating } from 'ts-fsrs';
import type { NoteReviewData } from '../data/types';

type FSRSFlashcardsPlugin = import('../plugin/main').FSRSFlashcardsPlugin;

export class ReviewNoteModal extends Modal {
    private plugin: FSRSFlashcardsPlugin;
    private queue: NoteReviewData[];
    private currentIndex = 0;
    private renderComponent: Component = new Component();
    private isClosed = false;
    private renderVersion = 0;

    constructor(app: App, plugin: FSRSFlashcardsPlugin, queue: NoteReviewData[]) {
        super(app);
        this.plugin = plugin;
        this.queue = queue;
    }

    onOpen() {
        this.isClosed = false;
        this.renderVersion = 0;
        this.renderComponent = new Component();
        this.renderComponent.load?.();
        this.containerEl.addClass('fsrs-review-modal-immersive');
        this.contentEl.empty();
        if (this.queue.length === 0) {
            this.titleEl.setText('Reviewing notes');
            this.contentEl.createDiv({ cls: 'fsrs-completion-screen' }).createEl('p', { text: 'No notes due for review.' });
            return;
        }
        this.titleEl.setText(`Reviewing notes (${this.currentIndex + 1}/${this.queue.length})`);
        this.setupUI();
        void this.showCurrentNote();
        for (const key of ['1', '2', '3', '4']) {
            this.scope.register([], key, (evt: KeyboardEvent) => this.handleKeyPress(evt));
        }
    }

    onClose() {
        this.isClosed = true;
        this.renderVersion++;
        this.renderComponent.unload();
        this.contentEl.empty();
        this.plugin.refreshDashboardView();
    }

    private setupUI() {
        const container = this.contentEl.createDiv({ cls: 'fsrs-review-container' });

        const noteContainer = container.createDiv({ cls: 'fsrs-review-card' });

        const headerEl = noteContainer.createDiv({ cls: 'fsrs-note-review-header' });
        const noteData = this.getCurrentNote();
        if (!noteData) return;
        setIcon(headerEl.createSpan({ cls: 'fsrs-note-review-icon' }), 'file-text');
        headerEl.createSpan({ text: noteData.filePath.split('/').pop() || 'untitled', cls: 'fsrs-note-review-title' });

        noteContainer.createDiv({ cls: 'fsrs-note-review-content fsrs-note-preview' });

        const bottomControls = container.createDiv({ cls: 'fsrs-bottom-controls' });

        new ButtonComponent(bottomControls)
            .setButtonText('Open note in editor')
            .setCta()
            .onClick(() => {
                const current = this.getCurrentNote();
                if (!current) return;
                this.close();
                void this.app.workspace.openLinkText(current.filePath, current.filePath);
            });

        const ratingSection = bottomControls.createDiv({ cls: 'fsrs-review-controls fsrs-note-rating-section' });

        const ratings: Array<{ text: string; rating: Exclude<Rating, Rating.Manual>; cls: string }> = [
            { text: 'Again', rating: Rating.Again, cls: 'fsrs-rating-again' },
            { text: 'Hard', rating: Rating.Hard, cls: 'fsrs-rating-hard' },
            { text: 'Good', rating: Rating.Good, cls: 'fsrs-rating-good' },
            { text: 'Easy', rating: Rating.Easy, cls: 'fsrs-rating-easy' },
        ];

        for (const { text, rating, cls } of ratings) {
            const btn = new ButtonComponent(ratingSection)
                .onClick(() => this.handleRating(rating));
            btn.buttonEl.addClass(cls);
            btn.buttonEl.createSpan({ text, cls: 'fsrs-rating-text' });
        }

        new ButtonComponent(bottomControls)
            .setButtonText('Skip')
            .onClick(() => this.nextNote());
    }

    private async showCurrentNote() {
        if (this.isClosed) return;
        const noteData = this.getCurrentNote();
        if (!noteData) return;
        const token = ++this.renderVersion;
        this.renderComponent.unload();
        this.renderComponent = new Component();
        this.renderComponent.load?.();

        this.titleEl.setText(`Reviewing notes (${this.currentIndex + 1}/${this.queue.length})`);

        const titleEl = this.contentEl.querySelector('.fsrs-note-review-title');
        if (titleEl) {
            titleEl.textContent = noteData.filePath.split('/').pop() || 'untitled';
        }

        const previewEl = this.contentEl.querySelector<HTMLElement>('.fsrs-note-preview');
        if (previewEl) {
            previewEl.empty();
            const file = this.app.vault.getAbstractFileByPath(noteData.filePath);
            if (file instanceof TFile) {
                const content = await this.app.vault.read(file);
                if (this.isClosed || token !== this.renderVersion) return;
                const cleanContent = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
                await MarkdownRenderer.render(this.app, cleanContent, previewEl, noteData.filePath, this.renderComponent);
            }
        }
    }

    private getCurrentNote(): NoteReviewData | undefined {
        return this.queue[this.currentIndex];
    }

    private handleRating(rating: Rating) {
        const note = this.getCurrentNote();
        if (!note) return;
        this.plugin.dataManager.rateNote(note.filePath, rating);
        this.nextNote();
    }

    private nextNote() {
        this.currentIndex++;
        if (this.currentIndex >= this.queue.length) {
            this.close();
            new Notice('Note review session complete!');
            return;
        }
        void this.showCurrentNote();
    }

    private handleKeyPress(evt: KeyboardEvent) {
        if (evt.key === 'Escape') {
            this.close();
            return;
        }
        switch (evt.key) {
            case '1':
                evt.preventDefault();
                this.handleRating(Rating.Again);
                break;
            case '2':
                evt.preventDefault();
                this.handleRating(Rating.Hard);
                break;
            case '3':
                evt.preventDefault();
                this.handleRating(Rating.Good);
                break;
            case '4':
                evt.preventDefault();
                this.handleRating(Rating.Easy);
                break;
        }
    }
}
