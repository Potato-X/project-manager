const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { randomUUID } = require('node:crypto');
const { mkdtemp, mkdir, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { inflateRawSync } = require('node:zlib');
const { fileBuffer, isImageAsset } = require('../dist/ai/project-assets');
const { projectZip } = require('../dist/ai/project-zip');
const { ProjectRepositoryService } = require('../dist/ai/project-repository.service');

const bytes = Buffer.from('89504e470d0a1a0a00ff807f', 'hex');
const image = { path: 'public/icons/logo.png', content: bytes.toString('base64'), encoding: 'base64' };
const svg = { path: 'public/icons/logo.svg', content: '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h8v8z"/></svg>' };

describe('Project image preservation', () => {
  it('decodes existing image files while preserving UTF-8 source files', () => {
    assert.deepEqual(fileBuffer(image), bytes);
    assert.equal(fileBuffer(svg).toString('utf8'), svg.content);
    assert.ok(isImageAsset(image.path));
    assert.ok(isImageAsset('frontend/public/assets/header.webp'));
    assert.ok(isImageAsset(svg.path));
    assert.equal(isImageAsset('src/main.ts'), false);
    assert.equal(isImageAsset('public/script.js'), false);
    assert.equal(isImageAsset('/outside/image.png'), false);
  });

  it('packages the original image bytes in the source ZIP', () => {
    const archive = projectZip('image-project', [image]);
    assert.equal(archive.readUInt32LE(0), 0x04034b50);
    assert.equal(archive.readUInt16LE(8), 8);
    const nameLength = archive.readUInt16LE(26);
    const start = 30 + nameLength + archive.readUInt16LE(28);
    assert.equal(archive.subarray(30, 30 + nameLength).toString(), 'image-project/' + image.path);
    assert.deepEqual(inflateRawSync(archive.subarray(start, start + archive.readUInt32LE(18))), bytes);
  });

  it('loads images from Git for iteration and keeps SVG source editable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sprout-project-assets-'));
    try {
      const source = join(root, 'source');
      const files = [{ path: 'README.md', content: '# Existing project\n' }, image, svg];
      for (const file of files) {
        const target = join(source, file.path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, fileBuffer(file));
      }
      const repositories = new ProjectRepositoryService({ dataDirectory: root });
      const task = {
        id: randomUUID(), projectId: randomUUID(), analysisTaskId: randomUUID(),
        projectName: 'image-project', scope: 'frontend', model: 'test', selection: 'Keep existing files',
      };
      const project = await repositories.publish(task, source, files, 'Preserve existing images');
      const context = await repositories.context(project.id, 'Update existing functionality', project.head);
      const savedImage = context.files.find(file => file.path === image.path);
      assert.equal(savedImage.encoding, 'base64');
      assert.deepEqual(fileBuffer(savedImage), bytes);
      const savedSvg = context.files.find(file => file.path === svg.path);
      assert.equal(savedSvg.encoding, undefined);
      assert.equal(savedSvg.content, svg.content);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});
