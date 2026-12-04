import { addDays } from './dates';
import type { Provider, SimpleBlock } from './provider';
import { blockKey } from './state';
import type {
  ItemKey,
  LocalDate,
  ReviewAnswer,
  ReviewConfig,
  ReviewItemState,
  YesteryearState,
} from './types';

/**
 * The daily review: a short deck of highlights, one card at a time.
 *
 * A highlight is a paragraph under one heading on a note carrying one tag
 * (both are the user's own names, see `ReviewConfig`). The deck for a day
 * is a pure function of the day and the state, so a refresh or a second
 * device shows the same cards. Nothing here counts days or rewards
 * streaks; a day with no review simply rolls over.
 */

/** Paragraphs shorter than this are labels or fragments, not highlights. */
export const MIN_HIGHLIGHT_LENGTH = 15;

/** Notes read per batch when building the pool. */
const FETCH_BATCH = 8;
/** Most notes read for one pool, so a huge tag cannot stall the view. */
const MAX_SOURCES = 400;

export interface ReviewCard {
  key: ItemKey;
  objectId: string;
  blockId: string;
  /** Title of the note the highlight lives on. */
  source: string;
  text: string;
}

/* ---------------- the pool ---------------- */

/** Highlights of one note: blocks under the configured heading. */
export function highlightsOf(
  blocks: SimpleBlock[],
  config: Pick<ReviewConfig, 'section'>,
): SimpleBlock[] {
  const wanted = config.section.trim().toLowerCase();
  return blocks.filter(
    (b) =>
      b.section !== undefined &&
      b.section.trim().toLowerCase() === wanted &&
      b.text.trim().length >= MIN_HIGHLIGHT_LENGTH,
  );
}

/**
 * Every highlight on the notes that carry the review tag. Returns an
 * empty pool when no tag is chosen or the space has no tag of that name,
 * which is a normal state before setup, not an error.
 */
export async function gatherReviewPool(
  provider: Provider,
  config: ReviewConfig,
): Promise<ReviewCard[]> {
  if (!config.tag) return [];
  const wanted = config.tag.trim().toLowerCase();
  const tag = (await provider.listTags()).find((t) => t.name.trim().toLowerCase() === wanted);
  if (!tag) return [];

  const ids: string[] = [];
  for await (const summary of provider.listObjectsByTag(tag.id)) {
    if (!ids.includes(summary.id)) ids.push(summary.id);
    if (ids.length >= MAX_SOURCES) break;
  }

  const cards: ReviewCard[] = [];
  for (let i = 0; i < ids.length; i += FETCH_BATCH) {
    const objects = await Promise.all(ids.slice(i, i + FETCH_BATCH).map((id) => provider.getObject(id)));
    for (const object of objects) {
      if (!object) continue;
      for (const block of highlightsOf(object.blocks, config)) {
        cards.push({
          key: blockKey(object.id, block.id),
          objectId: object.id,
          blockId: block.id,
          source: object.title,
          text: block.text.trim(),
        });
      }
    }
  }
  return cards;
}

/* ---------------- the deck ---------------- */

/** A stable number in [0, 1) from a string, so the same day orders the same. */
export function seeded(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 13;
  h = Math.imul(h, 0x5bd1e995);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

/**
 * How soon a card should come up, lower first: never seen, then
 * favorites, then everything else by how long it has waited. The seeded
 * jitter breaks ties without letting a note's position decide.
 */
function rank(card: ReviewCard, item: ReviewItemState | undefined, today: LocalDate): number {
  const jitter = seeded(`${today}|${card.key}`);
  if (!item || item.lastSeen === null) return 0 + jitter;
  if (item.favorite) return 1 + jitter;
  return 2 + jitter;
}

export interface Deck {
  /** Today's cards, answered ones first in the order they were given. */
  cards: ReviewCard[];
  /** Keys already answered today. */
  answered: Set<ItemKey>;
}

/**
 * Today's deck: whatever was answered today, then due cards to fill the
 * rest, never more than `perSourceCap` from one note. Answered cards are
 * part of the deck, which is what keeps it steady while it is worked
 * through and across reloads.
 */
export function buildDeck(
  pool: ReviewCard[],
  state: YesteryearState,
  config: ReviewConfig,
  today: LocalDate,
): Deck {
  const review = state.review ?? {};
  const answeredToday = pool
    .filter((c) => review[c.key]?.lastSeen === today)
    .sort((a, b) => a.key.localeCompare(b.key));

  const perSource = new Map<string, number>();
  for (const c of answeredToday) perSource.set(c.objectId, (perSource.get(c.objectId) ?? 0) + 1);

  const due = pool
    .filter((c) => {
      const item = review[c.key];
      if (!item) return true;
      if (item.retired || item.lastSeen === today) return false;
      return item.nextDue === null || item.nextDue <= today;
    })
    .sort((a, b) => rank(a, review[a.key], today) - rank(b, review[b.key], today));

  const cards = [...answeredToday];
  for (const c of due) {
    if (cards.length >= config.deckSize) break;
    const used = perSource.get(c.objectId) ?? 0;
    if (used >= config.perSourceCap) continue;
    perSource.set(c.objectId, used + 1);
    cards.push(c);
  }
  return { cards, answered: new Set(answeredToday.map((c) => c.key)) };
}

/* ---------------- answers ---------------- */

export type ReviewSnapshot = ReviewItemState | null;

function intervalFor(answer: ReviewAnswer, config: ReviewConfig): number | null {
  switch (answer) {
    case 'again':
      return config.againDays;
    case 'week':
      return config.weekDays;
    case 'month':
      return config.monthDays;
    case 'favorite':
      return config.favoriteDays;
    case 'retire':
      return null;
  }
}

/** Record an answer and return what undo needs to take it back. */
export function answerReview(
  state: YesteryearState,
  key: ItemKey,
  answer: ReviewAnswer,
  config: ReviewConfig,
  today: LocalDate,
): ReviewSnapshot {
  const review = (state.review ??= {});
  const before = review[key] ? { ...review[key] } : null;
  const item: ReviewItemState = review[key] ?? {
    lastSeen: null,
    nextDue: null,
    seenCount: 0,
    last: null,
    favorite: false,
    retired: false,
  };
  const days = intervalFor(answer, config);
  item.lastSeen = today;
  item.seenCount += 1;
  item.last = answer;
  item.nextDue = days === null ? null : addDays(today, days);
  if (answer === 'favorite') item.favorite = true;
  if (answer === 'retire') item.retired = true;
  review[key] = item;
  return before;
}

/** Put one card back to how `before` recorded it. */
export function undoReview(state: YesteryearState, key: ItemKey, before: ReviewSnapshot): void {
  const review = (state.review ??= {});
  if (before === null) delete review[key];
  else review[key] = { ...before };
  if (Object.keys(review).length === 0) delete state.review;
}
