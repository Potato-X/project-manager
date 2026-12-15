<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import MarkdownPreview from './MarkdownPreview.vue'
import { type AnalysisTask } from '../services/ai'
import {
  AI_SUGGESTION_REPLY, CLARIFICATION_MAX_LENGTH, CLARIFICATION_REPLY_PREFIX,
  clarificationMessage, type ClarificationQuestion,
} from '../utils/clarifications'

const props = defineProps<{ task: AnalysisTask; questions: ClarificationQuestion[]; busy: boolean; error: string }>()
const emit = defineEmits<{ submit: [message: string] }>()
interface AnswerDraft { text: string; suggest: boolean }
interface Draft { answers: Record<string, AnswerDraft>; note: string }
const draft = ref<Draft>({ answers: {}, note: '' })
const submitting = ref(false)
const storageFailed = ref(false)
const panel = ref<HTMLElement | null>(null)
const storageKey = (id: string) => 'sprout-clarification-draft-v1:' + id
const ready = computed(() => props.task.status === 'completed')
const history = computed(() => (props.task.feedback || []).filter(item => item.message.startsWith(CLARIFICATION_REPLY_PREFIX)))
const answers = computed(() => Object.fromEntries(props.questions.map(question => {
  const entry = draft.value.answers[question.id]
  return [question.id, entry?.suggest ? AI_SUGGESTION_REPLY : entry?.text.trim() || '']
})))
const answered = computed(() => props.questions.filter(question => answers.value[question.id]).length)
const message = computed(() => clarificationMessage(props.questions, answers.value, draft.value.note, props.task.revision || 1))
const tooLong = computed(() => message.value.length > CLARIFICATION_MAX_LENGTH)
const canSubmit = computed(() => ready.value && !props.busy && !submitting.value && props.questions.length > 0 && answered.value === props.questions.length && !tooLong.value)

watch(() => [props.task.id, props.questions.map(question => question.content).join('\u0000')], (current, previous) => {
  if (submitting.value && previous && previous[0] !== current[0]) {
    try { localStorage.removeItem(storageKey(previous[0]!)) } catch { /* A saved draft may remain. */ }
  }
  submitting.value = false
  const next: Draft = { answers: Object.fromEntries(props.questions.map(question => [question.id, { text: '', suggest: false }])), note: '' }
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey(props.task.id)) || 'null')
    if (saved && saved.questions === current[1]) {
      for (const question of props.questions) {
        const entry = saved.answers?.[question.id]
        if (entry && typeof entry.text === 'string' && typeof entry.suggest === 'boolean') {
          next.answers[question.id] = { text: entry.text.slice(0, 1000), suggest: entry.suggest }
        }
      }
      if (typeof saved.note === 'string') next.note = saved.note.slice(0, 600)
    }
  } catch { /* The form remains usable when browser storage is unavailable. */ }
  draft.value = next
}, { immediate: true })

watch(draft, value => {
  if (!ready.value || !props.questions.length) return
  try {
    localStorage.setItem(storageKey(props.task.id), JSON.stringify({
      ...value, questions: props.questions.map(question => question.content).join('\u0000'),
    }))
    storageFailed.value = false
  } catch { storageFailed.value = true }
}, { deep: true })
watch(() => props.busy, busy => { if (!busy) submitting.value = false })

function submit() {
  if (!canSubmit.value) return
  submitting.value = true
  emit('submit', message.value)
}
async function focus() {
  await nextTick()
  panel.value?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' })
  panel.value?.querySelector<HTMLTextAreaElement>('textarea:not(:disabled)')?.focus({ preventScroll: true })
}
defineExpose({ focus })
</script>

