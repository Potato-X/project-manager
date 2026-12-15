import { type ProjectFile } from './generation.types';
import { posix } from 'node:path';
import { localModuleReferences } from './project-imports';

const summaries = new WeakMap<ProjectFile, string>();
function sourceSummary(file: ProjectFile) {
  let summary = summaries.get(file);
  if (summary === undefined) {
    summary = file.content.split('\n').filter(line => /^\s*(?:export\b|(?:interface|type|class)\s|defineProps\b|defineEmits\b|@(Controller|Get|Post|Put|Patch|Delete)\b)/.test(line))
      .slice(0, 12).join('\n').slice(0, 600);
    summaries.set(file, summary);
  }
  return summary;
}

export function contextFiles(files: ProjectFile[]) {
  let remaining = 180000;
  return files.map(file => {
    if (file.encoding === 'base64') return { path: file.path, content: '[本地设计图片，已保存，直接引用路径]', omitted: true };
    const content = file.content.slice(0, Math.min(remaining, 10000));
    remaining -= content.length;
    return { path: file.path, content, omitted: content.length < file.content.length };
  });
}

// Send one view of the latest sources, rather than duplicating the whole Git
// baseline alongside every generated file. The target has its own full copy
// in previousFile, so it must not consume this dependency context budget.
export function writingContext(previous: ProjectFile[], generated: ProjectFile[], paths: string[], target: string, dependencies: string[] = []) {
  const planned = new Set(paths);
  const latest = new Map(generated.map(file => [file.path, file]));
  for (const file of previous) if (!latest.has(file.path)) latest.set(file.path, file);
  const candidates = [...latest.values()].filter(file => file.path !== target && planned.has(file.path));
  if (candidates.reduce((size, file) => size + (file.encoding ? 0 : file.content.length), 0) <= 24000) return contextFiles(candidates);
  const direct = new Set(dependencies);
  const original = latest.get(target);
  if (original && !original.encoding) {
    for (const reference of localModuleReferences(original)) {
      const base = posix.normalize(posix.join(posix.dirname(target), reference.path.split(/[?#]/)[0]!));
      const stem = base.replace(/\.[cm]?jsx?$/, '');
      for (const path of [base, ...['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.json', '.css', '/index.ts', '/index.tsx', '/index.js', '/index.jsx'].map(ext => stem + ext)]) {
        if (planned.has(path)) direct.add(path);
      }
    }
  }
  const generatedPaths = new Set(generated.map(file => file.path));
  const score = (file: ProjectFile) => {
    if (direct.has(file.path)) return 200;
    if (/(?:^|[/.-])(?:types?|contracts?|models?|schemas?|dto)(?:[./-]|$)/i.test(file.path)) return 120;
    if (/(?:^|\/)package\.json$|^API\.md$/.test(file.path)) return 100;
    return (posix.dirname(file.path) === posix.dirname(target) ? 40 : 0) + (generatedPaths.has(file.path) ? 25 : 0);
  };
  candidates.sort((a, b) => score(b) - score(a));
  let remaining = 48000;
  let summaryBudget = 8000;
  return candidates.map(file => {
    if (file.encoding) return { path: file.path, content: '[本地设计图片，直接引用路径]', omitted: true };
    const content = score(file) >= 60 ? file.content.slice(0, Math.min(remaining, 12000)) : '';
    remaining -= content.length;
    const omitted = content.length < file.content.length;
    const summary = omitted ? sourceSummary(file).slice(0, summaryBudget) : '';
    summaryBudget -= summary.length;
    return { path: file.path, content, omitted, ...(summary ? { summary } : {}) };
  });
}
