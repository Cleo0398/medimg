import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import i18n, * as i18nModule from '@/i18n';
import { BUNDLES } from '@/test/bundles';
import { renderWithProviders } from '@/test/render';
import { LanguageSwitch } from './LanguageSwitch';

const NAMES = ['Tiếng Việt', 'English', '日本語', '한국어'];
const LANGUAGES = ['vi', 'en', 'ja', 'ko'] as const;

afterEach(async () => {
  vi.restoreAllMocks();
  await i18n.changeLanguage('en');
});

async function renderIn(language: (typeof LANGUAGES)[number]) {
  await i18nModule.setLanguage(language);
  return renderWithProviders(<LanguageSwitch />);
}

function combobox(language: (typeof LANGUAGES)[number]) {
  return screen.getByRole('combobox', { name: BUNDLES[language].header.language });
}

describe('LanguageSwitch', () => {
  it.each(LANGUAGES)('is named in %s for the screen reader', async (language) => {
    await renderIn(language);
    expect(combobox(language)).toBeInTheDocument();
  });

  it.each(LANGUAGES)('is described by the name of the current language, %s', async (language) => {
    const { container } = await renderIn(language);

    const described = combobox(language).getAttribute('aria-describedby');
    expect(described).toBeTruthy();
    const name = container.querySelector(`[id="${described}"]`);
    expect(name).toHaveClass('lang-select__name');
    expect(name).toHaveTextContent(NAMES[LANGUAGES.indexOf(language)]!);
  });

  it('offers the four languages by their own names, each marked with its language', async () => {
    const user = userEvent.setup();
    await renderIn('en');

    await user.click(combobox('en'));

    const options = await screen.findAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual(NAMES);
    expect(options.map((option) => option.querySelector('[lang]')?.getAttribute('lang'))).toEqual([
      ...LANGUAGES,
    ]);
  });

  it.each(LANGUAGES)(
    'shows the current language, %s, by its name and its code',
    async (language) => {
      const { container } = await renderIn(language);

      const name = container.querySelector('.lang-select__name');
      expect(name?.textContent).toBe(NAMES[LANGUAGES.indexOf(language)]);
      expect(name).toHaveAttribute('lang', language);
      expect(container.querySelector('.lang-select__code')?.textContent).toBe(
        language.toUpperCase(),
      );
      expect(container.querySelector('.lang-select__code')).toHaveAttribute('aria-hidden', 'true');
    },
  );

  it('opens with the arrow key, moves without choosing, and keeps the language on Escape', async () => {
    const user = userEvent.setup();
    await renderIn('vi');

    await user.tab();
    expect(combobox('vi')).toHaveFocus();
    // The list reads `which`, which a typed key does not set in jsdom.
    fireEvent.keyDown(combobox('vi'), { key: 'ArrowDown', keyCode: 40, which: 40 });
    expect(combobox('vi')).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findAllByRole('option')).toHaveLength(4);
    await user.keyboard('{ArrowDown}{Escape}');

    expect(document.documentElement.lang).toBe('vi');
    expect(i18n.language).toBe('vi');
    expect(combobox('vi')).toHaveFocus();
  });

  it.each([
    ['ja', '日本語'],
    ['ko', '한국어'],
    ['en', 'English'],
    ['vi', 'Tiếng Việt'],
  ] as const)('switches to %s without a reload', async (language, name) => {
    const user = userEvent.setup();
    await renderIn(language === 'vi' ? 'en' : 'vi');
    const before = window.location.href;

    await user.click(screen.getByRole('combobox'));
    await user.click(await screen.findByRole('option', { name }));

    await waitFor(() => expect(document.documentElement.lang).toBe(language));
    expect(i18n.language).toBe(language);
    expect(document.title).toBe(BUNDLES[language].common.documentTitle);
    expect(combobox(language)).toBeInTheDocument();
    expect(window.location.href).toBe(before);
  });

  it('shows a spinner and keeps the old language until the new one has loaded', async () => {
    const user = userEvent.setup();
    let finish!: () => void;
    const original = i18nModule.setLanguage;
    const { container } = await renderIn('vi');
    vi.spyOn(i18nModule, 'setLanguage').mockImplementation(
      (language) =>
        new Promise<void>((resolve) => {
          finish = () => void original(language).then(resolve);
        }),
    );

    await user.click(combobox('vi'));
    await user.click(await screen.findByRole('option', { name: '日本語' }));

    expect(container.querySelector('.anticon-loading')).not.toBeNull();
    expect(i18n.language).toBe('vi');
    await act(async () => {
      finish();
      await Promise.resolve();
    });
    await waitFor(() => expect(i18n.language).toBe('ja'));
    await waitFor(() => expect(container.querySelector('.anticon-loading')).toBeNull());
  });

  it('keeps the spinner until the latest choice has loaded, and ends on it', async () => {
    const user = userEvent.setup();
    const pending: Array<() => void> = [];
    const original = i18nModule.setLanguage;
    const { container } = await renderIn('vi');
    vi.spyOn(i18nModule, 'setLanguage').mockImplementation(
      (language) =>
        new Promise<void>((resolve) => {
          pending.push(() => void original(language).then(resolve));
        }),
    );

    await user.click(combobox('vi'));
    await user.click(await screen.findByRole('option', { name: '日本語' }));
    await user.click(combobox('vi'));
    await user.click(await screen.findByRole('option', { name: 'English' }));
    await act(async () => {
      pending[0]!();
      await Promise.resolve();
    });

    expect(container.querySelector('.anticon-loading')).not.toBeNull();
    await act(async () => {
      pending[1]!();
      await Promise.resolve();
    });
    await waitFor(() => expect(container.querySelector('.anticon-loading')).toBeNull());
  });

  describe('when the language cannot be loaded', () => {
    it.each(LANGUAGES)(
      'says so in %s, the language still shown, and keeps it',
      async (language) => {
        const user = userEvent.setup();
        await renderIn(language);
        vi.spyOn(i18nModule, 'setLanguage').mockRejectedValue(new Error('offline'));
        const other = language === 'ja' ? '한국어' : '日本語';

        await user.click(combobox(language));
        await user.click(await screen.findByRole('option', { name: other }));

        expect(
          await screen.findByText(BUNDLES[language].header.languageLoadFailed),
        ).toBeInTheDocument();
        expect(i18n.language).toBe(language);
        expect(document.documentElement.lang).toBe(language);
        expect(combobox(language)).toBeInTheDocument();
      },
    );
  });
});
