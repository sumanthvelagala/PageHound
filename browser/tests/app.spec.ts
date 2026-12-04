import { test, expect, type Page, type Browser } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, 'fixtures', 'sample.pdf');

// typed helper for the dev-only seed API exposed by main.ts
interface Seed {
  memory(text: string, tags?: string[]): Promise<string>;
  softDelete(id: string): Promise<void>;
}
function seed(page: Page): Seed {
  return {
    memory: (text, tags = []) =>
      page.evaluate(([t, tgs]) => (window as any).__seed.memory(t, tgs), [text, tags] as [string, string[]]),
    softDelete: (id) =>
      page.evaluate((i) => (window as any).__seed.softDelete(i), id),
  };
}

// ── helpers ───────────────────────────────────────────────────────────────────
async function openOverflowTab(page: Page, action: 'trash' | 'snapshots') {
  await page.click('#drawer-overflow-btn');
  await page.click(`[data-action="${action}"]`);
}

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
  await page.goto('http://localhost:5173/app');
  await uploadPDF(page, FIXTURE);
  await waitForIndexed(page);
  return page;
}

// ── app shell ─────────────────────────────────────────────────────────────────
test.describe('app shell', () => {
  test('page title is PageHound', async ({ page }) => {
    await page.goto('/app');
    await expect(page).toHaveTitle(/PageHound/);
  });

  test('empty state is shown before any PDF is loaded', async ({ page }) => {
    await page.goto('/app');
    await expect(page.locator('#empty-state')).toBeVisible();
  });

  test('search input and upload button are present', async ({ page }) => {
    await page.goto('/app');
    await expect(page.locator('#search-input')).toBeVisible();
    await expect(page.locator('#upload-btn')).toBeVisible();
  });

  test.skip('about modal opens and closes', async ({ page }) => {
    // #about-btn removed in landing-page refactor — keep test skeleton for future
    await page.goto('/app');
  });

  test('library drawer opens and closes', async ({ page }) => {
    await page.goto('/app');
    await page.click('#library-btn');
    await expect(page.locator('#drawer')).toBeVisible();
    await page.click('#drawer-close');
    await expect(page.locator('#drawer')).toBeHidden();
  });

  test('drawer has main tabs and overflow menu items', async ({ page }) => {
    await page.goto('/app');
    await page.click('#library-btn');
    for (const tab of ['Documents', 'Memory', 'Project']) {
      await expect(page.locator(`.drawer-tab:has-text("${tab}")`)).toBeVisible();
    }
    await page.click('#drawer-overflow-btn');
    for (const item of ['Trash', 'Snapshots']) {
      await expect(page.locator(`.overflow-item:has-text("${item}")`)).toBeVisible();
    }
  });

  test('claude chip is visible and off when bridge not connected', async ({ page }) => {
    await page.goto('/app');
    const chip = page.locator('#claude-chip');
    await expect(chip).toBeVisible();
    await expect(chip).toHaveAttribute('data-status', 'off');
  });
});

