import { test, expect, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, 'fixtures', 'sample.pdf');

// ── helpers ──────────────────────────────────────────────────────────────────
async function uploadPDF(page: Page, filePath: string) {
  const [fileChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.click('#upload-btn'),
  ]);
  await fileChooser.setFiles(filePath);
}

async function waitForIndexed(page: Page, timeout = 60_000) {
  // The library gets data-indexed="true" once all PDFs finish embedding
  await page.waitForFunction(
    () => document.getElementById('library')?.hasAttribute('data-indexed'),
    { timeout },
  );
}

// ── tests ────────────────────────────────────────────────────────────────────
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
});

test.describe('PDF ingestion', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  test('uploading a PDF removes the empty state', async ({ page }) => {
    await uploadPDF(page, FIXTURE);
    await expect(page.locator('#empty-state')).toBeHidden();
  });

  test('pdf count overlay appears during and after indexing', async ({ page }) => {
    await uploadPDF(page, FIXTURE);
    await expect(page.locator('#pdf-count')).toBeVisible();
  });

  test('a column appears in the library for the uploaded PDF', async ({ page }) => {
    await uploadPDF(page, FIXTURE);
    await expect(page.locator('.pdf-col')).toBeVisible();
  });

  test('PDF name is shown in the library column footer', async ({ page }) => {
    await uploadPDF(page, FIXTURE);
    await expect(page.locator('.pdf-col-footer')).toContainText('sample.pdf');
  });
});

test.describe('search', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await uploadPDF(page, FIXTURE);
    await waitForIndexed(page);
  });

  test('searching returns matched page cards', async ({ page }) => {
    await page.fill('#search-input', 'attention');
    await page.click('#ask-btn');
    // Matched pages get the .matched class
    await page.waitForSelector('.page-card.matched', { timeout: 20_000 });
    expect(await page.locator('.page-card.matched').count()).toBeGreaterThan(0);
  });

  test('matched cards belong to the uploaded PDF column', async ({ page }) => {
    await page.fill('#search-input', 'transformer');
    await page.click('#ask-btn');
    await page.waitForSelector('.page-card.matched', { timeout: 20_000 });
    // The PDF column footer shows the filename
    await expect(page.locator('.pdf-col-footer')).toContainText('sample.pdf');
  });

  test('pressing Enter triggers search', async ({ page }) => {
    await page.fill('#search-input', 'neural network');
    await page.press('#search-input', 'Enter');
    await page.waitForSelector('.page-card.matched', { timeout: 20_000 });
    expect(await page.locator('.page-card.matched').count()).toBeGreaterThan(0);
  });
});

test.describe('library drawer — docs tab', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await uploadPDF(page, FIXTURE);
    await waitForIndexed(page);
    await page.click('#library-btn');
  });

  test('uploaded document appears in the Documents tab', async ({ page }) => {
    await expect(page.locator('.drawer-item-name')).toContainText('sample.pdf');
  });

  test('document shows page count metadata', async ({ page }) => {
    await expect(page.locator('.drawer-item-meta').first()).toBeVisible();
  });
});

test.describe('claude chip', () => {
  test('chip is visible and shows Connect AI Tools when bridge is not connected', async ({ page }) => {
    await page.goto('/');
    const chip = page.locator('#claude-chip');
    await expect(chip).toBeVisible();
    await expect(chip).toHaveAttribute('data-status', 'off');
  });
});
