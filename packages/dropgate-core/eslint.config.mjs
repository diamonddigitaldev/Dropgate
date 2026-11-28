// Core's lint: ESLint's recommended rules and typescript-eslint's, type-aware,
// over the source that's built and published (src/). CI runs it.
import js from '@eslint/js';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';

const SOURCE = ['src/**/*.ts'];

export default [
    { ignores: ['dist/**', 'node_modules/**', 'coverage/**'] },
    { files: SOURCE, ...js.configs.recommended },
    ...tsPlugin.configs['flat/recommended-type-checked'].map((config) => ({ ...config, files: SOURCE })),
    {
        files: SOURCE,
        languageOptions: {
            parser: tsParser,
            parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
        },
        rules: {
            // An async function with no await is kept async on purpose: what it
            // throws reaches its caller as a rejection, as each interface it
            // implements promises (the crypto providers, a handle's pause()).
            '@typescript-eslint/require-await': 'off',
            // A cancel rejects with its signal's own reason, and a caught error is
            // passed on as it came: both are unknown here, and never replaced.
            '@typescript-eslint/prefer-promise-reject-errors': ['error', { allowThrowingAny: true, allowThrowingUnknown: true }],
        },
    },
];
