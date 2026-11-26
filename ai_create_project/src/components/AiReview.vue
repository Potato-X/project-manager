<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import { type AnalysisTask } from '../services/ai'

const props = defineProps<{ task: AnalysisTask; busy: boolean }>()
const emit = defineEmits<{ confirm: [selection: string]; refine: [message: string] }>()
const mode = ref<'decision' | 'feedback'>('decision')
const selection = ref('')
const feedback = ref('')
const editing = ref(false)
const panel = ref<HTMLElement | null>(null)
const input = ref<HTMLTextAreaElement | null>(null)
const ready = computed(() => props.task.status === 'completed')
const draft = computed({
  get: () => mode.value === 'decision' ? selection.value : feedback.value,
  set: (value: string) => { if (mode.value === 'decision') selection.value = value; else feedback.value = value },
})

watch(() => props.task.id, () => {
  mode.value = 'decision'
  selection.value = props.task.decision?.selection || ''
  feedback.value = ''
  editing.value = false
}, { immediate: true })
watch(() => props.task.decision?.selection, value => {
  selection.value = value || ''
  editing.value = false
})

async function focus() {
  panel.value?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' })
  await nextTick()
  input.value?.focus({ preventScroll: true })
}
function submit() {
  if (props.busy || !ready.value || !draft.value.trim()) return
  if (mode.value === 'decision') emit('confirm', selection.value.trim())
  else emit('refine', feedback.value.trim())
}
defineExpose({ focus })
</script>

<template>
  <section ref="panel" class="ai-output-card ai-review" aria-labelledby="ai-review-title" :aria-busy="busy">
    <h3 id="ai-review-title"><span>03</span>由你决定下一步<span class="ai-review-version">第 {{ task.revision || 1 }} 版</span></h3>
    <div class="ai-review-body">
      <p class="ai-review-intro">选定技术路线，或再聊聊你想调整的地方。</p>
      <div class="ai-review-modes" role="group" aria-label="选择下一步操作">
        <button type="button" :class="{ active: mode === 'decision' }" :aria-pressed="mode === 'decision'" :disabled="busy" @click="mode = 'decision'"><AppIcon name="check" :size="15" />确认技术方案</button>
        <button type="button" :class="{ active: mode === 'feedback' }" :aria-pressed="mode === 'feedback'" :disabled="busy" @click="mode = 'feedback'"><AppIcon name="edit" :size="15" />继续补充</button>
      </div>
      <p v-if="!ready" class="ai-review-wait" role="status">{{ task.status === 'failed' || task.status === 'cancelled' ? '本轮分析未完成，请先重试分析。已提交的补充会保留。' : '本轮分析完成后，就可以在这里确认方案或补充需求。' }}</p>
      <div v-else-if="mode === 'decision' && task.decision && !editing" class="ai-decision-saved" role="status">
        <div><AppIcon name="check" :size="17" /><strong>技术方案已确认</strong><button type="button" class="subtle-button" :disabled="busy" @click="editing = true">修改选择</button></div>
        <p>{{ task.decision.selection }}</p>
        <small>你的选择已保存，可前往「生成项目」页签；也可以继续补充需求。</small>
      </div>
      <form v-else class="ai-review-form" @submit.prevent="submit">
        <label for="ai-review-input">{{ mode === 'decision' ? '你的方案选择' : '想补充或调整什么？' }}</label>
        <textarea id="ai-review-input" ref="input" v-model="draft" required maxlength="3000" rows="4" :disabled="busy" :placeholder="mode === 'decision' ? '例如：选择方案 A，采用 Vue 3 + Vite，首版先完成项目与任务管理。' : '例如：团队更熟悉 React，希望改用 React；首版不需要登录，但请增加任务搜索。'" aria-describedby="ai-review-hint" @keydown.ctrl.enter.prevent="submit" @keydown.meta.enter.prevent="submit"></textarea>
        <div class="ai-review-input-footer"><p id="ai-review-hint">{{ mode === 'decision' ? '填写上方方案编号，也可以写明最终选择的技术栈。' : 'AI 会结合原始需求、已有分析和历次补充更新完整方案；新版需要重新确认。' }}</p><span>{{ draft.length }} / 3,000</span></div>
        <div class="ai-review-actions"><button v-if="editing && mode === 'decision'" type="button" class="subtle-button" :disabled="busy" @click="editing = false; selection = task.decision?.selection || ''">取消修改</button><button type="submit" class="primary-button" :disabled="busy || !draft.trim()">{{ busy ? (mode === 'decision' ? '正在保存…' : '正在提交…') : (mode === 'decision' ? '确认此方案' : '发送补充并更新') }}<AppIcon :name="mode === 'decision' ? 'check' : 'arrow-right'" :size="15" /></button></div>
      </form>
      <details v-if="task.feedback?.length" class="ai-feedback-history"><summary>查看已提交的补充 · {{ task.feedback.length }} 条</summary><ol><li v-for="(item, index) in task.feedback" :key="index"><span>第 {{ index + 1 }} 次补充</span><p>{{ item.message }}</p></li></ol></details>
    </div>
  </section>
