// @ts-check
const js = require('@eslint/js');
const tseslint = require('typescript-eslint');
const jsdoc = require('eslint-plugin-jsdoc');
const vitest = require('@vitest/eslint-plugin');
const globals = require('globals');
const sonarjs = require('eslint-plugin-sonarjs');

// Relative paths only (one or more leading ./ or ../ segments): a glob group like '**/db/*' would also
// match an unrelated third-party package with its own "db" subpath (e.g. 'some-pkg/db/foo').
const DB_MODULE_IMPORT = {
  regex: '^(\\.\\.?/)+db/.+$',
  message: 'Import DB functions from src/db.ts only, not directly from src/db/* modules — see CLAUDE.md Critical Invariants.',
};
const WEB_IMPORT = {
  regex: '^(\\.\\.?/)+web(/.*)?$',
  message: 'The layers under the web panel must not import from src/web: move the shared piece out of it (e.g. to src/shared/).',
};
// The layers the web panel calls into. src/index.ts wires the panel up, and src/build/ and src/types/
// import from it for good reason, so they aren't listed.
const BELOW_WEB_FILES = ['audio', 'commands', 'db', 'discord', 'push', 'shared', 'twitch']
  .map((layer) => `src/${layer}/**/*.ts`)
  .concat('src/db.ts');
// `no-restricted-imports` doesn't see `import('…')`, as a type or at runtime, so those forms are matched here.
// esquery needs the slashes in its regex written as \u002F.
const WEB_PATH_SELECTOR = String.raw`/^(\.\.?\u002F)+web(\u002F|$)/`;
// For a template with `${…}` in it, the first part is only a prefix: `./web${x}` may name a sibling such as `./webauthn`.
const WEB_PREFIX_SELECTOR = String.raw`/^(\.\.?\u002F)+web\u002F/`;
const RESTRICTED_WEB_SYNTAX = [
  // Direct children only: a generic argument of the imported type is not a module path.
  { selector: `TSImportType > Literal.source[value=${WEB_PATH_SELECTOR}]`, message: WEB_IMPORT.message },
  { selector: `ImportExpression > Literal.source[value=${WEB_PATH_SELECTOR}]`, message: WEB_IMPORT.message },
  { selector: `ImportExpression > TemplateLiteral.source > TemplateElement:first-child[tail=true][value.cooked=${WEB_PATH_SELECTOR}]`, message: WEB_IMPORT.message },
  { selector: `ImportExpression > TemplateLiteral.source > TemplateElement:first-child[tail=false][value.cooked=${WEB_PREFIX_SELECTOR}]`, message: WEB_IMPORT.message },
  // `../web${'/server'}`: a constant interpolation that supplies the slash completes the folder name.
  { selector: `ImportExpression > TemplateLiteral.source:has(> Literal.expressions:first-child[value=/^\\u002F/]) > TemplateElement:first-child[value.cooked=${WEB_PATH_SELECTOR}]`, message: WEB_IMPORT.message },
];

// The inline forms of DB_MODULE_IMPORT, for the same reason as RESTRICTED_WEB_SYNTAX above.
const DB_PATH_SELECTOR = String.raw`/^(\.\.?\u002F)+db\u002F.+$/`;
const DB_PREFIX_SELECTOR = String.raw`/^(\.\.?\u002F)+db\u002F/`;
const RESTRICTED_DB_SYNTAX = [
  { selector: `TSImportType > Literal.source[value=${DB_PATH_SELECTOR}]`, message: DB_MODULE_IMPORT.message },
  { selector: `ImportExpression > Literal.source[value=${DB_PATH_SELECTOR}]`, message: DB_MODULE_IMPORT.message },
  { selector: `ImportExpression > TemplateLiteral.source > TemplateElement:first-child[value.cooked=${DB_PREFIX_SELECTOR}]`, message: DB_MODULE_IMPORT.message },
];

