import {
  CapacitiesApiError,
  CapacitiesClient,
  CapacitiesErrorCode,
  CapacitiesOAuthError,
} from '@capacities/api';
import { beginAuthorization } from '../auth/oauth';
import { clearCredential, loadCredential, saveCredential } from '../auth/tokens';
import type { Provider, StateStore } from '../engine/provider';
import { CapacitiesAdapter } from '../providers/capacities/adapter';
import { CapacitiesStateStore } from '../providers/capacities/stateStore';
import { FixtureProvider } from '../providers/fixture/fixtureProvider';
import { buildMinimalSpace } from '../providers/fixture/minimalSpace';
import { buildStrangersSpace } from '../providers/fixture/strangersSpace';
import { normalizeConfig } from '../engine/config';
import { addDays, todayInZone } from '../engine/dates';
import { emptyDoc } from '../engine/state';
import type { LocalDate } from '../engine/types';

/**
 * Session wiring for the app shell: which Provider backs this visit.
 *
 * - "live": OAuth tokens exist → the Capacities adapter. A failed token
 *   refresh (revoked/expired) returns the user cleanly to Connect (§7.3).
 * - "demo": synthetic fixture space; nothing leaves the tab.
 * - null: not connected → the Connect screen.
 */

/** 'fresh' is the stranger's space with nothing set up yet, so the first run can be seen. */
export type DemoFlavor = 'strangers' | 'minimal' | 'fresh';

export interface Session {
  kind: 'live' | 'demo';
  provider: Provider;
  /** State store for the space; call once spaceId is known. */
  makeStore: (spaceId: string) => StateStore;
}

const DEMO_KEY = 'yesteryear.demo';

export const CLIENT_ID: string | undefined = import.meta.env
  .VITE_CAPACITIES_CLIENT_ID as string | undefined;

export function todayLocal(timezone: string | null): LocalDate {
  return todayInZone(new Date(), timezone);
}

export function activeDemo(): DemoFlavor | null {
  try {
    const v = sessionStorage.getItem(DEMO_KEY);
    return v === 'strangers' || v === 'minimal' || v === 'fresh' ? v : null;
  } catch {
    return null;
  }
}

export function startDemo(flavor: DemoFlavor): void {
  try {
    sessionStorage.setItem(DEMO_KEY, flavor);
  } catch {
    // sessionStorage unavailable: demo simply won't persist across reloads
  }
}

export function endDemo(): void {
  try {
    sessionStorage.removeItem(DEMO_KEY);
  } catch {
    // nothing to do
  }
}

/**
 * `/app/?demo` starts the demo in one step, which is how the landing page
 * links to it. The parameter is taken off the address straight away, so a
 * reload or a shared link does not carry it.
 */
function demoFromAddress(): void {
  try {
    const url = new URL(location.href);
    if (!url.searchParams.has('demo')) return;
    if (!activeDemo()) startDemo('strangers');
    url.searchParams.delete('demo');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
  } catch {
    // no address to read (tests, odd embeds): the gate still offers the demo
  }
}

