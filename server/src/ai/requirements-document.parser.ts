import {
  decodeRequirementText, DocumentParseError, normalizeDocumentText, validateDocxArchive,
  type DocumentExtraction, type DocumentFormat, type DocumentParserResult,
} from './requirements-document';

async function extractDocument(format: DocumentFormat, bytes: Buffer): Promise<DocumentExtraction> {
  if (format === 'md' || format === 'txt') return { text: decodeRequirementText(bytes), warnings: [] };
  if (format === 'docx') {
    validateDocxArchive(bytes);
    const mammoth: typeof import('mammoth') = require('mammoth');
    const result = await mammoth.extractRawText({ buffer: bytes });
    return { text: normalizeDocumentText(result.value), warnings: result.messages.length
      ? ['部分文档内容或格式未能完整读取，请核对解析后的正文，必要时补充缺失内容。'] : [] };
  }
  if (format === 'doc') {
    const WordExtractor = require('word-extractor') as new () => { extract(bytes: Buffer): Promise<{ getBody(): string }> };
    const result = await new WordExtractor().extract(bytes);
    return { text: normalizeDocumentText(result.getBody()), warnings: [] };
  }
  const { PDFParse }: typeof import('pdf-parse') = require('pdf-parse');
  const parser = new PDFParse({ data: new Uint8Array(bytes), verbosity: 0, isEvalSupported: false, useWorkerFetch: false });
  try {
    const info = await parser.getInfo();
    if (info.total > 500) throw new DocumentParseError('too-complex');
    const result = await parser.getText({ pageJoiner: '\n\n', cellSeparator: '\t', lineEnforce: true });
    if (result.pages.length !== info.total) throw new DocumentParseError('invalid');
    const empty = result.pages.filter(page => !page.text.trim()).length;
    return { text: normalizeDocumentText(result.text), pages: info.total,
      warnings: empty ? [`其中 ${empty} 页未提取到文字，可能是空白页或扫描图片，请核对并补充。`] : [] };
  } finally { await parser.destroy(); }
}

process.once('message', (request: { format: DocumentFormat; bytes: Buffer }) => {
  void extractDocument(request.format, Buffer.from(request.bytes)).then(result => {
    process.send!({ ok: true, result } satisfies DocumentParserResult);
  }).catch((error: unknown) => {
    const protectedFile = error instanceof Error && /password|encrypt/i.test(error.name + ' ' + error.message);
    process.send!({ ok: false, reason: error instanceof DocumentParseError ? error.reason : protectedFile ? 'encrypted' : 'invalid' } satisfies DocumentParserResult);
  });
});
