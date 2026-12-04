/**
 * Core types for the Yesteryear engine.
 *
 * Everything in src/engine is pure: no Capacities SDK, no DOM, no clocks.
 * The current date and randomness are always injected by the caller.
 *
 * The one schema rule that governs this whole module (spec §4): no user
 * object-type IDs, property IDs, or tag names may appear in code. Configs
 * carry human-readable names; resolution to IDs happens per run against
 * what the space actually contains.
 */

/** A calendar date in the user's local timezone, formatted YYYY-MM-DD. */
export type LocalDate = string & { readonly __localDate?: never };

/** Roles a mapped object type can play. Names are the user's own. */
export type TypeRole = 'project' | 'person' | 'note';

/** Roles a mapped property can play. */
export type PropertyRole =
  | 'projectStart'
  | 'projectTarget'
  | 'projectStatus'
  | 'personBirthday';

export interface TemporalConfig {
  enabled: boolean;
  lookbackDays: number[];
  birthdayLeadDays: number;
  targetDateLeadDays: number[];
}

export interface RecallConfig {
  enabled: boolean;
  tags: string[];
  cooldownDays: number;
  dismissMultiplier: number;
  /** Share of daily slots drawn uniformly at random from all eligible items. */
  randomShare: number;
  tagWeights: Record<string, number>;
}

/** A note picked by hand for a study set. The title is a snapshot for display. */
export interface StudySetNote {
  id: string;
  title: string;
}

/**
 * A named group of notes that share one date, like the notes for an
 * exam. The notes come from tags and types (followed live, so a new
 * note with the tag joins) and from notes picked one by one. Names stay
 * human-readable and resolve against the space on every run, like all
 * other config. The date belongs to the set, so moving it moves every
 * note in it.
 */
export interface StudySet {
  /** Stable within the document, e.g. "set-1". */
  id: string;
  name: string;
  targetDate: LocalDate;
  tags: string[];
  types: string[];
  notes: StudySetNote[];
}

export interface LearnConfig {
  enabled: boolean;
  /** Notes sharing one date, assigned by tag, type or one by one. */
  sets: StudySet[];
  assignByTag: string[];
  assignByType: string[];
  targetDateProperty: string | null;
  targetRatio: number;
  minGapDays: number;
  maxGapDays: number;
  notYetMultiplier: number;
  maxShareOfDailySlots: number;
  revertToRecallAfterTarget: boolean;
}

export interface GranularityConfig {
  mode: 'object' | 'block';
  blockTypes: string[];
  minBlockLength: number;
  fallbackToObject: boolean;
}

export interface RotationConfig {
  enabled: boolean;
  groupBy: 'tag' | 'property';
  groups: string[];
}

export interface SurfacesConfig {
  dailyNote: {
    enabled: boolean;
    heading: string;
    maxItems: number;
    minimalModeMaxItems: number;
    schedule: string;
  };
  browser: {
    enabled: boolean;
    defaultView: string;
    /** Today asks what you remember of a Recall or Review note before
     *  showing its text (retrieval practice). Skippable, off by default. */
    recallFirst: boolean;
  };
}

/**
 * The daily review: a short deck of highlights, one card at a time. The
 * highlights live as paragraphs under one heading on notes carrying one
 * tag, and both names are the user's own. There is no default tag, so the
 * review stays idle until one is picked.
 */
export interface ReviewConfig {
  enabled: boolean;
  /** Tag whose notes feed the review. Null until the user picks one. */
  tag: string | null;
  /** Only paragraphs under this heading count as highlights. */
  section: string;
  deckSize: number;
  /** Most cards one note can put in a single deck. */
  perSourceCap: number;
  /** Days until a card returns, by answer. */
  againDays: number;
  weekDays: number;
  monthDays: number;
  favoriteDays: number;
}

export interface YesteryearConfig {
  version: 1;
  spaceId: string | null;
  /** IANA timezone, detected from the browser at init, user-overridable. */
  timezone: string | null;
  /** Surface exactly one item per day, preferring temporal (§8.1). */
  minimalMode: boolean;
  types: Partial<Record<TypeRole, string>>;
  properties: Partial<Record<PropertyRole, string>>;
  activeStatusValues: string[];
  temporal: TemporalConfig;
  recall: RecallConfig;
  learn: LearnConfig;
  granularity: GranularityConfig;
  rotation: RotationConfig;
  surfaces: SurfacesConfig;
  review: ReviewConfig;
}

/* ------------------------------------------------------------------ */
/* State (§10)                                                         */
/* ------------------------------------------------------------------ */

