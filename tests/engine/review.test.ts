import { describe, expect, it } from 'vitest';
import { defaultConfig, normalizeConfig } from '../../src/engine/config';
import {
  answerReview,
  buildDeck,
  gatherReviewPool,
  highlightsOf,
  seeded,
  undoReview,
  type ReviewCard,
} from '../../src/engine/review';
import { blockKey, emptyState, normalizeDoc, pruneMissing } from '../../src/engine/state';
import type { LocalDate } from '../../src/engine/types';
import { FixtureProvider } from '../../src/providers/fixture/fixtureProvider';
import { buildMinimalSpace } from '../../src/providers/fixture/minimalSpace';
import { buildStrangersSpace } from '../../src/providers/fixture/strangersSpace';

const TODAY = '2026-08-25' as LocalDate;
const NOW = '2026-08-25T09:00:00Z';
const config = (patch: Record<string, unknown> = {}) =>
  normalizeConfig({ review: { enabled: true, tag: 'quotable', ...patch } }).review;

function card(objectId: string, n: number): ReviewCard {
  return {
    key: blockKey(objectId, `b${n}`),
    objectId,
    blockId: `b${n}`,
    source: objectId,
    text: `Highlight ${n} of ${objectId}, long enough to count.`,
  };
}

describe('review config', () => {
  it('has no default tag and stays off', () => {
    const d = defaultConfig().review;
    expect(d.tag).toBeNull();
    expect(d.enabled).toBe(false);
    expect(d.section).toBe('Key Highlights');
  });

  it('clamps and fills a partial or corrupt section', () => {
    const r = normalizeConfig({ review: { deckSize: 999, weekDays: -4, tag: '' } }).review;
    expect(r.deckSize).toBe(20);
    expect(r.weekDays).toBe(1);
    expect(r.tag).toBeNull();
    expect(normalizeConfig({ review: 'nope' }).review).toEqual(defaultConfig().review);
  });

  it('loads a config saved before the review existed', () => {
    const old = defaultConfig() as unknown as Record<string, unknown>;
    delete old['review'];
    expect(normalizeConfig(old).review).toEqual(defaultConfig().review);
  });
});

describe('highlightsOf', () => {
  it('keeps only paragraphs under the heading, and drops fragments', () => {
    const blocks = [
      { id: 'a', type: 'TextBlock', text: 'Why I saved this, a placeholder line.', section: 'Why I Saved This' },
      { id: 'b', type: 'TextBlock', text: 'A real highlight worth coming back to.', section: 'Key Highlights' },
      { id: 'c', type: 'TextBlock', text: 'ok', section: 'Key Highlights' },
      { id: 'd', type: 'TextBlock', text: 'A paragraph with no heading above it at all.' },
    ];
    expect(highlightsOf(blocks, { section: 'key highlights' }).map((b) => b.id)).toEqual(['b']);
  });
});

describe('gatherReviewPool', () => {
  const provider = new FixtureProvider(buildStrangersSpace(TODAY));

  it('reads highlights from tagged notes only, not the placeholder section', async () => {
    const pool = await gatherReviewPool(provider, config());
    expect(pool.length).toBe(9);
    expect(pool.every((c) => c.text.length > 15)).toBe(true);
    expect(pool.some((c) => c.text.includes('Saved for the chapter'))).toBe(false);
  });

  it('is empty with no tag, an unknown tag, or a space without tags', async () => {
    expect(await gatherReviewPool(provider, config({ tag: null }))).toEqual([]);
    expect(await gatherReviewPool(provider, config({ tag: 'no-such-tag' }))).toEqual([]);
    const bare = new FixtureProvider(buildMinimalSpace(TODAY));
    expect(await gatherReviewPool(bare, config())).toEqual([]);
  });

  it('matches the tag name without regard to case', async () => {
    expect((await gatherReviewPool(provider, config({ tag: 'QuotAble' }))).length).toBe(9);
  });
});