// ── PDF ingestion ─────────────────────────────────────────────────────────────
test.describe('PDF ingestion', () => {
  test('uploading a PDF removes the empty state', async ({ page }) => {
    await page.goto('/app');
    await uploadPDF(page, FIXTURE);
    await expect(page.locator('#empty-state')).toBeHidden();
  });

  test('pdf count overlay appears after upload', async ({ page }) => {
    await page.goto('/app');
    await uploadPDF(page, FIXTURE);
    await expect(page.locator('#pdf-count')).toBeVisible();
  });

  test('a column appears in the library', async ({ page }) => {
    await page.goto('/app');
    await uploadPDF(page, FIXTURE);
    await expect(page.locator('.pdf-col')).toBeVisible();
  });

  test('PDF name shown in column footer', async ({ page }) => {
    await page.goto('/app');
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

  // ── PDF viewer ──────────────────────────────────────────────────────────────
  test('clicking a matched page card opens the PDF viewer', async () => {
    await sharedPage.fill('#search-input', 'attention');
    await sharedPage.click('#ask-btn');
    await sharedPage.waitForSelector('.page-card.matched', { timeout: 20_000 });
    await sharedPage.locator('.page-card.matched').first().click();
    await expect(sharedPage.locator('#pdf-viewer-backdrop')).not.toHaveAttribute('hidden');
  });

  test('PDF viewer close button dismisses the viewer', async () => {
    await sharedPage.click('#pdf-viewer-close');
    await expect(sharedPage.locator('#pdf-viewer-backdrop')).toHaveAttribute('hidden');
  });
});

// ── memories tab ──────────────────────────────────────────────────────────────
test.describe.serial('memories tab', () => {
  let page: Page;

  test.beforeAll(async ({ browser }) => {
    page = await browser.newPage();
    await injectMockEmbedder(page);
    await page.goto('http://localhost:5173/app');
  });

  test.afterAll(async () => { await page?.close(); });

  test('memories tab shows empty state initially', async () => {
    await page.click('#library-btn');
    await page.click('[data-tab="memories"]');
    await expect(page.locator('.drawer-empty').first()).toContainText('No memories stored yet');
    await page.click('#drawer-close');
  });

  test('seeded memory appears in memories tab', async () => {
    await seed(page).memory('The attention mechanism uses queries and keys', ['ml', 'nlp']);
    await page.click('#library-btn');
    await page.click('[data-tab="memories"]');
    await expect(page.locator('.drawer-item-name').first()).toContainText('The attention mechanism');
    await page.click('#drawer-close');
  });

  test('memory item shows tags in metadata', async () => {
    await page.click('#library-btn');
    await page.click('[data-tab="memories"]');
    await expect(page.locator('.drawer-item-meta').first()).toContainText('ml');
    await page.click('#drawer-close');
  });

  test('delete button soft-deletes the memory', async () => {
    await page.click('#library-btn');
    await page.click('[data-tab="memories"]');
    await page.locator('.drawer-item-delete').first().click();
    // list should be empty now
    await expect(page.locator('.drawer-empty')).toContainText('No memories stored yet');
    await page.click('#drawer-close');
  });
});

// ── trash tab ─────────────────────────────────────────────────────────────────
test.describe.serial('trash tab', () => {
  let page: Page;

  test.beforeAll(async ({ browser }) => {
    page = await browser.newPage();
    await injectMockEmbedder(page);
    await page.goto('http://localhost:5173/app');
  });

  test.afterAll(async () => { await page?.close(); });

  test('trash tab shows empty state initially', async () => {
    await page.click('#library-btn');
    await openOverflowTab(page, 'trash');
    await expect(page.locator('.drawer-empty')).toContainText('Trash is empty');
    await page.click('#drawer-close');
  });

  test('soft-deleted memory appears in trash', async () => {
    const id = await seed(page).memory('Transformers replaced RNNs');
    await seed(page).softDelete(id);
    await page.click('#library-btn');
    await openOverflowTab(page, 'trash');
    await expect(page.locator('.drawer-item-name').first()).toContainText('Transformers replaced RNNs');
    await page.click('#drawer-close');
  });

  test('trash item has a restore button', async () => {
    await page.click('#library-btn');
    await openOverflowTab(page, 'trash');
    await expect(page.locator('.drawer-item-restore').first()).toBeVisible();
    await page.click('#drawer-close');
  });

  test('restore button moves memory back to memories tab', async () => {
    await page.click('#library-btn');
    await openOverflowTab(page, 'trash');
    await page.locator('.drawer-item-restore').first().click();
    // trash should be empty now
    await expect(page.locator('.drawer-empty')).toContainText('Trash is empty');
    // and the memory should appear in Memories
    await page.click('[data-tab="memories"]');
    await expect(page.locator('.drawer-item-name').first()).toContainText('Transformers replaced RNNs');
    await page.click('#drawer-close');
  });
});

// ── snapshots tab ─────────────────────────────────────────────────────────────
test.describe('snapshots tab', () => {
  test('snapshots tab shows empty state when no snapshots exist', async ({ page }) => {
    await injectMockEmbedder(page);
    await page.goto('/app');
    await page.click('#library-btn');
    await openOverflowTab(page, 'snapshots');
    await expect(page.locator('.drawer-empty')).toContainText('No snapshots yet');
    await page.click('#drawer-close');
  });
});

// ── project tab ───────────────────────────────────────────────────────────────
test.describe('project tab', () => {
  test('project tab shows no-project state when none selected', async ({ page }) => {
    await page.goto('/app');
    await page.click('#library-btn');
    await page.click('[data-tab="project"]');
    await expect(page.locator('.drawer-empty')).toContainText('No project selected');
    await page.click('#drawer-close');
  });
});

// ── snapshots with data ───────────────────────────────────────────────────────
test.describe('snapshots with data', () => {
  test('soft-deleting a memory creates an auto-snapshot visible in the tab', async ({ page }) => {
    await injectMockEmbedder(page);
    await page.goto('/app');
    // soft-delete auto-creates a "before-delete" snapshot via dbSoftDeleteMemory
    const id = await seed(page).memory('Snapshot trigger memory');
    await seed(page).softDelete(id);
    await page.click('#library-btn');
    await openOverflowTab(page, 'snapshots');
    // snapshot should appear — not the empty-state message
    await expect(page.locator('.snap-label').first()).toBeVisible();
    await page.click('#drawer-close');
  });

  test('snapshot item shows a download button', async ({ page }) => {
    await injectMockEmbedder(page);
    await page.goto('/app');
    const id = await seed(page).memory('Another snapshot trigger');
    await seed(page).softDelete(id);
    await page.click('#library-btn');
    await openOverflowTab(page, 'snapshots');
    await expect(page.locator('.snap-download').first()).toBeVisible();
    await page.click('#drawer-close');
  });
});

// ── project tab with active project ──────────────────────────────────────────
test.describe('project tab with active project', () => {
  test('shows project overview card when a project is active', async ({ browser }) => {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    // set project preference before the app module initialises
    await page.addInitScript(() => {
      localStorage.setItem('pagehound:project', 'e2e-test-proj');
    });
    await page.goto('http://localhost:5173/app');
    await page.click('#library-btn');
    await page.click('[data-tab="project"]');
    // project-overview-card renders the project id
    await expect(page.locator('.poc-id')).toContainText('e2e-test-proj');
    await page.click('#drawer-close');
    await ctx.close();
  });

  test('project sub-tabs are shown when a project is active', async ({ browser }) => {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.addInitScript(() => {
      localStorage.setItem('pagehound:project', 'e2e-test-proj');
    });
    await page.goto('http://localhost:5173/app');
    await page.click('#library-btn');
    await page.click('[data-tab="project"]');
    await expect(page.locator('.project-subtabs')).toBeVisible();
    for (const label of ['Plan', 'Decision', 'Architecture', 'Scope', 'Lesson', 'Constraint']) {
      await expect(page.locator(`.project-subtab:has-text("${label}")`)).toBeVisible();
    }
    await page.click('#drawer-close');
    await ctx.close();
  });
});

// ── additional flows ──────────────────────────────────────────────────────────
test.describe('additional flows', () => {
  test('searching without a PDF shows add-a-PDF hint', async ({ page }) => {
    await page.goto('/app');
    await page.fill('#search-input', 'attention mechanism');
    await page.click('#ask-btn');
    await expect(page.locator('#search-hint')).toContainText('Add a PDF first');
  });

  test('removing a PDF from the drawer restores the empty state', async ({ page }) => {
    await injectMockEmbedder(page);
    await page.goto('/app');
    await uploadPDF(page, FIXTURE);
    // wait until the PDF is fully indexed so it appears in the drawer docs list
    await waitForIndexed(page);
    await page.click('#library-btn');
    await page.locator('.drawer-item-delete').first().click();
    await expect(page.locator('.drawer-empty')).toContainText('No documents loaded');
    await page.click('#drawer-close');
  });

  test('trash badge shows count after a memory is deleted', async ({ page }) => {
    await injectMockEmbedder(page);
    await page.goto('/app');
    const id = await seed(page).memory('Important fact to delete');
    await seed(page).softDelete(id);
    await page.click('#library-btn');
    const badge = page.locator('#trash-badge');
    await expect(badge).not.toHaveAttribute('hidden');
    await expect(badge).toHaveText('1');
    await page.click('#drawer-close');
  });
});
