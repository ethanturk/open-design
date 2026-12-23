import { expect, test } from '@/playwright/suite';
import type { Page } from '@playwright/test';
import { applyStandardMocks } from '@/playwright/mock-factory';
import { T } from '@/timeouts';

// Real-browser coverage for the <= 860px single-pane project layout. These are
// cascade, clipping and hit-testing behaviours, so jsdom cannot see them.
test.describe.configure({ timeout: 60_000 });
test.use({ viewport: { width: 390, height: 844 } });

const nav = (page: Page) => page.locator('.mobile-pane-nav');
const chatButton = (page: Page) => nav(page).locator('button').nth(0);
const previewButton = (page: Page) => nav(page).locator('button').nth(1);
const workspace = (page: Page) => page.getByTestId('file-workspace');

test.beforeEach(async ({ page }) => {
  await applyStandardMocks(page);
  await openSeededProject(page);
});

test('[P1] tapping a file link in chat reveals it in Preview', async ({ page }) => {
  await expect(workspace(page)).toBeHidden();

  await page.locator('.msg.assistant a.md-link', { hasText: 'about.html' }).click();

  await expect(workspace(page)).toBeVisible();
  await expect(previewButton(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('tab', { name: /about\.html/i })).toHaveAttribute('aria-selected', 'true');
});

test('[P1] the overflow menu is usable and its comments sheet stays out of Chat', async ({ page }) => {
  await page.locator('.msg.assistant a.md-link', { hasText: 'about.html' }).click();
  await page.locator('.viewer-toolbar-more > button:visible').click();
  // `click` hit-tests the item, so this fails if the toolbar clips its menu.
  await page.locator('.viewer-toolbar-more-item', { hasText: 'Comments' }).click();
  const sheet = page.getByTestId('comment-float-host');
  await expect(sheet).toBeVisible();

  await chatButton(page).click();
  await expect(sheet).toBeHidden();
  await expect(page.getByTestId('chat-composer')).toBeVisible();

  await previewButton(page).click();
  await expect(sheet).toBeVisible();
});

test('[P1] panes end where the bottom nav starts, and touch sizes apply', async ({ page }) => {
  const editor = page.locator('.chat-composer-fixed-layer [contenteditable="true"]');
  await expect(editor).toHaveCSS('font-size', '16px');
  const send = await page.locator('.chat-composer-fixed-layer .composer-send').boundingBox();
  expect(send?.width).toBeGreaterThanOrEqual(44);
  expect(send?.height).toBeGreaterThanOrEqual(44);

  await previewButton(page).click();
  for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(viewport);
    await expect
      .poll(async () => {
        const pane = await workspace(page).boundingBox();
        const bar = await nav(page).boundingBox();
        return pane && bar ? pane.y + pane.height <= bar.y : false;
      })
      .toBe(true);
  }
});

test('[P1] rotating across the breakpoint and back keeps the selected pane', async ({ page }) => {
  await previewButton(page).click();

  await page.setViewportSize({ width: 932, height: 430 });
  await expect(nav(page)).toHaveCount(0);
  await expect(page.getByTestId('chat-composer')).toBeVisible();
  await expect(workspace(page)).toBeVisible();

  await page.setViewportSize({ width: 430, height: 932 });
  await expect(previewButton(page)).toHaveAttribute('aria-pressed', 'true');
});

async function openSeededProject(page: Page): Promise<void> {
  const projectId = `compact-panes-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const created = await page.request.post('/api/projects', {
    data: {
      id: projectId,
      name: 'Compact Panes',
      skillId: null,
      designSystemId: null,
      metadata: { kind: 'prototype' },
    },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const { conversationId } = (await created.json()) as { conversationId: string };

  for (const name of ['index.html', 'about.html']) {
    const file = await page.request.post(`/api/projects/${projectId}/files`, {
      data: {
        name,
        content: `<!doctype html><html><body><h1>${name}</h1></body></html>`,
        artifactManifest: {
          version: 1, kind: 'html', title: name, entry: name, renderer: 'html', exports: ['html'],
        },
      },
    });
    expect(file.ok(), await file.text()).toBeTruthy();
  }

  const text = 'Done: [index.html](index.html) and [about.html](about.html)';
  const message = await page.request.put(
    `/api/projects/${projectId}/conversations/${conversationId}/messages/a-${projectId}`,
    {
      data: {
        role: 'assistant',
        content: text,
        runStatus: 'succeeded',
        events: [{ kind: 'text', text }],
        createdAt: Date.now() - 1_000,
      },
    },
  );
  expect(message.ok(), await message.text()).toBeTruthy();

  await page.goto(`/projects/${projectId}/conversations/${conversationId}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('chat-composer')).toBeVisible({ timeout: T.long });
  await expect(page.locator('.msg.assistant a.md-link').first()).toBeVisible({ timeout: T.long });
}
