import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { appendRequirementDocument, MAX_REQUIREMENT_CHARACTERS, MAX_REQUIREMENT_DOCUMENT_BYTES, validateRequirementFile } from '../src/utils/requirement-documents.ts'

describe('Requirement document imports', () => {
  it('accepts PDF, Markdown, both Word formats and existing text files', () => {
    for (const name of ['需求.PDF', 'requirements.md', '需求.docx', '旧版需求.doc', 'notes.txt']) {
      assert.equal(validateRequirementFile({ name, size: 1024 }), undefined)
    }
    assert.match(validateRequirementFile({ name: 'preview.png', size: 1024 }), /PDF/)
    assert.match(validateRequirementFile({ name: 'document.docm', size: 1024 }), /Word/)
    assert.match(validateRequirementFile({ name: 'empty.md', size: 0 }), /内容为空/)
    assert.match(validateRequirementFile({ name: 'huge.pdf', size: MAX_REQUIREMENT_DOCUMENT_BYTES + 1 }), /20 MB/)
  })

  it('allows starting from a document without typing a description', () => {
    const text = '# 订单管理需求\n\n1. 管理员创建订单。\n2. 用户查询订单。\n\n| 角色 | 权限 |\n| --- | --- |\n| 管理员 | 新增、修改 |'
    assert.equal(appendRequirementDocument('', '需求说明.docx', text), text)
  })

  it('keeps manually entered requirements and identifies additional document content', () => {
    assert.equal(appendRequirementDocument('首版只做订单查询。', '补充.md', '## 权限\n登录后才能查看订单。'),
      '首版只做订单查询。\n\n【需求文档：补充.md】\n## 权限\n登录后才能查看订单。')
  })

  it('imports long documents in full and rejects overflow without truncating or changing the draft', () => {
    const text = '需'.repeat(MAX_REQUIREMENT_CHARACTERS)
    assert.equal(appendRequirementDocument('', '长需求.md', text), text)
    const draft = '现有需求必须保留。'
    assert.throws(() => appendRequirementDocument(draft, '长需求.md', text), /本次内容未合并/)
    assert.equal(draft, '现有需求必须保留。')
    assert.throws(() => appendRequirementDocument(draft, '空白.md', '  \n '), /没有可导入/)
  })
})
