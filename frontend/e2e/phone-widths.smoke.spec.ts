/**
 * Real-browser layout check at phone widths (390, 360 and 320 px) on the production build, with a
 * mocked API: no sideways scroll, nothing outside the window and no text cut inside its button or
 * label, with a long case code and long values, in all four languages. A test loads a page and
 * narrows the window step by step; a page that has to be opened again for each width says so. The
 * upload steps are also checked from 320 to 1024 px.
 */
import { expect, test, type Page } from '@playwright/test';
import { syntheticChestXray } from './fixtures/png';
import { dashboardBody } from './fixtures/dashboard';
import { LIGHT_RING, expectOnlyRing, note } from './fixtures/focusRing';
import { expectMenuOpen } from './fixtures/phoneMenu';
import {
  LANGS,
  MESSAGES,
  splitMatches,
  splitWords,
  VERSION_PATTERN,
  type Lang,
} from './fixtures/languages';

const WIDTHS = [390, 360, 320] as const;
const HEIGHT = 720;
const SIGNED = 'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=e2e';

/** One word of 40 characters, no space: the layout has to cut it. */
const LONG_WORD = 'Cardiomegaly'.repeat(4).slice(0, 40);
/** A case code of 32 characters, no hyphen. */
const LONG_CODE = `CASE${'X'.repeat(28)}`;

const PATIENT_ID = '61616161-6161-4161-8161-616161616161';
const UPLOAD_ID = '62626262-6262-4262-8262-626262626262';
const STUDY_ID = '63636363-6363-4363-8363-636363636363';

const doctor = {
  id: 'u1',
  username: 'doctor',
  fullName: 'Dr. Demo Nguyen Van An',
  roles: ['DOCTOR'],
};
const admin = { id: 'u2', username: 'admin', fullName: 'Admin Demo', roles: ['ADMIN'] };
type Who = typeof doctor;

type Json = Record<string, unknown>;

/** The 23 characters of the sample cases' codes. */
const SAMPLE_CODE = 'SAMPLE-CXR-00000045_000';

const patient = {
  id: PATIENT_ID,
  code: LONG_CODE,
  birthYear: 1970,
  sex: 'M',
  note: null,
  studyCount: 0,
  createdAt: '2026-11-25T08:00:00Z',
  sample: null,
  latestStudy: null,
  lastAiRun: null,
};

function authApi(who: Who): Json {
  return {
    'POST /api/v1/auth/refresh': {
      accessToken: 'access',
      refreshToken: 'refresh',
      expiresIn: 900,
      user: who,
    },
    'GET /api/v1/me': who,
  };
}

/** Serves `api` for /api/ paths (exact path, `METHOD /path`), and accepts a PUT to /medimg/. */
async function serve(page: Page, lang: Lang, who: Who, api: Json) {
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/')) {
      const body = api[`${request.method()} ${url.pathname}`];
      if (body === undefined) return route.fulfill({ status: 404, json: { status: 404 } });
      return route.fulfill({ status: request.method() === 'POST' ? 201 : 200, json: body });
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

/** What the page shows outside the window, and what is cut inside its own button or label. */
async function offenders(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const found: string[] = [];
    const width = window.innerWidth;
    const scrollsInside = (el: Element) => !!el.closest('.ant-table-content, .ant-table-body');
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const describe = (el: Element) =>
      `${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0] ?? ''} "${(el.textContent ?? '').trim().slice(0, 30)}"`;
    const within =
      'button, a, label, input, textarea, .ant-select, .ant-tag, .ant-alert, h1, h2, h3, .ant-card, .ant-picker';
    for (const el of document.querySelectorAll(within)) {
      if (!visible(el) || scrollsInside(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.right > width + 0.5 || r.left < -0.5) found.push(`outside: ${describe(el)}`);
    }
    for (const el of document.querySelectorAll('.ant-btn, label')) {
      if (!visible(el)) continue;
      if (el.scrollWidth > el.clientWidth + 1) found.push(`cut: ${describe(el)}`);
    }
    if (document.documentElement.scrollWidth > width) {
      found.push(`page scrolls sideways by ${document.documentElement.scrollWidth - width}`);
    }
    return found;
  });
}

/** Narrows the window step by step and checks the page at each width. */
async function expectFitsPhones(page: Page, lang: Lang, scope = '.page') {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: HEIGHT });
    await expect.poll(() => offenders(page), { message: `at ${width} px` }).toEqual([]);
    if (lang === 'ko') {
      await expect
        .poll(() => page.locator(scope).first().evaluate(splitWords), { message: `at ${width} px` })
        .toEqual([]);
    }
  }
}

const model = {
  id: 'm1',
  code: 'cxr',
  version: '1',
  name: 'Chest X-ray classifier, general purpose',
  task: 'CLASSIFICATION_2D',
  labels: ['Cardiomegaly'],
};

function uploadApi(outcome: 'done' | 'failed', code = LONG_CODE): Json {
  const caseOfCode = { ...patient, code };
  const result =
    outcome === 'done'
      ? {
          uploadId: UPLOAD_ID,
          status: 'DONE',
          error: null,
          studyId: STUDY_ID,
          progress: 100,
          inputType: 'IMAGE_2D',
        }
      : {
          uploadId: UPLOAD_ID,
          status: 'FAILED',
          error: `Image is larger than 50 megapixels ${LONG_WORD}`,
          studyId: null,
          progress: 30,
          inputType: 'IMAGE_2D',
        };
  return {
    ...authApi(doctor),
    [`GET /api/v1/patients/${PATIENT_ID}`]: caseOfCode,
    'GET /api/v1/patients': {
      content: [caseOfCode],
      page: 0,
      size: 20,
      totalElements: 1,
      totalPages: 1,
    },
    'GET /api/v1/models': [model],
    'POST /api/v1/uploads/init': {
      uploadId: UPLOAD_ID,
      files: [
        {
          fileId: 'f1',
          name: 'scan.png',
          putUrl: `/medimg/uploads/${UPLOAD_ID}/f1/scan.png?${SIGNED}`,
          expiresAt: '2030-01-01T00:00:00Z',
        },
      ],
    },
    [`POST /api/v1/uploads/${UPLOAD_ID}/complete`]: result,
    [`GET /api/v1/uploads/${UPLOAD_ID}`]: result,
  };
}

const LONG_FILE_NAME = `chest-radiograph-posteroanterior-view-${'0'.repeat(12)}.png`;

/**
 * Opens the upload page on the chosen case (step 1). The function it returns goes on to step 2
 * and picks a file with a long name.
 */
async function pickFile(page: Page, lang: Lang, code = LONG_CODE) {
  await page.goto(`/upload?caseId=${PATIENT_ID}`);
  await expect(page.getByText(code).first()).toBeVisible();
  return async () => {
    await page.getByRole('button', { name: MESSAGES[lang].common.next }).click();
    await page.locator('input[type=file]').setInputFiles({
      name: LONG_FILE_NAME,
      mimeType: 'image/png',
      buffer: syntheticChestXray(64),
    });
    await expect(page.getByTestId('picked-file')).toBeVisible();
  };
}

/** The long file name is shown in full, on as many lines as it needs, and is not cut with dots. */
async function expectFileNameWhole(page: Page, width = 320) {
  await page.setViewportSize({ width, height: HEIGHT });
  const name = page.locator('.picked-file__name');
  await expect(name).toHaveText(LONG_FILE_NAME);
  await expect
    .poll(() =>
      name.evaluate((el) => ({
        wide: el.scrollWidth > el.clientWidth,
        high: el.scrollHeight > el.clientHeight + 1,
        dots: getComputedStyle(el).textOverflow === 'ellipsis',
      })),
    )
    .toEqual({ wide: false, high: false, dots: false });
}

