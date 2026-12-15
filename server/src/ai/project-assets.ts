import { type ProjectFile } from './generation.types';

export function isImageAsset(path: string) {
  return /^(?:frontend\/)?public\/[a-zA-Z0-9/_.-]+\.(?:png|jpe?g|webp|gif|svg)$/i.test(path);
}

export function fileBuffer(file: ProjectFile) {
  return Buffer.from(file.content, file.encoding === 'base64' ? 'base64' : 'utf8');
}
