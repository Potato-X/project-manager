import { posix } from 'node:path';
import { AiProviderError } from './responses.client';
import { type GenerationScope, type ProjectFile, type ProjectPlan } from './generation.types';
import { PROJECT_SCOPES } from './project-scope';

export const MAX_PROJECT_FILES = PROJECT_SCOPES.frontend.maxFiles;
export const MAX_PROJECT_BYTES = PROJECT_SCOPES.frontend.maxBytes;
export const REQUIREMENTS_FILE = 'SPROUT_REQUIREMENTS.md';
const invalid = (message: string): never => {
  throw new AiProviderError('INVALID_PROJECT', message);
};

export function projectPath(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 180 ||
      /[\\\x00-\x1f<>:"|?*]/.test(value) || value.startsWith('/') || value.endsWith('/')) {
    return invalid('模型返回了无效的项目文件路径，请重试生成。');
  }
  const parts = value.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part) ||
      /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part) ||
      ['.git', 'node_modules', 'dist', '.npmrc', '.yarnrc', '.ssh', '.aws'].includes(part.toLowerCase()) ||
      (/^\.env(?:\.|$)/i.test(part) && part !== '.env.example')) || value.toUpperCase() === REQUIREMENTS_FILE.toUpperCase()) {
    return invalid('模型返回了不允许写入的项目文件路径，请重试生成。');
  }
  return value;
}

export function parseObject(text: string, allowEnvelope = false): Record<string, unknown> {
  const raw = text.trim().replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i, '$1');
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    throw new AiProviderError('INVALID_PROJECT_JSON', '模型返回的项目数据必须是单个 JSON 对象。');
  } catch (error) {
    if (error instanceof AiProviderError) throw error;
    // Model output is never reflected in an error response.
  }
  if (allowEnvelope) {
    // Gateways may add prose or fences. Extract one complete object without
    // changing its JSON escapes or accepting a truncated outer object.
    const start = raw.indexOf('{');
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let i = start; start >= 0 && i < raw.length; i++) {
      const char = raw[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === '{') depth++;
      else if (char === '}' && --depth === 0) {
        if (raw.slice(i + 1).includes('{')) break; // Ambiguous multiple objects.
        try {
          const value: unknown = JSON.parse(raw.slice(start, i + 1));
          if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
        } catch { /* Invalid JSON must be regenerated, never guessed or repaired. */ }
        break;
      }
    }
  }
  throw new AiProviderError('INVALID_PROJECT_JSON', '模型返回的项目数据不是完整 JSON，无法读取文件规划或源码。');
}

export function parsePlan(text: string, scope: GenerationScope = 'frontend'): ProjectPlan {
  const value = parseObject(text, true);
  if (typeof value.name !== 'string' || !/^[a-z][a-z0-9-]{0,59}$/.test(value.name) ||
      typeof value.architecture !== 'string' || !value.architecture.trim() || value.architecture.length > 8000 ||
      !Array.isArray(value.files) || value.files.length < 3 || value.files.length > PROJECT_SCOPES[scope].maxFiles) {
    return invalid(`项目文件规划不完整或超出${PROJECT_SCOPES[scope].label}首版规模（最多 ${PROJECT_SCOPES[scope].maxFiles} 个文件），请缩小需求后重试。`);
  }
  const files = value.files.map((item: unknown) => {
    if (!item || typeof item !== 'object' || !('path' in item) || !('purpose' in item) ||
        typeof item.purpose !== 'string' || !item.purpose.trim() || item.purpose.length > 1500) {
      return invalid('项目文件规划缺少说明，请重试生成。');
    }
    return { path: projectPath(item.path), purpose: item.purpose };
  });
  const seen = new Set<string>();
  for (const file of files) {
    const key = file.path.toLowerCase();
    if (seen.has(key) || [...seen].some(other => key.startsWith(`${other}/`) || other.startsWith(`${key}/`))) {
      return invalid('项目规划包含重复或冲突的路径，请重试生成。');
    }
    seen.add(key);
  }
  if (!files.some(file => file.path === 'package.json') || !files.some(file => file.path === 'README.md')) {
    return invalid('项目规划缺少 package.json 或 README.md，请重试生成。');
  }
  validateScopeFiles(files, scope);
  projectPath(value.name);
  return { name: value.name, architecture: value.architecture, files };
}

export function parseFile(text: string, expectedPath: string): ProjectFile {
  const value = parseObject(text, true);
  if (projectPath(value.path) !== expectedPath || typeof value.content !== 'string' ||
      !value.content.trim() || value.content.includes('\0') || Buffer.byteLength(value.content) > 160000) {
    return invalid('模型返回的文件内容不完整或与规划不符，请重试生成。');
  }
  return { path: expectedPath, content: value.content };
}