/** The open list shows every option in full: two long names may differ only at the end. */
async function expectOptionsWhole(page: Page, list: string) {
  await page.setViewportSize({ width: 320, height: HEIGHT });
  await page.getByRole('combobox', { name: list }).click();
  const options = page.locator('.ant-select-dropdown .ant-select-item-option-content');
  await expect(options.first()).toBeVisible();
  await expect
    .poll(() =>
      options.evaluateAll((all) =>
        all.filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.textContent),
      ),
    )
    .toEqual([]);
  await page.keyboard.press('Escape');
  await expect(options.first()).toBeHidden();
}

const STEP_WIDTHS = [320, 360, 576, 768, 991, 992, 1024] as const;
/** Headless Chromium has overlay scrollbars; this is the room a classic one takes. */
const SCROLLBAR = 15;

/**
 * What is wrong with the upload steps at the current width, as readable lines. Each title is one
 * line, whole and clear of the other steps; the case code is whole and never broken inside a
 * part between hyphens; the file name is whole with its suffix. When the case code is cut, the
 * file name is cut too.
 */
async function stepProblems(page: Page, titles: string[], code: string, fileName: string) {
  return page.evaluate(
    ({ titles: expected, code: caseCode, fileName: name }) => {
      const problems: string[] = [];
      const steps = document.querySelector('.upload-steps');
      if (!steps) return ['no steps'];
      const width = window.innerWidth;
      const vertical = width < 992;
      const orientation = vertical ? 'ant-steps-vertical' : 'ant-steps-horizontal';
      if (!steps.classList.contains(orientation)) problems.push(`the steps are not ${orientation}`);

      // Below 992 px the navigation is a menu behind a button and there is no side column; from
      // 992 px the column is 208 px, once it has opened over 0.2 s.
      const sider = document.querySelector('.app-sider');
      if (vertical && sider) problems.push('there is a side menu below 992 px');
      if (!vertical && (!sider || Math.abs(sider.getBoundingClientRect().width - 208) > 0.5))
        problems.push(
          `the side menu is ${sider ? sider.getBoundingClientRect().width : 'missing'} px wide, not 208`,
        );

      const box = steps.getBoundingClientRect();
      const pageBox = document.querySelector('.page')?.getBoundingClientRect();
      if (pageBox && box.right > pageBox.right + 0.5)
        problems.push('the steps end outside the page');
      if (document.documentElement.scrollWidth > width) problems.push('the page scrolls sideways');

      const lineHeightOf = (el: Element) => {
        const style = getComputedStyle(el);
        const parsed = parseFloat(style.lineHeight);
        return Number.isNaN(parsed) ? parseFloat(style.fontSize) * 1.4 : parsed;
      };
      const tops = (node: Node, from: number, to: number) => {
        const range = document.createRange();
        range.setStart(node, from);
        range.setEnd(node, to);
        return Array.from(range.getClientRects(), (rect) => rect.top);
      };
      const overlap = (a: DOMRect, b: DOMRect) =>
        a.left < b.right - 0.5 &&
        b.left < a.right - 0.5 &&
        a.top < b.bottom - 0.5 &&
        b.top < a.bottom - 0.5;

      const titleEls = Array.from(steps.querySelectorAll('.ant-steps-item-title'));
      const icons = Array.from(steps.querySelectorAll('.ant-steps-item-icon'));
      if (titleEls.length !== expected.length) problems.push(`${titleEls.length} titles`);
      titleEls.forEach((el, i) => {
        const text = (el.textContent ?? '').trim();
        const r = el.getBoundingClientRect();
        if (text !== expected[i]) problems.push(`title ${i + 1} reads "${text}"`);
        if (r.height >= lineHeightOf(el) * 1.5)
          problems.push(`title "${text}" is ${r.height} px high`);
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const lines = tops(node, 0, (node.textContent ?? '').length);
          if (lines.length > 0 && Math.max(...lines) - Math.min(...lines) > 4)
            problems.push(`title "${text}" breaks inside`);
        }
        if (el.scrollWidth > el.clientWidth + 1) problems.push(`title "${text}" is squeezed`);
        titleEls.forEach((other, j) => {
          if (j !== i && overlap(r, other.getBoundingClientRect()))
            problems.push(`title "${text}" overlaps title ${j + 1}`);
        });
        icons.forEach((icon, j) => {
          if (j !== i && overlap(r, icon.getBoundingClientRect()))
            problems.push(`title "${text}" overlaps icon ${j + 1}`);
        });
        if (r.right > box.right + 0.5 || r.left < box.left - 0.5)
          problems.push(`title "${text}" is outside the steps`);
      });

      const codeEl = steps.querySelector('.upload-steps__code');
      const codeText = steps.querySelector<HTMLElement>('.upload-steps__code-text');
      const stem = steps.querySelector<HTMLElement>('.upload-steps__stem');
      const fileEl = steps.querySelector<HTMLElement>('.upload-steps__file');
      if (!codeEl || !codeText) problems.push('no case code');
      else {
        if (codeEl.getAttribute('title') !== caseCode) problems.push('the case code has no title');
        if ((codeText.textContent ?? '') !== caseCode)
          problems.push(`the case code reads "${codeText.textContent ?? ''}"`);
        const placed: Array<{ part: string; top: number }> = [];
        const walker = document.createTreeWalker(codeText, NodeFilter.SHOW_TEXT);
        const cut = codeText.scrollWidth > codeText.clientWidth + 1;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const text = node.textContent ?? '';
          const lines = tops(node, 0, text.length);
          if (lines.length > 0 && Math.max(...lines) - Math.min(...lines) > 4)
            problems.push(`the case code breaks inside "${text}"`);
          if (lines.length > 0) placed.push({ part: text, top: Math.min(...lines) });
        }
        if (width >= 576) {
          const tops2 = placed.map((p) => p.top);
          if (tops2.length > 0 && Math.max(...tops2) - Math.min(...tops2) > 4)
            problems.push('the case code is on more than one line');
        } else {
          placed.forEach((p, i) => {
            const next = placed[i + 1];
            if (next && Math.abs(next.top - p.top) > 4 && !p.part.endsWith('-'))
              problems.push(`the case code breaks after "${p.part}"`);
          });
        }
        const stepBox = codeEl.closest('.ant-steps-item')?.getBoundingClientRect();
        const textBox = codeText.getBoundingClientRect();
        if (stepBox && (textBox.right > stepBox.right + 0.5 || textBox.left < stepBox.left - 0.5))
          problems.push('the case code is outside its step');
        if (caseCode.length <= 23 && cut) problems.push('the case code is cut');
        if (caseCode.length > 23 && vertical && width >= 576 && cut)
          problems.push('the longest case code is cut in the stacked steps');
        if (cut && stem && stem.scrollWidth <= stem.clientWidth + 1)
          problems.push('the case code is cut while the file name is whole');
      }

      if (!fileEl || !stem) problems.push('no file name');
      else {
        if ((fileEl.textContent ?? '') !== name) problems.push('the file name is not in the step');
        if (fileEl.getAttribute('title') !== name) problems.push('the file name has no title');
        if (fileEl.getBoundingClientRect().height >= lineHeightOf(fileEl) * 1.5)
          problems.push('the file name is on more than one line');
        const suffix = fileEl.querySelector('.upload-steps__suffix')?.getBoundingClientRect();
        const outer = fileEl.getBoundingClientRect();
        const fileStep = fileEl.closest('.ant-steps-item')?.getBoundingClientRect();
        if (fileStep && (outer.right > fileStep.right + 0.5 || outer.left < fileStep.left - 0.5))
          problems.push('the file name is outside its step');
        if (!suffix || suffix.width <= 0) problems.push('the suffix has no width');
        else if (suffix.right > outer.right + 0.5) problems.push('the suffix is outside');
      }
      return problems;
    },
    { titles, code, fileName },
  );
}