/**
 * Item keys distinguish object-level, block-level, and Learn entries:
 *   obj:<objectId>
 *   blk:<objectId>/<blockId>
 *   …plus a "#learn" suffix for Learn-mode entries.
 */
export type ItemKey = string;

export type RecallResponse = 'keep' | 'dismiss' | 'retire';
export type LearnResponse = 'gotIt' | 'notYet';
export type ItemResponse = RecallResponse | LearnResponse;

export interface RecallItemState {
  mode: 'recall';
  lastSurfaced: LocalDate | null;
  nextEligible: LocalDate | null;
  surfaceCount: number;
  lastResponse: RecallResponse | null;
  group: string | null;
  /** Retired items stay in state so they are never re-added, but never surface. */
  retired: boolean;
}

export interface LearnItemState {
  mode: 'learn';
  targetDate: LocalDate;
  /**
   * True when a study set, tag, type or date property put the note here,
   * so it leaves Learn when none of them selects it any more. Absent for
   * notes flagged by hand, which stay until their date passes.
   */
  byRule?: boolean;
  /**
   * Ids of the study sets that select the note, nearest date first, so
   * the first one is the date it studies toward. Absent when no set does.
   */
  setIds?: string[];
  lastSurfaced: LocalDate | null;
  nextDue: LocalDate | null;
  surfaceCount: number;
  lastResponse: LearnResponse | null;
}

export type ItemState = RecallItemState | LearnItemState;

export type ReviewAnswer = 'again' | 'week' | 'month' | 'favorite' | 'retire';

/**
 * One highlight in the review. Kept apart from `items` so Recall and
 * Learn never see it, and absent from a document written before the
 * review existed.
 */
export interface ReviewItemState {
  lastSeen: LocalDate | null;
  /** Back in the pool on or after this day. Null means never answered. */
  nextDue: LocalDate | null;
  seenCount: number;
  last: ReviewAnswer | null;
  favorite: boolean;
  retired: boolean;
}

export interface YesteryearState {
  version: 1;
  /** ISO timestamp of the last write; drives the concurrency guard (§10.3). */
  updatedAt: string;
  items: Record<ItemKey, ItemState>;
  groupLastSurfaced: Record<string, LocalDate>;
  lastRunDate: LocalDate | null;
  /**
   * What the last run surfaced (key, mode, title). This is what lets the
   * response parser match yesterday's edited section back to items
   * without trusting line order (§8.6).
   */
  lastRunItems: { key: ItemKey; title: string; learn: boolean }[];
  /** Daily review history, by block key. Optional: older documents lack it. */
  review?: Record<ItemKey, ReviewItemState>;
}

/* ------------------------------------------------------------------ */
/* Candidates and output                                               */
/* ------------------------------------------------------------------ */

/** Why a temporal item came up; drives the §8.5 label. */
export type TemporalReason =
  | { kind: 'lookback'; daysAgo: number; date: LocalDate }
  | { kind: 'birthday'; inDays: number; name: string }
  | { kind: 'anniversary'; years: number }
  | { kind: 'targetDate'; inDays: number };

export interface Candidate {
  key: ItemKey;
  objectId: string;
  blockId: string | null;
  title: string;
  /** Block text or object snippet, when known. */
  excerpt: string | null;
  source: 'temporal' | 'recall' | 'learn';
  temporalReason: TemporalReason | null;
  /** Tag names carried by the object (for weights and tag rotation). */
  tags: string[];
  /** Rotation group, when resolvable. */
  group: string | null;
  /** Learn mode only. */
  targetDate: LocalDate | null;
  /** Learn mode only: selected by a set, tag, type or date property, not flagged by hand. */
  byRule?: boolean;
  /** Learn mode only: the study sets that select it, nearest date first. */
  setIds?: string[];
}

export interface SurfacedItem {
  key: ItemKey;
  objectId: string;
  blockId: string | null;
  title: string;
  excerpt: string | null;
  source: 'temporal' | 'recall' | 'learn';
  /** Human label, e.g. "From 1 year ago" or "Birthday in 3 days". */
  label: string;
  group: string | null;
  /**
   * The date basis, when the item came up because of a date. It lets a view
   * show an age ("3 years ago") without reading the clock. Absent on items
   * rebuilt from state, which keeps only the key and title.
   */
  reason?: TemporalReason | null;
}

/** A parsed user response from yesterday's Resurfaced section (§8.6). */
export interface ParsedResponse {
  key: ItemKey;
  response: ItemResponse;
}
