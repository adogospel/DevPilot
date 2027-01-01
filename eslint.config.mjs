import tseslint from 'typescript-eslint';

export default [
  { ignores: ['dist/**', 'coverage/**', '.devpilot-schemas/**'] },
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
];
