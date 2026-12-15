import {
  BadRequestException, Injectable, type OnModuleDestroy, PayloadTooLargeException,
  RequestTimeoutException, ServiceUnavailableException,
} from '@nestjs/common';
import { extname, resolve } from 'node:path';
import { type ChildProcess, fork } from 'node:child_process';
import {
  DOCUMENT_ERRORS, DOCUMENT_FORMATS, MAX_REQUIREMENT_DOCUMENT_BYTES,
  type DocumentExtraction, type DocumentFormat, type DocumentParserResult,
  type ImportedRequirementDocument, type RequirementDocumentFile,
} from './requirements-document';

@Injectable()
export class RequirementsDocumentsService implements OnModuleDestroy {
  private readonly parsers = new Set<ChildProcess>();
  protected readonly parserTimeoutMs = 30_000;
  private closed = false;

  async parse(file?: RequirementDocumentFile, signal?: AbortSignal): Promise<ImportedRequirementDocument> {
    if (signal?.aborted) throw new BadRequestException('文档导入已取消。');
    if (!file?.buffer?.length) throw new BadRequestException('请选择一份有内容的需求文档。');
    if (file.size > MAX_REQUIREMENT_DOCUMENT_BYTES || file.buffer.length > MAX_REQUIREMENT_DOCUMENT_BYTES) {
      throw new PayloadTooLargeException('单份需求文档不能超过 20 MB。');
    }
    const format = extname(file.originalname).slice(1).toLowerCase() as DocumentFormat;
    if (!DOCUMENT_FORMATS.includes(format)) throw new BadRequestException('支持 PDF、Markdown（.md）、Word（.docx、.doc）和 .txt 文档。');
    if ((format === 'pdf' && !file.buffer.subarray(0, 1024).includes(Buffer.from('%PDF-'))) ||
        (format === 'docx' && !file.buffer.subarray(0, 4).equals(Buffer.from('504b0304', 'hex'))) ||
        (format === 'doc' && !file.buffer.subarray(0, 8).equals(Buffer.from('d0cf11e0a1b11ae1', 'hex')))) {
      throw new BadRequestException(DOCUMENT_ERRORS.invalid);
    }
    if (this.closed) throw new ServiceUnavailableException('服务正在关闭，请稍后重试。');
    if (this.parsers.size >= 2) throw new ServiceUnavailableException('已有两份文档正在解析，请稍后重试。');
    const result = await this.extract(format, file.buffer, signal);
    return { filename: file.originalname, format, ...result, characters: result.text.length };
  }

  private extract(format: DocumentFormat, bytes: Buffer, signal?: AbortSignal): Promise<DocumentExtraction> {
    const parser = fork(resolve(__dirname, 'requirements-document.parser.js'), [], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced', windowsHide: true,
      execArgv: ['--max-old-space-size=256'],
      env: Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP'].filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]])),
    });
    this.parsers.add(parser);
    return new Promise((accept, reject) => {
      let settled = false;
      const finish = async (error?: Error, result?: DocumentExtraction) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        await this.stop(parser);
        this.parsers.delete(parser);
        if (error) reject(error); else accept(result!);
      };
      const timer = setTimeout(() => { void finish(new RequestTimeoutException('文档解析超时，请按章节拆分或另存为 Markdown 后重试。')); }, this.parserTimeoutMs);
      timer.unref();
      const cancel = () => { void finish(new BadRequestException('文档导入已取消。')); };
      signal?.addEventListener('abort', cancel, { once: true });
      parser.once('message', (message: DocumentParserResult) => {
        if (message.ok) void finish(undefined, message.result);
        else void finish(new BadRequestException(DOCUMENT_ERRORS[message.reason] ?? DOCUMENT_ERRORS.invalid));
      });
      parser.once('error', () => { void finish(new ServiceUnavailableException('文档解析进程无法启动，请稍后重试。')); });
      parser.once('exit', () => { if (!settled) void finish(new BadRequestException('文档解析中断，可能是文档过于复杂或损坏，请重新导出后导入。')); });
      parser.send({ format, bytes }, error => { if (error) void finish(new ServiceUnavailableException('无法读取文档，请稍后重试。')); });
    });
  }

  private stop(parser: ChildProcess): Promise<void> {
    if (!parser.pid || parser.exitCode !== null || parser.signalCode !== null) return Promise.resolve();
    return new Promise(accept => {
      parser.once('exit', () => accept());
      if (!parser.kill()) accept();
    });
  }

  async onModuleDestroy() {
    this.closed = true;
    await Promise.allSettled([...this.parsers].map(parser => this.stop(parser)));
  }
}
