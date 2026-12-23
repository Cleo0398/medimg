import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/features/auth/authStore';
import i18n, { setLanguage } from '@/i18n';
import { SAFETY_TEXTS } from '@/i18n/glossary';
import { admin, doctor, researcher, technician, tokens } from '@/test/fixtures';
import { chooseLanguage } from '@/test/language';
import { renderWithProviders } from '@/test/render';
import { server } from '@/test/server';
import AboutPage from './AboutPage';
import cards from './modelCards.json';

const scrollIntoView = vi.fn();

beforeEach(() => {
  scrollIntoView.mockClear();
  Element.prototype.scrollIntoView = scrollIntoView;
});

afterEach(async () => {
  await i18n.changeLanguage('en');
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
});

function renderAbout(route = '/about') {
  return renderWithProviders(<AboutPage />, { route, path: '/about' });
}

const CXR = cards.cards[0] as (typeof cards.cards)[number] & {
  labelCount: number;
  maxHeatmaps: number;
  threshold: number;
};
const CT = cards.cards[1] as (typeof cards.cards)[number] & {
  minSlices: number;
  structureCount: number;
  minVolumeMl: number;
  upstreamClassCount: number;
};

/** The model section (the `section` that holds the heading with this code as its id). */
function modelSection(code: string): HTMLElement {
  const section = document.getElementById(code)?.closest('section');
  if (!section) throw new Error(`no section for ${code}`);
  return section;
}

function row(section: HTMLElement, label: string): HTMLElement {
  const term = within(section).getByText(label, { selector: 'dt' });
  const value = term.nextElementSibling;
  if (!(value instanceof HTMLElement)) throw new Error(`no value for ${label}`);
  return value;
}