<template>
  <section ref="panel" class="clarifications" aria-labelledby="clarification-title" :aria-busy="busy">
    <header class="clarification-heading">
      <span class="clarification-icon"><AppIcon name="help" :size="21" /></span>
      <div><span class="clarification-eyebrow">LET'S MAKE IT CLEAR</span><h3 id="clarification-title">{{ questions.length ? '还有几个细节，想听听你的想法' : '你的确认回复已记录' }}</h3></div>
      <span v-if="ready && questions.length" class="clarification-progress" role="status">已填写 {{ answered }} / {{ questions.length }}</span>
    </header>
    <p v-if="questions.length" class="clarification-intro">逐项回复下面的问题，也可以请 AI 给出建议。提交后会结合这些回复更新需求与技术方案。</p>
    <p v-else class="clarification-intro" role="status">{{ ready ? '本版没有新增待确认问题，可以继续选择技术方案。' : task.status === 'failed' || task.status === 'cancelled' ? '回复已保留，本轮分析未完成。请重试分析后查看更新结果。' : '回复已保留，正在更新分析。完成后可查看确认结果和新的待确认问题。' }}</p>
    <form v-if="ready && questions.length" @submit.prevent="submit">
      <fieldset :disabled="busy || submitting">
        <legend class="clarification-sr-only">逐项回复待确认问题</legend>
        <ol class="clarification-list">
          <li v-for="(question, index) in questions" :key="question.id" class="clarification-item" :class="{ filled: answers[question.id] }">
            <div class="clarification-item-top"><span class="clarification-number">Q{{ index + 1 }}</span><span>{{ question.source === 'solutions' ? '技术方案' : '需求细节' }}</span><span class="clarification-item-status"><AppIcon v-if="answers[question.id]" name="check" :size="12" />{{ answers[question.id] ? '已填写，待提交' : '待回复' }}</span></div>
            <div :id="'clarification-question-' + question.id" class="clarification-question"><MarkdownPreview :content="question.content" /></div>
            <div class="clarification-modes" role="group" :aria-labelledby="'clarification-question-' + question.id">
              <button type="button" :class="{ selected: !draft.answers[question.id]!.suggest }" :aria-pressed="!draft.answers[question.id]!.suggest" @click="draft.answers[question.id]!.suggest = false">我来确认</button>
              <button type="button" :class="{ selected: draft.answers[question.id]!.suggest }" :aria-pressed="draft.answers[question.id]!.suggest" @click="draft.answers[question.id]!.suggest = true"><AppIcon name="sparkles" :size="12" />请 AI 建议</button>
            </div>
            <p v-if="draft.answers[question.id]!.suggest" class="clarification-suggestion">AI 会在新版中给出建议，并写明理由和采用的假设。</p>
            <template v-else>
              <label :for="'clarification-answer-' + question.id" class="clarification-sr-only">问题 {{ index + 1 }} 的回复</label>
              <textarea :id="'clarification-answer-' + question.id" v-model="draft.answers[question.id]!.text" rows="3" maxlength="1000" required :aria-describedby="'clarification-question-' + question.id" placeholder="写下你的选择、限制或期望，例如：首版只需要管理员登录。"></textarea>
            </template>
          </li>
        </ol>
        <label for="clarification-note" class="clarification-note-label">其他补充<span>选填</span></label>
        <textarea id="clarification-note" v-model="draft.note" rows="2" maxlength="600" placeholder="还有其他想法？可以一起告诉 AI。"></textarea>
        <div class="clarification-footer">
          <p id="clarification-submit-hint">{{ storageFailed ? '当前浏览器无法保存草稿，请保持页面打开。' : '回复草稿会保存在当前浏览器。' }}<br />提交后生成新版本，需要重新确认技术方案。</p>
          <span :class="{ 'over-limit': tooLong }">{{ message.length }} / 3,000 字</span>
          <button type="submit" class="primary-button" :disabled="!canSubmit" aria-describedby="clarification-submit-hint">{{ submitting ? '正在提交回复…' : '提交回复，更新分析' }}<AppIcon name="arrow-right" :size="15" /></button>
        </div>
      </fieldset>
      <p v-if="tooLong" class="ai-feedback error" role="alert">问题引用与回复合计超过 3,000 字，请精简回复或其他补充后再提交。</p>
      <p v-else-if="answered < questions.length" class="clarification-hint">还有 {{ questions.length - answered }} 个问题未填写；不确定的项目可以选择「请 AI 建议」。</p>
      <p v-if="error" class="ai-feedback error" role="alert">{{ error }} 回复草稿已保留，可以重试提交。</p>
    </form>
    <details v-if="history.length" class="clarification-history" :open="!ready">
      <summary>已提交的确认回复 · {{ history.length }} 轮</summary>
      <article v-for="(item, index) in history" :key="index"><span>第 {{ index + 1 }} 轮确认</span><p>{{ item.message }}</p></article>
    </details>
  </section>
</template>