export function createSession(): Session | null {
  demoFromAddress();
  const demo = activeDemo();
  if (demo) {
    const today = todayLocal(null);
    const space = demo === 'minimal' ? buildMinimalSpace(today) : buildStrangersSpace(today);
    const provider = new FixtureProvider(space);
    if (demo === 'strangers') {
      // The demo starts as a user would be after onboarding: the invented
      // schema mapped, tags picked and the daily-note surface on. Studying
      // toward a date is off, as it is for everyone until they turn it on,
      // with two sets ready so turning it on in Settings shows it mid-flight.
      const doc = emptyDoc(
        normalizeConfig({
          types: { project: 'Expedition', person: 'Correspondent', note: 'Field Note' },
          properties: {
            projectStart: 'Set Off',
            projectTarget: 'Summit Day',
            projectStatus: 'Phase',
            personBirthday: 'Born On',
          },
          activeStatusValues: ['Underway', 'Basecamp'],
          recall: { tags: ['spark', 'keeper', 'thread'], tagWeights: { spark: 1.5 } },
          rotation: { enabled: true, groupBy: 'tag', groups: ['spark', 'thread'] },
          learn: {
            enabled: false,
            // One set aiming ahead, and one whose date has passed, so the
            // "study again with a new date" prompt is visible too.
            sets: [
              {
                id: 'set-1',
                name: 'Rope team practical',
                targetDate: addDays(today, 38),
                tags: ['thread'],
                types: [],
                notes: [],
              },
              {
                id: 'set-2',
                name: 'Spring navigation check',
                targetDate: addDays(today, -12),
                tags: [],
                types: [],
                notes: [{ id: 'fn-7', title: 'Map corrections' }],
              },
            ],
            assignByTag: ['keeper'],
            targetDateProperty: 'Summit Day',
          },
          surfaces: { dailyNote: { enabled: true } },
          review: { enabled: true, tag: 'quotable' },
        }),
        new Date().toISOString(),
      );
      // The Larkspur survey was reviewed ten days ago and is due again now.
      doc.state.items['obj:x-larkspur#learn'] = {
        mode: 'learn',
        targetDate: addDays(today, 45),
        lastSurfaced: addDays(today, -10),
        nextDue: today,
        surfaceCount: 1,
        lastResponse: 'gotIt',
      };
      void provider.save(doc, null);
    }
    return { kind: 'demo', provider, makeStore: () => provider };
  }

  const credential = loadCredential();
  let client: CapacitiesClient | null = null;
  if (credential?.kind === 'oauth' && CLIENT_ID) {
    const { kind, ...tokens } = credential;
    void kind;
    client = new CapacitiesClient({
      oauth: {
        tokens,
        clientId: CLIENT_ID,
        onTokenRefreshed: (next) => saveCredential({ kind: 'oauth', ...next }),
      },
    });
  }
  if (client) {
    const c = client;
    return {
      kind: 'live',
      provider: new CapacitiesAdapter(c),
      makeStore: (spaceId) =>
        new CapacitiesStateStore(c, spaceId, () => new Date().toISOString()),
    };
  }
  return null;
}

/** Kick off the OAuth redirect. */
export async function connect(): Promise<void> {
  if (!CLIENT_ID) return;
  const url = await beginAuthorization({
    clientId: CLIENT_ID,
    redirectUri: `${location.origin}/callback`,
    storage: {
      // localStorage, not sessionStorage: see PENDING_TTL_MS in auth/oauth.ts.
      get: (k) => localStorage.getItem(k),
      set: (k, v) => localStorage.setItem(k, v),
      remove: (k) => localStorage.removeItem(k),
    },
  });
  location.assign(url);
}

export function disconnect(): void {
  clearCredential();
}

/**
 * True when an error means "the connection is gone": revoked access,
 * or an expired refresh token.
 * Callers clear the credential and show Connect again rather than
 * error-looping (§11).
 */
export function isAuthLoss(err: unknown): boolean {
  return (
    err instanceof CapacitiesOAuthError ||
    (err instanceof CapacitiesApiError &&
      (err.code === CapacitiesErrorCode.NotAuthenticated || err.status === 401))
  );
}

/**
 * True when a failed load is more likely fixed by connecting again than by
 * waiting: the auth losses above, plus refused access (403) or a token
 * that lacks a scope. Used to choose which button the recovery card leads
 * with. It never signs anyone out on its own.
 */
export function suggestsReconnect(err: unknown): boolean {
  if (isAuthLoss(err)) return true;
  return (
    err instanceof CapacitiesApiError &&
    (err.status === 403 || err.code === CapacitiesErrorCode.ScopeInsufficient)
  );
}

/** How long the first load may run before the recovery card is offered. */
export const STALL_MS = 20_000;