for (const lang of LANGS) {
  for (const code of [LONG_CODE, SAMPLE_CODE]) {
    test(`upload: the steps keep their titles and the case code whole from 320 to 1024 px (${lang}, ${code === SAMPLE_CODE ? 'sample code' : 'longest code'})`, async ({
      page,
    }) => {
      const words = MESSAGES[lang].upload.steps;
      const titles = [words.case, words.file, words.process];
      await serve(page, lang, doctor, uploadApi('done', code));
      const toStepTwo = await pickFile(page, lang, code);
      await page.setViewportSize({ width: 576, height: HEIGHT });
      await toStepTwo();
      const check = (width: number, note = '') =>
        expect
          .poll(() => stepProblems(page, titles, code, LONG_FILE_NAME), {
            message: `at ${width} px${note}`,
          })
          .toEqual([]);
      for (const width of STEP_WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHT });
        await check(width);
      }
      await page.addStyleTag({ content: `html { padding-right: ${SCROLLBAR}px; }` });
      for (const width of STEP_WIDTHS.filter((w) => w >= 576)) {
        await page.setViewportSize({ width, height: HEIGHT });
        await check(width, ' with a scrollbar');
      }
      await expectFileNameWhole(page, 768);
      await expectFileNameWhole(page, 1024);
    });
  }
}

for (const lang of LANGS) {
  test(`upload: the case, the file and the finished step fit a phone (${lang})`, async ({
    page,
  }) => {
    await serve(page, lang, doctor, uploadApi('done'));
    const toStepTwo = await pickFile(page, lang);
    await expectFitsPhones(page, lang);
    await expectOptionsWhole(page, MESSAGES[lang].upload.searchCase);

    await page.setViewportSize({ width: WIDTHS[0], height: HEIGHT });
    await toStepTwo();
    await expectFitsPhones(page, lang);
    await expectFileNameWhole(page);

    await page.setViewportSize({ width: WIDTHS[0], height: HEIGHT });
    await page.getByRole('button', { name: MESSAGES[lang].upload.start }).click();
    await expect(
      page.getByRole('button', { name: MESSAGES[lang].upload.openViewer }),
    ).toBeVisible();
    await expect(
      page.getByRole('combobox', { name: MESSAGES[lang].upload.chooseModel }),
    ).toBeVisible();
    await expectFitsPhones(page, lang);
    await expectOptionsWhole(page, MESSAGES[lang].upload.chooseModel);
  });

  test(`upload: a failed upload fits a phone and its error is readable (${lang})`, async ({
    page,
  }) => {
    await serve(page, lang, doctor, uploadApi('failed'));
    const toStepTwo = await pickFile(page, lang);
    await toStepTwo();
    await page.getByRole('button', { name: MESSAGES[lang].upload.start }).click();
    await expect(page.getByRole('button', { name: MESSAGES[lang].upload.tryAgain })).toBeVisible();
    await expect(page.getByText(LONG_WORD, { exact: false })).toBeVisible();
    await expectFitsPhones(page, lang);
    // The error text has room to be read: it is not squeezed into a few characters.
    await page.setViewportSize({ width: 320, height: HEIGHT });
    const widths = () =>
      page.evaluate(() => {
        const width = (q: string) => document.querySelector(q)?.getBoundingClientRect().width ?? 0;
        return {
          alert: Math.round(width('.ant-result .ant-alert')),
          body: Math.round(width('.ant-result-body')),
          text: Math.round(width('.ant-result .ant-alert-section')),
        };
      });
    // The side menu folds with an animation after the resize, so both widths are awaited.
    await expect
      .poll(async () => {
        const { alert, body } = await widths();
        return alert - body;
      })
      .toBe(0);
    await expect.poll(async () => (await widths()).text).toBeGreaterThan(90);
  });
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The box of an element once it has stopped moving and growing (a popup opens with a motion). */
async function settledBox(page: Page, selector: string): Promise<Box> {
  let last = '';
  let same = 0;
  for (let i = 0; i < 50; i += 1) {
    const box = await page.locator(selector).first().boundingBox();
    const now = JSON.stringify(box);
    same = box && now === last ? same + 1 : 0;
    if (same >= 3 && box) return box;
    last = now;
    await page.waitForTimeout(100);
  }
  throw new Error(`${selector} did not settle`);
}

/** The window's own edges and height: what an open calendar has to stay inside. */
function expectBoxInWindow(box: Box, width: number) {
  expect(box.x).toBeGreaterThanOrEqual(-0.5);
  expect(box.y).toBeGreaterThanOrEqual(-0.5);
  expect(box.x + box.width).toBeLessThanOrEqual(width + 0.5);
  expect(box.y + box.height).toBeLessThanOrEqual(HEIGHT + 0.5);
}

const OPEN_CALENDAR = '.ant-picker-dropdown:not(.ant-picker-dropdown-hidden)';
const CONTAINER = `${OPEN_CALENDAR} .ant-picker-panel-container`;
const PANEL_ONE = `${OPEN_CALENDAR} .ant-picker-panel:nth-child(1)`;
const PANEL_TWO = `${OPEN_CALENDAR} .ant-picker-panel:nth-child(2)`;
const ENABLED_DAY = '.ant-picker-cell-in-view:not(.ant-picker-cell-disabled)';

/**
 * The period field opens a calendar that stays inside the window with part of the second month
 * showing; a later month can be reached, a start day is chosen in the upper month and an end day
 * in the lower one, and the field then shows both dates whole. `loaded` starts waiting for the
 * page's data before each reload and is awaited after it, so the calendar is opened only after the
 * page's data has arrived.
 */
async function expectCalendarWorks(
  page: Page,
  open: () => Promise<void>,
  loaded?: () => Promise<unknown>,
) {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: HEIGHT });
    const arrived = loaded?.();
    await page.reload();
    await arrived;
    await open();
    await expect(page.locator(OPEN_CALENDAR)).toBeVisible();
    const container = await settledBox(page, CONTAINER);
    expectBoxInWindow(container, width);
    await expect(page.locator('.ant-picker-range').first()).toBeVisible();

    // The lower month starts inside the scrolled box, so it is clear that there is more below.
    const lower = await settledBox(page, PANEL_TWO);
    expect(lower.y + 20).toBeLessThan(container.y + container.height);

    const heading = page.locator(`${PANEL_TWO} .ant-picker-header-view`);
    const before = (await heading.textContent()) ?? '';
    await page.locator(`${PANEL_TWO} .ant-picker-header-next-btn`).click();
    await expect(heading).not.toHaveText(before);
    await page.locator(`${PANEL_ONE} .ant-picker-header-prev-btn`).click();
    await page.locator(`${PANEL_ONE} .ant-picker-header-prev-btn`).click();

    await page.locator(`${PANEL_ONE} ${ENABLED_DAY}`).first().click();
    await page.locator(`${PANEL_TWO} ${ENABLED_DAY}`).first().click();
    await expect(page.locator(OPEN_CALENDAR)).toBeHidden();
    const inputs = page.locator('.ant-picker-range input');
    await expect(inputs).toHaveCount(2);
    for (const input of await inputs.all()) {
      await expect(input).toHaveValue(/\d{2}\/\d{2}\/\d{4}/);
      expect(await input.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
  }
}