</template>

<style scoped>
.ai-review { margin-top: 20px; scroll-margin-top: 18px; }
.ai-review-version { margin-left: auto; color: #8eaa85; font-size: 10px; font-weight: 400; }
.ai-review-body { padding: 18px; }
.ai-review-intro { font-size: 12px; color: #84927c; line-height: 1.8; margin-bottom: 14px; }
.ai-review-modes { display: flex; gap: 5px; padding: 4px; border-radius: 8px; background: #f2f6ee; margin-bottom: 18px; }
.ai-review-modes button { flex: 1; display: flex; align-items: center; justify-content: center; gap: 7px; background: transparent; color: #8b9a82; padding: 10px 8px; border-radius: 6px; font-size: 12px; }
.ai-review-modes button.active { background: #fff; color: #3f7951; box-shadow: 0 1px 4px #34512d0d; font-weight: 500; }
.ai-review-form label { display: block; font-size: 12px; color: #526b49; margin-bottom: 9px; }
.ai-review-form textarea { width: 100%; min-height: 112px; resize: vertical; border: 1px solid #dfe8d8; border-radius: 8px; padding: 12px; background: #fcfdfb; color: #4d6345; font-size: 12px; line-height: 1.9; }
.ai-review-form textarea::placeholder { color: #a1af98; }
.ai-review-form textarea:focus { outline: 2px solid #9dcca5; outline-offset: 2px; }
.ai-review-input-footer { display: flex; align-items: start; gap: 12px; margin-top: 8px; color: #97a28c; font-size: 10px; line-height: 1.8; }
.ai-review-input-footer p { flex: 1; }
.ai-review-input-footer > span { white-space: nowrap; }
.ai-review-actions { display: flex; justify-content: flex-end; align-items: center; gap: 10px; margin-top: 16px; }
.ai-review-wait { margin: 0; color: #8a9c7e; font-size: 12px; line-height: 1.9; }
.ai-decision-saved { padding: 14px; border: 1px solid #dfead8; border-radius: 8px; background: #f5faf1; }
.ai-decision-saved > div { display: flex; align-items: center; gap: 7px; color: #518453; font-size: 12px; }
.ai-decision-saved strong { font-weight: 500; }
.ai-decision-saved button { margin-left: auto; }
.ai-decision-saved p { margin: 12px 0 8px; font-size: 12px; line-height: 1.9; white-space: pre-wrap; overflow-wrap: anywhere; color: #546e48; }
.ai-decision-saved small { font-size: 10px; line-height: 1.8; color: #91a085; }
.ai-feedback-history { margin-top: 18px; padding-top: 14px; border-top: 1px solid #e9eee4; font-size: 11px; color: #91a085; }
.ai-feedback-history summary { cursor: pointer; padding: 3px 0; }
.ai-feedback-history summary:focus-visible { outline: 2px solid #70bda5; outline-offset: 3px; }
.ai-feedback-history ol { list-style: none; padding: 0; margin: 14px 0 0; }
.ai-feedback-history li { margin-top: 12px; padding-left: 12px; border-left: 2px solid #dfe9d7; }
.ai-feedback-history li > span { font-size: 10px; color: #9caa92; }
.ai-feedback-history li p { margin-top: 4px; color: #6f8262; line-height: 1.9; white-space: pre-wrap; overflow-wrap: anywhere; }
@media (max-width: 600px) {
  .ai-review-body { padding: 14px; }
  .ai-review-input-footer { flex-wrap: wrap; gap: 4px; }
  .ai-review-input-footer p { flex-basis: 100%; }
  .ai-review-input-footer > span { margin-left: auto; }
}
</style>
