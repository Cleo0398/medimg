import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import {
  freshPassword,
  settled,
  signIn,
  signInToDashboard,
  signOut,
  watchForErrors,
} from './support';

test('an admin creates a user, the user changes the temporary password, the admin locks them', async ({
  page,
}) => {
  const problems = watchForErrors(page);
  const username = `e2e${Date.now().toString(36)}`;
  const chosen = freshPassword();

  await signInToDashboard(page, 'admin');
  await page.goto('/admin/users');
  await page.getByRole('button', { name: 'New user' }).click();
  const form = await settled(page.getByRole('dialog', { name: 'New user' }));
  await form.getByLabel('Username').fill(username);
  await form.getByLabel('Full name').fill('End To End');
  await form.getByRole('checkbox', { name: 'Technician' }).check();
  await form.getByRole('button', { name: 'Create user' }).click();
  const shown = await settled(page.getByRole('dialog', { name: 'Temporary password' }));
  const temporary = await shown.getByLabel('Temporary password').inputValue();
  expect(temporary.length).toBeGreaterThanOrEqual(12);
  await shown.getByRole('button', { name: 'I have noted it' }).click();
  await expect(page.getByText(temporary)).toHaveCount(0);
  await signOut(page);

  // Every route leads to the password page until the temporary password is replaced.
  await signIn(page, username, temporary);
  await expect(page.getByRole('heading', { name: /Choose a new password/ })).toBeVisible();
  await page.goto('/cases');
  await expect(page).toHaveURL(/\/account\/password/);
  await page.getByLabel('Current password').fill(temporary);
  await page.getByLabel('New password', { exact: true }).fill(chosen);
  await page.getByLabel('Repeat the new password').fill(chosen);
  await page.getByRole('button', { name: 'Change password' }).click();
  await expect(page).toHaveURL(/\/cases/);
  await expect(page.getByText('Administration')).toHaveCount(0);
  await signOut(page);

  await signInToDashboard(page, 'admin');
  await page.goto('/admin/users');
  const row = page.getByRole('row', { name: new RegExp(username) });
  await row.getByRole('button', { name: 'Lock' }).click();
  const lock = await settled(page.getByRole('dialog', { name: `Lock ${username}?` }));
  await lock.getByRole('button', { name: 'Lock' }).click();
  await expect(row.getByText('Locked')).toBeVisible();
  await signOut(page);

  await signIn(page, username, chosen);
  await expect(page.getByText('Sign-in failed')).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
  expect(problems).toEqual([]);
});

test('an admin disables and enables a model, and finds both in the exported audit log', async ({
  page,
}) => {
  const problems = watchForErrors(page);
  await signInToDashboard(page, 'admin');

  await page.goto('/admin/models');
  const row = page.getByRole('row', { name: /cxr-multilabel/ });
  await row.getByRole('button', { name: 'Disable' }).click();
  const disable = await settled(page.getByRole('dialog'));
  await disable
    .getByRole('button', { name: /Disable/ })
    .last()
    .click();
  await expect(row.getByRole('button', { name: 'Enable' })).toBeVisible();
  await row.getByRole('button', { name: 'Enable' }).click();
  const enable = await settled(page.getByRole('dialog'));
  await enable
    .getByRole('button', { name: /Enable/ })
    .last()
    .click();
  await expect(row.getByRole('button', { name: 'Disable' })).toBeVisible();

  // The audit log is written asynchronously from domain events: wait until both entries are listed.
  await expect(async () => {
    await page.goto('/admin/audit');
    await expect(page.getByRole('cell', { name: 'MODEL_ENABLED' }).first()).toBeVisible({
      timeout: 2_000,
    });
    await expect(page.getByRole('cell', { name: 'MODEL_DISABLED' }).first()).toBeVisible();
  }).toPass({ timeout: 30_000 });
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: /Export CSV/ }).click(),
  ]);
  const csv = readFileSync(await download.path(), 'utf8');
  expect(csv.charCodeAt(0)).toBe(0xfeff); // BOM, so that Excel reads UTF-8
  expect(csv).toContain('MODEL_DISABLED');
  expect(csv).toContain('MODEL_ENABLED');
  expect(problems).toEqual([]);
});

test('an admin sees each worker with the CPU and memory limits of its container', async ({
  page,
}) => {
  const problems = watchForErrors(page);
  await signInToDashboard(page, 'admin');
  await page.getByRole('menuitem', { name: /Resources/ }).click();
  await expect(page).toHaveURL(/\/admin\/resources$/);

  // The limits of deploy/docker-compose.yml, read by each worker from its own cgroup.
  const ai = page.getByRole('region', { name: /AI worker \(CPU\)/ });
  await expect(ai.getByText(/ of 3 cores$/)).toBeVisible({ timeout: 30_000 });
  await expect(ai.getByText(/ of 6 GB/)).toBeVisible();
  const ingest = page.getByRole('region', { name: /Ingest worker/ });
  await expect(ingest.getByText(/ of 2 cores$/)).toBeVisible();
  await expect(ingest.getByText(/ of 2 GB/)).toBeVisible();
  await expect(page.getByText(/No AI worker is running|No ingest worker is running/)).toHaveCount(
    0,
  );
  expect(problems).toEqual([]);
});