module.exports = tseslint.config(
  {
    ignores: ['dist/**', 'dist.new/**', 'dist.old/**', 'node_modules/**', 'node_modules.old/**', 'coverage/**', '.vitest-cache/**', 'eslint.config.js', 'public/vendor/**'],
  },
  js.configs.recommended,
  {
    // The panel's browser scripts: plain classic <script>s, no bundler. Each one shares its
    // top-level functions with the scripts loaded after it on the same page, so a name a file
    // uses from another script is declared in a `/* global */` header at its top, and a
    // top-level declaration that only other scripts call isn't flagged as unused (`vars: 'local'`).
    files: ['public/**/*.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'script',
      globals: { ...globals.browser },
    },
    rules: {
      'no-unused-vars': ['error', { vars: 'local', args: 'after-used', argsIgnorePattern: '^_', caughtErrors: 'none' }],
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-var': 'error',
      'prefer-const': 'error',
      'no-implied-eval': 'error',
      'no-eval': 'error',
    },
  },
  {
    files: ['public/service-worker.js'],
    languageOptions: { globals: { ...globals.serviceworker } },
  },
  {
    files: ['src/**/*.ts'],
    extends: [...tseslint.configs.recommended],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: __dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      // The two type-aware checks worth the parserOptions.projectService cost: everything
      // else in the *TypeChecked rule sets floods on Express's untyped req.body/req.session,
      // which is a pre-existing, codebase-wide pattern well beyond the scope of adding lint.
      '@typescript-eslint/no-floating-promises': 'error',
      // `arguments: false` — passing an async function as a plain callback (setTimeout,
      // EventEmitter.on) is this codebase's established pattern for handlers that already
      // catch their own errors internally; only flag misuse in conditionals/properties/etc.
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { arguments: false } }],
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-non-null-assertion': 'off',
      'no-console': 'error',
      // Cyclomatic complexity cap. Every source function is under it.
      complexity: ['error', 12],
      // Structure and async hygiene. Everything below is at zero violations; keep it that way.
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/only-throw-error': 'error',
      // allowThrowingUnknown: re-rejecting a caught (`unknown`) error as-is is propagation, not a
      // non-Error rejection; casting it to Error just to satisfy the rule would be a lie.
      '@typescript-eslint/prefer-promise-reject-errors': ['error', { allowThrowingUnknown: true }],
      '@typescript-eslint/require-await': 'error',
      '@typescript-eslint/return-await': ['error', 'in-try-catch'],
      '@typescript-eslint/no-unnecessary-boolean-literal-compare': 'error',
      'max-depth': ['error', 3],
      'max-lines-per-function': ['error', { max: 80, skipBlankLines: true, skipComments: true }],
      'no-nested-ternary': 'error',
      'no-else-return': 'error',
      'no-lonely-if': 'error',
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'max-params': ['error', 5],
      // Callback pyramids (route handler → wrapper → map → filter …): extract a named helper.
      'max-nested-callbacks': ['error', 3],
      // Type-aware bug catchers cherry-picked from recommendedTypeChecked/strictTypeChecked —
      // the ones that don't depend on Express's untyped req.body. All at zero violations.
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/no-deprecated': 'error',
      '@typescript-eslint/no-for-in-array': 'error',
      '@typescript-eslint/no-implied-eval': 'error',
      '@typescript-eslint/no-array-delete': 'error',
      '@typescript-eslint/no-mixed-enums': 'error',
      '@typescript-eslint/no-redundant-type-constituents': 'error',
      '@typescript-eslint/no-duplicate-type-constituents': 'error',
      '@typescript-eslint/no-unnecessary-type-parameters': 'error',
      '@typescript-eslint/no-meaningless-void-operator': 'error',
      '@typescript-eslint/prefer-return-this-type': 'error',
      '@typescript-eslint/prefer-reduce-type-parameter': 'error',
      '@typescript-eslint/no-misused-spread': 'error',
      '@typescript-eslint/no-unnecessary-type-assertion': 'error',
      // Relies on tsconfig's noUncheckedIndexedAccess: without it, `rows[0]` is typed as always
      // defined and this rule would flag real `if (!row)` guards as dead code.
      '@typescript-eslint/no-unnecessary-condition': 'error',
      // `.catch((err) => …)` gets `err: any` by default; this makes it `unknown`, matching what
      // `strict`'s useUnknownInCatchVariables already does for try/catch.
      '@typescript-eslint/use-unknown-in-catch-callback-variable': 'error',
      // Correctness. All at zero violations.
      'no-param-reassign': 'error',
      'no-return-assign': 'error',
      'array-callback-return': 'error',
      'no-template-curly-in-string': 'error',
      'no-self-compare': 'error',
      'no-sequences': 'error',
      'no-unreachable-loop': 'error',
      'no-constructor-return': 'error',
      radix: 'error',
      'no-eval': 'error',
      'no-new-func': 'error',
      'default-case-last': 'error',
      'guard-for-in': 'error',
      // Readability. All at zero violations.
      '@typescript-eslint/prefer-readonly': 'error',
      '@typescript-eslint/prefer-includes': 'error',
      '@typescript-eslint/prefer-string-starts-ends-with': 'error',
      '@typescript-eslint/prefer-find': 'error',
      '@typescript-eslint/prefer-for-of': 'error',
      '@typescript-eslint/no-unnecessary-template-expression': 'error',
      '@typescript-eslint/default-param-last': 'error',
      '@typescript-eslint/no-extraneous-class': 'error',
      '@typescript-eslint/unified-signatures': 'error',
      '@typescript-eslint/consistent-indexed-object-style': 'error',
      'object-shorthand': 'error',
      'prefer-template': 'error',
      'no-useless-return': 'error',
      'no-useless-rename': 'error',
      'no-useless-concat': 'error',
      'no-useless-computed-key': 'error',
      'no-unneeded-ternary': 'error',
      'logical-assignment-operators': 'error',
      '@typescript-eslint/prefer-optional-chain': 'error',
      '@typescript-eslint/no-unnecessary-type-arguments': 'error',
      // File-size backstop alongside max-lines-per-function; every source file is under it.
      'max-lines': ['error', { max: 400, skipBlankLines: true, skipComments: true }],
    },
  },
  {
    // Complexity/simplification rules from SonarJS, source files only. cognitive-complexity is the
    // metric Qlty's "function complexity" smell uses (it weighs nesting, unlike cyclomatic
    // `complexity` above), so this catches that review finding locally before a push.
    files: ['src/**/*.ts'],
    ignores: ['src/**/*.test.ts', 'src/test-utils/**/*.ts'],
    plugins: { sonarjs },
    rules: {
      'sonarjs/cognitive-complexity': ['error', 15],
      'sonarjs/no-identical-functions': 'error',
      'sonarjs/no-collapsible-if': 'error',
      'sonarjs/no-inverted-boolean-check': 'error',
      'sonarjs/no-redundant-boolean': 'error',
      'sonarjs/no-redundant-jump': 'error',
      'sonarjs/no-small-switch': 'error',
      'sonarjs/no-nested-switch': 'error',
      'sonarjs/max-switch-cases': 'error',
      'sonarjs/no-nested-conditional': 'error',
      'sonarjs/no-nested-template-literals': 'error',
      'sonarjs/no-gratuitous-expressions': 'error',
      'sonarjs/no-all-duplicated-branches': 'error',
      'sonarjs/no-duplicated-branches': 'error',
      'sonarjs/no-identical-conditions': 'error',
      'sonarjs/prefer-single-boolean-return': 'error',
      'sonarjs/prefer-immediate-return': 'error',
    },
  },
  {
    // Mocks legitimately lean on `any` throughout this codebase's test suites
    // (e.g. stubbing Express req/res) — that's a deliberate convention, not debt.
    files: ['src/**/*.test.ts', 'src/test-utils/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      'no-console': 'off',
      complexity: 'off',
      // Test files legitimately use long describe/it callbacks, deep nesting and async mocks
      // without awaits, so the structure/async rules above apply to source files only.
      '@typescript-eslint/switch-exhaustiveness-check': 'off',
      '@typescript-eslint/only-throw-error': 'off',
      '@typescript-eslint/prefer-promise-reject-errors': 'off',
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/return-await': 'off',
      '@typescript-eslint/no-unnecessary-boolean-literal-compare': 'off',
      'max-depth': 'off',
      'max-lines-per-function': 'off',
      'no-nested-ternary': 'off',
      'no-else-return': 'off',
      'no-lonely-if': 'off',
      eqeqeq: 'off',
      'max-params': 'off',
      'max-nested-callbacks': 'off',
      // Tests await sync mocks/handlers defensively (harmless, and robust to a handler later
      // going async), build ad-hoc mock classes/generics, and run long — none of which the
      // source-file rules above are aimed at.
      '@typescript-eslint/await-thenable': 'off',
      '@typescript-eslint/no-meaningless-void-operator': 'off',
      '@typescript-eslint/no-extraneous-class': 'off',
      '@typescript-eslint/no-unnecessary-type-parameters': 'off',
      '@typescript-eslint/no-redundant-type-constituents': 'off',
      '@typescript-eslint/prefer-readonly': 'off',
      'prefer-template': 'off',
      'max-lines': 'off',
      // Tests cast mocks (`as any`, `as ReturnType<…>`) deliberately for readability.
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
      '@typescript-eslint/no-unnecessary-condition': 'off',
    },
  },
  {
    // CLAUDE.md's "Import DB functions from src/db.ts only, never src/db/* directly" is
    // otherwise enforced only by convention/comment — db.ts wraps some src/db/* write
    // functions with withInvalidation() for cache-invalidation side effects, and a direct
    // import bypasses that silently. src/db/** itself is exempt (submodules import each
    // other internally) and test files keep their existing documented exception.
    files: ['src/**/*.ts'],
    ignores: ['src/db.ts', 'src/db/**', 'src/**/*.test.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [DB_MODULE_IMPORT] }],
      'no-restricted-syntax': ['error', ...RESTRICTED_DB_SYNTAX],
    },
  },
  {
    // The layers under the web panel don't import from it (#1690). ESLint replaces a rule's options when
    // two blocks match a file, so this one repeats the src/db/* restriction above for the files that have it.
    files: BELOW_WEB_FILES,
    ignores: ['src/**/*.test.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [DB_MODULE_IMPORT, WEB_IMPORT] }],
      'no-restricted-syntax': ['error', ...RESTRICTED_WEB_SYNTAX, ...RESTRICTED_DB_SYNTAX],
    },
  },
  {
    // The DB layer's own modules import each other, so only the web restriction applies to them.
    files: ['src/db.ts', 'src/db/**/*.ts'],
    ignores: ['src/**/*.test.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [WEB_IMPORT] }],
      // Replaces the block above's options, which also restrict src/db/*.
      'no-restricted-syntax': ['error', ...RESTRICTED_WEB_SYNTAX],
    },
  },
  {
    // CLAUDE.md "Docstrings": every function needs a JSDoc comment, and a stale one is worse
    // than none. require-jsdoc covers function declarations, methods, and module-level arrow/
    // function expressions; concise inline callbacks are exempt per CLAUDE.md, and constructors
    // are covered by their class's JSDoc. Test files are exempt too.
    files: ['src/**/*.ts'],
    ignores: ['src/**/*.test.ts'],
    plugins: { jsdoc },
    settings: { jsdoc: { mode: 'typescript' } },
    rules: {
      'jsdoc/require-jsdoc': ['error', {
        publicOnly: false,
        checkConstructors: false,
        require: { FunctionDeclaration: true, MethodDefinition: true },
        // Module-level arrow/function expressions only (plain or exported `const x = () => …`);
        // small closures declared inside a function body count as inline callbacks.
        contexts: [
          'Program > VariableDeclaration > VariableDeclarator > ArrowFunctionExpression',
          'Program > VariableDeclaration > VariableDeclarator > FunctionExpression',
          'Program > ExportNamedDeclaration > VariableDeclaration > VariableDeclarator > ArrowFunctionExpression',
          'Program > ExportNamedDeclaration > VariableDeclaration > VariableDeclarator > FunctionExpression',
        ],
      }],
      'jsdoc/check-param-names': ['error', { checkDestructured: false }],
      'jsdoc/check-tag-names': 'error',
      // Types live in the TypeScript signature; a JSDoc {type} would just drift from it.
      'jsdoc/no-types': 'error',
    },
  },
  {
    // The same Docstrings rule for the panel's browser scripts (no TypeScript, so JSDoc may carry types).
    files: ['public/**/*.js'],
    ignores: ['public/vendor/**'],
    plugins: { jsdoc },
    rules: {
      'jsdoc/require-jsdoc': ['error', {
        publicOnly: false,
        require: { FunctionDeclaration: true, MethodDefinition: true },
        contexts: [
          'Program > VariableDeclaration > VariableDeclarator > ArrowFunctionExpression',
          'Program > VariableDeclaration > VariableDeclarator > FunctionExpression',
        ],
      }],
      'jsdoc/check-param-names': ['error', { checkDestructured: false }],
      'jsdoc/check-tag-names': 'error',
    },
  },
  {
    // CLAUDE.md "Docstrings": the JSDoc also says what each parameter is and what the function
    // returns, in src/ and the public/ browser scripts alike. A destructured parameter needs only its
    // root `@param`.
    files: ['public/**/*.js', 'src/**/*.ts'],
    ignores: ['public/vendor/**', 'src/**/*.test.ts'],
    plugins: { jsdoc },
    rules: {
      'jsdoc/require-param': ['error', { checkDestructured: false }],
      'jsdoc/require-param-description': 'error',
      'jsdoc/require-returns': 'error',
      'jsdoc/require-returns-description': 'error',
    },
  },
  {
    // A stray `.only`/`.skip` or an assertion-free test silently weakens CI.
    files: ['src/**/*.test.ts'],
    plugins: { vitest },
    rules: {
      ...vitest.configs.recommended.rules,
      'vitest/no-disabled-tests': 'error',
      // Count shared assertion helpers (e.g. server.test.ts's expectExactThreshold) as assertions.
      'vitest/expect-expect': ['error', { assertFunctionNames: ['expect*'] }],
      // Off: this codebase deliberately creates `expect(p).rejects…` before advancing fake
      // timers and awaits it afterwards, which valid-expect can't distinguish from a missing await.
      'vitest/valid-expect': 'off',
    },
  },
  {
    // Not part of tsconfig.json's `include` (src/**/*), so lint them without type info.
    files: ['vitest.config.mts', 'vitest.db.config.mts', 'vitest.scripts.config.mts'],
    languageOptions: {
      globals: { ...globals.node },
      parserOptions: {
        projectService: false,
      },
    },
  },
  {
    // Developer tooling bundled with Claude Code skills (e.g. .claude/skills/ui-check/render.mjs):
    // Node ES modules, run directly via `node`, never shipped. Same docstring rules as src/.
    files: ['.claude/**/*.mjs'],
    languageOptions: {
      sourceType: 'module',
      globals: { ...globals.node },
    },
    plugins: { jsdoc },
    rules: {
      'jsdoc/require-jsdoc': ['error', { publicOnly: false, require: { FunctionDeclaration: true } }],
      'jsdoc/require-param': ['error', { checkDestructured: false }],
      'jsdoc/require-param-description': 'error',
      'jsdoc/require-returns': 'error',
      'jsdoc/require-returns-description': 'error',
      'jsdoc/check-param-names': ['error', { checkDestructured: false }],
    },
  },
  {
    // Plain CommonJS CLI scripts, run directly via `node` — not part of the src/**/*.ts
    // TypeScript program, so they need their own Node globals instead of tsconfig's.
    files: ['scripts/**/*.js'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: {
        require: 'readonly',
        module: 'readonly',
        process: 'readonly',
        console: 'readonly',
        __dirname: 'readonly',
      },
    },
  },
);
