export const MAX_REQUIREMENT_CHARACTERS = 100_000;
export const MAX_REQUIREMENT_DOCUMENT_BYTES = 20 * 1024 * 1024;
export const DOCUMENT_FORMATS = ['pdf', 'md', 'docx', 'doc', 'txt'] as const;
export type DocumentFormat = typeof DOCUMENT_FORMATS[number];

export interface RequirementDocumentFile {
  originalname: string;
  buffer: Buffer;
  size: number;
}
export interface DocumentExtraction {
  text: string;
  pages?: number;
  warnings: string[];
}
export interface ImportedRequirementDocument extends DocumentExtraction {
  filename: string;
  format: DocumentFormat;
  characters: number;
}
export type DocumentFailure = 'invalid' | 'encrypted' | 'empty' | 'too-long' | 'too-complex' | 'encoding';
export type DocumentParserResult =
  | { ok: true; result: DocumentExtraction }
  | { ok: false; reason: DocumentFailure };

export const DOCUMENT_ERRORS: Record<DocumentFailure, string> = {
  invalid: '文档格式不正确、内容损坏或无法读取，请重新导出后再导入。',
  encrypted: '文档已加密或受密码保护，请先解密并另存为未加密的文档。',
  empty: '未读取到可用文字。扫描版 PDF 和图片需要先进行 OCR 文字识别，再导入可复制文字的文档。',
  'too-long': '文档正文超过 100,000 字，请按业务模块拆分后导入；本次未截取或导入部分内容。',
  'too-complex': '文档页数过多或解压后内容过大，请精简图片、按章节拆分或另存为 Markdown 后重试。',
  encoding: '文本编码无法读取，请将 Markdown 或文本文件保存为 UTF-8，或带 BOM 的 UTF-16 后重试。',
};

export class DocumentParseError extends Error {
  constructor(readonly reason: DocumentFailure) { super(DOCUMENT_ERRORS[reason]); }
}

// Multipart filenames default to Latin-1 in Multer; browsers send UTF-8 bytes.
export function decodeMultipartFilename(filename: string): string {
  if ([...filename].some(character => character.charCodeAt(0) > 255)) return filename;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(filename, 'latin1')); }
  catch { return filename; }
}

export function normalizeDocumentText(text: string): string {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\f/g, '\n\n')
    .replace(/[\x00-\x08\x0B\x0E-\x1F]/g, '').trim();
  if (!normalized) throw new DocumentParseError('empty');
  if (normalized.length > MAX_REQUIREMENT_CHARACTERS) throw new DocumentParseError('too-long');
  return normalized;
}

export function decodeRequirementText(bytes: Buffer): string {
  let encoding = 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
  else if (bytes.includes(0)) throw new DocumentParseError('encoding');
  try { return normalizeDocumentText(new TextDecoder(encoding, { fatal: true }).decode(bytes)); }
  catch (error) { if (error instanceof DocumentParseError) throw error; throw new DocumentParseError('encoding'); }
}

export function validateDocxArchive(bytes: Buffer) {
  const end = bytes.lastIndexOf(Buffer.from('504b0506', 'hex'));
  if (end < Math.max(0, bytes.length - 65557) || end + 22 > bytes.length) throw new DocumentParseError('invalid');
  const entries = bytes.readUInt16LE(end + 10);
  const size = bytes.readUInt32LE(end + 12);
  let offset = bytes.readUInt32LE(end + 16);
  const limit = offset + size;
  if (bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6) || limit > end) throw new DocumentParseError('invalid');
  if (entries > 10_000 || entries === 0xffff) throw new DocumentParseError('too-complex');
  const names = new Set<string>();
  let expanded = 0;
  for (let index = 0; index < entries; index++) {
    if (offset + 46 > limit || bytes.readUInt32LE(offset) !== 0x02014b50) throw new DocumentParseError('invalid');
    if (bytes.readUInt16LE(offset + 8) & 1) throw new DocumentParseError('encrypted');
    expanded += bytes.readUInt32LE(offset + 24);
    if (expanded > 64 * 1024 * 1024) throw new DocumentParseError('too-complex');
    const length = bytes.readUInt16LE(offset + 28);
    const next = offset + 46 + length + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
    if (next > limit) throw new DocumentParseError('invalid');
    names.add(bytes.subarray(offset + 46, offset + 46 + length).toString('utf8'));
    offset = next;
  }
  if (offset !== limit || !names.has('[Content_Types].xml') || !names.has('word/document.xml')) throw new DocumentParseError('invalid');
}