const auditEntry = (id: number, entityId: string) => ({
  id,
  occurredAt: '2026-11-25T08:00:00Z',
  userId: null,
  username: 'someone',
  action: 'LOGIN_FAILED',
  entityType: 'USER',
  entityId,
  outcome: 'FAILURE',
  clientIp: '10.0.0.1',
  userAgent: null,
  detail: null,
});

function auditApi(rows = [auditEntry(1, LONG_CODE), auditEntry(2, 'u-2')]): Json {
  return {
    ...authApi(admin),
    'GET /api/v1/admin/audit': {
      content: rows,
      page: 0,
      size: 20,
      totalElements: rows.length,
      totalPages: rows.length ? 1 : 0,
    },
    'GET /api/v1/admin/audit/actions': ['LOGIN_FAILED'],
  };
}

/** The filter rows, and the two buttons at the end, have room between them (at 320 px). */
async function expectFormSpacing(page: Page) {
  await page.setViewportSize({ width: 320, height: HEIGHT });
  const spacing = await page.getByRole('search').evaluate((form) => {
    const rect = (el: Element) => el.getBoundingClientRect();
    const items = [...form.querySelectorAll(':scope > .ant-form-item')].map(rect);
    const rows = items.slice(1).map((next, i) => next.top - (items[i]?.bottom ?? 0));
    const buttons = [...form.querySelectorAll('button')].slice(-2).map(rect);
    const [first, second] = buttons;
    const between =
      first && second ? Math.max(second.top - first.bottom, second.left - first.right) : 0;
    return { rows: Math.min(...rows), between };
  });
  expect(spacing.rows).toBeGreaterThanOrEqual(8);
  expect(spacing.between).toBeGreaterThanOrEqual(8);
}

for (const lang of LANGS) {
  test(`audit log: the filters fit a phone, and the period calendar can be used (${lang})`, async ({
    page,
  }) => {
    await serve(page, lang, admin, auditApi());
    await page.goto('/admin/audit');
    await expect(page.getByRole('search')).toBeVisible();
    await expect(page.locator('.ant-table-tbody tr.ant-table-row')).toHaveCount(2);
    await expectFitsPhones(page, lang);
    await expectFormSpacing(page);

    await expectCalendarWorks(page, () =>
      page.getByRole('search').locator('.ant-picker-range input').first().click(),
    );

    // With no entries at all the page still fits.
    await serve(page, lang, admin, auditApi([]));
    await page.goto('/admin/audit');
    await expect(page.locator('.ant-table-placeholder')).toBeVisible();
    await expectFitsPhones(page, lang);
  });

  test(`dashboard: the custom period and its calendar fit a phone (${lang})`, async ({ page }) => {
    const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
    await serve(page, lang, admin, {
      ...authApi(admin),
      'GET /api/v1/dashboard': dashboardBody(UPLOAD_ID, STUDY_ID),
      // The zone the server counts days in: the browser's own, so the allowed days match.
      'GET /api/v1/settings': { zone: Intl.DateTimeFormat().resolvedOptions().timeZone },
    });
    await page.goto(`/dashboard?from=${day(9)}&to=${day(3)}`);
    await expect(page.locator('.stat-card')).toHaveCount(5);
    await expectFitsPhones(page, lang, '.dashboard__range');

    await expectCalendarWorks(
      page,
      () => page.locator('.dashboard__range .ant-picker-range input').first().click(),
      () => page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/dashboard'),
    );
  });
}

const sampleStudy = {
  studyId: STUDY_ID,
  inputType: 'IMAGE_2D',
  modality: 'DX',
  thumbnailUrl: `/medimg/thumb.png?${SIGNED}`,
  latestPrediction: { jobId: UPLOAD_ID, modelCode: 'cxr', status: 'DONE' },
};

const LONG_TITLE = `Chestradiographpostero${'a'.repeat(22)}`;

for (const lang of LANGS) {
  test(`not found, no access and the samples fit a phone (${lang})`, async ({ page }) => {
    await serve(page, lang, doctor, {
      ...authApi(doctor),
      'GET /api/v1/samples': [
        {
          patientId: PATIENT_ID,
          code: LONG_CODE,
          title: LONG_TITLE,
          description: `A sample with a long description ${LONG_WORD}`,
          source: LONG_WORD,
          studies: [sampleStudy, { ...sampleStudy, studyId: PATIENT_ID, modality: 'CT' }],
        },
      ],
    });
    await page.route('**/medimg/thumb.png*', (route) =>
      route.fulfill({ body: syntheticChestXray(64), contentType: 'image/png' }),
    );

    await page.goto('/no-such-page');
    await expect(page.locator('.ant-result')).toBeVisible();
    await expectFitsPhones(page, lang, '.ant-result');

    await page.setViewportSize({ width: WIDTHS[0], height: HEIGHT });
    await page.goto('/admin/users');
    await expect(page.locator('.ant-result-403')).toBeVisible();
    await expectFitsPhones(page, lang, '.ant-result');

    await page.setViewportSize({ width: WIDTHS[0], height: HEIGHT });
    await page.goto('/samples');
    await expect(page.locator('.sample-card')).toBeVisible();
    await expectFitsPhones(page, lang);
  });
}

const patientWithCode = (code: string) => ({ ...patient, code });

function reportApi(who: Who, status: 'DRAFT' | 'FINAL', code: string): Json {
  const report = {
    id: 'rep-1',
    studyId: STUDY_ID,
    version: 1,
    status,
    template: 'CXR',
    language: 'en',
    clinicalInfo: '',
    technique: `DX chest, 512 x 512 ${LONG_WORD}`,
    findingsText: '- Cardiomegaly (AI, score 0.87), accepted.',
    impression: `Cardiomegaly ${LONG_WORD}`,
    author: { id: doctor.id, fullName: doctor.fullName },
    signedBy: status === 'FINAL' ? { id: doctor.id, fullName: doctor.fullName } : null,
    signedAt: status === 'FINAL' ? '2026-11-25T09:00:00Z' : null,
    amendsReportId: null,
    keyImages: [],
    createdAt: '2026-11-25T08:00:00Z',
    updatedAt: '2026-11-25T08:30:00Z',
    rowVersion: 1,
  };
  return {
    ...authApi(who),
    [`GET /api/v1/studies/${STUDY_ID}`]: {
      id: STUDY_ID,
      patientId: PATIENT_ID,
      inputType: 'DICOM_2D',
      modality: 'DX',
      bodyPart: 'CHEST',
      createdAt: '2026-11-25T08:00:00Z',
      series: [],
    },
    [`GET /api/v1/patients/${PATIENT_ID}`]: patientWithCode(code),
    [`GET /api/v1/studies/${STUDY_ID}/reports`]: [report],
    [`GET /api/v1/studies/${STUDY_ID}/findings`]: [],
    'GET /api/v1/reports/rep-1': report,
  };
}

/** The word "version" and its number stand on one line at each phone width. */
async function expectVersionWhole(page: Page) {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: HEIGHT });
    await expect
      .poll(() => page.locator('.report-page').first().evaluate(splitMatches, VERSION_PATTERN), {
        message: `at ${width} px`,
      })
      .toEqual([]);
  }
}

