import i18next, { type i18n as I18n } from 'i18next';
import { initReactI18next } from 'react-i18next';
import { en } from './locales/en';
import { vi, type Messages } from './locales/vi';
import { createLanguageLoader, type LanguageLoader } from './loadLanguage';

export const SUPPORTED_LANGUAGES = ['vi', 'en', 'ja', 'ko'] as const;
export type Language = (typeof SUPPORTED_LANGUAGES)[number];

const LANGUAGE_STORAGE_KEY = 'medimg.lang';
const DEFAULT_LANGUAGE = 'vi';

declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: 'translation';
    resources: { translation: Messages };
  }
}

function isSupported(value: string | null, supported: readonly string[]): value is string {
  return value !== null && supported.includes(value);
}

function storedLanguage(supported: readonly string[]): string {
  try {
    const stored = localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (isSupported(stored, supported)) return stored;
  } catch {
    // storage unavailable (private mode): use the default
  }
  return DEFAULT_LANGUAGE;
}

interface I18nOptions {
  /** Languages the app offers; the stored choice is read only when it is one of them. */
  supported: readonly string[];
  /** Where the lazy languages come from. */
  loader: LanguageLoader;
  /** Overrides the stored choice. */
  language?: string;
  /** Hands the instance to `react-i18next`; only the app's own instance does. */
  react?: boolean;
}

export interface I18nHandle {
  instance: I18n;
  /** Resolves once the first language is in and applied. */
  ready: Promise<void>;
  /**
   * Changes the language once its bundle is loaded; rejects, and keeps the current language, if
   * not. Only the latest call changes the language: an earlier one that is still loading ends
   * without effect, whether it finishes or fails.
   */
  setLanguage: (language: string) => Promise<void>;
}

export function createI18n(options: I18nOptions): I18nHandle {
  const { supported, loader } = options;
  const instance = i18next.createInstance();
  let latestRequest = 0;
  // While the page falls back from a stored language it could not load, the stored choice stays.
  let keepStoredChoice = false;

  // Registered before init so the initial language is applied too.
  instance.on('languageChanged', (lng) => {
    loader.applyDayjsLocale(lng);
    document.documentElement.lang = lng;
    document.title = instance.t('common.documentTitle');
    if (keepStoredChoice) return;
    try {
      localStorage.setItem(LANGUAGE_STORAGE_KEY, lng);
    } catch {
      // storage unavailable: the choice only lasts for this page load
    }
  });

  instance.use(loader.backend);
  if (options.react) instance.use(initReactI18next);

  const ready = instance
    .init({
      resources: { vi: { translation: vi }, en: { translation: en } },
      partialBundledLanguages: true,
      lng: options.language ?? storedLanguage(supported),
      fallbackLng: { ja: ['en'], ko: ['en'], default: [DEFAULT_LANGUAGE] },
      supportedLngs: [...supported],
      interpolation: { escapeValue: false },
      returnNull: false,
    })
    .then(async () => {
      // A stored language whose bundle cannot be loaded gives way to the default for this page
      // load only; the stored choice is tried again next time.
      if (!instance.hasResourceBundle(instance.language, 'translation')) {
        keepStoredChoice = true;
        try {
          await instance.changeLanguage(DEFAULT_LANGUAGE);
        } finally {
          keepStoredChoice = false;
        }
      }
    });

  return {
    instance,
    ready,
    async setLanguage(language) {
      const request = ++latestRequest;
      let messages: object | undefined;
      try {
        messages = await loader.load(language);
      } catch (error) {
        if (request !== latestRequest) return;
        throw error;
      }
      // i18next does not ask the backend again for a bundle that failed once, so it is handed over.
      if (messages && !instance.hasResourceBundle(language, 'translation')) {
        instance.addResourceBundle(language, 'translation', messages, true, true);
      }
      if (request !== latestRequest) return;
      await instance.changeLanguage(language);
    },
  };
}

const app = createI18n({
  supported: SUPPORTED_LANGUAGES,
  loader: createLanguageLoader(),
  react: true,
});

export const i18nReady = app.ready;
export const setLanguage = app.setLanguage;
export default app.instance;
