/**
 * Real-browser check of the error texts on the production build, with a mocked API: an error
 * starts with a line in the language of the page, the server's English sentence follows marked as
 * such, and nothing runs off a 320 px window.
 */
import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import { syntheticChestXray } from './fixtures/png';
import { dashboardBody } from './fixtures/dashboard';
import { LANGS, MESSAGES, type Lang } from './fixtures/languages';

const PATIENT_ID = '61616161-6161-4161-8161-616161616161';
const UPLOAD_ID = '62626262-6262-4262-8262-626262626262';
const PROBLEMS = 'https://medimg.dev/problems';

const doctor = { id: 'u1', username: 'doctor', fullName: 'Dr. Demo', roles: ['DOCTOR'] };
const admin = { id: 'u1', username: 'admin', fullName: 'Admin Demo', roles: ['ADMIN'] };
type Who = typeof doctor | typeof admin;

type Answer =
  { status?: number; json: unknown; headers?: Record<string, string> } | { abort: true };
type Handlers = Record<string, Answer | (() => Answer)>;

const patient = {
  id: PATIENT_ID,
  code: 'CASE-000001',
  birthYear: 1970,
  sex: 'M',
  note: null,
  studyCount: 0,
  createdAt: '2026-11-25T08:00:00Z',
  sample: null,
  latestStudy: null,
  lastAiRun: null,
};

const page0 = (content: unknown[]) => ({
  content,
  page: 0,
  size: 20,
  totalElements: content.length,
  totalPages: content.length ? 1 : 0,
});

/** Serves `handlers` for /api/ paths (`METHOD /path`), the sign-in of `who`, and any PUT to /medimg/. */
async function serve(page: Page, lang: Lang, who: Who, handlers: Handlers) {
  const answer = (route: Route, found: Answer) =>
    'abort' in found
      ? route.abort('connectionrefused')
      : route.fulfill({ status: found.status ?? 200, json: found.json, headers: found.headers });
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/')) {
      const key = `${request.method()} ${url.pathname}`;
      if (key === 'POST /api/v1/auth/refresh') {
        return route.fulfill({
          json: { accessToken: 'access', refreshToken: 'refresh', expiresIn: 900, user: who },
        });
      }
      if (key === 'GET /api/v1/me') return route.fulfill({ json: who });
      const found = handlers[key];
      if (found === undefined) return route.fulfill({ status: 404, json: { status: 404 } });
      return answer(route, typeof found === 'function' ? found() : found);
    }
    if (url.pathname.startsWith('/medimg/')) return route.fulfill({ status: 200, body: '' });
    return route.fallback();
  });
  await page.addInitScript(
    ([u, language]) => {
      localStorage.setItem('medimg.lang', String(language));
      localStorage.setItem(
        'medimg.auth',
        JSON.stringify({ state: { refreshToken: 'refresh', user: u }, version: 1 }),
      );
    },
    [who, lang] as const,
  );
}

async function expectNoSidewaysScroll(page: Page, width: number) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), {
      message: `at ${width} px`,
    })
    .toBeLessThanOrEqual(0);
}

const PHONES = [390, 360, 320] as const;

/**
 * At each phone width: Retry stands below the text and in line with it, whole, inside the window
 * and at least 32 px high, and the text keeps most of the alert's inner width instead of a narrow
 * column beside the button. The window is narrowed in the same page, in steps.
 */
async function expectRetryBelowText(page: Page, alert: Locator) {
  for (const width of PHONES) {
    await page.setViewportSize({ width, height: 720 });
    await expect
      .poll(
        () =>
          alert.evaluate((el) => {
            const text = el.querySelector('.ant-alert-section')?.getBoundingClientRect();
            const retry = el.querySelector('.ant-alert-actions')?.getBoundingClientRect();
            const node = el.querySelector<HTMLElement>('.ant-alert-actions .ant-btn');
            const button = node?.getBoundingClientRect();
            const style = getComputedStyle(el);
            const inner =
              el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
            if (!text || !retry || !node || !button) return { missing: true };
            return {
              below: retry.top >= text.bottom - 1,
              readable: text.width / inner >= 0.6,
              aligned: Math.abs(button.left + 8 - text.left) <= 1.5,
              tall: button.height >= 31.5,
              whole: node.scrollWidth <= node.clientWidth + 1,
              inside: button.left >= 0 && button.right <= window.innerWidth,
            };
          }),
        { message: `at ${width} px` },
      )
      .toEqual({
        below: true,
        readable: true,
        aligned: true,
        tall: true,
        whole: true,
        inside: true,
      });
    await expectNoSidewaysScroll(page, width);
  }
}

