interface Options {
  html?: boolean
  linkify?: boolean
  breaks?: boolean
  linkTarget?: string
}

export interface MarkdownToken {
  type: string
  content?: string
  hLevel?: number
  level: number
  lines?: [number, number]
  children?: MarkdownToken[]
}

export default class Remarkable {
  constructor(preset: 'default' | 'full' | 'commonmark', options?: Options)
  parse(source: string, env?: Record<string, unknown>): MarkdownToken[]
  render(source: string): string
  renderer: { rules: Record<string, (...args: unknown[]) => string> }
}
