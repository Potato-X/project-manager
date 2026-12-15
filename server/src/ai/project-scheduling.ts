import { type ProjectFile, type ProjectPlan } from './generation.types';
import { AiProviderError } from './ai-provider.error';

export function nextFileBatch(plan: ProjectPlan, files: ProjectFile[], concurrency = 3) {
  const completed = new Set(files.map(file => file.path));
  const pending = plan.files.filter(file => !completed.has(file.path));
  // Historical checkpoints and gateways omitting dependency metadata remain serial.
  if (plan.files.some(file => file.dependsOn === undefined)) return pending.slice(0, 1);
  const ready = pending.filter(file => file.dependsOn!.every(path => completed.has(path)));
  if (pending.length && !ready.length) throw new AiProviderError('INVALID_CHECKPOINT', '文件依赖尚未完成，无法继续生成。');
  return ready.slice(0, Math.max(1, Math.min(3, concurrency)));
}

export function restoredFiles(plan: ProjectPlan, files: ProjectFile[]) {
  const byPath = new Map(files.map(file => [file.path, file]));
  const planned = new Set(plan.files.map(file => file.path));
  if (byPath.size !== files.length || files.some(file => !planned.has(file.path))) {
    throw new AiProviderError('INVALID_CHECKPOINT', '已保存文件与生成规划不一致。');
  }
  if (plan.files.every(file => file.dependsOn !== undefined)) {
    if (plan.files.some(file => byPath.has(file.path) && file.dependsOn!.some(path => !byPath.has(path)))) {
      throw new AiProviderError('INVALID_CHECKPOINT', '已保存的文件缺少已完成的依赖。');
    }
  } else {
    let missing = false;
    for (const file of plan.files) {
      if (!byPath.has(file.path)) missing = true;
      else if (missing) throw new AiProviderError('INVALID_CHECKPOINT', '已保存的文件缺少中间步骤，请恢复文件后继续。');
    }
  }
  return plan.files.flatMap(file => byPath.has(file.path) ? [byPath.get(file.path)!] : []);
}