for (const lang of LANGS) {
  test(`cases list without a connection: the line, a whole Retry that reloads, at 320 px (${lang})`, async ({
    page,
  }) => {
    const m = MESSAGES[lang];
    let online = false;
    await serve(page, lang, doctor, {
      'GET /api/v1/patients': () => (online ? { json: page0([patient]) } : { abort: true }),
    });
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto('/cases');

    const alert = page.locator('.problem-alert');
    await expect(alert).toBeVisible({ timeout: 20_000 });
    await expect(alert).toContainText(m.errors.network);
    await expect(alert).not.toContainText(/Network Error|Request failed/);

    const retry = alert.getByRole('button', { name: m.common.retry });
    await expect(retry).toBeVisible();
    await expectRetryBelowText(page, alert);

    online = true;
    await retry.click();
    await expect(page.getByText(patient.code).first()).toBeVisible();
    await expect(alert).toBeHidden();
  });
}

test('locking the last admin says so in Japanese, with no English in the toast', async ({
  page,
}) => {
  const m = MESSAGES.ja;
  const row = (id: string, username: string) => ({
    id,
    username,
    fullName: username,
    email: null,
    roles: ['ADMIN'],
    status: 'ACTIVE',
    passwordChangeRequired: false,
    lastLoginAt: '2026-12-10T08:00:00Z',
    createdAt: '2026-11-01T08:00:00Z',
    version: 0,
  });
  await serve(page, 'ja', admin, {
    'GET /api/v1/admin/users': { json: page0([row('u1', 'admin'), row('u2', 'second-admin')]) },
    'POST /api/v1/admin/users/u2/lock': {
      status: 409,
      json: {
        type: `${PROBLEMS}/last-admin`,
        title: 'Conflict',
        status: 409,
        detail: 'The last active administrator cannot be locked',
      },
    },
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/admin/users');

  const target = page.locator('tr.ant-table-row').filter({ hasText: 'second-admin' });
  await target.getByRole('button', { name: m.admin.users.actions.lock }).click();
  await page.locator('.ant-modal-footer .ant-btn-primary').click();

  const toast = page.locator('.ant-message-notice').filter({ hasText: m.errors.lastAdmin });
  await expect(toast).toBeVisible();
  await expect(toast).not.toContainText(/Conflict|administrator/);
  await expect(toast.locator('[lang="en"]')).toHaveCount(0);
});

test('a CSV export that is too large names both numbers in Vietnamese', async ({ page }) => {
  const m = MESSAGES.vi;
  await serve(page, 'vi', admin, {
    'GET /api/v1/admin/audit': { json: page0([]) },
    'GET /api/v1/admin/audit/actions': { json: [] },
    'GET /api/v1/admin/audit/export.csv': {
      status: 422,
      json: {
        type: `${PROBLEMS}/export-too-large`,
        title: 'Unprocessable Entity',
        status: 422,
        detail: 'The export would have 250000 rows',
        rowCount: 250000,
        maxRows: 100000,
      },
    },
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/admin/audit');
  await page.getByRole('button', { name: m.admin.audit.export }).click();

  const toast = page.locator('.ant-message-notice').filter({ hasText: m.admin.audit.exportFailed });
  await expect(toast).toBeVisible();
  await expect(toast).toContainText('250.000');
  await expect(toast).toContainText('100.000');
  await expect(toast).not.toContainText(/Unprocessable|rows/);
});

const LONG_FILE_NAME = `chest-radiograph-posteroanterior-view-${'0'.repeat(12)}.png`;
const LONG_SENTENCE = `Image is larger than 50 megapixels and ${'x'.repeat(40)} cannot be read`;

for (const lang of LANGS) {
  test(`a failed upload keeps its English sentence apart and whole on a phone (${lang})`, async ({
    page,
  }) => {
    const m = MESSAGES[lang];
    const failed = {
      uploadId: UPLOAD_ID,
      status: 'FAILED',
      error: LONG_SENTENCE,
      studyId: null,
      progress: 30,
      inputType: 'IMAGE_2D',
    };
    await serve(page, lang, doctor, {
      [`GET /api/v1/patients/${PATIENT_ID}`]: { json: patient },
      'GET /api/v1/patients': { json: page0([patient]) },
      'GET /api/v1/models': { json: [] },
      'POST /api/v1/uploads/init': {
        status: 201,
        json: {
          uploadId: UPLOAD_ID,
          files: [
            {
              fileId: 'f1',
              name: 'scan.png',
              putUrl: `/medimg/uploads/${UPLOAD_ID}/f1/scan.png?X-Amz-Signature=e2e`,
              expiresAt: '2030-01-01T00:00:00Z',
            },
          ],
        },
      },
      [`POST /api/v1/uploads/${UPLOAD_ID}/complete`]: { status: 202, json: failed },
      [`GET /api/v1/uploads/${UPLOAD_ID}`]: { json: failed },
    });
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto(`/upload?caseId=${PATIENT_ID}`);
    await page.getByRole('button', { name: m.common.next }).click();
    await page.locator('input[type=file]').setInputFiles({
      name: LONG_FILE_NAME,
      mimeType: 'image/png',
      buffer: syntheticChestXray(64),
    });
    await page.getByRole('button', { name: m.upload.start }).click();

    const alert = page.locator('.ant-alert-error');
    await expect(alert).toContainText(m.upload.errors.processing);
    await expect(alert.getByText(m.errors.detail)).toBeVisible();
    const sentence = alert.locator('[lang="en"]');
    await expect(sentence).toHaveText(LONG_SENTENCE);
    for (const width of PHONES) {
      await page.setViewportSize({ width, height: 720 });
      await expectNoSidewaysScroll(page, width);
      expect(await sentence.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      const box = await alert.boundingBox();
      expect(box && box.x >= 0 && box.x + box.width <= width).toBe(true);
    }
  });
}

const SERVER_SENTENCE = `Could not read the page: ${'x'.repeat(30)} is not available at this moment`;

for (const lang of LANGS) {
  test(`cases list with a server sentence: Retry below, readable text at 320 px (${lang})`, async ({
    page,
  }) => {
    const m = MESSAGES[lang];
    await serve(page, lang, doctor, {
      'GET /api/v1/patients': {
        status: 500,
        json: { title: 'Internal Server Error', status: 500, detail: SERVER_SENTENCE },
      },
    });
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto('/cases');

    const alert = page.locator('.problem-alert');
    await expect(alert).toContainText(SERVER_SENTENCE, { timeout: 20_000 });
    await expect(alert.locator('[lang="en"]')).toHaveText(SERVER_SENTENCE);
    await expect(alert.getByRole('button', { name: m.common.retry })).toBeVisible();
    await expectRetryBelowText(page, alert);
  });
}

for (const width of [1440, 320]) {
  test(`a toast with a server sentence stays inside its limits at ${width} px`, async ({
    page,
  }) => {
    await serve(page, 'en', admin, {
      'GET /api/v1/admin/audit': { json: page0([]) },
      'GET /api/v1/admin/audit/actions': { json: [] },
      'GET /api/v1/admin/audit/export.csv': {
        status: 422,
        json: { status: 422, detail: `${SERVER_SENTENCE} ${SERVER_SENTENCE} ${SERVER_SENTENCE}` },
      },
    });
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/admin/audit');
    await page.getByRole('button', { name: MESSAGES.en.admin.audit.export }).click();

    const toast = page.locator('.problem-toast');
    await expect(toast).toContainText(MESSAGES.en.errors.detail);
    await expect
      .poll(async () => (await toast.boundingBox())?.width ?? 0)
      .toBeLessThanOrEqual(width === 1440 ? 480.5 : 320);
    const box = await toast.boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= width + 0.5).toBe(true);
    await expectNoSidewaysScroll(page, width);
  });
}

test('the conflict of a user form keeps Reload below its text at 320 px', async ({ page }) => {
  const m = MESSAGES.en;
  const row = (id: string, username: string) => ({
    id,
    username,
    fullName: username,
    email: null,
    roles: ['DOCTOR'],
    status: 'ACTIVE',
    passwordChangeRequired: false,
    lastLoginAt: '2026-12-10T08:00:00Z',
    createdAt: '2026-11-01T08:00:00Z',
    version: 0,
  });
  await serve(page, 'en', admin, {
    'GET /api/v1/admin/users': { json: page0([row('u2', 'reader')]) },
    'PUT /api/v1/admin/users/u2': {
      status: 409,
      json: { status: 409, title: 'Conflict', detail: 'Stale version' },
    },
  });
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/admin/users');
  await page.getByRole('button', { name: m.admin.users.actions.edit }).click();
  await page.locator('.ant-modal-footer .ant-btn-primary').click();

  const alert = page.locator('.ant-modal .problem-alert');
  await expect(alert).toContainText(m.admin.users.form.notSaved);
  await expectRetryBelowText(page, alert);
});

const nurse = { id: 'u3', username: 'nurse', fullName: 'Nurse Demo', roles: ['DOCTOR'] };
const STUDY_ID = '63636363-6363-4363-8363-636363636363';

/**
 * The "new case" form of one user is open and its POST is held back, together with the reload of
 * the list that follows a change of user. `bad` collects anything an error would draw.
 */
async function openFormWithHeldAnswers(page: Page) {
  const m = MESSAGES.en;
  const held = { started: 0, answered: 'none' as 'none' | 'delivered' | 'aborted' };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let signedIn: Who = doctor;

  await serve(page, 'en', doctor, {
    'GET /api/v1/dashboard': {
      json: dashboardBody('62626262-6262-4262-8262-626262626262', STUDY_ID),
    },
  });
  await page.addInitScript(() => {
    const bad: string[] = [];
    Reflect.set(window, '__bad', bad);
    new MutationObserver(() => {
      for (const selector of [
        '.ant-message-notice',
        '.problem-alert',
        '.ant-form-item-explain-error',
      ]) {
        if (document.querySelector(selector)) bad.push(selector);
      }
    }).observe(document, { childList: true, subtree: true });
  });
  await page.route('**/api/v1/auth/refresh', (route) =>
    route.fulfill({
      json: { accessToken: 'access', refreshToken: 'refresh', expiresIn: 900, user: signedIn },
    }),
  );
  await page.route('**/api/v1/me', (route) => route.fulfill({ json: signedIn }));
  await page.route('**/api/v1/auth/login', (route) => {
    signedIn = nurse;
    return route.fulfill({
      json: { accessToken: 'access', refreshToken: 'refresh', expiresIn: 900, user: nurse },
    });
  });
  let lists = 0;
  await page.route(/\/api\/v1\/patients(\?.*)?$/, async (route) => {
    if (route.request().method() === 'POST') {
      held.started += 1;
      await gate;
      try {
        await route.fulfill({
          status: 400,
          json: {
            status: 400,
            title: 'Bad Request',
            detail: 'Validation failed',
            errors: { code: 'must match the pattern' },
          },
        });
        held.answered = 'delivered';
      } catch {
        held.answered = 'aborted';
      }
      return;
    }
    lists += 1;
    // The first list is the page opening; the ones after a change of user wait with the POST.
    if (lists > 1) await gate;
    await route.fulfill({ json: page0([patient]) });
  });

  await page.goto('/cases');
  await expect(page.getByText(patient.code).first()).toBeVisible();
  await page.getByRole('button', { name: m.cases.newCase }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(m.cases.form.code).fill('CASE-X1');
  await dialog.getByRole('button', { name: m.common.create, exact: true }).click();
  await expect.poll(() => held.started).toBe(1);

  const second = await page.context().newPage();
  await second.route('**/blank.html', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>blank</title>' }),
  );
  await second.goto('/blank.html');

  const nothingShown = async () => {
    await expect
      .poll(() => page.evaluate(() => Reflect.get(window, '__bad') as string[]))
      .toEqual([]);
    for (const selector of [
      '.ant-message-notice',
      '.problem-alert',
      '.ant-form-item-explain-error',
    ]) {
      await expect(page.locator(selector)).toHaveCount(0);
    }
  };
  /** The held answers arrive; the test goes on only once they were delivered or cut off. */
  const answerHeld = async () => {
    release();
    await expect.poll(() => held.answered).not.toBe('none');
    await page.waitForTimeout(400);
  };
  /** The server knows the second user from now on, as it would after their sign-in. */
  const serverKnowsNurse = () => {
    signedIn = nurse;
  };
  return { second, held, nothingShown, answerHeld, serverKnowsNurse };
}

test('a sign-out in another tab, then the held 400 with field errors, shows nothing to the next user', async ({
  page,
}) => {
  const m = MESSAGES.en;
  const { second, held, nothingShown, answerHeld } = await openFormWithHeldAnswers(page);

  await second.evaluate(() => localStorage.removeItem('medimg.auth'));
  await expect(page).toHaveURL(/\/login/);
  await answerHeld();
  expect(['delivered', 'aborted']).toContain(held.answered);

  await page.getByLabel(m.auth.username).fill('nurse');
  await page.getByLabel(m.auth.password).fill('secret-123');
  await page.getByRole('button', { name: m.auth.submit }).click();
  // The next user starts on the dashboard, not on the page the last user had open.
  await expect(page).toHaveURL(/\/dashboard/);
  await nothingShown();
  await page.getByRole('menuitem', { name: new RegExp(`${m.nav.cases}$`) }).click();
  await expect(page.getByText(patient.code).first()).toBeVisible();
  await nothingShown();
});

test('another user stored in another tab, then the held 400 with field errors, shows nothing to them', async ({
  page,
}) => {
  const m = MESSAGES.en;
  const { second, held, nothingShown, answerHeld, serverKnowsNurse } =
    await openFormWithHeldAnswers(page);

  serverKnowsNurse();
  await second.evaluate((u) => {
    localStorage.setItem(
      'medimg.auth',
      JSON.stringify({ state: { refreshToken: 'refresh', user: u }, version: 1 }),
    );
  }, nurse);
  await expect(page).toHaveURL(/\/dashboard/);
  await answerHeld();
  expect(['delivered', 'aborted']).toContain(held.answered);

  await page.getByRole('menuitem', { name: new RegExp(`${m.nav.cases}$`) }).click();
  await expect(page.getByText(patient.code).first()).toBeVisible();
  await expect(page.getByText(nurse.fullName).first()).toBeVisible();
  await nothingShown();
});

type RefusedFile = {
  code: string;
  numbers: Record<string, number>;
  error: string;
  /** The text of the page for it, as the message file words it, numbers filled in. */
  text: string;
  sentence: boolean;
};

/** The codes whose English sentence stays below the text, with the message key of each. */
const WITH_SENTENCE = [
  ['UNREADABLE_FILE', 'unreadableFile'],
  ['ZIP_NOT_ACCEPTED', 'zipNotAccepted'],
  ['SLICES_DIFFER', 'slicesDiffer'],
  ['NOT_AN_XRAY', 'notAnXray'],
  ['UNSUPPORTED_SCAN', 'unsupportedScan'],
  ['SCAN_TOO_LARGE', 'scanTooLarge'],
] as const;

/** The refusal with the longest text of the codes that keep the sentence, in `lang`. */
function longestWithSentence(lang: Lang): RefusedFile {
  const failure = MESSAGES[lang].upload.failure;
  const [code, key] = WITH_SENTENCE.reduce((a, b) =>
    failure[b[1]].length > failure[a[1]].length ? b : a,
  );
  return {
    code,
    numbers: {},
    error: `The file could not be used: ${'x'.repeat(40)} is not a supported format`,
    text: failure[key],
    sentence: true,
  };
}

/** The refusal that fills three numbers into its text; its sentence is not shown. */
function withNumbers(lang: Lang): RefusedFile {
  const numbers = { width: 12345, height: 54321, maxMegapixels: 50 };
  const text = MESSAGES[lang].upload.failure.imageTooLarge.replace(
    /\{\{(\w+)\}\}/g,
    (_, name: keyof typeof numbers) => new Intl.NumberFormat(lang).format(numbers[name]),
  );
  return {
    code: 'IMAGE_TOO_LARGE',
    numbers,
    error: 'Image is larger than 50 megapixels',
    text,
    sentence: false,
  };
}

/** The upload runs on a mocked API and ends as FAILED with `refused`; the page is at 320 px. */
async function openRefusedUpload(page: Page, lang: Lang, refused: RefusedFile) {
  const m = MESSAGES[lang];
  const failed = {
    uploadId: UPLOAD_ID,
    status: 'FAILED',
    error: refused.error,
    errorReason: { code: refused.code, numbers: refused.numbers },
    studyId: null,
    progress: 30,
    inputType: 'IMAGE_2D',
  };
  await serve(page, lang, doctor, {
    [`GET /api/v1/patients/${PATIENT_ID}`]: { json: patient },
    'GET /api/v1/patients': { json: page0([patient]) },
    'GET /api/v1/models': { json: [] },
    'POST /api/v1/uploads/init': {
      status: 201,
      json: {
        uploadId: UPLOAD_ID,
        files: [
          {
            fileId: 'f1',
            name: 'scan.png',
            putUrl: `/medimg/uploads/${UPLOAD_ID}/f1/scan.png?X-Amz-Signature=e2e`,
            expiresAt: '2030-01-01T00:00:00Z',
          },
        ],
      },
    },
    [`POST /api/v1/uploads/${UPLOAD_ID}/complete`]: { status: 202, json: failed },
    [`GET /api/v1/uploads/${UPLOAD_ID}`]: { json: failed },
  });
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto(`/upload?caseId=${PATIENT_ID}`);
  await page.getByRole('button', { name: m.common.next }).click();
  await page.locator('input[type=file]').setInputFiles({
    name: LONG_FILE_NAME,
    mimeType: 'image/png',
    buffer: syntheticChestXray(64),
  });
  await page.getByRole('button', { name: m.upload.start }).click();
}

for (const lang of LANGS) {
  for (const [what, refusal] of [
    ['the longest text with the sentence below', longestWithSentence],
    ['a text with numbers', withNumbers],
  ] as const) {
    test(`a refused file shows ${what}, whole, and Choose another file on a phone (${lang})`, async ({
      page,
    }) => {
      const m = MESSAGES[lang];
      const refused = refusal(lang);
      await openRefusedUpload(page, lang, refused);

      const alert = page.locator('.ant-alert-error');
      await expect(alert).toContainText(refused.text);
      if (refused.sentence) {
        await expect(alert.getByText(m.errors.detail)).toBeVisible();
        await expect(alert.locator('[lang="en"]')).toHaveText(refused.error);
      } else {
        await expect(alert.locator('[lang="en"]')).toHaveCount(0);
        await expect(alert).not.toContainText(refused.error);
      }
      await expect(page.getByRole('button', { name: m.upload.tryAgain })).toHaveCount(0);
      const another = page.getByRole('button', { name: m.upload.chooseAnother });
      await expect(another).toBeVisible();

      for (const width of PHONES) {
        await page.setViewportSize({ width, height: 720 });
        await expectNoSidewaysScroll(page, width);
        const box = await alert.boundingBox();
        expect(box && box.x >= 0 && box.x + box.width <= width).toBe(true);
        // Whole: no part of the text or the sentence is cut off inside its own box.
        expect(
          await alert.evaluate((el) =>
            [el, ...el.querySelectorAll<HTMLElement>('*')].every(
              (node) => node.scrollWidth <= node.clientWidth + 1,
            ),
          ),
        ).toBe(true);
        await another.scrollIntoViewIfNeeded();
        const button = await another.boundingBox();
        expect(button && button.x >= 0 && button.x + button.width <= width).toBe(true);
        // Below 576 px the button is full width and 40 px high.
        expect(button && Math.abs(button.height - 40) <= 0.5).toBe(true);
        expect(button && box && Math.abs(button.width - box.width) <= 1).toBe(true);
        expect(await another.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      }

      await page.setViewportSize({ width: 320, height: 720 });
      await another.click();
      await expect(page.locator('.ant-upload-drag :focus')).toHaveCount(1);
      // The file step is open again with nothing picked, and the refusal is gone.
      await expect(page.locator('input[type=file]')).toHaveCount(1);
      await expect(page.getByTestId('picked-file')).toHaveCount(0);
      await expect(alert).toHaveCount(0);
    });
  }
}