/** A short code and a long one: the long one has to wrap. */
const CODES = ['CASE-1', LONG_CODE] as const;

const REPORT_VARIANTS = [
  { name: 'signed', who: doctor, status: 'FINAL' },
  { name: "a doctor's draft", who: doctor, status: 'DRAFT' },
  { name: 'a read-only draft', who: admin, status: 'DRAFT' },
] as const;

for (const lang of LANGS) {
  for (const variant of REPORT_VARIANTS) {
    test(`report: ${variant.name} fits a phone (${lang})`, async ({ page }) => {
      for (const code of CODES) {
        await serve(page, lang, variant.who, reportApi(variant.who, variant.status, code));
        await page.goto(`/studies/${STUDY_ID}/report`);
        await expect(page.locator('.report-page .ant-card').first()).toBeVisible();
        await expect(page.getByText(code).first()).toBeVisible();
        await expectFitsPhones(page, lang);
        await expectVersionWhole(page);
      }
    });
  }
}

/** The draft's own save is refused: the sign-out cannot save it. */
async function refuseDraftSave(page: Page) {
  await page.route('**/api/v1/reports/rep-1', (route) =>
    route.request().method() === 'PUT'
      ? route.fulfill({ status: 500, json: { status: 500 } })
      : route.fallback(),
  );
}

for (const lang of LANGS) {
  test(`log out: the question about an unsaved draft fits a phone (${lang})`, async ({ page }) => {
    const words = MESSAGES[lang];
    await serve(page, lang, doctor, reportApi(doctor, 'DRAFT', 'CASE-1'));
    await refuseDraftSave(page);
    await page.goto(`/studies/${STUDY_ID}/report`);
    await page.getByLabel(words.reports.sections.impression).fill(`${LONG_WORD} and more`);
    await page.getByRole('button', { name: words.header.logout, exact: true }).click();

    const dialog = page.locator('.unsaved-dialog');
    await expect(dialog.getByText(words.header.logoutUnsaved.title)).toBeVisible();
    await expect(
      dialog.getByRole('button', { name: words.header.logoutUnsaved.stay }),
    ).toBeFocused();
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: HEIGHT });
      await expect
        .poll(
          () =>
            dialog.locator('.ant-modal-container').evaluate((el) => {
              const r = el.getBoundingClientRect();
              return r.left >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight;
            }),
          { message: `at ${width} px` },
        )
        .toBe(true);
    }
    await expectFitsPhones(page, lang, '.unsaved-dialog');

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(page.getByLabel(words.reports.sections.impression)).toHaveValue(
      `${LONG_WORD} and more`,
    );
  });
}

const LONG_NAME = 'Dr. Demo Nguyen Van An Long Family Name';
const SHORT_NAME = 'Demo Doctor';
const HEADER_WIDTHS = [576, 768, 991, 992, 1024, 1099, 1100, 1280] as const;
type TaglineState = 'hidden' | 'whole' | 'whole or hidden';
/** The tagline is hidden below 1100 px; from there it is shown whole when it fits. */
function taglineAt(width: number, shortName: boolean): TaglineState {
  if (width < 1100) return 'hidden';
  return shortName ? 'whole' : 'whole or hidden';
}
/** The side column's width at a window width: none below 992 px, 208 px from there on a page that
 * keeps it open, 64 px on the viewer, which folds it. */
function menuWidth(width: number, opens: boolean): number | null {
  if (width < 992) return null;
  return opens ? 208 : 64;
}
/**
 * The boxes of the header's controls: inside the header, below the banner, none over another,
 * and a tagline that is shown whole or not at all. `menu` is the width of the side column
 * when it is shown (from 992 px), or null below 992 px, where there is no column and one menu
 * button comes first in the header.
 */
async function headerProblems(
  page: Page,
  menu: number | null,
  tagline: TaglineState,
): Promise<string[]> {
  return page.evaluate(
    ([menu, tagline]) => {
      const header = document.querySelector('.app-header');
      if (!header) return ['no header'];
      const problems: string[] = [];
      // The side column opens over 0.2 s: until it has its final width the header is not the one
      // this width gives.
      const sider = document.querySelector('.app-sider');
      const buttons = header.querySelectorAll('.app-header__menu');
      if (menu === null) {
        if (sider) problems.push('there is a side menu');
        if (buttons.length !== 1) problems.push(`${buttons.length} menu buttons, not one`);
        else if (header.firstElementChild !== buttons[0])
          problems.push('the menu button is not first');
      } else {
        if (!sider || Math.abs(sider.getBoundingClientRect().width - menu) > 0.5)
          problems.push(
            `the side menu is ${sider ? sider.getBoundingClientRect().width : 'missing'}, not ${menu} px wide`,
          );
        if (buttons.length > 0) problems.push('there is a menu button next to the side menu');
      }
      const box = header.getBoundingClientRect();
      const banner = document.querySelector('.demo-banner')?.getBoundingClientRect();
      const parts = [
        ['language', '.lang-select'],
        ['account', '.app-header__account'],
        ['log out', '.app-header__actions > .ant-space-item:last-child button'],
      ] as const;
      const menuButton = menu === null && buttons.length === 1 ? buttons[0] : undefined;
      const menuBox = menuButton?.getBoundingClientRect();
      if (menuBox) {
        if (menuBox.left < box.left - 0.5 || menuBox.right > box.right + 0.5)
          problems.push('the menu button is outside sideways');
        if (menuBox.top < box.top - 0.5 || menuBox.bottom > box.bottom + 0.5)
          problems.push('the menu button is outside vertically');
        if (banner && menuBox.top < banner.bottom - 0.5)
          problems.push('the menu button is under the banner');
      }
      if (Math.round(box.height) !== 64) problems.push(`header is ${box.height} px high`);
      if (document.documentElement.scrollWidth > window.innerWidth)
        problems.push('the page scrolls sideways');
      const rects: Array<[string, DOMRect]> = [];
      if (menuBox) rects.push(['menu button', menuBox]);
      for (const [name, selector] of parts) {
        const el = header.querySelector(selector);
        if (!el) {
          problems.push(`no ${name}`);
          continue;
        }
        const r = el.getBoundingClientRect();
        rects.push([name, r]);
        if (r.left < box.left - 0.5 || r.right > box.right + 0.5)
          problems.push(`${name} is outside sideways`);
        if (r.top < box.top - 0.5 || r.bottom > box.bottom + 0.5)
          problems.push(`${name} is outside vertically`);
        if (banner && r.top < banner.bottom - 0.5) problems.push(`${name} is under the banner`);
      }
      const account = header.querySelector('.app-header__account')?.getBoundingClientRect();
      for (const selector of ['.ant-avatar', '.ant-tag', '.anticon-down']) {
        const r = header.querySelector(`.app-header__account ${selector}`)?.getBoundingClientRect();
        if (!r || !account) problems.push(`no ${selector} in the account button`);
        else if (r.left < account.left - 0.5 || r.right > account.right + 0.5)
          problems.push(`${selector} is outside the account button`);
      }
      for (let i = 0; i < rects.length; i += 1) {
        for (let j = i + 1; j < rects.length; j += 1) {
          const [a, ra] = rects[i] as [string, DOMRect];
          const [b, rb] = rects[j] as [string, DOMRect];
          if (ra.left < rb.right - 0.5 && rb.left < ra.right - 0.5)
            problems.push(`${a} overlaps ${b}`);
        }
      }

      const taglineEl = header.querySelector('.app-header__tagline');
      if (taglineEl) {
        const taglineBox = taglineEl.getBoundingClientRect();
        let state = 'cut';
        if (getComputedStyle(taglineEl).display === 'none') state = 'hidden';
        else {
          const range = document.createRange();
          range.selectNodeContents(taglineEl);
          const lines = Array.from(range.getClientRects());
          if (lines.length > 0 && lines.every((r) => r.top >= taglineBox.bottom - 0.5))
            state = 'hidden';
          else if (
            lines.length > 0 &&
            lines.every(
              (r) =>
                Math.abs(r.top - (lines[0] as DOMRect).top) <= 1 &&
                r.left >= taglineBox.left - 0.5 &&
                r.right <= taglineBox.right + 0.5 &&
                r.top >= taglineBox.top - 0.5 &&
                r.bottom <= taglineBox.bottom + 0.5,
            )
          )
            state = 'whole';
        }
        if (
          menuBox &&
          state === 'whole' &&
          menuBox.left < taglineBox.right - 0.5 &&
          taglineBox.left < menuBox.right - 0.5
        )
          problems.push('the menu button overlaps the tagline');
        if (state === 'cut') problems.push('the tagline is cut');
        else if (state !== tagline && tagline !== 'whole or hidden')
          problems.push(`the tagline is ${state}, not ${tagline}`);
        const user = header.querySelector('.app-header__user');
        if (state === 'whole' && user && user.scrollWidth > user.clientWidth + 1)
          problems.push('the tagline is shown but the name is cut');
      }
      // The controls keep their place: the actions end at the header's right padding and the
      // language control has its own width.
      const padding = parseFloat(getComputedStyle(header).paddingRight);
      const actions = header.querySelector('.app-header__actions')?.getBoundingClientRect();
      if (actions && Math.abs(actions.right - (box.right - padding)) > 0.5)
        problems.push(`the actions end ${box.right - padding - actions.right} px from their place`);
      const control = header.querySelector('.lang-select__control')?.getBoundingClientRect();
      const controlWidth = window.innerWidth >= 768 ? 140 : 68;
      if (control && Math.abs(control.width - controlWidth) > 0.5)
        problems.push(`the language control is ${control.width} px wide, not ${controlWidth}`);
      return problems;
    },
    [menu, tagline] as const,
  );
}

