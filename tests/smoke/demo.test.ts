import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { preview, type PreviewServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Smoke test of the built site in a real browser: every page and every demo
// view loads with no console error, no uncaught exception and no CSP
// violation. The zod eval probe reached production once because nothing ran
// the built pages; this is that check. It looks at nothing else, so the UI
// stays covered by the type checker and the engine tests.
// Run `npm run build` first, then `npm run smoke`.

const root = join(import.meta.dirname, '..', '..');
// Today, Today with the "what is coming" sheet open, the study sets page, Settings.
const VIEWS = ['#/today', '#/review', '#/coming', '#/learn', '#/settings'];
const VIEWPORTS = [
  { name: 'phone', width: 390, height: 844 },
  { name: 'desktop', width: 1280, height: 800 },
];

const axeSource = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');

let server: PreviewServer;
let browser: Browser;
let base: string;

beforeAll(async () => {
  if (!existsSync(join(root, 'dist', 'index.html'))) {
    throw new Error('No build found. Run `npm run build` before `npm run smoke`.');
  }
  server = await preview({ root, logLevel: 'silent', preview: { port: 4317, strictPort: false } });
  base = (server.resolvedUrls?.local[0] ?? 'http://localhost:4317/').replace(/\/$/, '');
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((done) => server?.httpServer.close(() => done()));
});

async function watch(page: Page): Promise<string[]> {
  const problems: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') {
      problems.push(`${message.type()}: ${message.text()}`);
    }
  });
  page.on('pageerror', (error) => problems.push(`uncaught: ${error.message}`));
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      console.error(`CSP blocked ${event.blockedURI} (${event.violatedDirective})`);
    });
  });
  return problems;
}

describe.each(VIEWPORTS)('on $name', (viewport) => {
  it('loads the landing page and the callback without errors', async () => {
    const page = await browser.newPage({ viewport });
    const problems = await watch(page);
    await page.goto(`${base}/`, { waitUntil: 'networkidle' });
    await page.goto(`${base}/callback/?code=smoke&state=smoke`, { waitUntil: 'networkidle' });
    await page.close();
    expect(problems).toEqual([]);
  });

  it('opens every demo view without errors', async () => {
    const page = await browser.newPage({ viewport });
    const problems = await watch(page);
    await page.goto(`${base}/app/`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Try the demo', exact: true }).click();
    for (const view of VIEWS) {
      await page.evaluate((hash) => {
        location.hash = hash;
      }, view);
      await page.waitForLoadState('networkidle');
      await page.waitForTimeout(300);
    }
    await page.close();
    expect(problems).toEqual([]);
  });
});

it('serves the manifest and its icons', async () => {
  const page = await browser.newPage();
  const manifest = await page.request.get(`${base}/manifest.webmanifest`);
  expect(manifest.status()).toBe(200);
  const { icons } = (await manifest.json()) as { icons: { src: string }[] };
  for (const icon of icons) {
    expect((await page.request.get(`${base}${icon.src}`)).status(), icon.src).toBe(200);
  }
  await page.close();
});

interface AxeViolation {
  id: string;
  help: string;
  nodes: { target: string[] }[];
}

/** WCAG A and AA plus axe's best practices, on whatever the page shows now. */
async function violationsOn(page: Page): Promise<string[]> {
  await page.evaluate(axeSource);
  const found = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (c: Document, o: object) => Promise<{ violations: AxeViolation[] }> } }).axe;
    const result = await axe.run(document, {
      runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'],
    });
    return result.violations;
  });
  return found.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')})`);
}

