import { posix } from 'node:path';
import { type ProjectFile, type ProjectPlan } from './generation.types';

// Only new, explicitly opted-in standard scaffolding is rendered here. Unknown
// frameworks, custom settings and every iteration fall back to model generation.
export function templateFile(target: ProjectPlan['files'][number], plan: ProjectPlan, files: ProjectFile[]): ProjectFile | undefined {
  if (target.template !== 'auto') return;
  const directory = posix.dirname(target.path);
  const sibling = (name: string) => directory === '.' ? name : directory + '/' + name;
  const manifest = files.find(file => file.path === sibling('package.json'));
  if (!manifest) return;
  let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; type?: string };
  try { pkg = JSON.parse(manifest.content); } catch { return; }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return;
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const name = posix.basename(target.path);
  const nest = typeof deps['@nestjs/core'] === 'string' && typeof deps.typescript === 'string';
  const vite = typeof deps.vite === 'string' && typeof deps.typescript === 'string' && (typeof deps.vue === 'string' || typeof deps.react === 'string');
  let value: unknown;
  if (nest && pkg.type !== 'module') {
    if (name === 'nest-cli.json') value = { collection: '@nestjs/schematics', sourceRoot: 'src', compilerOptions: { deleteOutDir: true } };
    if (name === 'tsconfig.json') value = { compilerOptions: {
      module: 'commonjs', target: 'ES2022', moduleResolution: 'node', outDir: './dist', sourceMap: true,
      experimentalDecorators: true, emitDecoratorMetadata: true, esModuleInterop: true,
      strict: true, skipLibCheck: true, forceConsistentCasingInFileNames: true,
    }, include: ['src/**/*.ts'], exclude: ['node_modules', 'dist', 'test', 'tests'] };
    if (name === 'tsconfig.build.json' && plan.files.some(file => file.path === sibling('tsconfig.json'))) {
      value = { extends: './tsconfig.json', exclude: ['node_modules', 'test', 'tests', 'dist', '**/*.spec.ts'] };
    }
  } else if (vite) {
    const variants = ['tsconfig.app.json', 'tsconfig.node.json'].filter(path => plan.files.some(file => file.path === sibling(path)));
    if (name === 'tsconfig.json' && variants.length) value = { files: [], references: variants.map(path => ({ path: './' + path })) };
    else if (['tsconfig.json', 'tsconfig.app.json', 'tsconfig.node.json'].includes(name)) {
      const node = name === 'tsconfig.node.json';
      if (node && !deps['@types/node']) return;
      value = { compilerOptions: {
        target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', lib: node ? ['ES2022'] : ['ES2022', 'DOM', 'DOM.Iterable'],
        strict: true, skipLibCheck: true, isolatedModules: true, noEmit: true, resolveJsonModule: true,
        allowImportingTsExtensions: true, ...(node ? { types: ['node'] } : { baseUrl: '.', paths: { '@/*': ['src/*'] } }),
        ...(deps.react && !node ? { jsx: 'react-jsx' } : {}),
        ...(name !== 'tsconfig.json' ? { composite: true, tsBuildInfoFile: './node_modules/.tmp/' + name + '.tsbuildinfo' } : {}),
      }, include: node ? ['vite.config.*'] : ['src/**/*.ts', 'src/**/*.tsx', 'src/**/*.vue'] };
    }
  }
  if (value) return { path: target.path, content: JSON.stringify(value, null, 2) + '\n' };
}
