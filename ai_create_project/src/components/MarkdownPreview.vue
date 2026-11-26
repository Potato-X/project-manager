<script setup lang="ts">
import { computed } from 'vue'
import Remarkable from '../vendor/remarkable'

const props = defineProps<{ content: string }>()
const markdown = new Remarkable('full', { html: false, linkify: false, breaks: true })

markdown.renderer.rules.table_open = () => '<div class="markdown-table-scroll" tabindex="0" role="region" aria-label="表格，可横向滚动"><table>\n'
markdown.renderer.rules.table_close = () => '</table></div>\n'

const html = computed(() => markdown.render(props.content))
</script>

<template>
  <div class="markdown-preview" v-html="html"></div>
</template>

<style scoped>
.markdown-preview { min-width: 0; overflow-wrap: anywhere; color: #52654f; font-size: 13px; line-height: 1.9; }
.markdown-preview :deep(> :first-child) { margin-top: 0; }
.markdown-preview :deep(> :last-child) { margin-bottom: 0; }
.markdown-preview :deep(h1), .markdown-preview :deep(h2), .markdown-preview :deep(h3),
.markdown-preview :deep(h4), .markdown-preview :deep(h5), .markdown-preview :deep(h6) { margin: 1.5em 0 .65em; font-weight: 600; line-height: 1.5; color: #345340; }
.markdown-preview :deep(h1) { font-size: 1.6em; }
.markdown-preview :deep(h2) { font-size: 1.35em; padding-bottom: .45em; border-bottom: 1px solid #e6eee2; }
.markdown-preview :deep(h3) { font-size: 1.15em; }
.markdown-preview :deep(h4), .markdown-preview :deep(h5), .markdown-preview :deep(h6) { font-size: 1em; }
.markdown-preview :deep(p), .markdown-preview :deep(ul), .markdown-preview :deep(ol),
.markdown-preview :deep(blockquote), .markdown-preview :deep(pre), .markdown-preview :deep(dl) { margin: 0 0 1em; }
.markdown-preview :deep(ul), .markdown-preview :deep(ol) { padding-left: 1.8em; }
.markdown-preview :deep(li) { margin: .3em 0; }
.markdown-preview :deep(li > ul), .markdown-preview :deep(li > ol), .markdown-preview :deep(li > p) { margin: .35em 0; }
.markdown-preview :deep(li::marker) { color: #7c9a75; }
.markdown-preview :deep(strong), .markdown-preview :deep(dt) { font-weight: 600; color: #3b5944; }
.markdown-preview :deep(a) { color: #238b68; text-decoration: underline; text-underline-offset: 3px; }
.markdown-preview :deep(blockquote) { padding: .7em 1em; background: #f3f8ef; border-left: 3px solid #a2c697; border-radius: 0 7px 7px 0; color: #74856b; }
.markdown-preview :deep(blockquote > :last-child) { margin-bottom: 0; }
.markdown-preview :deep(code), .markdown-preview :deep(pre) { font-family: 'Cascadia Code', Consolas, monospace; font-size: .9em; }
.markdown-preview :deep(code) { padding: .15em .4em; border-radius: 4px; background: #f0f5ec; color: #4c7750; }
.markdown-preview :deep(pre) { padding: 14px 16px; overflow-x: auto; background: #f6f8f3; border: 1px solid #e5ecdf; border-radius: 8px; line-height: 1.75; white-space: pre; overflow-wrap: normal; }
.markdown-preview :deep(pre code) { padding: 0; border: 0; background: transparent; color: inherit; font-size: 1em; }
.markdown-preview :deep(.markdown-table-scroll) { max-width: 100%; overflow-x: auto; margin: 1em 0; border: 1px solid #e1e9db; border-radius: 8px; scrollbar-width: thin; }
.markdown-preview :deep(.markdown-table-scroll:focus-visible) { outline: 2px solid #70bda5; outline-offset: 2px; }
.markdown-preview :deep(table) { width: 100%; border-collapse: collapse; font-size: .95em; }
.markdown-preview :deep(th), .markdown-preview :deep(td) { min-width: 100px; padding: 10px 13px; border-right: 1px solid #e5ecdf; border-bottom: 1px solid #e5ecdf; text-align: left; vertical-align: top; }
.markdown-preview :deep(th) { background: #eef5e9; color: #42633e; font-weight: 600; }
.markdown-preview :deep(tr:nth-child(even) td) { background: #fafcf7; }
.markdown-preview :deep(tr:last-child td) { border-bottom: 0; }
.markdown-preview :deep(th:last-child), .markdown-preview :deep(td:last-child) { border-right: 0; }
.markdown-preview :deep(hr) { margin: 1.5em 0; border: 0; border-top: 1px solid #e1e9db; }
.markdown-preview :deep(img) { max-width: 100%; height: auto; border-radius: 6px; }
.markdown-preview :deep(dd) { margin-left: 1.5em; }
@media (max-width: 600px) {
  .markdown-preview { font-size: 12px; }
  .markdown-preview :deep(th), .markdown-preview :deep(td) { padding: 8px 10px; }
}
</style>
