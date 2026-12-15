import Remarkable, { type MarkdownToken } from '../vendor/remarkable.js'

export interface ClarificationQuestion {
  id: string
  content: string
  source: 'requirements' | 'solutions'
}

export const CLARIFICATION_REPLY_PREFIX = '【待确认问题回复'
export const CLARIFICATION_MAX_LENGTH = 3000
export const AI_SUGGESTION_REPLY = '请根据现有需求推荐合适的做法，在新版中写明建议、理由和假设；如仍需我决策，请继续列为待确认。'

const markdown = new Remarkable('full', { html: false, linkify: false })
const plain = (text: string) => text.replace(/[*_\x60]/g, '').trim()
const sectionTitle = (text: string) => /^(?:[（(]?[一二三四五六七八九十\d]+[）).、\s]+)?(?:待确认(?:的)?(?:问题|事项)|需要?(?:用户)?确认(?:的)?(?:问题|事项)|澄清问题|待澄清问题|问题确认)(?:[（(][^）)]*[）)])?[：:]?$/.test(plain(text))
const noQuestions = (text: string) => /^(?:(?:暂无|没有|无|无需|本轮无|目前无|无新增)(?:待确认(?:的)?问题|问题|需确认事项)?|(?:所有|以上|全部).*(?:已确认|已明确))(?:[（(][^）)]*[）)])?[。.!！\s]*$/.test(plain(text))
const cleanItem = (text: string) => text.trim().replace(/^(?:[-+*]|\d+[.)、）])\s+/, '').replace(/^\[ \]\s*/, '').trim()

function tableQuestions(tokens: MarkdownToken[]): string[] {
  const rows: string[][] = []
  let cells: string[] = []
  for (const token of tokens) {
    if (token.type === 'tr_open') cells = []
    else if (token.type === 'inline') cells.push(token.content || '')
    else if (token.type === 'tr_close') rows.push(cells)
  }
  const headers = rows.shift() || []
  const isMetadata = (index: number) => /^(?:编号|序号|ID|状态)$/i.test(plain(headers[index] || ''))
  const questionIndex = headers.findIndex(text => /问题|确认事项|确认点/.test(plain(text)))
  const questionColumn = questionIndex < 0 ? headers.findIndex((_, index) => !isMetadata(index)) : questionIndex
  const statusColumn = headers.findIndex(text => /状态/.test(plain(text)))
  return rows.filter(row => statusColumn < 0 || !/^(?:已确认|已回答|已解决)$/.test(plain(row[statusColumn] || '')))
    .map(row => [row[questionColumn] || '', ...row.map((cell, index) => {
      if (isMetadata(index) || index === questionColumn) return ''
      return '**' + (headers[index] || '补充') + '：**' + cell
    })].filter(Boolean).join('\n\n'))
}

/** Read only explicit clarification sections, using Markdown structure to avoid code samples and nested suggestions. */
function questionsIn(document: string): string[] {
  const lines = document.split(/\r?\n/)
  const tokens = markdown.parse(document, {})
  const result: string[] = []
  let sectionDepth: number | null = null
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    if (token.type === 'heading_open') {
      const title = tokens[index + 1]?.content || ''
      if (sectionTitle(title)) { sectionDepth = token.hLevel || 1; index += 2; continue }
      if (sectionDepth !== null && (token.hLevel || 1) <= sectionDepth) sectionDepth = null
      if (sectionDepth !== null && token.lines) {
        // A nested heading can itself identify a question; retain its following explanation.
        let end = index + 3
        while (end < tokens.length && tokens[end]?.type !== 'heading_open') end++
        const last = tokens.slice(index + 3, end).reverse().find(item => item.lines)?.lines?.[1] || token.lines[1]
        result.push(title + '\n\n' + lines.slice(token.lines[1], last).join('\n').trim())
        index = end - 1
      }
      continue
    }
    if (token.type === 'paragraph_open' && token.level === 0 && sectionTitle(tokens[index + 1]?.content || '')) {
      sectionDepth = 6
      index += 2
      continue
    }
    if (token.type === 'inline' && token.level === 1 && token.content) {
      const paragraphLines = token.content.split('\n')
      if (sectionTitle(paragraphLines[0] || '')) {
        sectionDepth = 6
        const rest = paragraphLines.slice(1).join('\n').trim()
        if (rest && !noQuestions(rest)) result.push(...rest.split(/\n(?=\s*(?:\d+[、）)]|Q\d+[.、:：])\s*)/).map(cleanItem))
        continue
      }
    }
    if (sectionDepth === null) continue
    if (token.type === 'table_open') {
      let end = index + 1
      while (end < tokens.length && tokens[end]?.type !== 'table_close') end++
      result.push(...tableQuestions(tokens.slice(index, end)))
      index = end
    } else if (token.type === 'list_item_open' && token.lines) {
      let end = index + 1
      while (end < tokens.length && !(tokens[end]?.type === 'list_item_close' && tokens[end]?.level === token.level)) end++
      const text = lines.slice(...token.lines).join('\n')
      if (!/^\s*[-*+]\s+\[[xX]\]/.test(text)) result.push(cleanItem(text))
      index = end
    } else if (token.type === 'inline' && token.level === 1 && token.content) {
      const content = token.content.trim()
      if (noQuestions(content)) continue
      const numbered = content.split(/\n(?=\s*(?:\d+[、）)]|Q\d+[.、:：])\s*)/)
      if (numbered.length > 1 || /[?？]|是否|哪些|如何|哪种|何时/.test(content)) result.push(...numbered.map(cleanItem))
    }
  }
  return result.map(text => text.trim()).filter(text => text && !noQuestions(text))
}

export function pendingClarifications(output: { requirements: string; solutions: string }): ClarificationQuestion[] {
  const questions: ClarificationQuestion[] = []
  const seen = new Set<string>()
  for (const source of ['requirements', 'solutions'] as const) {
    for (const content of questionsIn(output[source])) {
      const key = plain(content.split('\n')[0] || '').replace(/^(?:Q\d+|\d+)[.、:：）)]?\s*/i, '').replace(/\s/g, '')
      if (!key || seen.has(key)) continue
      seen.add(key)
      questions.push({ id: 'q-' + (questions.length + 1), content, source })
    }
  }
  return questions
}

export function clarificationMessage(questions: ClarificationQuestion[], answers: Record<string, string>, note: string, revision: number): string {
  const replies = questions.filter(question => answers[question.id]?.trim()).map((question, index) => {
    const title = plain(question.content.split('\n')[0] || '').slice(0, 180)
    return (index + 1) + '. 问题（' + (question.source === 'requirements' ? '需求拆解' : '技术方案') + '）：' + title + '\n我的回复：' + answers[question.id]!.trim()
  })
  return CLARIFICATION_REPLY_PREFIX + '｜第 ' + revision + ' 版】\n\n' + replies.join('\n\n') +
    (note.trim() ? '\n\n其他补充：\n' + note.trim() : '') +
    '\n\n请据此更新完整需求拆解和技术方案；已回答的内容列为已确认事项，仅保留仍需决策的问题。'
}