for (const lang of LANGS) {
  for (const [name, path, menuOpens] of [
    ['a light page', `/studies/${STUDY_ID}/report`, true],
    ['the viewer', `/studies/${STUDY_ID}`, false],
  ] as const) {
    test(`header: a long name keeps the controls inside on ${name} (${lang})`, async ({ page }) => {
      // The longest role name, so the role is the widest thing next to the name.
      const who = { ...doctor, fullName: LONG_NAME, roles: ['RESEARCHER'] };
      await serve(page, lang, who, reportApi(who, 'DRAFT', 'CASE-1'));
      await page.goto(path);
      await expect(page.locator('.app-header__account')).toBeVisible();
      for (const width of HEADER_WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHT });
        await expect
          .poll(() => headerProblems(page, menuWidth(width, menuOpens), taglineAt(width, false)), {
            message: `at ${width} px`,
          })
          .toEqual([]);
      }
      await page.addStyleTag({ content: `html { padding-right: ${SCROLLBAR}px; }` });
      for (const width of HEADER_WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHT });
        await expect
          .poll(() => headerProblems(page, menuWidth(width, menuOpens), taglineAt(width, false)), {
            message: `at ${width} px with a scrollbar`,
          })
          .toEqual([]);
      }
      await page.setViewportSize({ width: 576, height: HEIGHT });
      await page.locator('.app-header .lang-select').click();
      await expect(page.getByRole('listbox').first()).toBeVisible();
    });
  }
}

for (const lang of LANGS) {
  test(`header: a short name leaves room for the whole tagline from 1100 px (${lang})`, async ({
    page,
  }) => {
    const who = { ...doctor, fullName: SHORT_NAME };
    await serve(page, lang, who, reportApi(who, 'DRAFT', 'CASE-1'));
    await page.goto(`/studies/${STUDY_ID}/report`);
    await expect(page.locator('.app-header__account')).toBeVisible();
    for (const scrollbar of [false, true]) {
      if (scrollbar) await page.addStyleTag({ content: `html { padding-right: ${SCROLLBAR}px; }` });
      for (const width of HEADER_WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHT });
        await expect
          .poll(() => headerProblems(page, width < 992 ? null : 208, taglineAt(width, true)), {
            message: `at ${width} px${scrollbar ? ' with a scrollbar' : ''}`,
          })
          .toEqual([]);
      }
    }
  });
}

const HUNDRED_NAME = `Dr. ${'Nguyen '.repeat(14)}Van`.slice(0, 100);

for (const lang of LANGS) {
  for (const [name, path] of [
    ['a light page', `/studies/${STUDY_ID}/report`],
    ['the viewer', `/studies/${STUDY_ID}`],
  ] as const) {
    test(`header: the account menu stays inside the window and under 320 px (${lang}, ${name})`, async ({
      page,
    }) => {
      for (const [fullName, width, limit] of [
        [LONG_NAME, 320, 320],
        [HUNDRED_NAME, 768, 320],
        [HUNDRED_NAME, 1280, 320],
      ] as const) {
        const who = { ...doctor, fullName };
        await serve(page, lang, who, reportApi(who, 'DRAFT', 'CASE-1'));
        await page.setViewportSize({ width, height: HEIGHT });
        await page.goto(path);
        await page.locator('.app-header__account').click();
        const menu = page.locator('.ant-dropdown:not(.ant-dropdown-hidden) .ant-dropdown-menu');
        await expect(menu).toBeVisible();
        // The menu scales in; its box is only final once that has ended.
        await page.waitForTimeout(500);
        await expect
          .poll(
            () =>
              menu.evaluate((el, max) => {
                const r = el.getBoundingClientRect();
                return (
                  r.left >= 0 &&
                  r.right <= window.innerWidth &&
                  (el.querySelector('.app-header__who') as HTMLElement).offsetWidth <= max
                );
              }, limit),
            { message: `${fullName.length} characters at ${width} px` },
          )
          .toBe(true);
        const colour = () =>
          menu.locator('.app-header__who').evaluate((el) => getComputedStyle(el).color);
        const before = await colour();
        await menu.locator('.app-header__who').hover();
        expect(await colour()).toBe(before);
        await page.keyboard.press('Escape');
      }
    });
  }
}
for (const lang of LANGS) {
  test(`opening another page: the question about an unsaved draft fits a phone (${lang})`, async ({
    page,
  }) => {
    const words = MESSAGES[lang];
    await serve(page, lang, doctor, reportApi(doctor, 'DRAFT', 'CASE-1'));
    await refuseDraftSave(page);
    await page.goto(`/studies/${STUDY_ID}/report`);
    await page.getByLabel(words.reports.sections.impression).fill(`${LONG_WORD} and more`);
    await page.locator('.app-sider__brand').dispatchEvent('click');

    const dialog = page.locator('.unsaved-dialog');
    await expect(dialog.getByText(words.header.logoutUnsaved.title)).toBeVisible();
    await expect(dialog.getByText(words.header.leaveUnsaved.body)).toBeVisible();
    await expect(
      dialog.getByRole('button', { name: words.header.leaveUnsaved.leave }),
    ).toBeVisible();
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: HEIGHT });
      await expect
        .poll(
          () =>
            dialog.locator('.ant-modal-container').evaluate((el) => {
              const r = el.getBoundingClientRect();
              return r.left >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight;
            }),
          { message: `at ${width} px` },
        )
        .toBe(true);
    }
    await expectFitsPhones(page, lang, '.unsaved-dialog');
  });
}

