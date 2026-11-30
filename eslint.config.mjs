import eslint from '@eslint/js';
import eslintReact from '@eslint-react/eslint-plugin';
import eslintConfigPrettier from 'eslint-config-prettier/flat';
import { defineConfig } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig(
  {
    ignores: [
      '.claude/**',
      'dist/**',
      'dist-electron/**',
      'build/**',
      'release/**',
      'node_modules/**',
      'website/**',
      'resources/**',
      'coverage/**',
      'scripts/**',
      'mobile/dist/**',
      'mobile/android/**',
      'mobile/scripts/**',
    ],
  },
  eslint.configs.recommended,
  {
    files: ['**/*.{js,cjs}', '!dist/**', '!dist-electron/**'],
    languageOptions: {
      globals: {
        ...globals.commonjs,
        ...globals.node,
      },
      sourceType: 'commonjs',
    },
  },
  tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    extends: [eslintReact.configs['recommended-typescript']],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
      },
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
        },
      ],
      '@typescript-eslint/no-explicit-any': 'warn',
    },
  },
  {
    // Tests frequently need `vi.spyOn(service as any, 'privateMember')` to stub
    // or observe private/internal behavior. Treating `any` as an error here just
    // forces clumsy shim types with no real type-safety gain.
    files: ['**/*.test.{ts,tsx}', 'src/test/**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
  eslintConfigPrettier,
);
