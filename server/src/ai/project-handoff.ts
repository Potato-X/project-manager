import { posix } from 'node:path';
import { type GenerationScope, type ProjectFile } from './generation.types';
import { parseObject, validateProject } from './project-files';
import { AiProviderError } from './ai-provider.error';

const yaml = require('js-yaml') as {
  load: (text: string) => unknown;
  dump: (value: unknown, options?: Record<string, unknown>) => string;
};

export const BACKEND_SETUP_FILE = 'BACKEND_SETUP.md';
const nativeNames = ['better-sqlite3', 'sqlite3', 'bcrypt', 'argon2', 'sharp', '@swc/core', 'canvas', 'esbuild'];
const fail = (message: string): never => { throw new AiProviderError('INVALID_PROJECT', message); };
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const tick = String.fromCharCode(96);
const code = (value: string) => tick + value + tick;
const block = (text: string, language = 'powershell') => tick.repeat(3) + language + '\n' + text + '\n' + tick.repeat(3);
const escape = (value: string) => value.replace(/\|/g, '\\|').replace(/[\r\n]/g, ' ');

function list(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) return fail('pnpm 构建配置必须使用字符串列表，请检查生成的工作区配置。');
  return value;
}

function permitNativeBuilds(config: Record<string, unknown>, required: string[]) {
  if (!required.length) return;
  const needed = (entry: string) => required.some(name => entry === name || entry.startsWith(name + '@'));
  const allowed = [...new Set([...list(config.onlyBuiltDependencies), ...required])];
  // onlyBuiltDependencies and neverBuiltDependencies cannot coexist in pnpm 10.
  // Preserve unrelated exclusions as ignored entries under the explicit allowlist.
  const ignored = [...new Set([...list(config.ignoredBuiltDependencies), ...list(config.neverBuiltDependencies)])].filter(name => !needed(name));
  config.onlyBuiltDependencies = allowed;
  delete config.neverBuiltDependencies;
  if (ignored.length) config.ignoredBuiltDependencies = ignored;
  else delete config.ignoredBuiltDependencies;
}

function workspace(content: string): Record<string, unknown> {
  try {
    const parsed = yaml.load(content);
    if (record(parsed)) return parsed;
  } catch { /* Do not include model content in an error response. */ }
  return fail('生成的 pnpm-workspace.yaml 无法解析，请修正工作区 YAML 后重试。');
}

function scriptsOf(pkg: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(record(pkg.scripts) ? pkg.scripts : {})
    .filter((entry): entry is [string, string] => /^[a-zA-Z0-9:_-]+$/.test(entry[0]) && typeof entry[1] === 'string' && !!entry[1].trim()));
}