function validateScopeFiles(files: { path: string }[], scope: GenerationScope) {
  if (scope === 'frontend') return;
  const paths = new Set(files.map(file => file.path));
  const backend = scope === 'fullstack' ? 'backend/' : '';
  const required = ['API.md', `${backend}src/main.ts`, `${backend}src/app.module.ts`, `${backend}tsconfig.json`, `${backend}.env.example`];
  if (scope === 'fullstack') required.push('frontend/package.json', 'frontend/index.html', 'backend/package.json');
  if (required.some(path => !paths.has(path)) ||
      !files.some(file => file.path.startsWith(`${backend}src/`) && file.path.endsWith('.controller.ts')) ||
      !files.some(file => file.path.startsWith(`${backend}src/`) && file.path.endsWith('.service.ts'))) {
    return invalid(`${PROJECT_SCOPES[scope].label}缺少对应的入口、业务控制器、服务、环境示例或接口文档，请重试生成。`);
  }
}

export function validateProject(files: ProjectFile[], scope: GenerationScope = 'frontend') {
  validateScopeFiles(files, scope);
  if (files.reduce((bytes, file) => bytes + Buffer.byteLength(file.content), 0) > PROJECT_SCOPES[scope].maxBytes) {
    return invalid('项目超出首版大小限制，请缩小需求后重试。');
  }
  const manifests = files.filter(file => posix.basename(file.path) === 'package.json');
  if (!manifests.some(file => file.path === 'package.json')) return invalid('项目缺少根 package.json，请重试生成。');
  for (const manifest of manifests) {
    const pkg = parseObject(manifest.content);
    const scripts = pkg.scripts as Record<string, unknown> | undefined;
    if (!scripts || typeof scripts.dev !== 'string' || !scripts.dev.trim() ||
        typeof scripts.build !== 'string' || !scripts.build.trim() ||
        ['preinstall', 'install', 'postinstall', 'prepare'].some(key => scripts[key] !== undefined)) {
      return invalid('项目配置缺少启动或构建命令，或包含不支持的安装脚本，请重试生成。');
    }
    if (scope === 'fullstack' && manifest.path === 'package.json' &&
        (!Array.isArray(pkg.workspaces) || !pkg.workspaces.includes('frontend') || !pkg.workspaces.includes('backend'))) {
      return invalid('全栈项目缺少 frontend/backend 工作区配置，请重试生成。');
    }
    if ((scope === 'backend' && manifest.path === 'package.json') || (scope === 'fullstack' && manifest.path === 'backend/package.json')) {
      const dependencies = pkg.dependencies as Record<string, unknown> | undefined;
      if (!['@nestjs/core', '@nestjs/common', '@nestjs/platform-express', 'reflect-metadata', 'rxjs', 'class-validator', 'class-transformer'].every(name => typeof dependencies?.[name] === 'string')) {
        return invalid('后端项目缺少 NestJS 或参数校验运行依赖，请重试生成。');
      }
    }
  }
  if (scope !== 'frontend') {
    const tsconfigPath = scope === 'fullstack' ? 'backend/tsconfig.json' : 'tsconfig.json';
    const tsconfig = parseObject(files.find(file => file.path === tsconfigPath)!.content);
    const options = tsconfig.compilerOptions as Record<string, unknown> | undefined;
    if (options?.experimentalDecorators !== true || options.emitDecoratorMetadata !== true) {
      return invalid('后端 TypeScript 配置缺少 NestJS 装饰器选项，请重试生成。');
    }
  }
  const known = new Set(files.map(file => file.path));
  const exists = (reference: string) => [reference, ...['.ts', '.tsx', '.js', '.jsx', '.vue', '.json', '.css', '/index.ts', '/index.tsx', '/index.js', '/index.jsx'].map(ext => reference + ext),
    ...(/\.js$/.test(reference) ? [reference.slice(0, -3) + '.ts', reference.slice(0, -3) + '.tsx'] : [])].some(p => known.has(p));
  for (const file of files) {
    if (file.path.endsWith('.json')) {
      try { JSON.parse(file.content); } catch { return invalid('生成项目包含无效的 JSON 文件，请重试生成。'); }
    }
    if (file.path.endsWith('.html')) {
      for (const match of file.content.matchAll(/\b(src|href)\s*=\s*['"]([^'"?#]+)(?:[?#][^'"]*)?['"]/g)) {
        const ref = match[2]!;
        if (/^(?:[a-z]+:|\/\/|#)/i.test(ref) || (match[1] === 'href' && !/\.[a-z0-9]+$/i.test(ref))) continue;
        const reference = posix.normalize(posix.join(posix.dirname(file.path), ref.startsWith('/') ? ref.slice(1) : ref));
        if (!exists(reference)) return invalid('生成页面引用了缺失的入口或资源，请重试生成。');
      }
    }
    if (!/\.(?:[cm]?[jt]sx?|vue|css)$/.test(file.path)) continue;
    const imports = file.content.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*|@import\s*)['"](\.[^'"\n]+)['"]/g);
    for (const match of imports) {
      const reference = posix.normalize(posix.join(posix.dirname(file.path), match[1]!.split(/[?#]/)[0]!));
      if (!exists(reference)) return invalid('生成项目引用了缺失的本地文件，请重试生成。');
    }
  }
}
