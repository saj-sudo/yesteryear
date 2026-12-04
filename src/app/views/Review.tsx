import { useEffect, useMemo, useState } from 'preact/hooks';
import {
  answerReview,
  buildDeck,
  gatherReviewPool,
  undoReview,
  type ReviewCard,
  type ReviewSnapshot,
} from '../../engine/review';
import type { TagDef } from '../../engine/provider';
import type { ReviewAnswer } from '../../engine/types';
import type { AppData } from '../App';

/**
 * The daily review. One highlight at a time, set like a printed page,
 * with a short deck for the day. An answer lands the moment it is tapped
 * (the card changes first, the save follows), and undo takes the last one
 * back. There is no count, streak or score: the dots show where you are in
 * today's deck and nothing else, and a day skipped rolls over.
 */

const ANSWER_LABEL: Record<ReviewAnswer, string> = {
  again: 'Again soon',
  week: 'Next week',
  month: 'Next month',
  favorite: 'Favorite',
  retire: 'Retire',
};

/** Keyboard shortcuts, shown on the buttons they belong to. */
const KEY_FOR: Record<ReviewAnswer, string> = {
  again: '1',
  week: '2',
  month: '3',
  favorite: 'f',
  retire: 'r',
};

interface Given {
  answer: ReviewAnswer;
  /** Filled in by the mutation, again on every conflict replay. */
  snap: { before: ReviewSnapshot };
}

