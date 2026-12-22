import enUS from 'antd/locale/en_US';
import { afterEach, describe, expect, it } from 'vitest';
import i18n, { createI18n, SUPPORTED_LANGUAGES } from '.';
import { createLanguageLoader, forgetLoadedLanguages } from './loadLanguage';
import { BUNDLES, flatten } from '@/test/bundles';

const placeholders = (text: string) =>
  [...text.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((m) => m[1]!).sort();
const tags = (text: string) => [...text.matchAll(/<\/?(\d+)\s*\/?>/g)].map((m) => m[0]).sort();

const reference = new Map(flatten(BUNDLES.vi));

describe('i18n document sync', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('keeps <html lang>, the page title and the stored choice in sync with the language', async () => {
    await i18n.changeLanguage('vi');
    expect(document.documentElement.lang).toBe('vi');
    expect(document.title).toBe('MedImg – AI hình ảnh y khoa');
    expect(localStorage.getItem('medimg.lang')).toBe('vi');

    await i18n.changeLanguage('en');
    expect(document.documentElement.lang).toBe('en');
    expect(document.title).toBe('MedImg – Medical imaging AI');
  });
});

describe('a key missing from ja or ko', () => {
  afterEach(() => forgetLoadedLanguages());

  it.each(['ja', 'ko'] as const)('is shown in English, not Vietnamese, in %s', async (language) => {
    const { header, ...rest } = BUNDLES[language];
    const { logout: _logout, ...otherHeader } = header;
    const handle = createI18n({
      supported: ['vi', 'en', language],
      language,
      loader: createLanguageLoader({
        [language]: () =>
          Promise.resolve({
            messages: { ...rest, header: otherHeader },
            antd: enUS,
            dayjsLocale: 'en',
          }),
      }),
    });
    await handle.ready;

    expect(handle.instance.language).toBe(language);
    expect(handle.instance.t('header.logout')).toBe(BUNDLES.en.header.logout);
    expect(handle.instance.t('header.about')).toBe(BUNDLES[language].header.about);
  });
});

describe('choosing a language while another is loading', () => {
  afterEach(() => {
    forgetLoadedLanguages();
    localStorage.removeItem('medimg.lang');
  });

  function held(language: 'ja' | 'ko') {
    let release: () => void = () => undefined;
    let fail: () => void = () => undefined;
    const gate = new Promise<void>((resolve, reject) => {
      release = resolve;
      fail = () => reject(new Error('offline'));
    });
    const loader = createLanguageLoader({
      [language]: async () => {
        await gate;
        return { messages: BUNDLES[language], antd: enUS, dayjsLocale: 'en' };
      },
    });
    return { loader, release, fail };
  }

  it('keeps the latest choice when the earlier load finishes last', async () => {
    const { loader, release } = held('ja');
    const handle = createI18n({ supported: ['vi', 'en', 'ja'], language: 'vi', loader });
    await handle.ready;

    const first = handle.setLanguage('ja');
    await handle.setLanguage('en');
    release();
    await first;

    expect(handle.instance.language).toBe('en');
    expect(localStorage.getItem('medimg.lang')).toBe('en');
  });

  it('does not report a superseded load that fails', async () => {
    const { loader, fail } = held('ja');
    const handle = createI18n({ supported: ['vi', 'en', 'ja'], language: 'vi', loader });
    await handle.ready;

    const first = handle.setLanguage('ja');
    await handle.setLanguage('en');
    fail();

    await expect(first).resolves.toBeUndefined();
    expect(handle.instance.language).toBe('en');
  });

  it('still reports a failed load that is the latest choice', async () => {
    const { loader, fail } = held('ja');
    const handle = createI18n({ supported: ['vi', 'en', 'ja'], language: 'en', loader });
    await handle.ready;

    const only = handle.setLanguage('ja');
    fail();

    await expect(only).rejects.toThrow('offline');
    expect(handle.instance.language).toBe('en');
  });
});

describe('a stored language that cannot be loaded', () => {
  afterEach(() => {
    forgetLoadedLanguages();
    localStorage.removeItem('medimg.lang');
  });

  const unreachable = () =>
    createLanguageLoader({ ja: () => Promise.reject(new Error('offline')) });

  it('opens the page in Vietnamese and keeps the stored choice', async () => {
    localStorage.setItem('medimg.lang', 'ja');
    const handle = createI18n({ supported: ['vi', 'en', 'ja'], loader: unreachable() });
    await handle.ready;

    expect(handle.instance.language).toBe('vi');
    expect(document.documentElement.lang).toBe('vi');
    expect(localStorage.getItem('medimg.lang')).toBe('ja');
  });

  it('gives way to a later explicit choice', async () => {
    localStorage.setItem('medimg.lang', 'ja');
    const handle = createI18n({ supported: ['vi', 'en', 'ja'], loader: unreachable() });
    await handle.ready;

    await handle.setLanguage('en');

    expect(localStorage.getItem('medimg.lang')).toBe('en');
  });
});

describe('message bundles', () => {
  it('has a bundle for every supported language', () => {
    expect(Object.keys(BUNDLES).sort()).toEqual([...SUPPORTED_LANGUAGES].sort());
  });

  describe.each(Object.entries(BUNDLES))('%s', (_language, messages) => {
    const entries = flatten(messages);

    it('has exactly the keys of the Vietnamese file', () => {
      expect(entries.map(([key]) => key).sort()).toEqual([...reference.keys()].sort());
    });

    it('has no empty string', () => {
      expect(entries.filter(([, text]) => text.trim() === '').map(([key]) => key)).toEqual([]);
    });

    it('keeps every placeholder of the Vietnamese text', () => {
      const drifted = entries
        .filter(
          ([key, text]) => placeholders(text).join() !== placeholders(reference.get(key)!).join(),
        )
        .map(([key]) => key);
      expect(drifted).toEqual([]);
    });

    it('does not promise a time span for an open session after a lock', () => {
      const body = entries.find(([key]) => key === 'admin.users.confirm.lockBody');
      expect(body?.[1]).toBeDefined();
      expect(body?.[1]).not.toMatch(/[0-9０-９]/);
    });

    it('keeps every numbered tag of the Vietnamese text', () => {
      const drifted = entries
        .filter(([key, text]) => tags(text).join() !== tags(reference.get(key)!).join())
        .map(([key]) => key);
      expect(drifted).toEqual([]);
    });
  });
});
