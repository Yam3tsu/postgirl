import js from '@eslint/js';
import globals from 'globals';

export const thresholds = {
  complexity: 20,
  'max-depth': 4,
  'max-nested-callbacks': 3,
  'max-params': 6,
  'max-statements': 60,
  'max-lines-per-function': 150,
  'max-lines': 600
};

export default [
  js.configs.recommended,
  {
    files: ['**/*.{js,mjs,cjs}'],
    linterOptions: { noInlineConfig: true },
    rules: {
      ...Object.fromEntries(Object.entries(thresholds).map(([rule, limit]) => [rule, ['error', limit]])),
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-unused-vars': ['error', { ignoreRestSiblings: true, argsIgnorePattern: '^_' }]
    }
  },
  { files: ['**/*.{cjs,mjs}'], languageOptions: { globals: globals.node } },
  {
    files: ['renderer/**/*.js'],
    languageOptions: {
      sourceType: 'script',
      globals: { ...globals.browser, module: 'readonly' }
    }
  },
  {
    // Protocol validation and XML output deliberately match control bytes.
    files: ['backend/cli.cjs', 'backend/cookie-jar.cjs', 'backend/sigv4.cjs', 'test/cli.test.cjs'],
    rules: { 'no-control-regex': 'off' }
  },
  {
    files: ['test/{cli,codegen,codegen-cli,codegen-other-langs}.test.cjs'],
    // Snippet tests assert exact indentation.
    rules: { 'no-regex-spaces': 'off' }
  }
];
