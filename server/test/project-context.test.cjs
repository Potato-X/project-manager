const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { contextFiles, writingContext } = require('../dist/ai/project-context');

describe('Project iteration source context', () => {
  it('uses the latest generated content once, preserves other files and excludes the full target and deleted files', () => {
    const previous = [
      { path: 'src/target.ts', content: 'FULL_PREVIOUS_TARGET' },
      { path: 'src/model.ts', content: 'OLD_MODEL' },
      { path: 'package.json', content: 'DEPENDENCIES' },
      { path: 'src/deleted.ts', content: 'DELETED_SOURCE' },
    ];
    const generated = [{ path: 'src/model.ts', content: 'NEW_MODEL' }, { path: 'src/new.ts', content: 'NEW_FILE' }];
    const files = writingContext(previous, generated, ['src/target.ts', 'src/model.ts', 'package.json', 'src/new.ts'], 'src/target.ts');
    assert.equal(files.length, 3);
    assert.equal(files.find(file => file.path === 'src/model.ts').content, 'NEW_MODEL');
    assert.equal(files.find(file => file.path === 'package.json').content, 'DEPENDENCIES');
    assert.equal(files.find(file => file.path === 'src/new.ts').content, 'NEW_FILE');
    assert.ok(files.every(file => !file.omitted));
    assert.equal(previous[1].content, 'OLD_MODEL', 'baseline is never mutated');
  });

  it('bounds the combined context and retains explicit omission metadata for every dependency', () => {
    const previous = Array.from({ length: 60 }, (_, i) => ({ path: 'src/file' + i + '.ts', content: String(i).repeat(20000) }));
    const generated = [{ path: 'src/file59.ts', content: 'LATEST_SOURCE' }];
    const files = writingContext(previous, generated, previous.map(file => file.path), 'src/file0.ts');
    assert.equal(files.length, 59);
    assert.ok(files.reduce((size, file) => size + file.content.length, 0) <= 180000);
    assert.ok(files.every(file => file.content.length <= 10000));
    assert.equal(files[0].content, 'LATEST_SOURCE', 'new contracts take priority');
    assert.equal(files.at(-1).content, '');
    assert.equal(files.at(-1).omitted, true);
  });

  it('retains complete small contexts for initial generation and flags only real truncation', () => {
    const generated = [{ path: 'package.json', content: '{}' }, { path: 'src/main.ts', content: 'main' }];
    assert.deepEqual(writingContext([], generated, generated.map(file => file.path), 'README.md'),
      generated.map(file => ({ ...file, omitted: false })));
    assert.deepEqual(contextFiles([{path:'long.ts',content:'a'.repeat(10001)}]), [{path:'long.ts',content:'a'.repeat(10000),omitted:true}]);
  });
});
