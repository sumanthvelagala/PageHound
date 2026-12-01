import { test, expect, type Page, type Browser } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, 'fixtures', 'sample.pdf');

// ── helpers ───────────────────────────────────────────────────────────────────
async function uploadPDF(page: Page, filePath: string) {
  const [fileChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.click('#upload-btn'),
  ]);
  await fileChooser.setFiles(filePath);
}

async function waitForIndexed(page: Page, timeout = 90_000) {
  // The library gets data-indexed="true" once all PDFs finish embedding
  await page.waitForFunction(
    () => document.getElementById('library')?.hasAttribute('data-indexed'),
    { timeout },
  );
}

/**
 * Inject a mock embedder worker before the app script runs.
 * Returns model_ready immediately and fake unit vectors — no ONNX download needed.
 * Search results will be BM25-driven (fine for UI testing).
 */
async function injectMockEmbedder(page: Page) {
  await page.addInitScript(() => {
    const DIM = 384;
    const OrigWorker = window.Worker;
    // @ts-ignore
    window.Worker = function (url: string | URL, opts?: WorkerOptions) {
      if (String(url).includes('embedder')) {
        let msgHandler: ((e: MessageEvent) => void) | null = null;
        const mock = {
          set onmessage(fn: (e: MessageEvent) => void) { msgHandler = fn; },
          get onmessage() { return msgHandler; },
          postMessage(data: { id: string; texts: string[] }) {
            setTimeout(() => {
              msgHandler?.({ data: { type: 'model_ready' } } as MessageEvent);
              const embeddings = data.texts.map(() => Array.from({ length: DIM }, () => Math.random()));
              msgHandler?.({ data: { type: 'embed_result', id: data.id, embeddings } } as MessageEvent);
            }, 10);
          },
          terminate() {},
          addEventListener() {},
          removeEventListener() {},
        };
        return mock;
      }
      // @ts-ignore
      return new OrigWorker(url, opts);
    };
  });
}

async function newIndexedPage(browser: Browser): Promise<Page> {
  const page = await browser.newPage();
  await injectMockEmbedder(page);
  await page.goto('http://localhost:5173');
  await uploadPDF(page, FIXTURE);
  await waitForIndexed(page);
  return page;
}

// ── app shell ─────────────────────────────────────────────────────────────────
test.describe('app shell', () => {
  test('page title is PageHound', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveTitle(/PageHound/);
  });

  test('empty state is shown before any PDF is loaded', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('#empty-state')).toBeVisible();
  });

  test('search input and upload button are present', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('#search-input')).toBeVisible();
    await expect(page.locator('#upload-btn')).toBeVisible();
  });

  test('about modal opens and closes', async ({ page }) => {
    await page.goto('/');
    await page.locator('#about-btn').click({ force: true });
    await expect(page.locator('#modal-backdrop')).not.toHaveAttribute('hidden');
    await page.locator('#modal-close').click({ force: true });
    await expect(page.locator('#modal-backdrop')).toHaveAttribute('hidden');
  });

  test('library drawer opens and closes', async ({ page }) => {
    await page.goto('/');
    await page.click('#library-btn');
    await expect(page.locator('#drawer')).toBeVisible();
    await page.click('#drawer-close');
    await expect(page.locator('#drawer')).toBeHidden();
  });

  test('drawer has all five tabs', async ({ page }) => {
    await page.goto('/');
    await page.click('#library-btn');
    for (const tab of ['Documents', 'Memories', 'Trash', 'Snapshots', 'Project']) {
      await expect(page.locator(`.drawer-tab:has-text("${tab}")`)).toBeVisible();
    }
  });

  test('claude chip is visible and off when bridge not connected', async ({ page }) => {
    await page.goto('/');
    const chip = page.locator('#claude-chip');
    await expect(chip).toBeVisible();
    await expect(chip).toHaveAttribute('data-status', 'off');
  });
});

// ── PDF ingestion ─────────────────────────────────────────────────────────────
test.describe('PDF ingestion', () => {
  test('uploading a PDF removes the empty state', async ({ page }) => {
    await page.goto('/');
    await uploadPDF(page, FIXTURE);
    await expect(page.locator('#empty-state')).toBeHidden();
  });

  test('pdf count overlay appears after upload', async ({ page }) => {
    await page.goto('/');
    await uploadPDF(page, FIXTURE);
    await expect(page.locator('#pdf-count')).toBeVisible();
  });

  test('a column appears in the library', async ({ page }) => {
    await page.goto('/');
    await uploadPDF(page, FIXTURE);
    await expect(page.locator('.pdf-col')).toBeVisible();
  });

  test('PDF name shown in column footer', async ({ page }) => {
    await page.goto('/');
    await uploadPDF(page, FIXTURE);
    await expect(page.locator('.pdf-col-footer')).toContainText('sample.pdf');
  });
});

// ── search + drawer — shared indexed page ─────────────────────────────────────
// Upload + index once; all tests in this block share the same page to avoid
// re-downloading the 22 MB ONNX model on every test.
test.describe.serial('search and drawer (shared indexed page)', () => {
  let sharedPage: Page;

  test.beforeAll(async ({ browser }) => {
    sharedPage = await newIndexedPage(browser);
  });

  test.afterAll(async () => {
    await sharedPage?.close();
  });

  // ── search ──────────────────────────────────────────────────────────────────
  test('searching returns matched page cards', async () => {
    await sharedPage.fill('#search-input', 'attention');
    await sharedPage.click('#ask-btn');
    await sharedPage.waitForSelector('.page-card.matched', { timeout: 20_000 });
    expect(await sharedPage.locator('.page-card.matched').count()).toBeGreaterThan(0);
  });

  test('matched cards belong to the uploaded PDF column', async () => {
    await sharedPage.fill('#search-input', 'transformer');
    await sharedPage.click('#ask-btn');
    await sharedPage.waitForSelector('.page-card.matched', { timeout: 20_000 });
    await expect(sharedPage.locator('.pdf-col-footer')).toContainText('sample.pdf');
  });

  test('pressing Enter triggers search', async () => {
    await sharedPage.fill('#search-input', 'neural network');
    await sharedPage.press('#search-input', 'Enter');
    await sharedPage.waitForSelector('.page-card.matched', { timeout: 20_000 });
    expect(await sharedPage.locator('.page-card.matched').count()).toBeGreaterThan(0);
  });

  // ── drawer – docs tab ───────────────────────────────────────────────────────
  test('uploaded document appears in the Documents tab', async () => {
    await sharedPage.click('#library-btn');
    await expect(sharedPage.locator('.drawer-item-name')).toContainText('sample.pdf');
    await sharedPage.click('#drawer-close');
  });

  test('document shows page count metadata', async () => {
    await sharedPage.click('#library-btn');
    await expect(sharedPage.locator('.drawer-item-meta').first()).toBeVisible();
    await sharedPage.click('#drawer-close');
  });
});