describe.each(['light', 'dark'] as const)('accessibility in %s', (colorScheme) => {
  it.each(VIEWPORTS)('has no axe violations on any page at $name size', async (viewport) => {
    const page = await browser.newPage({ viewport, colorScheme });
    const problems: string[] = [];
    await page.goto(`${base}/`, { waitUntil: 'networkidle' });
    problems.push(...(await violationsOn(page)).map((v) => `landing: ${v}`));
    await page.goto(`${base}/app/`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Try the demo', exact: true }).click();
    await page.waitForTimeout(500);
    for (const view of VIEWS) {
      await page.evaluate((hash) => {
        location.hash = hash;
      }, view);
      await page.waitForTimeout(500);
      problems.push(...(await violationsOn(page)).map((v) => `${view}: ${v}`));
    }
    await page.close();
    expect(problems).toEqual([]);
  });
});

it('moves the theme choice with the arrow keys and keeps one option in the tab order', async () => {
  const page = await browser.newPage({ viewport: VIEWPORTS[1]! });
  await page.goto(`${base}/app/`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Try the demo', exact: true }).click();
  await page.evaluate(() => {
    location.hash = '#/settings';
  });
  await page.getByRole('heading', { name: 'Settings', level: 1 }).waitFor();
  const radio = (name: string) => page.getByRole('radio', { name, exact: true });
  await radio('Auto').focus();
  await page.keyboard.press('ArrowRight');
  expect(await radio('Light').getAttribute('aria-checked')).toBe('true');
  expect(await page.evaluate(() => document.documentElement.dataset['theme'])).toBe('light');
  await page.keyboard.press('End');
  expect(await radio('Dark').getAttribute('aria-checked')).toBe('true');
  await page.keyboard.press('ArrowRight');
  expect(await radio('Auto').getAttribute('aria-checked')).toBe('true');
  expect(await page.evaluate(() => document.documentElement.dataset['theme'])).toBeUndefined();
  const tabbable = await page.locator('.theme-choice:visible [role=radio][tabindex="0"]').count();
  expect(tabbable).toBe(1);
  await page.close();
});

const enterDemo = async (page: Page): Promise<void> => {
  await page.goto(`${base}/app/`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Try the demo', exact: true }).click();
  await page.locator('.lead .note-text').waitFor();
};

const go = (page: Page, hash: string): Promise<void> =>
  page.evaluate((h) => {
    location.hash = h;
  }, hash);

it('keeps the theme choice in Settings, once, at every size', async () => {
  const visible = (page: Page) => page.locator('.theme-choice:visible').count();
  for (const viewport of VIEWPORTS) {
    const page = await browser.newPage({ viewport });
    await enterDemo(page);
    expect(await visible(page), `${viewport.name} today`).toBe(0);
    await go(page, '#/settings');
    await page.getByRole('heading', { name: 'Settings', level: 1 }).waitFor();
    expect(await visible(page), `${viewport.name} settings`).toBe(1);
    await page.close();
  }
});

it('never says "missed", on Today, the study sets page or Settings', async () => {
  // The no guilt rule in CONTRIBUTING: the word a review button used to carry.
  const page = await browser.newPage({ viewport: VIEWPORTS[1]! });
  await enterDemo(page);
  for (const view of VIEWS) {
    await go(page, view);
    await page.waitForTimeout(300);
    expect(await page.getByText(/missed|overdue|streak/i).count(), view).toBe(0);
  }
  await page.close();
});

it('has Review, Today and Settings, and old links still land on Today', async () => {
  // One nav list serves the top bar and the phone's bottom bar, so both sizes are checked.
  for (const viewport of VIEWPORTS) {
    const page = await browser.newPage({ viewport });
    await enterDemo(page);
    const labels = await page.locator('.mainnav a').allTextContents();
    expect(labels.map((l) => l.trim()), viewport.name).toEqual(['Review', 'Today', 'Settings']);
    for (const old of ['#/on-this-day', '#/preview', '#/heatmap']) {
      await go(page, old);
      await page.getByRole('heading', { name: 'Today', level: 1 }).waitFor();
      await page.locator('.lead').waitFor();
    }
    await page.close();
  }
});

it('fits the bottom bar on a phone', async () => {
  const page = await browser.newPage({ viewport: VIEWPORTS[0]! });
  await enterDemo(page);
  for (const name of ['Review', 'Today', 'Settings']) {
    const box = await page.locator('.mainnav a', { hasText: name }).boundingBox();
    expect(box, name).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(VIEWPORTS[0]!.width);
    expect(box!.y + box!.height).toBeLessThanOrEqual(VIEWPORTS[0]!.height);
    expect(box!.height).toBeGreaterThanOrEqual(44);
  }
  await page.close();
});

it('walks the daily review: answer, undo, finish the deck, and keep its place when you leave and come back', async () => {
  const page = await browser.newPage({ viewport: VIEWPORTS[0]! });
  const problems = await watch(page);
  await enterDemo(page);
  await go(page, '#/review');
  const dots = page.locator('.review-dots li');
  await page.locator('.review-text').waitFor();
  const total = await dots.count();
  expect(total).toBe(5);

  // The card changes on tap, and undo brings the same one back.
  const first = await page.locator('.review-text').innerText();
  await page.getByRole('button', { name: /Next week/ }).click();
  await page.waitForFunction((was) => document.querySelector('.review-text')?.textContent !== was, first);
  await page.getByRole('button', { name: 'undo', exact: true }).click();
  expect(await page.locator('.review-text').innerText()).toBe(first);

  // Leaving and coming back keeps the answers given today (the demo lives in memory, so a reload would not).
  await page.getByRole('button', { name: /Next month/ }).click();
  await page.locator('.review-text').waitFor();
  await go(page, '#/today');
  await page.locator('.lead').waitFor();
  await go(page, '#/review');
  await page.locator('.review-text').waitFor();
  expect(await page.locator('.review-dots li.done').count()).toBeGreaterThanOrEqual(1);

  // Keyboard answers finish the deck and show a calm end screen, with no count on it.
  for (let i = 0; i < total; i += 1) {
    if ((await page.locator('.review-done').count()) > 0) break;
    await page.keyboard.press('2');
    await page.waitForTimeout(80);
  }
  await page.locator('.review-done').waitFor();
  expect(await page.locator('.review-done').innerText()).not.toMatch(/\d/);
  await page.close();
  expect(problems).toEqual([]);
});

// The two measures of success from docs/design-redesign-plan.md that a
// browser can check.
it('shows note text inside the first screen on a 390 by 844 phone', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await enterDemo(page);
  const text = await page.locator('.lead .note-text').boundingBox();
  const bar = await page.locator('.mainnav').boundingBox();
  expect(text!.y).toBeGreaterThan(0);
  // Above the bottom bar, with at least two lines of it showing.
  expect(text!.y + 60).toBeLessThan(bar!.y);
  expect((await page.locator('.lead .note-text').innerText()).trim().length).toBeGreaterThan(40);
  await page.close();
});

it('keeps the pair above the fold on a 1440 by 900 desktop', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await enterDemo(page);
  await page.locator('.pairing').waitFor();
  const pair = await page.locator('.pairing').boundingBox();
  expect(pair!.y + 120).toBeLessThan(900);
  await page.close();
});

it('takes a response back with undo, and says so to a screen reader', async () => {
  const page = await browser.newPage({ viewport: VIEWPORTS[0]! });
  await enterDemo(page);
  const lead = page.locator('.lead');
  await lead.getByRole('button', { name: /^keep/ }).click();
  await lead.getByText('Kept', { exact: true }).waitFor();
  expect(await lead.getByRole('button', { name: /^keep/ }).count()).toBe(0);
  expect(await page.getByRole('status').filter({ hasText: /^Kept: .+ Undo is available\.$/ }).count()).toBe(1);
  await lead.getByRole('button', { name: /^undo/ }).click();
  await lead.getByRole('button', { name: /^keep/ }).waitFor();
  expect(await lead.getByText('Kept', { exact: true }).count()).toBe(0);
  expect(await page.getByRole('status').filter({ hasText: /^Taken back/ }).count()).toBe(1);

  await page.close();
});

it('opens what is coming as a sheet, and Escape closes it', async () => {
  for (const viewport of VIEWPORTS) {
    const page = await browser.newPage({ viewport });
    await enterDemo(page);
    await page.getByRole('link', { name: 'What is coming', exact: true }).click();
    const sheet = page.getByRole('dialog', { name: 'What is coming' });
    await sheet.waitFor();
    await sheet.getByRole('heading', { name: 'Scheduled next' }).waitFor();
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'hidden' });
    // The close event follows the dialog closing, and puts the address back.
    await page.waitForFunction(() => location.hash === '#/today');
    await page.close();
  }
});

