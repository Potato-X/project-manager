const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { localModuleReferences } = require('../dist/ai/project-imports');
const { validateProject } = require('../dist/ai/project-files');

const file = (content, path = 'tests/persistence.spec.ts') => ({ path, content });
function fixture(extra = []) {
  return [
    file(JSON.stringify({ scripts: { dev: 'vite', build: 'vite build' } }), 'package.json'),
    file('# 项目', 'README.md'),
    file('<script type="module" src="/src/main.ts"></script>', 'index.html'),
    file('export {};', 'src/main.ts'),
    ...extra,
  ];
}

describe('Local module reference validation', () => {
  it('does not resolve a child process script relative to its containing test file', () => {
    const test = file([
      "import { execFileSync } from 'node:child_process';",
      "const backendRoot = '/isolated-project/backend';",
      'const code = `',
      "  const { options } = require('./src/database/database.options');",
      "  const { Initial } = require('./src/database/migrations/initial');",
      "  const { AppModule } = require('./src/app.module');",
      '`;',
      "execFileSync(process.execPath, ['-e', code], { cwd: backendRoot });",
    ].join('\n'));
    const files = fixture([test,
      file('export const options = {};', 'backend/src/database/database.options.ts'),
      file('export class Initial {}', 'backend/src/database/migrations/initial.ts'),
      file('export class AppModule {}', 'backend/src/app.module.ts'),
    ]);
    assert.deepEqual(localModuleReferences(test), []);
    assert.doesNotThrow(() => validateProject(files));
  });

  it('ignores import-like examples in strings, templates, comments and regular expressions', () => {
    const source = [
      '// import helper from "./commented";',
      '/* export * from "./block-comment"; require("./commented-require"); */',
      'const example = "require(\'./quoted\')";',
      'const template = `from "./template"; import("./template-import");`;',
      'const raw = String.raw`require("./raw-code")`;',
      'const pattern = /require(".missing")/;',
      'const unrelated = loader("./not-a-module");',
      'const object = { from: "./property" };',
    ].join('\n');
    assert.deepEqual(localModuleReferences(file(source)), []);
    assert.doesNotThrow(() => validateProject(fixture([file(source)])));
  });

  it('finds real imports, exports, CommonJS references, import types and literal dynamic imports', () => {
    const source = [
      'import "./side-effect";',
      'import { value } from "./static";',
      'export * from "../shared";',
      'export type { Model } from "./model";',
      'const dynamic = import(`./dynamic`);',
      'const common = require("./common");',
      'const resolved = require.resolve("./resolved");',
      'import legacy = require("./legacy");',
      'type Data = import("./data").Data;',
      'const external = import("node:fs");',
    ].join('\n');
    assert.deepEqual(localModuleReferences(file(source)),
      ['./side-effect', './static', '../shared', './model', './dynamic', './common', './resolved', './legacy', './data']
        .map((path, index) => ({ path, line: index + 1 })));
  });

  it('still checks an executable import in a template interpolation', () => {
    const source = 'const text = `example require("./ignored") ${require("./real-missing")}`;';
    assert.deepEqual(localModuleReferences(file(source)), [{ path: './real-missing', line: 1 }]);
    assert.throws(() => validateProject(fixture([file(source)])), error =>
      error.code === 'INVALID_PROJECT' && error.message.includes('tests/persistence.spec.ts:1') && error.message.includes('tests/real-missing'));
  });

  it('reports the actual source file, line and missing path without source text or query credentials', () => {
    const source = '\n// ignored example\nimport { model } from "./missing?token=sk-private-do-not-return";\n';
    assert.throws(() => validateProject(fixture([file(source)])), error =>
      error.code === 'INVALID_PROJECT' && error.message.includes('tests/persistence.spec.ts:3') && error.message.includes('tests/missing') && !error.message.includes('sk-private'));
    assert.throws(() => validateProject(fixture([file('import "../../outside?token=sk-private";') ])), error =>
      error.message.includes('超出项目目录') && !error.message.includes('sk-private') && !error.message.includes('../../outside'));
  });

  it('validates Vue script blocks while ignoring template text and script string examples', () => {
    const component = file([
      '<template><p>from "./template-example"</p></template>',
      '<script setup lang="ts">',
      'import { ref } from "vue";',
      'import { helper } from "./helper";',
      'const sample = `require("./embedded")`;',
      '</script>',
      '<style>',
      '@import "./theme.css";',
      '.note::before { content: \'@import "./example.css";\'; }',
      '</style>',
    ].join('\n'), 'src/App.vue');
    assert.deepEqual(localModuleReferences(component), [{ path: './helper', line: 4 }, { path: './theme.css', line: 8 }]);
    const files = fixture([component, file('export const helper = 1;', 'src/helper.ts'), file('body {}', 'src/theme.css')]);
    assert.doesNotThrow(() => validateProject(files));
    assert.throws(() => validateProject(files.filter(file => file.path !== 'src/helper.ts')), /src\/App.vue:4.*src\/helper/);
  });

  it('validates CSS imports without interpreting comments or content strings as imports', () => {
    const css = file([
      '/* @import "./comment.css"; */',
      '.note::before { content: \'@import "./example.css";\'; }',
      '@import "./theme.css";',
      '@import url("./layout.css");',
      '@import url(./colors.css);',
      '@import "https://example.test/external.css";',
    ].join('\n'), 'src/style.css');
    assert.deepEqual(localModuleReferences(css), [{ path: './theme.css', line: 3 }, { path: './layout.css', line: 4 }, { path: './colors.css', line: 5 }]);
    assert.throws(() => validateProject(fixture([css])), /src\/style.css:3.*src\/theme.css/);
  });

  it('recognizes TSX code and compiled extension mappings while keeping real missing dependencies blocked', () => {
    const component = file('import { value } from "./value.js"; export const App = () => <div>{value}</div>;', 'src/App.tsx');
    const mjs = file('import { value } from "./esm.mjs";', 'src/entry.mts');
    const cjs = file('const value = require("./common.cjs");', 'src/entry.cts');
    const files = fixture([component, mjs, cjs,
      file('export const value = 1;', 'src/value.ts'),
      file('export const value = 2;', 'src/esm.mts'),
      file('export const value = 3;', 'src/common.cts'),
    ]);
    assert.doesNotThrow(() => validateProject(files));
    assert.throws(() => validateProject(files.filter(file => file.path !== 'src/esm.mts')), /src\/entry.mts:1.*src\/esm.mjs/);
  });

  it('still blocks missing HTML entry points and reports their location', () => {
    const files = fixture().map(file => file.path === 'index.html' ? { ...file, content: '\n<script src="/src/not-generated.ts"></script>' } : file);
    assert.throws(() => validateProject(files), /index.html:2.*src\/not-generated.ts/);
  });
});