function TagSetup({ data, tags }: { data: AppData; tags: TagDef[] }) {
  const pick = (name: string): void => {
    data.manager.mutate((doc) => {
      doc.config.review.tag = name;
      doc.config.review.enabled = true;
    });
    void data.manager.flush().catch(() => undefined); // kept here and saved again later
    location.reload();
  };
  return (
    <section class="review-empty">
      <h2>Pick the tag your highlights carry</h2>
      <p>
        The review reads the paragraphs under the “{data.manager.current.config.review.section}”
        heading on every note with the tag you choose.
      </p>
      {tags.length === 0 ? (
        <p class="empty-note">This space has no tags yet. Tag a note in Capacities and it shows up here.</p>
      ) : (
        <div class="tag-grid">
          {tags.map((tag) => (
            <button key={tag.id} class="tag-chip pick" onClick={() => pick(tag.name)}>
              {tag.name}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

export function Review({ data }: { data: AppData }) {
  const config = data.manager.current.config.review;
  const isDemo = data.session.kind === 'demo';
  const recallFirst = data.manager.current.config.surfaces.browser.recallFirst;
  const [pool, setPool] = useState<ReviewCard[] | null>(null);
  const [tags, setTags] = useState<TagDef[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [deck, setDeck] = useState<ReviewCard[] | null>(null);
  const [given, setGiven] = useState<Record<string, Given>>({});
  const [revealed, setRevealed] = useState<Record<string, true>>({});
  const [announcement, setAnnouncement] = useState('');

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        if (!config.tag) {
          const found = await data.session.provider.listTags();
          if (!cancelled) setTags(found);
          return;
        }
        const cards = await gatherReviewPool(data.session.provider, config);
        if (cancelled) return;
        const built = buildDeck(cards, data.manager.current.state, config, data.today);
        // Cards already answered today show as answered, so a reload keeps its place.
        const earlier: Record<string, Given> = {};
        for (const card of built.cards) {
          const item = data.manager.current.state.review?.[card.key];
          if (built.answered.has(card.key) && item?.last) {
            earlier[card.key] = { answer: item.last, snap: { before: null } };
          }
        }
        setPool(cards);
        setDeck(built.cards);
        setGiven(earlier);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
    // The deck is built once per tag and heading, so a saved settings change
    // cannot reshuffle it under a card being read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, config.tag, config.section]);

  const current = useMemo(
    () => deck?.find((card) => !given[card.key]) ?? null,
    [deck, given],
  );
  const lastGiven = useMemo(() => {
    const answered = (deck ?? []).filter((card) => given[card.key]);
    return answered.length > 0 ? answered[answered.length - 1]! : null;
  }, [deck, given]);

  const save = (): void => {
    void data.manager.flush().catch(() => {
      // A failed save is retried on the next flush; the local mark stands.
    });
  };

  const respond = (card: ReviewCard, answer: ReviewAnswer): void => {
    const snap: { before: ReviewSnapshot } = { before: null };
    data.manager.mutate((doc) => {
      snap.before = answerReview(doc.state, card.key, answer, doc.config.review, data.today);
    });
    setGiven((prev) => ({ ...prev, [card.key]: { answer, snap } }));
    setAnnouncement(`${ANSWER_LABEL[answer]}. Undo is available.`);
    save();
  };

  const undo = (): void => {
    if (!lastGiven) return;
    const { snap } = given[lastGiven.key]!;
    data.manager.mutate((doc) => undoReview(doc.state, lastGiven.key, snap.before));
    setGiven((prev) => {
      const next = { ...prev };
      delete next[lastGiven.key];
      return next;
    });
    setAnnouncement('Taken back. The card is unanswered again.');
    save();
  };

  const asks = recallFirst && current !== null && !revealed[current.key];

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (target && /^(input|textarea|select)$/i.test(target.tagName)) return;
      if (e.key === 'z' || e.key === 'u') {
        undo();
        return;
      }
      if (!current) return;
      if (asks) {
        if (e.key === ' ' || e.key === 's') {
          e.preventDefault();
          setRevealed((prev) => ({ ...prev, [current.key]: true }));
        }
        return;
      }
      const answer = (Object.keys(KEY_FOR) as ReviewAnswer[]).find((a) => KEY_FOR[a] === e.key);
      if (answer) respond(current, answer);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  if (!config.tag) {
    if (tags === null) return <p class="loading">Reading your space’s tags…</p>;
    return <TagSetup data={data} tags={tags} />;
  }
  if (failed) {
    return (
      <section class="review-empty">
        <h2>The highlights did not load</h2>
        <p>Capacities could not be reached just now. Reload to try again.</p>
      </section>
    );
  }
  if (deck === null || pool === null) {
    return (
      <div class="skeleton" role="status">
        <span class="sr-only">Gathering today’s highlights…</span>
        <div class="skeleton-page" />
      </div>
    );
  }
  if (pool.length === 0) {
    return (
      <section class="review-empty">
        <h2>No highlights found yet</h2>
        <p>
          The review looks for paragraphs under the “{config.section}” heading on notes tagged{' '}
          {config.tag}. Add one in Capacities, or change the heading or tag in Settings.
        </p>
      </section>
    );
  }
  if (deck.length === 0) {
    return (
      <section class="review-empty">
        <h2>Nothing is due today</h2>
        <p>Every highlight has been answered for now. They come back on their own.</p>
      </section>
    );
  }

  const position = current ? deck.indexOf(current) : deck.length;

  return (
    <section class="review">
      <p class="sr-only" role="status" aria-live="polite">
        {announcement}
      </p>

      <header class="review-head">
        <h1 class="review-title">Daily review</h1>
        <ol class="review-dots" aria-label="Today’s deck">
          {deck.map((card, i) => (
            <li
              key={card.key}
              class={given[card.key] ? 'done' : i === position ? 'now' : ''}
              aria-current={i === position ? 'step' : undefined}
            >
              <span class="sr-only">
                {given[card.key] ? 'Answered' : i === position ? 'Current card' : 'Waiting'}
              </span>
            </li>
          ))}
        </ol>
      </header>

      {current === null ? (
        <div class="review-done">
          <h2>That is today’s set.</h2>
          <p>A new one is ready tomorrow. Nothing is waiting if you skip a day.</p>
          {lastGiven && (
            <button class="quiet" onClick={undo}>
              undo the last answer
            </button>
          )}
        </div>
      ) : (
        <>
          <article class="review-card" key={current.key}>
            {asks ? (
              <>
                <p class="kicker">From</p>
                <p class="review-source asks">{current.source}</p>
                <p class="review-ask">What do you remember from this one?</p>
                <button
                  class="primary"
                  onClick={() => setRevealed((prev) => ({ ...prev, [current.key]: true }))}
                >
                  Show the highlight
                </button>
              </>
            ) : (
              <>
                <blockquote class="review-text">{current.text}</blockquote>
                <p class="review-source">
                  {isDemo ? (
                    current.source
                  ) : (
                    <a
                      href={data.session.provider.deepLink(current.objectId)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {current.source}
                    </a>
                  )}
                </p>
              </>
            )}
          </article>

          {!asks && (
            <div class="review-actions">
              <div class="review-main" role="group" aria-label="When to see it again">
                {(['again', 'week', 'month'] as const).map((answer) => (
                  <button key={answer} class="review-btn" onClick={() => respond(current, answer)}>
                    {ANSWER_LABEL[answer]}
                    <kbd aria-hidden="true">{KEY_FOR[answer]}</kbd>
                  </button>
                ))}
              </div>
              <div class="review-side">
                <button class="quiet" onClick={() => respond(current, 'favorite')}>
                  Favorite
                </button>
                <button class="quiet" onClick={() => respond(current, 'retire')}>
                  Retire this one
                </button>
                {lastGiven && (
                  <button class="quiet" onClick={undo}>
                    undo
                  </button>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
