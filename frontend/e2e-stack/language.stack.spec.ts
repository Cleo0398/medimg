import { expect, test, type Page } from '@playwright/test';
import { en } from '../src/i18n/locales/en';
import { ja } from '../src/i18n/locales/ja';
import { ko } from '../src/i18n/locales/ko';
import { createCase, DEMO_PASSWORD, uniqueCode, watchForErrors } from './support';

/** Every language has the keys of the Vietnamese file, so one type describes them all. */
type Words = typeof en;

/**
 * Signs in with the English page, then leaves the language to the test. The English choice is
 * stored once per tab: a reload must keep whatever language the test has chosen since.
 */
async function signInInEnglish(page: Page) {
  await page.addInitScript(() => {
    if (sessionStorage.getItem('language-seeded')) return;
    sessionStorage.setItem('language-seeded', '1');
    localStorage.setItem('medimg.lang', 'en');
  });
  await page.goto('/login');
  await page.getByLabel('Username', { exact: true }).fill('doctor');
  await page.getByLabel('Password', { exact: true }).fill(DEMO_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: en.dashboard.title, exact: true })).toBeVisible({
    timeout: 30_000,
  });
}

/** Opens the real language list and picks a language by its own name. */
async function chooseLanguage(page: Page, current: Words, name: string) {
  await page.getByRole('combobox', { name: current.header.language }).click();
  await page.getByRole('option', { name, exact: true }).click();
}

/**
 * The page is drawn in `words`: the document language and title, the banner, the menu, the sign-out
 * button and a column title of the cases list. A language that is loaded on demand arrives after
 * the choice, so every check waits for the page instead of reading it once.
 */
async function expectPageIn(page: Page, lang: string, words: Words) {
  await expect(page.locator('html')).toHaveAttribute('lang', lang);
  await expect(page).toHaveTitle(words.common.documentTitle);
  await expect(page.locator('.demo-banner')).toHaveText(words.banner.demo);
  await expect(page.locator('.ant-menu').getByText(words.nav.cases, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: words.header.logout })).toBeVisible();
}

async function expectCasesListIn(page: Page, words: Words) {
  await page.locator('.ant-menu').getByText(words.nav.cases, { exact: true }).click();
  await expect(page).toHaveURL(/\/cases$/);
  await expect(
    page.getByRole('columnheader', { name: words.cases.columns.birthYear }),
  ).toBeVisible();
}

test('the language chosen in the header applies to the pages and is kept after a reload', async ({
  page,
}) => {
  const problems = watchForErrors(page);
  await signInInEnglish(page);
  await expectPageIn(page, 'en', en);
  // The cases list shows its column titles only when it has a row.
  await createCase(page, uniqueCode('LANG'), 'Language check');

  await chooseLanguage(page, en, '日本語');
  await expectPageIn(page, 'ja', ja);
  await expectCasesListIn(page, ja);

  await chooseLanguage(page, ja, '한국어');
  await expectPageIn(page, 'ko', ko);
  await expectCasesListIn(page, ko);

  await page.reload();
  await expectPageIn(page, 'ko', ko);
  await expect(page.getByRole('combobox', { name: ko.header.language })).toBeVisible();

  // The list also leads back to the first language.
  await chooseLanguage(page, ko, 'English');
  await expectPageIn(page, 'en', en);
  expect(problems).toEqual([]);
});

test('a stored language is used on the first page that is drawn', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('medimg.lang', 'ja'));
  await page.goto('/login');

  await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  await expect(page.locator('.demo-banner')).toHaveText(ja.banner.demo);
  await expect(page.getByLabel(ja.auth.username, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: ja.auth.submit })).toBeVisible();
});
