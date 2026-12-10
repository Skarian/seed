import { expect, type Page } from '@playwright/test';

/** Opens the GPU workers dialog and returns it. */
export async function openWorkers(page: Page, tab?: 'Add workers') {
  await page.getByRole('button', { name: /^GPU workers/ }).click();
  const dialog = page.getByRole('dialog');
  if (tab) await dialog.getByRole('button', { name: tab }).click();
  return dialog;
}

/** Closes the GPU workers dialog and checks the sidebar status line. */
export async function expectWorkerStatus(page: Page, text: string) {
  await expect(async () => {
    const close = page.getByRole('button', { name: 'Close GPU workers' });
    if (await close.isVisible()) await close.click();
    await expect(page.getByRole('button', { name: /^GPU workers/ })).toContainText(text, {
      timeout: 1000,
    });
  }).toPass();
}

/** Opens a Library item's preview. Cards may ignore clicks until their media loads. */
export async function openPreview(page: Page, name: string) {
  const preview = page.getByRole('dialog', { name: /Saved/ });
  await expect(async () => {
    await page.getByRole('button', { name, exact: true }).first().click();
    await expect(preview).toBeVisible({ timeout: 1000 });
  }).toPass();
  return preview;
}

/** The prompt editor: a textbox, or a combobox when it offers @ mentions. */
export const prompt = (page: Page) =>
  page.getByRole('textbox', { name: 'Prompt' }).or(page.getByRole('combobox', { name: 'Prompt' }));
