import { type ProjectFile } from './generation.types';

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
export function writingContext(previous: ProjectFile[], generated: ProjectFile[], paths: string[], target: string) {
  const planned = new Set(paths);
  const latest = new Map(generated.map(file => [file.path, file]));
  for (const file of previous) if (!latest.has(file.path)) latest.set(file.path, file);
  return contextFiles([...latest.values()].filter(file => file.path !== target && planned.has(file.path)));
}