/** Assemble delivery files from the actual manifests and source, without another model call. */
export function prepareBackendHandoff(source: ProjectFile[], scope: GenerationScope): ProjectFile[] {
  if (scope === 'frontend') return source;
  const files = new Map(source.map(file => [file.path, { ...file }]));
  const backend = scope === 'fullstack' ? 'backend/' : '';
  const guidePath = backend + BACKEND_SETUP_FILE;
  for (const file of files.values()) {
    if (file.path.toLowerCase() === guidePath.toLowerCase() && file.path !== guidePath) {
      return fail('项目包含与后端操作文档大小写冲突的路径，请修正文件规划。');
    }
  }
  const manifests = [...files.values()].filter(file => posix.basename(file.path) === 'package.json')
    .map(file => ({ file, pkg: parseObject(file.content) }));
  const backendPkg = manifests.find(item => item.file.path === backend + 'package.json')?.pkg;
  if (!backendPkg) return fail('无法生成后端说明：缺少后端 package.json。');
  const dependencies = new Set(manifests.flatMap(({ pkg }) => ['dependencies', 'devDependencies', 'optionalDependencies']
    .flatMap(key => record(pkg[key]) ? Object.keys(pkg[key]) : [])));
  const required = nativeNames.filter(name => dependencies.has(name));
  if (dependencies.has('vite') || dependencies.has('tsup')) required.push('esbuild');
  const native = [...new Set(required)];

  for (const { file, pkg } of manifests) {
    if (!record(pkg.pnpm)) continue;
    const before = JSON.stringify(pkg.pnpm);
    permitNativeBuilds(pkg.pnpm, native);
    if (before !== JSON.stringify(pkg.pnpm)) files.set(file.path, { path: file.path, content: JSON.stringify(pkg, null, 2) + '\n' });
  }
  for (const file of files.values()) {
    if (posix.basename(file.path) !== 'pnpm-workspace.yaml') continue;
    const config = workspace(file.content);
    permitNativeBuilds(config, native);
    files.set(file.path, { path: file.path, content: yaml.dump(config, { lineWidth: 120, noRefs: true }) });
  }
  const rootWorkspace = files.get('pnpm-workspace.yaml');
  const config = rootWorkspace ? workspace(rootWorkspace.content) : {};
  const packages = list(config.packages);
  config.packages = [...new Set([...packages, ...(scope === 'fullstack' ? ['frontend', 'backend'] : [])])];
  permitNativeBuilds(config, native);
  files.set('pnpm-workspace.yaml', { path: 'pnpm-workspace.yaml', content: yaml.dump(config, { lineWidth: 120, noRefs: true }) });

  const backendFiles = [...files.values()].filter(file => file.path.startsWith(backend) && /\.(?:ts|js|sql|prisma)$/.test(file.path));
  const scripts = scriptsOf(backendPkg);
  const migrationFiles = backendFiles.filter(file => /(?:^|\/)migrations?\/.+\.(?:[cm]?[jt]s|sql)$/.test(file.path));
  const sqlite = dependencies.has('better-sqlite3') || dependencies.has('sqlite3') ||
    backendFiles.some(file => /type\s*:\s*['"](?:better-sqlite3|sqlite)['"]/.test(file.content));
  const backendDeps = record(backendPkg.dependencies) ? backendPkg.dependencies : {};
  if (sqlite && backendDeps.typeorm && (!scripts['db:migrate'] || !migrationFiles.length)) {
    return fail('SQLite + TypeORM 后端必须提供 db:migrate 命令及版本化迁移文件，不能仅依赖自动同步建表。');
  }
  const guide = backendGuide([...files.values()], scope, backendPkg, scripts, sqlite, native);
  files.set(guidePath, { path: guidePath, content: guide });
  const readme = files.get('README.md');
  if (readme) {
    const marker = '<!-- sprout:backend-setup -->';
    const end = '<!-- /sprout:backend-setup -->';
    const snippet = marker + '\n## 后端安装与数据库\n\n依赖安装、环境配置、数据库初始化、连接代码位置及常见问题见 [后端操作说明](' + guidePath + ')。\n' + end;
    const previous = /<!-- sprout:backend-setup -->[\s\S]*?<!-- \/sprout:backend-setup -->/;
    files.set('README.md', { path: 'README.md', content: previous.test(readme.content)
      ? readme.content.replace(previous, snippet)
      : readme.content.trimEnd() + '\n\n' + snippet + '\n' });
  }
  const result = [...files.values()];
  validateProject(result, scope);
  return result;
}

function backendGuide(files: ProjectFile[], scope: GenerationScope, pkg: Record<string, unknown>,
  scripts: Record<string, string>, sqlite: boolean, native: string[]) {
  const backend = scope === 'fullstack' ? 'backend/' : '';
  const relative = (path: string) => posix.relative(backend || '.', path);
  const link = (file: ProjectFile) => '[' + file.path + '](' + relative(file.path) + ')';
  const npm = (script: string) => 'npm run ' + script + (backend ? ' --workspace backend' : '');
  const pnpm = (script: string) => 'pnpm ' + (backend ? '--dir backend ' : '') + 'run ' + script;
  const envFile = files.find(file => file.path === backend + '.env.example');
  const variables = [...(envFile?.content || '').matchAll(/^([A-Z][A-Z0-9_]*)=(.*)$/gm)].map(match => ({ name: match[1]!, value: match[2]!.trim() }));
  const source = files.filter(file => file.path.startsWith(backend + 'src/') && /\.[cm]?[jt]s$/.test(file.path));
  const connections = source.filter(file => /TypeOrmModule\.forRoot|createDatabaseOptions|new DataSource|PrismaClient|MongooseModule\.forRoot|mongoose\.connect/.test(file.content));
  const repositories = source.filter(file => /InjectRepository|InjectModel|PrismaClient/.test(file.content));
  const migrations = files.filter(file => file.path.startsWith(backend) && /(?:^|\/)migrations?\/|schema\.prisma$/.test(file.path));
  const dbScripts = Object.keys(scripts).filter(name => /migrat|^db:|^prisma:/.test(name));
  const initialize = scripts['db:migrate'] ? 'db:migrate' : dbScripts.find(name => !/revert|reset|drop|undo|show|status|generate|create/.test(name) && /migrat|init|deploy|push/.test(name));
  const pathVariable = variables.find(item => /^(?:DATABASE_PATH|SQLITE_PATH|DB_PATH|DATABASE_FILE|SQLITE_DB_PATH)$/.test(item.name));
  const engines = record(pkg.engines) ? pkg.engines : {};
  const sections = [
    '# 后端安装与数据库操作说明',
    '本说明由生成器根据本版本实际文件及 package.json 整理。请从上到下执行；某一步失败时先处理该步错误，再继续。实际构建与测试状态见 [' +
      'SPROUT_TEST_REPORT.md](' + relative('SPROUT_TEST_REPORT.md') + ')，文档存在不代表测试已经通过。',
    '## 1. 命令执行目录与环境',
    '以下命令均在解压后的项目根目录执行，即含根 package.json 和 pnpm-workspace.yaml 的目录。' +
      (backend ? '本说明位于 backend/；如果终端当前在 backend/，请先执行 cd ..。不要在两侧分别安装依赖。' : '本项目根目录同时也是后端目录。'),
    '- Node.js：' + code(typeof engines.node === 'string' ? engines.node : '22 LTS') + '。切换 Node.js 版本后需要重新构建原生依赖。\n' +
      '- npm 与 pnpm 二选一，后续沿用同一个包管理器。pnpm 建议使用 10.x。\n' +
      '- 数据目录需要写入权限；端口及数据库参数以 ' + code(backend + '.env.example') + ' 为准。',
    '## 2. 安装依赖',
    'npm：',
    block('npm install'),
    '或 pnpm（根工作区已包含前后端目录和所需原生依赖的构建许可）：',
    block('pnpm install'),
    native.length ? '本版本需要构建的原生依赖：' + native.map(code).join('、') +
      '。pnpm-workspace.yaml 的 onlyBuiltDependencies 已包含这些包；不要将它们加入 ignoredBuiltDependencies 或 neverBuiltDependencies。不要使用 --ignore-scripts 跳过所需驱动安装。' :
      '本版本未从直接依赖中检测到需要特别配置的原生驱动；依赖仍需正常安装。',
    '## 3. 准备环境配置',
    '在 PowerShell 中复制环境示例；已有 .env 时保留原配置：',
    block("if (!(Test-Path '" + backend + ".env')) { Copy-Item '" + backend + ".env.example' '" + backend + ".env' }"),
    'macOS / Linux：',
    block('if [ ! -f ' + backend + '.env ]; then cp ' + backend + '.env.example ' + backend + '.env; fi', 'sh'),
    variables.length ? '| 配置项 | 本版本示例值 |\n| --- | --- |\n' + variables.map(item =>
      '| ' + code(item.name) + ' | ' + code(escape(item.value).slice(0, 200)) + ' |').join('\n') :
      '本版本环境变量及说明见 ' + (envFile ? link(envFile) : code(backend + '.env.example')) + '。',
    '复制后按本机情况修改数据库连接、端口及前端来源。进程环境变量与配置文件的优先级以配置实现为准。',
    '## 4. 数据库连接在哪里',
    connections.length ? connections.map(file => '- ' + link(file)).join('\n') :
      '请检查后端入口及模块注册，确认持久化配置已接入启动流程；本版本未识别到标准 ORM 连接入口。',
    repositories.length ? '业务通过下列文件中的 Repository / Model / Client 查询和保存数据：\n\n' +
      repositories.slice(0, 8).map(file => '- ' + link(file)).join('\n') : '',
    sqlite ? '本版本使用 SQLite：应用直接打开本地数据库文件，不需要单独安装数据库服务器或填写数据库账号密码。' +
      (pathVariable ? '示例中 ' + code(pathVariable.name) + ' 为 ' + code(pathVariable.value) + '。' : '实际文件路径请查看上面的数据库配置文件。') +
      '生成规范要求相对路径以后端目录为基准，并在打开文件前创建父目录；请结合配置实现核对最终位置。数据库文件在首次初始化或启动后出现，源码 ZIP 不预置二进制数据库。' :
      '数据库类型、连接地址与认证参数以连接配置和环境示例为准。使用 MySQL / PostgreSQL 等服务时，先启动数据库服务、创建对应数据库并配置可用账号，再执行迁移。连接拒绝时检查服务、主机和端口；认证失败时检查账号、密码及权限。',
    '## 5. 初始化与迁移数据库',
    migrations.length ? '本版本数据库结构文件：\n\n' + migrations.map(file => '- ' + link(file)).join('\n') :
      '本版本未识别到独立迁移文件。请查看实际持久化实现和初始化命令；不要将文档生成完成视为已经创建数据库。',
    initialize ? '安装依赖并配置环境后，执行本版本的初始化命令（二选一）：\n\n' +
      block(npm(initialize)) + '\n\n' + block(pnpm(initialize)) :
      '后端 package.json 未提供可识别的独立初始化命令，请根据连接配置确认启动时的初始化机制，或先补齐迁移后再部署。',
    dbScripts.length ? '| 脚本 | npm 命令 | pnpm 命令 | 实际执行内容 |\n| --- | --- | --- | --- |\n' +
      dbScripts.map(name => '| ' + code(name) + ' | ' + code(npm(name)) + ' | ' + code(pnpm(name)) +
        ' | ' + code(escape(scripts[name]!)) + ' |').join('\n') : '',
    '迁移用于建表、索引及后续结构变更。已执行迁移应由迁移记录避免重复应用；新增功能应新增迁移。回滚会改变结构或数据，仅在确认影响后使用对应脚本。是否在启动时自动迁移，以本版本连接配置为准。',
    '## 6. 启动、构建与测试',
    '| 操作 | npm | pnpm |\n| --- | --- | --- |\n' + ['dev', 'build', 'start'].filter(name => scripts[name]).map(name =>
      '| ' + name + ' | ' + code(npm(name)) + ' | ' + code(pnpm(name)) + ' |').join('\n'),
    backend ? '同时启动前后端：在项目根目录执行 npm run dev 或 pnpm run dev。单独后端使用上表命令。' : '',
    '数据库初始化和服务启动成功后，根据 [API.md](' + relative('API.md') + ') 的实际路径验证接口。首次空库返回空列表可以是正常状态；创建一条记录后重启服务，再查询确认数据仍在。',
    '项目根目录执行 npm run build、npm test，或 pnpm run build、pnpm test。浏览器验收依赖 Playwright Chromium，按根测试配置安装浏览器后执行。逐项结果、未覆盖项及受阻原因以测试报告为准。',
    '## 7. SQLite 原生驱动常见问题',
    '出现 Could not locate the bindings file / better_sqlite3.node 时，说明原生驱动没有成功安装；重新运行迁移不会补齐驱动。',
    native.includes('better-sqlite3') ? [
      '1. 检查根目录以及后端目录中的 pnpm-workspace.yaml、package.json 的 pnpm 配置。onlyBuiltDependencies 应包含 better-sqlite3；ignoredBuiltDependencies 和 neverBuiltDependencies 中不能再有它。pnpm ignored-builds 显示 None 也不能证明驱动存在。',
      '2. 若执行 pnpm approve-builds，必须按空格勾选 better-sqlite3，再回车并确认；直接回车可能将它记入忽略列表。生成项目已配置许可，通常直接重建即可。',
      '3. 在项目根目录重建：',
      block('pnpm ' + (backend ? '--dir backend ' : '') + 'rebuild better-sqlite3'),
      'npm 用户执行 ' + code('npm rebuild better-sqlite3' + (backend ? ' --workspace backend' : '')) + '。查看本次安装输出：prebuild-install 下载失败需处理网络或代理；回退到 node-gyp 时需要 Python 和 Visual Studio Build Tools 的 C++ 编译工具。错误发生在重建步骤时先解决重建，不能只反复执行 db:migrate。',
      '4. 先执行真实内存数据库读写自检，再执行迁移：',
      block((backend ? 'Push-Location backend\ntry {\n  ' : '') +
        'node -e "const DB=require(' + "'better-sqlite3'" + '); const db=new DB(' + "':memory:'" +
        '); db.exec(' + "'CREATE TABLE checks (value INTEGER); INSERT INTO checks VALUES (1)'" +
        '); console.log(db.prepare(' + "'SELECT value AS ok FROM checks'" + ').get()); db.close();"' +
        (backend ? '\n} finally { Pop-Location }' : '')),
      '输出 { ok: 1 } 才说明当前 Node.js 能加载驱动并完成数据库读写。Windows、Linux 和不同 Node.js ABI 的原生文件不能混用。',
    ].join('\n\n') : '本版本未使用 better-sqlite3；请根据实际驱动的安装日志排查，不要安装未使用的数据库包。',
    '## 8. 数据保留与后续迭代',
    '- .env、数据库文件及 SQLite 的 WAL / SHM 日志属于运行数据；迁移文件、实体和环境示例属于源码。\n' +
      '- 升级前先备份数据库。SQLite 备份应停止写入后复制，或使用数据库备份接口；不要只复制正在写入的主文件。\n' +
      '- 不要通过删除数据库、dropSchema 或强制同步来修复驱动安装错误。\n' +
      '- 迭代时保留已有迁移和业务数据，新增迁移并复测创建、查询、修改、删除及重启后的持久化。\n' +
      '- 本说明在项目生成和代码迭代时随实际脚本更新；纯复测保留本版本操作说明。',
  ];
  return sections.filter(Boolean).join('\n\n') + '\n';
}
