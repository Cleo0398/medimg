import jaAntd from 'antd/locale/ja_JP';
import dayjs from 'dayjs';
import 'dayjs/locale/ja';
import 'dayjs/locale/ko';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createI18n } from '.';
import { ja } from './locales/ja';
import { ko } from './locales/ko';
import {
  antdLocaleFor,
  createLanguageLoader,
  forgetLoadedLanguages,
  LAZY_LOADERS,
  type LanguageLoaders,
  type LoadedLanguage,
} from './loadLanguage';

const SUPPORTED = ['vi', 'en', 'ja'];

const japanese: LoadedLanguage = {
  messages: { common: { documentTitle: 'MedImg 日本語' }, header: { language: '言語' } },
  antd: jaAntd,
  dayjsLocale: 'ja',
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function handleWith(loaders: LanguageLoaders, language?: string) {
  return createI18n({ supported: SUPPORTED, loader: createLanguageLoader(loaders), language });
}

describe('language loading', () => {
  afterEach(() => {
    forgetLoadedLanguages();
    dayjs.locale('en');
  });

  it('registers Japanese and Korean as the lazy languages', () => {
    expect(Object.keys(LAZY_LOADERS)).toEqual(['ja', 'ko']);
    expect(antdLocaleFor('vi').locale).toBe('vi');
    expect(antdLocaleFor('en').locale).toBe('en');
    expect(antdLocaleFor('ja').locale).toBe('en');
    expect(antdLocaleFor('ko').locale).toBe('en');
  });

  it('loads the Japanese messages, antd texts and dayjs locale together', async () => {
    const loader = createLanguageLoader();
    expect(await loader.load('ja')).toBe(ja);
    expect(antdLocaleFor('ja').locale).toBe('ja');
    loader.applyDayjsLocale('ja');
    expect(dayjs.locale()).toBe('ja');
  });

  it('loads the Korean messages, antd texts and dayjs locale together', async () => {
    const loader = createLanguageLoader();
    expect(await loader.load('ko')).toBe(ko);
    expect(antdLocaleFor('ko').locale).toBe('ko');
    loader.applyDayjsLocale('ko');
    expect(dayjs.locale()).toBe('ko');
  });

  it('changes the language only after its bundle has loaded', async () => {
    const gate = deferred<LoadedLanguage>();
    const { instance, ready, setLanguage } = handleWith({ ja: () => gate.promise }, 'vi');
    await ready;

    const switching = setLanguage('ja');
    await Promise.resolve();
    expect(instance.language).toBe('vi');
    expect(document.documentElement.lang).toBe('vi');

    gate.resolve(japanese);
    await switching;
    expect(instance.language).toBe('ja');
    expect(instance.t('header.language')).toBe('言語');
    expect(document.documentElement.lang).toBe('ja');
    expect(document.title).toBe('MedImg 日本語');
    expect(antdLocaleFor('ja').locale).toBe('ja');
    expect(dayjs.locale()).toBe('ja');
  });

  it('returns dayjs to English for a language with no locale of its own', async () => {
    const { ready, setLanguage } = handleWith({ ja: () => Promise.resolve(japanese) }, 'vi');
    await ready;
    await setLanguage('ja');
    expect(dayjs.locale()).toBe('ja');

    await setLanguage('en');
    expect(dayjs.locale()).toBe('en');
    expect(document.documentElement.lang).toBe('en');
  });

  it('names months and weekdays in Vietnamese, which is part of the first page load', async () => {
    const { ready, setLanguage } = handleWith({ ja: () => Promise.resolve(japanese) }, 'ja');
    await ready;
    expect(dayjs.locale()).toBe('ja');

    await setLanguage('vi');

    expect(dayjs.locale()).toBe('vi');
    expect(dayjs('2026-12-11').format('dddd')).toBe('thứ sáu');
  });

  it('starts in Vietnamese with its own month names', async () => {
    await handleWith({}, 'vi').ready;
    expect(dayjs.locale()).toBe('vi');
  });

  it('keeps the current language when the bundle fails, and tries again next time', async () => {
    const load = vi
      .fn<() => Promise<LoadedLanguage>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(japanese);
    const { instance, ready, setLanguage } = handleWith({ ja: load }, 'vi');
    await ready;

    await expect(setLanguage('ja')).rejects.toThrow('offline');
    expect(instance.language).toBe('vi');
    expect(document.documentElement.lang).toBe('vi');

    await setLanguage('ja');
    expect(instance.language).toBe('ja');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('loads a bundle once however often the language is chosen', async () => {
    const load = vi.fn<() => Promise<LoadedLanguage>>().mockResolvedValue(japanese);
    const { ready, setLanguage } = handleWith({ ja: load }, 'vi');
    await ready;

    await setLanguage('ja');
    await setLanguage('vi');
    await setLanguage('ja');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('has a stored language in place before it reports ready', async () => {
    const { instance, ready } = handleWith({ ja: () => Promise.resolve(japanese) }, 'ja');
    await ready;

    expect(instance.language).toBe('ja');
    expect(instance.hasResourceBundle('ja', 'translation')).toBe(true);
    expect(instance.t('header.language')).toBe('言語');
  });

  it('can still switch to a stored language that failed to load at start', async () => {
    const load = vi
      .fn<() => Promise<LoadedLanguage>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(japanese);
    const { instance, ready, setLanguage } = handleWith({ ja: load }, 'ja');
    await ready;
    expect(instance.language).toBe('vi');

    await setLanguage('ja');
    expect(instance.language).toBe('ja');
    expect(instance.t('header.language')).toBe('言語');
  });

  it('opens in the default language when the stored one cannot be loaded', async () => {
    const { instance, ready } = handleWith({ ja: () => Promise.reject(new Error('gone')) }, 'ja');
    await ready;

    expect(instance.language).toBe('vi');
    expect(instance.t('header.language')).toBe('Ngôn ngữ');
  });
});
