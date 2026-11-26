interface Options {
  html?: boolean
  linkify?: boolean
  breaks?: boolean
  linkTarget?: string
}

export default class Remarkable {
  constructor(preset: 'default' | 'full' | 'commonmark', options?: Options)
  render(source: string): string
  renderer: { rules: Record<string, (...args: unknown[]) => string> }
}