describe('AboutPage', () => {
  it('makes no request when signed out', () => {
    const started: string[] = [];
    const record = ({ request }: { request: Request }) => started.push(request.url);
    server.events.on('request:start', record);
    try {
      renderAbout();
    } finally {
      server.events.removeListener('request:start', record);
    }

    expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
    expect(started).toEqual([]);
  });

  it('has one h1, the demo banner, a main landmark and a skip link', () => {
    renderAbout();

    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByText('Research demo only – not for diagnostic use')).toBeInTheDocument();
    expect(screen.getByRole('main')).toHaveAttribute('id', 'main');
    expect(screen.getByRole('link', { name: 'Skip to content' })).toHaveAttribute('href', '#main');
  });

  it('lists the three sections in order, with the headings and links to them', () => {
    renderAbout();

    const sections = screen.getAllByRole('heading', { level: 2 });
    expect(sections.map((h) => h.id)).toEqual(['what', 'models', 'data']);
    expect(sections.map((h) => h.textContent)).toEqual([
      'What this is',
      'AI models',
      'Data and licences',
    ]);
    const nav = screen.getByRole('navigation', { name: 'On this page' });
    expect(
      within(nav)
        .getAllByRole('link')
        .map((a) => a.getAttribute('href')),
    ).toEqual(['/about#what', '/about#models', '/about#data']);
  });

  it('says in a note, with a bold lead, that this is a research demo', () => {
    renderAbout();

    const note = screen
      .getByText('Research demo only.', { selector: 'strong' })
      .closest('[role="note"]');
    expect(note).not.toBeNull();
    expect(note).toHaveTextContent('not a medical device');
    expect(note).toHaveTextContent('checked by a qualified clinician');
  });

  it('names both models, with their code and version from the facts file', () => {
    renderAbout();

    const names = screen
      .getAllByRole('heading', { level: 3 })
      .filter((h) => cards.cards.some((c) => c.code === h.id));
    expect(names.map((h) => h.id)).toEqual(cards.cards.map((c) => c.code));
    expect(names.map((h) => h.textContent)).toEqual([
      'Chest X-ray classifier',
      'CT organ segmentation',
    ]);
    for (const card of cards.cards) {
      const section = modelSection(card.code);
      expect(within(section).getByText(card.code)).toBeInTheDocument();
      expect(within(section).getByText(card.version)).toBeInTheDocument();
    }
  });

  describe('the model summaries', () => {
    it('show the approved labels, with Input check for the X-ray model only', () => {
      renderAbout();

      const labels = (section: HTMLElement) =>
        Array.from(section.querySelectorAll('dt')).map((dt) => dt.textContent);
      expect(labels(modelSection(CXR.code))).toEqual([
        'Intended use',
        'Inputs',
        'Outputs',
        'Input check',
        'Training data',
        'Licence',
        'Known limits',
      ]);
      expect(labels(modelSection(CT.code))).toEqual([
        'Intended use',
        'Inputs',
        'Outputs',
        'Training data',
        'Licence',
        'Known limits',
      ]);
    });

    it('take every number from the facts file', () => {
      renderAbout();

      const cxr = modelSection(CXR.code);
      expect(row(cxr, 'Outputs')).toHaveTextContent(
        `A score from 0 to 1 for each of ${CXR.labelCount} findings`,
      );
      expect(row(cxr, 'Outputs')).toHaveTextContent(
        `For up to ${CXR.maxHeatmaps} findings at ${CXR.threshold} or more`,
      );
      expect(row(cxr, 'Intended use')).toHaveTextContent(`scores ${CXR.labelCount} findings`);
      const ct = modelSection(CT.code);
      expect(row(ct, 'Outputs')).toHaveTextContent(
        `one 3D model for each of ${CT.structureCount} structures`,
      );
      expect(row(ct, 'Outputs')).toHaveTextContent(`Structures under ${CT.minVolumeMl} ml`);
      expect(row(ct, 'Known limits')).toHaveTextContent(
        `${CT.upstreamClassCount} classes are merged into ${CT.structureCount}`,
      );
    });

    it('does not call the X-ray score a probability', async () => {
      renderAbout();
      const outputs = row(modelSection(CXR.code), 'Outputs');
      expect(outputs.textContent).not.toMatch(/probabilit/i);
      expect(outputs).toHaveTextContent('a score is not the chance that the finding is present');

      await i18n.changeLanguage('vi');
      const vi = row(modelSection(CXR.code), 'Đầu ra');
      expect(vi.textContent).not.toMatch(/xác suất/i);
    });

    it('says the app shows the X-ray score with two decimals, not as a percentage', async () => {
      renderAbout();
      const outputs = row(modelSection(CXR.code), 'Outputs');
      expect(outputs).toHaveTextContent('(the app shows it with two decimals)');
      expect(outputs.textContent).not.toMatch(/percent/i);

      await i18n.changeLanguage('vi');
      const vi = row(modelSection(CXR.code), 'Đầu ra');
      expect(vi).toHaveTextContent('(ứng dụng hiển thị với hai chữ số thập phân)');
      expect(vi.textContent).not.toMatch(/phần trăm/i);
    });

    it('carry the nuance of the weights licence on the CT model', async () => {
      renderAbout();
      const licence = row(modelSection(CT.code), 'Licence');
      expect(licence).toHaveTextContent(
        'For the “total” task, which MedImg runs in its 3 mm fast mode, the upstream says:',
      );
      expect(licence).toHaveTextContent('Openly available for any usage (Apache-2.0 license)');

      await i18n.changeLanguage('vi');
      expect(row(modelSection(CT.code), 'Giấy phép')).toHaveTextContent(
        'Với nhiệm vụ “total”, mà MedImg chạy ở chế độ nhanh 3 mm, nguồn gốc nêu:',
      );
      expect(row(modelSection(CT.code), 'Giấy phép')).toHaveTextContent(
        'Được cung cấp công khai cho mọi mục đích sử dụng (giấy phép Apache-2.0).',
      );
    });

    it('take the slice minimum from the facts file, in both languages', async () => {
      renderAbout();
      expect(row(modelSection(CT.code), 'Inputs')).toHaveTextContent(
        `a NIfTI file, or a ZIP of a DICOM series or of image slices, at most 500 MB and at least ${CT.minSlices} slices`,
      );

      await i18n.changeLanguage('vi');
      expect(row(modelSection(CT.code), 'Đầu vào')).toHaveTextContent(
        `tối đa 500 MB và ít nhất ${CT.minSlices} lát`,
      );
    });

    it('list three to five known limits, ending with the evaluation statement for the X-ray model', () => {
      renderAbout();

      for (const code of [CXR.code, CT.code]) {
        const items = within(row(modelSection(code), 'Known limits')).getAllByRole('listitem');
        expect(items.length).toBeGreaterThanOrEqual(3);
        expect(items.length).toBeLessThanOrEqual(5);
      }
      const cxrItems = within(row(modelSection(CXR.code), 'Known limits')).getAllByRole('listitem');
      expect(cxrItems.at(-1)).toHaveTextContent(
        'MedImg has not evaluated the diagnostic accuracy of this model.',
      );
    });

    it('link to the full card on GitHub and to the sources of the licence', () => {
      renderAbout();

      for (const card of cards.cards) {
        const link = within(modelSection(card.code)).getByRole('link', {
          name: 'Full model card (GitHub) (opens in a new tab)',
        });
        expect(link).toHaveAttribute('href', `${cards.githubBase}${card.card}`);
      }
      const licence = within(row(modelSection(CXR.code), 'Licence')).getAllByRole('link');
      expect(licence.length).toBeGreaterThan(0);
    });

    it('word the X-ray models in the Vietnamese terms of the app', async () => {
      const user = userEvent.setup();
      renderAbout();
      await chooseLanguage(user, 'Tiếng Việt');

      const text = document.body.textContent ?? '';
      expect(text).toContain('phát hiện');
      expect(text).toContain('phân đoạn');
      expect(text).toContain('mô hình 3D');
      expect(text).not.toMatch(/dấu hiệu|phân vùng|lưới 3D/);
      expect(row(modelSection(CXR.code), 'Đầu ra')).toHaveTextContent(
        `Với tối đa ${CXR.maxHeatmaps} phát hiện đạt từ 0,5`,
      );
    });
  });

  describe('the data section', () => {
    it('puts the labels-accuracy quote in its own row, between Citation and Note', () => {
      renderAbout();

      const nih = modelSection('nih-chestxray14');
      const labels = Array.from(nih.querySelectorAll('dt')).map((dt) => dt.textContent);
      expect(labels).toEqual([
        'Used for',
        'Source',
        'Terms',
        'Acknowledgement',
        'Citation',
        'Labels',
        'Mirror used',
        'Note',
      ]);
      expect(row(nih, 'Labels')).toHaveTextContent('accuracy >90%');
      expect(row(nih, 'Note')).not.toHaveTextContent('accuracy');
      expect(row(nih, 'Note')).toHaveTextContent('The mirror’s own metadata field says');
      expect(row(nih, 'Note').textContent).not.toContain('could not be read');
    });

    it('quotes the whole NIH sentence the gloss translates', async () => {
      const user = userEvent.setup();
      renderAbout();
      const nih = modelSection('nih-chestxray14');
      expect(row(nih, 'Terms')).toHaveTextContent(
        'However, the dataset has the following attribution requirements:',
      );

      await chooseLanguage(user, 'Tiếng Việt');
      expect(row(nih, 'Điều khoản')).toHaveTextContent(
        'Tuy nhiên, bộ dữ liệu có các yêu cầu ghi nguồn sau:',
      );
    });

    it('states a fact, not a legal reading, for the input-check statistics', () => {
      renderAbout();

      const stats = modelSection('input-check-statistics');
      expect(row(stats, 'Terms')).toHaveTextContent(
        'Numbers only, no images: computed from NIH ChestX-ray14 images. See the NIH terms above.',
      );
    });

    it('lists the four sources with their links', () => {
      renderAbout();

      const data = document.getElementById('data')?.closest('section') as HTMLElement;
      const names = within(data)
        .getAllByRole('heading', { level: 3 })
        .map((h) => h.textContent);
      expect(names).toEqual([
        'NIH ChestX-ray14 (sample X-rays)',
        'TotalSegmentator dataset subset (sample CTs)',
        'Input-check statistics',
        'Report font',
      ]);
      expect(
        within(data).getAllByRole('link', { name: /NIH ChestX-ray14 download page/ }).length,
      ).toBeGreaterThan(0);
      for (const link of within(data).getAllByRole('link', { name: /Zenodo record 10047263/ })) {
        expect(link).toHaveAttribute('href', 'https://zenodo.org/records/10047263');
      }
    });

    it('quotes the terms in the source words, with the NIH duties and the pinned mirror', () => {
      renderAbout();

      const data = document.getElementById('data')?.closest('section') as HTMLElement;
      expect(data).toHaveTextContent(
        'There are no restrictions on the use of the NIH chest x-ray images.',
      );
      expect(data).toHaveTextContent('Provide a link to the NIH download site');
      expect(data).toHaveTextContent('Include a citation to the CVPR 2017 paper');
      expect(data).toHaveTextContent(
        'Acknowledge that the NIH Clinical Center is the data provider',
      );
      expect(data).toHaveTextContent('36778e3b0e4f4b4fad31d1728d6190f3eda5b543');
      expect(data).toHaveTextContent('Creative Commons Attribution 4.0 International');
      expect(data).toHaveTextContent('Wasserthal');
      expect(data).toHaveTextContent(
        'This Font Software is licensed under the SIL Open Font License, Version 1.1.',
      );
    });

    it('keeps every quote in English, marked as English, whatever the language', async () => {
      const user = userEvent.setup();
      renderAbout();
      await chooseLanguage(user, 'Tiếng Việt');

      const quotes = document.querySelectorAll('blockquote');
      expect(quotes.length).toBeGreaterThanOrEqual(4);
      for (const quote of quotes) expect(quote).toHaveAttribute('lang', 'en');
      expect(screen.getAllByText('Nguyên văn của nguồn (tiếng Anh)').length).toBe(quotes.length);
      expect(document.body).toHaveTextContent(
        'There are no restrictions on the use of the NIH chest x-ray images.',
      );
      // The Vietnamese is a gloss, labelled as one, and never passed off as the quote.
      expect(screen.getAllByText(/^Diễn giải:/).length).toBe(quotes.length);
    });

    it('shows no gloss line in English', () => {
      renderAbout();

      expect(screen.getAllByText('Source wording').length).toBe(
        document.querySelectorAll('blockquote').length,
      );
      expect(document.body.textContent).not.toContain('Diễn giải');
    });
  });

  it('opens every external link in a new tab, safely, with a name that says so', () => {
    renderAbout();

    const external = screen
      .getAllByRole('link')
      .filter((a) => (a.getAttribute('href') ?? '').startsWith('http'));
    expect(external.length).toBeGreaterThan(10);
    for (const link of external) {
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      expect(link).toHaveAccessibleName(/\(opens in a new tab\)$/);
    }
  });

  it('switches language while open', async () => {
    const user = userEvent.setup();
    renderAbout();

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('About MedImg');
    await chooseLanguage(user, 'Tiếng Việt');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Giới thiệu MedImg');
    expect(
      screen.getByRole('heading', { name: 'Mô hình phân loại X-quang ngực' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Phân đoạn cơ quan trên CT' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Chuyển đến nội dung chính' })).toBeInTheDocument();
  });

  it('offers the sign-in page as the way back when signed out', () => {
    renderAbout();

    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
    expect(screen.queryByRole('link', { name: 'Back to MedImg' })).not.toBeInTheDocument();
  });

  it.each([
    ['a doctor', doctor],
    ['an admin', admin],
    ['a technician', technician],
    ['a researcher', researcher],
  ])('shows the same page and a way back to the app for %s', (_who, user) => {
    useAuthStore.getState().setSession(tokens('acc', 'ref', user));
    renderAbout();

    expect(screen.getByRole('link', { name: 'Back to MedImg' })).toHaveAttribute(
      'href',
      '/dashboard',
    );
    expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(3);
    expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(6);
  });

  it('scrolls to and focuses the heading the address names', () => {
    renderAbout('/about#ct-totalseg');

    const heading = document.getElementById('ct-totalseg');
    expect(heading).toHaveFocus();
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it('ignores a malformed link target instead of failing', () => {
    renderAbout('/about#%E0');

    expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('does not fail on an address naming nothing', () => {
    renderAbout('/about#nothing-here');

    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});

describe('the long notice on the About page', () => {
  it.each(['ja', 'ko'] as const)(
    'is the agreed sentence in %s, word for word',
    async (language) => {
      const long = SAFETY_TEXTS.find((entry) => entry.key === 'about.footer');
      await setLanguage(language);
      renderAbout();

      expect(screen.getByText(long?.[language] ?? '')).toBeInTheDocument();
    },
  );
});
