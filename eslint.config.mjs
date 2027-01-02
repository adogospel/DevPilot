import tseslint from 'typescript-eslint';

export default [
  { ignores: ['dist/**', 'coverage/**', 'test-results/**', 'playwright-report/**', '.devpilot-schemas/**'] },
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
];