test('the buttons of the leave question have the teal ring by Tab, whole inside the question (en)', async ({
  page,
}) => {
  await serve(page, 'en', doctor, reportApi(doctor, 'DRAFT', 'CASE-1'));
  await refuseDraftSave(page);
  await page.goto(`/studies/${STUDY_ID}/report`);
  await page.getByLabel('Impression').fill(`${LONG_WORD} and more`);
  await page.locator('.app-sider__brand').dispatchEvent('click');

  const dialog = page.locator('.unsaved-dialog');
  await expect(dialog).toBeVisible();
  const stay = dialog.getByRole('button', { name: 'Back to the draft' });
  const leave = dialog.getByRole('button', { name: 'Leave anyway' });
  // The question holds the focus, so Tab moves between its two buttons without leaving it.
  await expect(stay).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(leave).toBeFocused();
  const danger = await expectOnlyRing(page, { colour: LIGHT_RING, offset: '1px' });
  expect(danger.contrast, 'the leave button').toBeGreaterThanOrEqual(3);
  expect(danger.clippedBy, 'the ring of the leave button is not cut off').toBeNull();

  await page.keyboard.press('Shift+Tab');
  await expect(stay).toBeFocused();
  // The filled button keeps a 2 px gap, so its ring is a line of its own.
  const filled = await expectOnlyRing(page, { colour: LIGHT_RING, offset: '2px' });
  expect(filled.contrast, 'the stay button').toBeGreaterThanOrEqual(3);
  expect(filled.clippedBy, 'the ring of the stay button is not cut off').toBeNull();
  const inside = await stay.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const container = el.closest('.ant-modal-container')?.getBoundingClientRect();
    const reach = 4;
    return (
      !!container &&
      box.left - reach >= container.left &&
      box.right + reach <= container.right &&
      box.bottom + reach <= container.bottom
    );
  });
  expect(inside, 'the ring of the filled button is inside the question').toBe(true);
  test
    .info()
    .annotations.push(
      { type: 'ring', description: note('leave button', danger) },
      { type: 'ring', description: note('stay button', filled) },
    );
});

test('opening another page from the phone menu at 320 px asks, and Stay leaves the menu closed (en)', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: HEIGHT });
  await serve(page, 'en', doctor, reportApi(doctor, 'DRAFT', 'CASE-1'));
  await refuseDraftSave(page);
  await page.goto(`/studies/${STUDY_ID}/report`);
  await page.getByLabel('Impression').fill(`${LONG_WORD} and more`);

  const menuButton = page.getByRole('button', { name: 'Open menu' });
  const drawer = page.locator('.app-nav-drawer');
  await menuButton.click();
  await expectMenuOpen(page);
  await drawer.locator('.ant-menu-item', { hasText: /^Cases$/ }).click();

  // The menu is closed by the choice, so nothing sits between the question and the page.
  const dialog = page.locator('.unsaved-dialog');
  await expect(dialog).toBeVisible();
  await expect(drawer).toHaveCount(0);
  const stay = dialog.getByRole('button', { name: 'Back to the draft' });
  const onTop = await stay.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return (
      document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el ||
      el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
    );
  });
  expect(onTop).toBe(true);

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/studies/${STUDY_ID}/report`));
  await expect(page.getByLabel('Impression')).toHaveValue(`${LONG_WORD} and more`);
  await expect(drawer).toHaveCount(0);
  await expect(menuButton).toBeFocused();
  await expect(menuButton).toHaveAttribute('aria-expanded', 'false');
});

test('browser Back from an unsaved draft asks, and going back to the draft keeps the text', async ({
  page,
}) => {
  await serve(page, 'en', doctor, reportApi(doctor, 'DRAFT', 'CASE-1'));
  await refuseDraftSave(page);
  await page.goto('/account/password');
  await page.evaluate((path) => {
    history.pushState({ usr: null, key: 'report', idx: 1 }, '', path);
    dispatchEvent(new PopStateEvent('popstate'));
  }, `/studies/${STUDY_ID}/report`);
  await expect(page.getByLabel('Impression')).toBeVisible();
  await page.getByLabel('Impression').fill('Typed before Back.');
  await page.goBack();

  const dialog = page.locator('.unsaved-dialog');
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/studies/${STUDY_ID}/report`));
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/studies/${STUDY_ID}/report`));
  await expect(page.getByLabel('Impression')).toHaveValue('Typed before Back.');
});

test('browser Back from an unsaved draft goes on to the earlier page after "Leave anyway"', async ({
  page,
}) => {
  await serve(page, 'en', doctor, reportApi(doctor, 'DRAFT', 'CASE-1'));
  await refuseDraftSave(page);
  await page.goto('/account/password');
  await page.evaluate((path) => {
    history.pushState({ usr: null, key: 'report', idx: 1 }, '', path);
    dispatchEvent(new PopStateEvent('popstate'));
  }, `/studies/${STUDY_ID}/report`);
  await page.getByLabel('Impression').fill('Typed before Back.');
  await page.goBack();

  const dialog = page.locator('.unsaved-dialog');
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/studies/${STUDY_ID}/report`));
  await dialog.getByRole('button', { name: 'Leave anyway' }).click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/\/account\/password/);
});

test('log out saves the text typed a moment ago before it signs out', async ({ page }) => {
  const seen: string[] = [];
  await serve(page, 'en', doctor, reportApi(doctor, 'DRAFT', 'CASE-1'));
  await page.route('**/api/v1/reports/rep-1', (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    const body = route.request().postDataJSON() as { impression: string };
    seen.push(`save: ${body.impression}`);
    return route.fulfill({
      status: 200,
      json: {
        ...(reportApi(doctor, 'DRAFT', 'CASE-1')['GET /api/v1/reports/rep-1'] as Json),
        impression: body.impression,
        rowVersion: 2,
      },
    });
  });
  await page.route('**/api/v1/auth/logout', (route) => {
    seen.push('logout');
    return route.fulfill({ status: 204 });
  });
  await page.goto(`/studies/${STUDY_ID}/report`);
  await page.getByLabel('Impression').fill('Typed just now.');
  await page.getByRole('button', { name: 'Log out', exact: true }).click();

  await expect(page).toHaveURL(/\/login/);
  // The page changes at once; the log-out request may be seen a moment later.
  await expect.poll(() => seen).toEqual(['save: Typed just now.', 'logout']);
});

const GB = 1024 ** 3;

function resourcesWorker(overrides: Json): Json {
  return {
    workerId: 'a1b2c3d4e5f6a7b8',
    role: 'ai',
    kind: 'cpu',
    stream: 'ai.jobs.cpu',
    state: 'idle',
    job: null,
    cpu: { usedCores: 1.2, limitCores: 3 },
    memory: { usedBytes: 2 * GB, limitBytes: 6 * GB, peakBytes: 3 * GB },
    threads: 3,
    startedAt: '2026-12-01T09:00:00Z',
    reportedAt: '2026-12-01T10:04:58Z',
    heldJobs: [],
    minFreeMemoryBytes: null,
    machineMemory: { availableBytes: 8 * GB, totalBytes: 16 * GB },
    ...overrides,
  };
}

const PAUSER = 'Dr. Demo Nguyen Van An Long Family Name';

