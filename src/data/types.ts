import type { Card as FSRSCard, Rating } from 'ts-fsrs';

export interface FSRSParameters {
    request_retention: number;
    maximum_interval: number;
    w: readonly number[];
}

export interface Gamification {
    currentStreak: number;
    longestStreak: number;
    lastReviewDate: string;
    totalXp: number;
    mostReviewsInDay: number;
    totalCardsReviewed: number;
}

export interface FSRSSettings {
    deckTag: string;
    newCardsPerDay: number;
    reviewsPerDay: number;
    fontSize: number;
    fsrsParams: FSRSParameters;
    syncEnabled: boolean;
    syncUrl: string;
    syncDbName: string;
    syncUsername: string;
    syncPassword: string;
    usePouchDB: boolean;
    databaseName?: string;
    dashboardGrouping?: 'folder' | 'tag';
    expandedDashboardFolders?: string[];
    burySiblings?: boolean;
    leechThreshold?: number;
    gamification: Gamification;
}

export type CardType = 'basic' | 'cloze' | 'reversed' | 'typein';

export interface CardData {
    id: string;
    deckId: string;
    filePath: string;
    type: CardType;
    originalText: string;
    front: string;
    back: string;
    context?: string;
}

export type FSRSData = FSRSCard;

export interface Card extends CardData {
    fsrsData?: FSRSData;
}

export interface DeckSettings {
    newCardsPerDay?: number;
    reviewsPerDay?: number;
    requestRetention?: number;
}

export interface Deck {
    id: string;
    title: string;
    filePath: string;
    cardIds: Set<string>;
    stats: { new: number; due: number; learning: number };
    settings?: DeckSettings;
    groupTag?: string;
}

export interface DeckFolder {
    path: string;
    name: string;
    folders: DeckFolder[];
    decks: Deck[];
    deckCount: number;
    dueCount: number;
}

export interface NoteReviewData {
    filePath: string;
    fsrsData?: FSRSData;
}

export interface ReviewLog {
    cardId: string;
    timestamp: number;
    rating: Rating;
    xp?: number;
}

export interface PluginData {
    settings: FSRSSettings;
    cardData: Record<string, FSRSData>;
    reviewHistory: ReviewLog[];
}
