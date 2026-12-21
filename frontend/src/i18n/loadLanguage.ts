import enUS from 'antd/locale/en_US';
import viVN from 'antd/locale/vi_VN';
import type { Locale as AntdLocale } from 'antd/es/locale';
import dayjs from 'dayjs';
import 'dayjs/locale/vi';
import type { BackendModule } from 'i18next';

/** What a language that is not in the first page load brings with it. */
export interface LoadedLanguage {
  messages: object;
  antd: AntdLocale;
  /** The name the language's dayjs locale registered under. */
  dayjsLocale: string;
}

export type LanguageLoaders = Readonly<Record<string, () => Promise<LoadedLanguage>>>;

/**
 * The only place a language bundle is imported dynamically, each with its antd and dayjs locale,
 * so none of them is part of the first page load. Vietnamese and English are bundled.
 */
export const LAZY_LOADERS: LanguageLoaders = {
  ja: async () => {
    const [{ ja }, { default: antd }] = await Promise.all([
      import('./locales/ja'),
      import('antd/locale/ja_JP'),
      import('dayjs/locale/ja'),
    ]);
    return { messages: ja, antd, dayjsLocale: 'ja' };
  },
  ko: async () => {
    const [{ ko }, { default: antd }] = await Promise.all([
      import('./locales/ko'),
      import('antd/locale/ko_KR'),
      import('dayjs/locale/ko'),
    ]);
    return { messages: ko, antd, dayjsLocale: 'ko' };
  },
};

const BUNDLED_ANTD: ReadonlyArray<readonly [string, AntdLocale]> = [
  ['vi', viVN],
  ['en', enUS],
];
const antdLocales = new Map<string, AntdLocale>(BUNDLED_ANTD);
const BUNDLED_DAYJS: ReadonlyArray<readonly [string, string]> = [['vi', 'vi']];
const dayjsLocales = new Map<string, string>(BUNDLED_DAYJS);

/** Drops what lazy languages registered, so a test starts from the first page load. */
export function forgetLoadedLanguages(): void {
  antdLocales.clear();
  BUNDLED_ANTD.forEach(([language, locale]) => antdLocales.set(language, locale));
  dayjsLocales.clear();
  BUNDLED_DAYJS.forEach(([language, name]) => dayjsLocales.set(language, name));
}

/** antd's own texts for a language; English for one that is not loaded. */
export function antdLocaleFor(language: string): AntdLocale {
  return antdLocales.get(language) ?? enUS;
}

export interface LanguageLoader {
  /**
   * Resolves with the messages once everything the language needs is in; a language that is
   * bundled needs nothing and gives none.
   */
  load: (language: string) => Promise<object | undefined>;
  /** Makes dayjs name months and weekdays in the language, or in English when it has no locale. */
  applyDayjsLocale: (language: string) => void;
  /** Serves the messages of a lazy language to i18next. */
  backend: BackendModule;
}

export function createLanguageLoader(loaders: LanguageLoaders = LAZY_LOADERS): LanguageLoader {
  const pending = new Map<string, Promise<LoadedLanguage>>();

  function fetchLanguage(language: string): Promise<LoadedLanguage> {
    const loader = Object.hasOwn(loaders, language) ? loaders[language] : undefined;
    if (!loader) return Promise.reject(new Error(`No bundle for language "${language}"`));
    const cached = pending.get(language);
    if (cached) return cached;
    const started = loader().then((loaded) => {
      antdLocales.set(language, loaded.antd);
      dayjsLocales.set(language, loaded.dayjsLocale);
      return loaded;
    });
    pending.set(language, started);
    // A failed load is tried again next time, for example after the connection is back.
    started.catch(() => pending.delete(language));
    return started;
  }

  return {
    async load(language) {
      return Object.hasOwn(loaders, language)
        ? (await fetchLanguage(language)).messages
        : undefined;
    },
    applyDayjsLocale(language) {
      dayjs.locale(dayjsLocales.get(language) ?? 'en');
    },
    backend: {
      type: 'backend',
      callbackApi: true,
      init() {},
      read(language, _namespace, callback) {
        fetchLanguage(language).then(
          (loaded) => callback(null, loaded.messages),
          (error: unknown) =>
            callback(error instanceof Error ? error : new Error(String(error)), undefined),
        );
      },
    },
  };
}