it('goes from the landing page into the demo in one click', async () => {
  const page = await browser.newPage({ viewport: VIEWPORTS[1]! });
  const problems = await watch(page);
  await page.goto(`${base}/`, { waitUntil: 'networkidle' });
  await page.getByRole('link', { name: /Try the demo/ }).click();
  await page.locator('.lead .note-text').waitFor();
  await page.getByText('Every note here is made up, and nothing leaves this tab.').waitFor();
  expect(await page.evaluate(() => location.search)).toBe('');
  // The demo writes to a made-up note, so it has nothing to announce.
  expect(await page.getByText(/was added to your daily note/).count()).toBe(0);
  await page.close();
  expect(problems).toEqual([]);
});

it('picks a range of notes with two taps on a touch screen', async () => {
  const page = await browser.newPage({ viewport: VIEWPORTS[0]!, hasTouch: true });
  await page.goto(`${base}/app/`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Try the demo', exact: true }).click();
  await page.evaluate(() => {
    location.hash = '#/learn';
  });
  const turnOn = page.getByRole('button', { name: 'Turn it on', exact: true });
  if (await turnOn.count()) await turnOn.click();
  await page.getByRole('button', { name: 'New study set' }).click();
  await page.getByLabel('Search your notes').fill('a');
  await page.locator('.finder-results li').nth(5).waitFor();
  await page.getByRole('button', { name: 'Pick a range', exact: true }).tap();
  await page.getByText('Tap the first note of the range.').waitFor();
  await page.locator('.finder-results li label').nth(1).tap();
  await page.getByText(/Tap the last note of the range/).waitFor();
  await page.locator('.finder-results li label').nth(3).tap();
  await page.getByRole('heading', { name: /Picked \(3\)/ }).or(page.getByText('Picked (3)')).first().waitFor();
  expect(await page.locator('.finder-results li input:checked').count()).toBe(3);
  expect(await page.getByText('Tap the first note of the range.').count()).toBe(0);
  await page.close();
});

const FRESH = 'Demo: a first run in a new space';

describe.each(['light', 'dark'] as const)('first run in %s', (colorScheme) => {
  it('offers what the space contains, with no axe violations', async () => {
    const page = await browser.newPage({ viewport: VIEWPORTS[1]!, colorScheme });
    await page.goto(`${base}/app/`, { waitUntil: 'networkidle' });
    await page.getByText('More demos', { exact: true }).click();
    await page.getByRole('button', { name: FRESH, exact: true }).click();
    await page.getByRole('heading', { name: 'Start with what is in your space' }).waitFor();
    expect(await violationsOn(page)).toEqual([]);
    await page.close();
  });
});

it('maps what the person ticks, then runs the first day', async () => {
  const page = await browser.newPage({ viewport: VIEWPORTS[1]! });
  const problems = await watch(page);
  await page.goto(`${base}/app/`, { waitUntil: 'networkidle' });
  await page.getByText('More demos', { exact: true }).click();
    await page.getByRole('button', { name: FRESH, exact: true }).click();
  await page.getByRole('heading', { name: 'Start with what is in your space' }).waitFor();

  // Guesses start unticked; a tag that already says "keep" starts ticked.
  const projects = page.getByRole('checkbox', { name: /Expedition.*might be your projects/ });
  expect(await projects.isChecked()).toBe(false);
  await projects.check();
  await page.getByRole('checkbox', { name: /Correspondent.*might be your people/ }).check();
  await page.getByRole('button', { name: 'Use these', exact: true }).click();

  await page.getByRole('heading', { name: 'Start with what is in your space' }).waitFor({ state: 'detached' });
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => {
    location.hash = '#/settings';
  });
  await page.getByRole('heading', { name: 'Settings', level: 1 }).waitFor();
  expect(await page.getByLabel(/^Projects/).inputValue()).toBe('Expedition');
  expect(await page.getByLabel(/^People/).inputValue()).toBe('Correspondent');
  expect(await page.getByRole('heading', { name: 'Found in your space' }).count()).toBe(0);
  await page.close();
  expect(problems).toEqual([]);
});

it('does not offer the same thing again after it is skipped', async () => {
  const page = await browser.newPage({ viewport: VIEWPORTS[1]! });
  await page.goto(`${base}/app/`, { waitUntil: 'networkidle' });
  await page.getByText('More demos', { exact: true }).click();
    await page.getByRole('button', { name: FRESH, exact: true }).click();
  await page.getByRole('button', { name: 'Skip for now', exact: true }).click();
  await page.getByRole('heading', { name: 'Start with what is in your space' }).waitFor({ state: 'detached' });
  await page.evaluate(() => {
    location.hash = '#/settings';
  });
  await page.getByRole('heading', { name: 'Settings', level: 1 }).waitFor();
  expect(await page.getByRole('heading', { name: 'Found in your space' }).count()).toBe(0);
  await page.close();
});
