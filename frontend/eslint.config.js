import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig([
  globalIgnores(['dist', 'coverage', 'test-results', 'playwright-report', 'eslint.config.js']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommendedTypeChecked,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2023,
      globals: globals.browser,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-deprecated': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-misused-promises': [
        'error',
        { checksVoidReturn: { attributes: false } },
      ],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/test/**', 'src/**/*.test.{ts,tsx}', 'src/shared/lib/locale.ts'],
    rules: {
      // A locale tag is chosen in `shared/lib/locale.ts` only, so a language never falls into a
      // two-way `=== 'vi'` branch again.
      'no-restricted-syntax': [
        'error',
        {
          selector: 'Literal[value=/^(vi-VN|en-GB|ja-JP|ko-KR)$/]',
          message: 'Use localeTag(language) from shared/lib/locale.',
        },
      ],
      // The Japanese and Korean bundles are loaded on demand by i18n/loadLanguage.ts; a static
      // import would put them in the first page load.
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '**/locales/ja',
                '**/locales/ko',
                'antd/locale/ja_JP',
                'antd/locale/ko_KR',
                'dayjs/locale/ja',
                'dayjs/locale/ko',
              ],
              message: 'Load ja and ko through i18n/loadLanguage.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/test/**/*.{ts,tsx}', '**/*.test.{ts,tsx}'],
    rules: {
      'react-refresh/only-export-components': 'off',
    },
  },
  prettier,
]);
