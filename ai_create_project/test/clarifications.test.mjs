import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { pendingClarifications, clarificationMessage, AI_SUGGESTION_REPLY } from '../src/utils/clarifications.ts'

const extract = (requirements, solutions = '') => pendingClarifications({ requirements, solutions })
const document = (...lines) => lines.join('\n')

describe('Clarification questions and user replies', () => {
  it('keeps nested options attached to their question, without extracting acceptance criteria', () => {
    const questions = extract(document(
      '## 验收标准', '1. 列表是否能正常加载？', '',
      '## 待确认问题', '1. **是否需要登录？**', '   - 建议：手机号登录', '   - 或者用户名密码',
      '2. 数据是否需要导出？', '', '## 首版范围', '1. 展示任务列表',
    ))
    assert.equal(questions.length, 2)
    assert.match(questions[0].content, /手机号登录/)
    assert.match(questions[0].content, /用户名密码/)
    assert.doesNotMatch(questions.map(item => item.content).join(''), /验收|正常加载|展示任务/)
  })

  it('handles Markdown tables even when metadata precedes the question column', () => {
    const questions = extract(document(
      '## 待确认问题', '| 编号 | 优先级 | 问题 | 默认建议 | 状态 |',
      '| --- | --- | --- | --- | --- |', '| Q1 | P1 | 是否需要登录？ | 账号密码 | 待确认 |',
      '| Q2 | P1 | 是否导出？ | CSV | 待确认 |', '| Q3 | P1 | 是否支付？ | 无 | 已确认 |',
    ))
    assert.equal(questions.length, 2)
    assert.ok(questions[0].content.startsWith('是否需要登录？'))
    assert.match(questions[0].content, /账号密码/)
    assert.match(questions[1].content, /CSV/)
  })

  it('reads legacy bold headings, Chinese numbering and nested question headings', () => {
    const legacy = extract(document('**待确认问题：**', '1、是否需要登录？', '2、是否导出？'))
    assert.equal(legacy.length, 2)
    const headings = extract(document('## 五、待确认问题', '### Q1：权限设置', '管理员和成员是否需要不同权限？', '', '### Q2：导出格式', 'CSV 或 Excel？', '', '## 其他事项', '无需回复'))
    assert.equal(headings.length, 2)
    assert.match(headings[0].content, /管理员/)
    assert.doesNotMatch(headings[1].content, /其他事项|无需回复/)
  })

  it('deduplicates repeated questions across requirement and solution pages', () => {
    const questions = extract('## 待确认问题\n1. **是否需要登录？**', '## 待确认问题\n1. Q1：是否需要登录？\n2. 是否需要导出？')
    assert.equal(questions.length, 2)
    assert.equal(questions[1].source, 'solutions')
  })

  it('does not turn none/answered questions, normal prose or fenced examples into forms', () => {
    for (const answer of ['无。', '暂无待确认问题。', '- 无新增待确认问题（沿用已确认事项）。', '- [x] 是否需要登录？']) {
      assert.deepEqual(extract('## 待确认问题\n' + answer), [])
    }
    assert.deepEqual(extract('## 功能清单\n1. 是否显示空状态？\n\n用户可以搜索问题。'), [])
    const fence = String.fromCharCode(96).repeat(3)
    assert.deepEqual(extract(fence + 'md\n## 待确认问题\n1. 示例问题？\n' + fence), [])
  })

  it('preserves every user answer, its question and revision in the existing feedback payload', () => {
    const questions = extract('## 待确认问题\n1. 是否需要登录？\n2. 是否需要导出？')
    const answer = '首版仅管理员登录。\n密码不得明文存储。'
    const message = clarificationMessage(questions, { 'q-1': answer, 'q-2': AI_SUGGESTION_REPLY }, '尽量保持简单。', 3)
    assert.ok(message.startsWith('【待确认问题回复｜第 3 版】'))
    assert.ok(message.includes(answer))
    assert.match(message, /是否需要登录/)
    assert.ok(message.includes(AI_SUGGESTION_REPLY))
    assert.match(message, /其他补充：\n尽量保持简单/)
    assert.match(message, /仅保留仍需决策的问题/)
  })
})