describe('buildDeck', () => {
  const pool = [
    ...[1, 2, 3, 4, 5].map((n) => card('src-a', n)),
    ...[1, 2, 3, 4, 5].map((n) => card('src-b', n)),
    ...[1, 2].map((n) => card('src-c', n)),
  ];

  it('is the same for the same day and state, and differs across days', () => {
    const state = emptyState(NOW);
    const a = buildDeck(pool, state, config(), TODAY).cards.map((c) => c.key);
    const b = buildDeck(pool, state, config(), TODAY).cards.map((c) => c.key);
    const next = buildDeck(pool, state, config(), '2026-08-26' as LocalDate).cards.map((c) => c.key);
    expect(a).toEqual(b);
    expect(a).not.toEqual(next);
  });

  it('holds to the deck size and the per-source cap', () => {
    const { cards } = buildDeck(pool, emptyState(NOW), config({ deckSize: 6, perSourceCap: 2 }), TODAY);
    expect(cards.length).toBe(6);
    const per = new Map<string, number>();
    for (const c of cards) per.set(c.objectId, (per.get(c.objectId) ?? 0) + 1);
    expect(Math.max(...per.values())).toBeLessThanOrEqual(2);
  });

  it('returns a short deck when the pool is small, and nothing for an empty pool', () => {
    expect(buildDeck(pool.slice(0, 2), emptyState(NOW), config(), TODAY).cards.length).toBe(2);
    expect(buildDeck([], emptyState(NOW), config(), TODAY).cards).toEqual([]);
  });

  it('puts never-seen cards ahead of seen ones', () => {
    const state = emptyState(NOW);
    const seen = pool.slice(0, 9);
    for (const c of seen) answerReview(state, c.key, 'again', config(), '2026-08-01' as LocalDate);
    const { cards } = buildDeck(pool, state, config({ deckSize: 2, perSourceCap: 5 }), TODAY);
    const unseen = new Set(pool.slice(9).map((c) => c.key));
    expect(cards.length).toBe(2);
    expect(cards.every((c) => unseen.has(c.key))).toBe(true);
  });

  it('boosts favorites above ordinary seen cards', () => {
    const state = emptyState(NOW);
    for (const c of pool) answerReview(state, c.key, 'again', config(), '2026-08-01' as LocalDate);
    const fav = pool[3]!;
    answerReview(state, fav.key, 'favorite', config({ favoriteDays: 1 }), '2026-08-01' as LocalDate);
    const { cards } = buildDeck(pool, state, config({ deckSize: 1 }), TODAY);
    expect(cards[0]!.key).toBe(fav.key);
  });

  it('keeps cards out until they are due, and never brings back a retired one', () => {
    const state = emptyState(NOW);
    const [a, b, c] = pool;
    answerReview(state, a!.key, 'month', config(), '2026-08-20' as LocalDate);
    answerReview(state, b!.key, 'retire', config(), '2026-08-01' as LocalDate);
    answerReview(state, c!.key, 'again', config(), '2026-08-20' as LocalDate); // due 08-23
    const keys = buildDeck(pool, state, config({ deckSize: 20, perSourceCap: 20 }), TODAY).cards.map((x) => x.key);
    expect(keys).not.toContain(a!.key);
    expect(keys).not.toContain(b!.key);
    expect(keys).toContain(c!.key);
  });

  it('keeps today\'s answered cards in the deck so it does not reshuffle', () => {
    const state = emptyState(NOW);
    const first = buildDeck(pool, state, config(), TODAY).cards;
    answerReview(state, first[0]!.key, 'week', config(), TODAY);
    answerReview(state, first[1]!.key, 'month', config(), TODAY);
    const again = buildDeck(pool, state, config(), TODAY);
    expect(again.cards.length).toBe(5);
    expect(again.answered.size).toBe(2);
    expect(again.cards.slice(0, 2).map((c) => c.key).sort()).toEqual([first[0]!.key, first[1]!.key].sort());
  });

  it('seeds a stable number in range', () => {
    expect(seeded('x')).toBe(seeded('x'));
    expect(seeded('x')).not.toBe(seeded('y'));
    expect(seeded('x')).toBeGreaterThanOrEqual(0);
    expect(seeded('x')).toBeLessThan(1);
  });
});

describe('answers', () => {
  const key = blockKey('o1', 'b1');

  it.each([
    ['again', 3],
    ['week', 7],
    ['month', 30],
    ['favorite', 14],
  ] as const)('%s returns the card after %i days', (answer, days) => {
    const state = emptyState(NOW);
    answerReview(state, key, answer, config(), TODAY);
    const item = state.review![key]!;
    expect(item.lastSeen).toBe(TODAY);
    expect(item.nextDue).toBe(new Date(Date.parse(TODAY) + days * 86400000).toISOString().slice(0, 10));
    expect(item.favorite).toBe(answer === 'favorite');
  });

  it('retire clears the due date and sets retired', () => {
    const state = emptyState(NOW);
    answerReview(state, key, 'retire', config(), TODAY);
    expect(state.review![key]).toMatchObject({ retired: true, nextDue: null, last: 'retire' });
  });

  it('undo puts the state back exactly, including to nothing', () => {
    const state = emptyState(NOW);
    const none = answerReview(state, key, 'favorite', config(), TODAY);
    undoReview(state, key, none);
    expect(state.review).toBeUndefined();

    answerReview(state, key, 'week', config(), '2026-08-01' as LocalDate);
    const snapshot = structuredClone(state.review);
    const before = answerReview(state, key, 'retire', config(), TODAY);
    undoReview(state, key, before);
    expect(state.review).toEqual(snapshot);
  });
});

describe('state', () => {
  it('loads a document that has no review history', () => {
    const doc = normalizeDoc({ version: 1, config: {}, state: { items: {} } }, NOW);
    expect(doc.state.review).toBeUndefined();
  });

  it('round-trips review history and drops entries that do not parse', () => {
    const key = blockKey('o1', 'b1');
    const doc = normalizeDoc(
      {
        state: {
          review: {
            [key]: { lastSeen: TODAY, nextDue: '2026-09-01', seenCount: 2, last: 'week', favorite: true },
            garbage: { lastSeen: TODAY },
            [blockKey('o2', 'b1')]: 'not an object',
          },
        },
      },
      NOW,
    );
    expect(Object.keys(doc.state.review!)).toEqual([key]);
    expect(doc.state.review![key]).toMatchObject({ favorite: true, last: 'week', retired: false });
  });

  it('prunes review history for notes that no longer exist', () => {
    const state = emptyState(NOW);
    answerReview(state, blockKey('gone', 'b1'), 'week', config(), TODAY);
    answerReview(state, blockKey('kept', 'b1'), 'week', config(), TODAY);
    pruneMissing(state, (id) => id === 'kept');
    expect(Object.keys(state.review!)).toEqual([blockKey('kept', 'b1')]);
  });
});
