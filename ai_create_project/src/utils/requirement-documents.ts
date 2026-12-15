export const MAX_REQUIREMENT_CHARACTERS = 100_000
export const MAX_REQUIREMENT_DOCUMENT_BYTES = 20 * 1024 * 1024
export const REQUIREMENT_DOCUMENT_ACCEPT = '.pdf,.md,.docx,.doc,.txt,application/pdf,text/markdown,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/msword'

export function validateRequirementFile(file: { name: string; size: number }): string | undefined {
  if (!/\.(pdf|md|docx|doc|txt)$/i.test(file.name)) return '请选择 PDF、Markdown（.md）、Word（.docx、.doc）或 .txt 文档。'
  if (!file.size) return '文件内容为空，请选择有内容的需求文档。'
  if (file.size > MAX_REQUIREMENT_DOCUMENT_BYTES) return '文件超过 20 MB，请精简或拆分后导入。'
  return undefined
}

export function appendRequirementDocument(description: string, filename: string, text: string): string {
  const content = text.trim()
  if (!content) throw new Error('文档没有可导入的文字。')
  const prefix = description.trimEnd()
  const merged = prefix ? `${prefix}\n\n【需求文档：${filename.replace(/[\r\n]/g, ' ')}】\n${content}` : content
  if (merged.length > MAX_REQUIREMENT_CHARACTERS) throw new Error('合并后需求超过 100,000 字，请精简现有内容或按业务模块分批导入；本次内容未合并。')
  return merged
}