<style scoped>
.clarifications { padding: 22px; border: 1px solid #dce9df; border-radius: 12px; background: linear-gradient(140deg, #f2f8f2, #fcfdfb 70%); scroll-margin-top: 20px; }
.clarification-heading { display: flex; align-items: center; gap: 12px; }
.clarification-icon { width: 43px; height: 43px; border-radius: 13px; background: #e0eee3; color: #4b8862; display: grid; place-items: center; flex-shrink: 0; }
.clarification-eyebrow { color: #8aa293; font-size: 8px; letter-spacing: 1.5px; }
.clarification-heading h3 { font-size: 15px; color: #3e634a; font-weight: 550; margin-top: 5px; line-height: 1.6; }
.clarification-progress { margin-left: auto; white-space: nowrap; color: #5f8b6b; font-size: 11px; padding: 6px 10px; border: 1px solid #d9e7d9; border-radius: 20px; background: #fff9; }
.clarification-intro { color: #829786; font-size: 12px; line-height: 1.9; margin: 14px 0 18px; }
fieldset { border: 0; padding: 0; margin: 0; min-width: 0; }
.clarification-list { list-style: none; padding: 0; margin: 0 0 18px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.clarification-item { background: #fff; border: 1px solid #e3ebe1; border-radius: 9px; padding: 16px; min-width: 0; transition: border-color .18s; }
.clarification-item.filled { border-color: #b7d4be; }
.clarification-item-top { display: flex; align-items: center; gap: 8px; color: #94a28e; font-size: 10px; margin-bottom: 12px; }
.clarification-number { font-size: 10px; background: #edf5ea; color: #68916d; padding: 4px 7px; border-radius: 5px; }
.clarification-item-status { margin-left: auto; display: inline-flex; align-items: center; gap: 4px; }
.filled .clarification-item-status { color: #6d9874; }
.clarification-question { margin-bottom: 14px; }
.clarification-question :deep(.markdown-preview) { font-size: 12px; }
.clarification-modes { display: flex; gap: 7px; margin-bottom: 10px; }
.clarification-modes button { display: inline-flex; align-items: center; gap: 5px; font-size: 10px; padding: 6px 10px; border: 1px solid #e5ebe2; background: #fff; color: #96a18f; border-radius: 20px; }
.clarification-modes button.selected { border-color: #c6ddca; color: #4e825d; background: #eff7ee; }
textarea { display: block; resize: vertical; width: 100%; min-height: 65px; padding: 11px 12px; border: 1px solid #dfe8dc; border-radius: 7px; background: #fcfdfb; color: #4b6651; font-size: 12px; line-height: 1.85; }
textarea::placeholder { color: #a0ae9c; }
textarea:focus { outline: 2px solid #98c5a2; outline-offset: 2px; }
.clarification-suggestion { min-height: 90px; padding: 14px; border: 1px dashed #d4e4d2; border-radius: 7px; background: #f7faf4; color: #859a7e; font-size: 12px; line-height: 1.9; }
.clarification-note-label { display: block; font-size: 12px; color: #657f63; margin-bottom: 9px; }
.clarification-note-label span { font-size: 10px; color: #a0ad98; margin-left: 8px; }
.clarification-footer { display: flex; align-items: center; gap: 14px; margin-top: 16px; flex-wrap: wrap; }
.clarification-footer p { flex: 1; min-width: 180px; color: #96a28e; font-size: 10px; line-height: 1.9; }
.clarification-footer > span { font-size: 10px; color: #93a18b; white-space: nowrap; }
.clarification-footer > .over-limit { color: #b46c53; }
.clarification-footer button { font-size: 12px; }
.clarification-hint { margin-top: 12px; font-size: 11px; color: #92a087; line-height: 1.8; }
.clarification-history { margin-top: 18px; border-top: 1px solid #e0e9db; padding-top: 14px; font-size: 11px; color: #879c80; }
.clarification-history summary { cursor: pointer; }
.clarification-history article { margin-top: 14px; border-left: 2px solid #cfe0c9; padding-left: 12px; }
.clarification-history article > span { font-size: 10px; color: #9aaa91; }
.clarification-history article p { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.9; font-size: 12px; margin-top: 7px; color: #708566; }
.clarification-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
@media (max-width: 700px) {
  .clarifications { padding: 16px; }
  .clarification-heading { flex-wrap: wrap; gap: 10px; }
  .clarification-heading h3 { font-size: 13px; }
  .clarification-progress { margin-left: 53px; padding: 4px 9px; }
  .clarification-list { grid-template-columns: minmax(0, 1fr); }
  .clarification-footer p { flex-basis: 100%; }
  .clarification-footer button { margin-left: auto; }
}
</style>