/** The longest contents: a worker waiting for memory, one gone silent, a paused queue, a long name. */
function resourcesApi(withSettings: boolean): Json {
  const queue = (waiting: number) => ({
    waiting,
    running: 3,
    oldestWaitingSince: '2026-12-01T09:00:00Z',
  });
  const settings = (name: 'AI' | 'INGEST', paused: boolean) => ({
    queue: name,
    paused,
    pausedAt: paused ? '2026-12-01T09:30:00Z' : null,
    pausedBy: paused ? { id: 'u9', fullName: PAUSER } : null,
    resumedAt: null,
    threads: null,
    minFreeMemoryBytes: 6 * GB,
    version: 1,
    updatedAt: '2026-12-01T09:30:00Z',
  });
  return {
    ...authApi(admin),
    'GET /api/v1/admin/resources': {
      generatedAt: '2026-12-01T10:05:00Z',
      workers: [
        resourcesWorker({
          state: 'waitingForMemory',
          heldJobs: [{ id: 'j1', modelCode: 'ct-totalseg', heldSince: '2026-12-01T10:00:00Z' }],
          minFreeMemoryBytes: 6 * GB,
          machineMemory: { availableBytes: 2 * GB, totalBytes: 16 * GB },
        }),
        resourcesWorker({
          workerId: 'ffeeddccbbaa9988',
          kind: 'gpu',
          state: 'busy',
          reportedAt: '2026-12-01T10:03:00Z',
        }),
        resourcesWorker({ workerId: 'ingest01', role: 'ingest', kind: null, state: 'paused' }),
      ],
      aiJobs: queue(12345),
      ingestJobs: queue(678),
    },
    ...(withSettings
      ? {
          'GET /api/v1/admin/workers/settings': {
            ai: settings('AI', true),
            ingest: settings('INGEST', false),
          },
        }
      : {}),
  };
}

/** Titles of the cards on the page that the layout cut with an ellipsis. */
async function cutCardTitles(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll('.ant-card-head-title')]
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => (el.textContent ?? '').trim().slice(0, 30)),
  );
}

/** Titles, with the state beside them, that touch the top or bottom edge of their card head. */
async function crampedCardTitles(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll('.resources__grid .ant-card-head')].flatMap((head) => {
      const title = head.querySelector('.ant-card-head-title');
      if (!title) return [];
      const edge = head.getBoundingClientRect();
      const box = title.getBoundingClientRect();
      const free = Math.min(box.top - edge.top, edge.bottom - box.bottom);
      return free < 4 ? [(title.textContent ?? '').trim()] : [];
    }),
  );
}

for (const lang of LANGS) {
  for (const withSettings of [true, false]) {
    test(`resources: the page fits a phone ${withSettings ? '' : 'with a settings error '}(${lang})`, async ({
      page,
    }) => {
      await serve(page, lang, admin, resourcesApi(withSettings));
      await page.goto('/admin/resources');
      await expect(page.locator('.resources__grid .ant-card').first()).toBeVisible();
      // The settings come with a request of their own: measure once they, or their error, are there.
      const loaded = withSettings ? PAUSER : MESSAGES[lang].admin.resources.pause.loadError;
      await expect(page.getByText(loaded).first()).toBeVisible();
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHT });
        await expect.poll(() => offenders(page), { message: `at ${width} px` }).toEqual([]);
        await expect.poll(() => cutCardTitles(page), { message: `at ${width} px` }).toEqual([]);
      }
    });
  }

  test(`resources: the cards keep their width and show whole titles from a tablet up (${lang})`, async ({
    page,
  }) => {
    await serve(page, lang, admin, resourcesApi(true));
    await page.goto('/admin/resources');
    await expect(page.locator('.resources__grid .ant-card').first()).toBeVisible();
    // The state beside a queue title comes with the settings and takes room from the title.
    await expect(page.getByText(PAUSER).first()).toBeVisible();
    for (const width of [768, 1248, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      // Below 992 px there is no side column; from there it opens over 0.2 s, and until it has its
      // final width the cards are not the ones this width gives.
      if (width < 992) await expect(page.locator('.app-sider')).toHaveCount(0);
      else
        await expect
          .poll(
            () => page.locator('.app-sider').evaluate((el) => el.getBoundingClientRect().width),
            { message: `the side menu at ${width} px` },
          )
          .toBe(208);
      await expect
        .poll(
          () =>
            page
              .locator('.resources__grid .ant-card')
              .evaluateAll((cards) =>
                Math.min(...cards.map((card) => card.getBoundingClientRect().width)),
              ),
          { message: `at ${width} px` },
        )
        .toBeGreaterThanOrEqual(319);
      await expect.poll(() => cutCardTitles(page), { message: `at ${width} px` }).toEqual([]);
      await expect.poll(() => crampedCardTitles(page), { message: `at ${width} px` }).toEqual([]);
    }
  });
}

const adminDoctor = {
  id: 'u1',
  username: 'doctor',
  fullName: 'doctor',
  roles: ['DOCTOR', 'ADMIN'],
};

const userRow = (id: string, username: string, email: string | null, roles: string[]) => ({
  id,
  username,
  fullName: username,
  email,
  roles,
  status: 'ACTIVE',
  passwordChangeRequired: false,
  lastLoginAt: '2026-12-10T08:00:00Z',
  createdAt: '2026-11-01T08:00:00Z',
  version: 0,
});

for (const lang of LANGS) {
  test(`users: a user name and an e-mail address are on one line at 1280 px (${lang})`, async ({
    page,
  }) => {
    await serve(page, lang, adminDoctor, {
      ...authApi(adminDoctor),
      'GET /api/v1/admin/users': {
        content: [
          userRow('u1', 'doctor', 'doctor@example.test', ['DOCTOR', 'ADMIN']),
          userRow('u2', 'reader', 'long.reader.name@example.test', ['DOCTOR']),
          userRow('u3', 'a'.repeat(50), null, ['TECHNICIAN']),
        ],
        page: 0,
        size: 20,
        totalElements: 3,
        totalPages: 1,
      },
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/admin/users');
    await expect(page.locator('.ant-table-tbody tr.ant-table-row')).toHaveCount(3);

    for (const text of [
      'doctor',
      'reader',
      'doctor@example.test',
      'long.reader.name@example.test',
    ]) {
      const lines = await page
        .locator('.ant-table-tbody')
        .getByText(text, { exact: true })
        .first()
        .evaluate((el) => {
          const range = document.createRange();
          range.selectNodeContents(el);
          return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
        });
      expect(lines, text).toBe(1);
    }
  });
}

const FIFTY = 'a'.repeat(50);

for (const lang of LANGS) {
  test(`users: a long name and e-mail address do not make the table scroll sideways at 1440 px (${lang})`, async ({
    page,
  }) => {
    await serve(page, lang, adminDoctor, {
      ...authApi(adminDoctor),
      'GET /api/v1/admin/users': {
        content: [
          userRow('u1', 'doctor', 'doctor@example.test', ['DOCTOR', 'ADMIN']),
          {
            ...userRow('u3', FIFTY, `${'c'.repeat(50)}@example.test`, ['TECHNICIAN']),
            fullName: 'b'.repeat(50),
          },
        ],
        page: 0,
        size: 20,
        totalElements: 2,
        totalPages: 1,
      },
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/admin/users');
    await expect(page.locator('.ant-table-tbody tr.ant-table-row')).toHaveCount(2);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const content = document.querySelector('.ant-table-content');
          return {
            table: content ? content.scrollWidth - content.clientWidth : -1,
            page: document.documentElement.scrollWidth - window.innerWidth,
          };
        }),
      )
      .toEqual({ table: 0, page: 0 });
  });
}
