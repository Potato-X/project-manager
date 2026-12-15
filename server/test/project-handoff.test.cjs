const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const yaml = require('js-yaml');
const { prepareBackendHandoff } = require('../dist/ai/project-handoff');
const { parsePlan } = require('../dist/ai/project-files');
const { projectZip } = require('../dist/ai/project-zip');
const { inflateRawSync } = require('node:zlib');

function fixture(scope = 'backend', database = 'sqlite') {
  const backend = scope === 'fullstack' ? 'backend/' : '';
  const dependencies = Object.fromEntries(['@nestjs/core', '@nestjs/common', '@nestjs/platform-express', 'reflect-metadata', 'rxjs', 'class-validator', 'class-transformer'].map(name => [name, '1.0.0']));
  Object.assign(dependencies, database === 'sqlite' ? { typeorm: '0.3.22', 'better-sqlite3': '11.8.1' } : { typeorm: '0.3.22', pg: '8.0.0' });
  const source = {
    'package.json': JSON.stringify({
      scripts: { dev: 'ts-node src/main.ts', build: 'tsc', start: 'node dist/main.js', 'db:migrate': 'typeorm-ts-node-commonjs migration:run -d src/database/data-source.ts', 'db:migrate:show': 'typeorm-ts-node-commonjs migration:show -d src/database/data-source.ts' },
      engines: { node: '>=22.0.0' }, dependencies,
    }),
    '.env.example': database === 'sqlite' ? 'PORT=3100\nDATABASE_PATH=./data/community.sqlite\n' : 'PORT=3100\nDATABASE_HOST=127.0.0.1\nDATABASE_PORT=5432\nDATABASE_USER=app\nDATABASE_PASSWORD=change-me\nDATABASE_NAME=community\n',
    'tsconfig.json': JSON.stringify({ compilerOptions: { experimentalDecorators: true, emitDecoratorMetadata: true } }),
    'src/main.ts': 'export {};',
    'src/app.module.ts': 'export class AppModule {}',
    'src/persons.controller.ts': 'export class PersonsController {}',
    'src/persons.service.ts': '@InjectRepository(Person) private repository: Repository<Person>;',
    'src/database/database.module.ts': 'const connection = TypeOrmModule.forRootAsync({}); await dataSource.initialize();',
    'src/database/data-source.ts': "export default new DataSource({type:'" + (database === 'sqlite' ? 'better-sqlite3' : 'postgres') + "',database:process.env.DATABASE_PATH});",
    'src/database/migrations/1700000000000-create-persons.ts': 'export class CreatePersons1700000000000 {}',
  };
  const files = Object.entries(source).map(([path, content]) => ({ path: backend + path, content }));
  files.push({ path: 'README.md', content: '# 项目原说明\n\n保留业务说明。\n' }, { path: 'API.md', content: '# API\nGET /api/persons' });
  if (backend) files.push(
    { path: 'package.json', content: JSON.stringify({ workspaces: ['frontend', 'backend'], scripts: { dev: 'concurrently', build: 'npm run build --workspaces' } }) },
    { path: 'frontend/package.json', content: JSON.stringify({ scripts: { dev: 'vite', build: 'vite build' }, devDependencies: { vite: '6.0.0' } }) },
    { path: 'frontend/index.html', content: '<div id="app"></div>' },
  );
  return files;
}
const get = (files, path) => files.find(file => file.path === path)?.content;

describe('Backend delivery instructions and pnpm native builds', () => {
  for (const scope of ['backend', 'fullstack']) it('delivers accurate setup instructions and build settings for ' + scope, () => {
    const backend = scope === 'fullstack' ? 'backend/' : '';
    const files = prepareBackendHandoff(fixture(scope), scope);
    const guide = get(files, backend + 'BACKEND_SETUP.md');
    assert.match(guide, /npm install/); assert.match(guide, /pnpm install/);
    assert.match(guide, /DATABASE_PATH/); assert.match(guide, /\.\/data\/community\.sqlite/);
    assert.match(guide, /3100/); assert.match(guide, /database\.module/);
    assert.match(guide, /migrations\/1700000000000-create-persons\.ts/);
    assert.match(guide, /ignoredBuiltDependencies/); assert.match(guide, /neverBuiltDependencies/);
    assert.match(guide, /按空格勾选/); assert.match(guide, /node-gyp/);
    assert.match(guide, /CREATE TABLE checks/); assert.match(guide, /重启/);
    assert.ok(guide.includes(scope === 'fullstack' ? 'pnpm --dir backend run db:migrate' : 'pnpm run db:migrate'));
    assert.ok(guide.includes(scope === 'fullstack' ? 'npm run db:migrate --workspace backend' : 'npm run db:migrate'));
    assert.ok(guide.includes(scope === 'fullstack' ? 'pnpm --dir backend rebuild better-sqlite3' : 'pnpm rebuild better-sqlite3'));
    assert.ok(guide.includes(scope === 'fullstack' ? 'npm rebuild better-sqlite3 --workspace backend' : 'npm rebuild better-sqlite3'));
    assert.ok(guide.includes(scope === 'fullstack' ? '(../API.md)' : '(API.md)'));
    assert.ok(guide.includes(scope === 'fullstack' ? '(../SPROUT_TEST_REPORT.md)' : '(SPROUT_TEST_REPORT.md)'));
    const config = yaml.load(get(files, 'pnpm-workspace.yaml'));
    assert.ok(config.onlyBuiltDependencies.includes('better-sqlite3'));
    assert.deepEqual(config.packages, backend ? ['frontend', 'backend'] : []);
    assert.ok(get(files, 'README.md').includes('(' + backend + 'BACKEND_SETUP.md)'));
    assert.match(get(files, 'README.md'), /保留业务说明/);
  });

  it('removes conflicting root and nested exclusions, preserving other workspace settings', () => {
    const files = fixture('fullstack');
    files.push(
      { path: 'pnpm-workspace.yaml', content: "packages: ['tools/*']\nignoredBuiltDependencies: [better-sqlite3, fsevents]\nonlyBuiltDependencies: [sharp]\ncatalog:\n  vue: ^3.5.0\n" },
      { path: 'backend/pnpm-workspace.yaml', content: "packages: []\nneverBuiltDependencies: [better-sqlite3, fsevents]\n" },
    );
    const pkg = files.find(file => file.path === 'backend/package.json');
    pkg.content = JSON.stringify({ ...JSON.parse(pkg.content), pnpm: { ignoredBuiltDependencies: ['better-sqlite3'], overrides: { test: '1.0.0' } } });
    const output = prepareBackendHandoff(files, 'fullstack');
    const root = yaml.load(get(output, 'pnpm-workspace.yaml'));
    const nested = yaml.load(get(output, 'backend/pnpm-workspace.yaml'));
    assert.deepEqual(root.packages, ['tools/*', 'frontend', 'backend']);
    assert.deepEqual(root.catalog, { vue: '^3.5.0' });
    assert.ok(root.onlyBuiltDependencies.includes('sharp'));
    assert.deepEqual(root.ignoredBuiltDependencies, ['fsevents']);
    assert.equal(nested.neverBuiltDependencies, undefined);
    assert.deepEqual(nested.ignoredBuiltDependencies, ['fsevents']);
    assert.ok(nested.onlyBuiltDependencies.includes('better-sqlite3'));
    const updated = JSON.parse(get(output, 'backend/package.json')).pnpm;
    assert.equal(updated.ignoredBuiltDependencies, undefined);
    assert.equal(updated.overrides.test, '1.0.0');
    assert.ok(updated.onlyBuiltDependencies.includes('better-sqlite3'));
  });

  it('updates stale instructions on iteration without duplicating links or losing later README edits', () => {
    const initial = prepareBackendHandoff(fixture(), 'backend');
    initial.find(file => file.path === 'README.md').content += '\n## 后续功能\n\n新增功能说明。\n';
    const pkg = initial.find(file => file.path === 'package.json');
    pkg.content = JSON.stringify({ ...JSON.parse(pkg.content), scripts: { dev: 'new-dev', build: 'new-build', 'db:migrate': 'new-migration' } });
    const updated = prepareBackendHandoff(initial, 'backend');
    assert.match(get(updated, 'BACKEND_SETUP.md'), /new-migration/);
    assert.equal((get(updated, 'README.md').match(/<!-- sprout:backend-setup -->/g) || []).length, 1);
    assert.match(get(updated, 'README.md'), /新增功能说明/);
    assert.deepEqual(prepareBackendHandoff(updated, 'backend'), updated);
  });

  it('rejects a SQLite ORM project missing migrations or its executable migrate script', () => {
    const files = fixture();
    assert.throws(() => prepareBackendHandoff(files.filter(file => !file.path.includes('/migrations/')), 'backend'), /迁移/);
    const pkg = files.find(file => file.path === 'package.json');
    const value = JSON.parse(pkg.content); delete value.scripts['db:migrate']; pkg.content = JSON.stringify(value);
    assert.throws(() => prepareBackendHandoff(files, 'backend'), /db:migrate/);
  });

  it('does not invent SQLite configuration or native permissions for PostgreSQL', () => {
    const files = prepareBackendHandoff(fixture('backend', 'postgres'), 'backend');
    const guide = get(files, 'BACKEND_SETUP.md');
    assert.match(guide, /DATABASE_HOST/); assert.match(guide, /5432/);
    assert.match(guide, /先启动数据库服务/);
    assert.doesNotMatch(guide, /本版本使用 SQLite/);
    assert.equal(yaml.load(get(files, 'pnpm-workspace.yaml')).onlyBuiltDependencies, undefined);
  });

  it('fails invalid YAML and conflicting paths with actionable errors', () => {
    const files = fixture();
    assert.throws(() => prepareBackendHandoff([...files, { path: 'pnpm-workspace.yaml', content: 'packages: [' }], 'backend'), /YAML/);
    assert.throws(() => prepareBackendHandoff([...files, { path: 'backend_setup.md', content: 'conflict' }], 'backend'), /大小写冲突/);
  });

  it('leaves frontend-only delivery unchanged', () => {
    const files = [{ path: 'package.json', content: '{}' }];
    assert.equal(prepareBackendHandoff(files, 'frontend'), files);
  });

  it('includes the operator guide and pnpm permissions in the actual downloadable ZIP', () => {
    const files = prepareBackendHandoff(fixture('fullstack'), 'fullstack');
    const archive = projectZip('community', files);
    const unpacked = {};
    let offset = 0;
    while (archive.readUInt32LE(offset) === 0x04034b50) {
      const bytes = archive.readUInt32LE(offset + 18);
      const nameLength = archive.readUInt16LE(offset + 26);
      const extraLength = archive.readUInt16LE(offset + 28);
      const start = offset + 30 + nameLength + extraLength;
      const name = archive.subarray(offset + 30, offset + 30 + nameLength).toString('utf8');
      unpacked[name] = inflateRawSync(archive.subarray(start, start + bytes)).toString('utf8');
      offset = start + bytes;
    }
    assert.equal(unpacked['community/backend/BACKEND_SETUP.md'], get(files, 'backend/BACKEND_SETUP.md'));
    assert.ok(yaml.load(unpacked['community/pnpm-workspace.yaml']).onlyBuiltDependencies.includes('better-sqlite3'));
    assert.match(unpacked['community/README.md'], /backend\/BACKEND_SETUP\.md/);
    assert.ok(!Object.keys(unpacked).some(path => path.endsWith('.sqlite')));
  });

  it('keeps delivery files eligible for further iterations beyond the former file limit', () => {
    const files = fixture();
    while (files.length < 40) files.push({path:'src/extra-' + files.length + '.ts',content:'export {};'});
    const prepared = prepareBackendHandoff(files, 'backend');
    const plan = {name:'community',architecture:'NestJS + SQLite',files:prepared.map(file=>({path:file.path,purpose:'保留项目源码及操作说明'}))};
    assert.equal(plan.files.length, 42);
    assert.equal(parsePlan(JSON.stringify(plan), 'backend').files.length, 42);
    const expanded = {...plan,files:[...plan.files,...Array.from({length:100},(_,i)=>({path:`src/extra-next-${i}.ts`,purpose:'新增功能模块'}))]};
    assert.equal(parsePlan(JSON.stringify(expanded),'backend').files.length,142);
  });
});
