<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import MarkdownPreview from './MarkdownPreview.vue'
import AiReview from './AiReview.vue'
import AiGeneration from './AiGeneration.vue'
import AiClarifications from './AiClarifications.vue'
import { CLARIFICATION_REPLY_PREFIX, pendingClarifications } from '../utils/clarifications'
import { API_BASE, aiRequest, type AnalysisTask, type GenerationTask } from '../services/ai'

const props = defineProps<{ name: string; projectType: string; description: string; taskId: string | null; autoStart: boolean; page: 'requirements' | 'solutions' | 'generation'; managedProjectId?: string }>()
const emit = defineEmits<{
  created: [id: string]; settings: []; change: [task: AnalysisTask | null];
  generation: [task: GenerationTask | null]; active: [value: boolean]; manage: [id: string];
  navigate: [page: 'description' | 'requirements' | 'solutions' | 'generation'];
}>()
const task = ref<AnalysisTask | null>(null)
const starting = ref(false)
const cancelling = ref(false)
const loading = ref(Boolean(props.taskId))
const reviewing = ref(false)
const generating = ref(false)
const reviewPanel = ref<InstanceType<typeof AiReview> | null>(null)
const clarificationPanel = ref<InstanceType<typeof AiClarifications> | null>(null)
const questions = computed(() => task.value?.status === 'completed' ? pendingClarifications(task.value.output) : [])
const hasClarifications = computed(() => questions.value.length || task.value?.feedback?.some(item => item.message.startsWith(CLARIFICATION_REPLY_PREFIX)))
const error = ref('')
const reconnecting = ref(false)
let source: EventSource | null = null
let disposed = false
const running = computed(() => task.value?.status === 'queued' || task.value?.status === 'running')
const busy = computed(() => starting.value || cancelling.value || reviewing.value || loading.value)
watch(task, value => emit('change', value), { deep: true, immediate: true, flush: 'sync' })
watch(() => busy.value || running.value || generating.value, value => emit('active', value), { immediate: true })
const pageHeading = computed(() => ({
  requirements: { eyebrow: '02 / REQUIREMENTS', title: '把想法，整理成清晰的需求。', description: '查看功能拆解，回复待确认问题，再选择合适的实现路线。' },
  solutions: { eyebrow: '03 / TECHNICAL SOLUTION', title: '选一条适合你的技术路线。', description: '对比方案，在这里确认选择，或补充需求让 AI 继续完善。' },
  generation: { eyebrow: '04 / BUILD YOUR PROJECT', title: '让确定的方案，生长成项目。', description: '按你确认的需求与方案编写代码，完成后下载项目源码。' },
})[props.page])
const statusLabel = computed(() => {
  if (starting.value) return '正在创建分析任务…'
  if (loading.value) return '正在恢复最近的分析…'
  if (!task.value) return '准备开始需求分析'
  if (task.value.status === 'completed' && questions.value.length) return '分析完成，还有 ' + questions.value.length + ' 个问题待回复'
  if (task.value?.status === 'completed') return task.value.decision ? '技术方案已确认，可以生成项目' : '分析完成，等待你确认方案'
  if (task.value?.status === 'cancelled') return '分析已停止'
  if (task.value?.status === 'failed') return '本次分析未完成'
  return task.value?.stage === 'solutions' ? '正在推荐技术方案…' : '正在拆解项目需求…'
})

async function focusClarifications() {
  emit('navigate', 'requirements')
  await nextTick()
  clarificationPanel.value?.focus()
}

function watchTask(id: string) {
  source?.close()
  const stream = new EventSource(`${API_BASE}/ai/tasks/${id}/events`)
  source = stream
  stream.onopen = () => { if (source === stream && !disposed) reconnecting.value = false }
  stream.onmessage = event => {
    if (source !== stream || disposed) return
    try {
      const data = JSON.parse(event.data)
      if (data.kind === 'snapshot' || data.kind === 'finished') {
        task.value = data.task as AnalysisTask
        error.value = task.value.error?.message || ''
        if (!running.value) source?.close()
      } else if (data.kind === 'stage' && task.value) {
        task.value.stage = data.stage
        task.value.status = 'running'
      } else if (data.kind === 'delta' && task.value && (data.stage === 'requirements' || data.stage === 'solutions')) {
        task.value.output[data.stage as 'requirements' | 'solutions'] += data.text
      }
    } catch { error.value = '收到的分析事件格式异常，请重新打开分析结果。' }
  }
  stream.onerror = () => { if (source === stream && !disposed) reconnecting.value = true }
}

function acceptTask(created: AnalysisTask) {
  if (disposed) return
  emit('created', created.id)
  source?.close()
  task.value = created
  reconnecting.value = false
  error.value = created.error?.message || ''
  if (running.value) watchTask(created.id)
}

async function start() {
  if (props.managedProjectId) { emit('manage', props.managedProjectId); return }
  if (busy.value || running.value || generating.value) return
  if (!task.value && props.taskId) { await loadExisting(); return }
  source?.close()
  starting.value = true
  error.value = ''
  reconnecting.value = false
  try {
    const created = task.value
      ? await aiRequest<AnalysisTask>(`/tasks/${task.value.id}/retry`, { method: 'POST' })
      : await aiRequest<AnalysisTask>('/requirements', {
        method: 'POST', body: JSON.stringify({ name: props.name, type: props.projectType, description: props.description }),
      })
    acceptTask(created)
    emit('navigate', 'requirements')
  } catch (cause) { if (!disposed) error.value = (cause as Error).message }
  finally { starting.value = false }
}

async function confirmSelection(selection: string) {
  if (props.managedProjectId) { emit('manage', props.managedProjectId); return }
  if (!task.value || busy.value || running.value || generating.value) return
  reviewing.value = true
  error.value = ''
  try {
    const saved = await aiRequest<AnalysisTask>(`/tasks/${task.value.id}/decision`, {
      method: 'POST', body: JSON.stringify({ selection }),
    })
    if (!disposed) {
      task.value = saved
      emit('navigate', 'generation')
    }
  } catch (cause) { if (!disposed) error.value = (cause as Error).message }
  finally { reviewing.value = false }
}

async function refine(message: string) {
  if (props.managedProjectId) { emit('manage', props.managedProjectId); return }
  if (!task.value || busy.value || running.value || generating.value) return
  reviewing.value = true
  error.value = ''
  try {
    const created = await aiRequest<AnalysisTask>(`/tasks/${task.value.id}/feedback`, {
      method: 'POST', body: JSON.stringify({ message }),
    })
    acceptTask(created)
    emit('navigate', 'requirements')
  } catch (cause) { if (!disposed) error.value = (cause as Error).message }
  finally { reviewing.value = false }
}

async function cancel() {
  if (!task.value) return
  cancelling.value = true
  try {
    task.value = await aiRequest<AnalysisTask>(`/tasks/${task.value.id}/cancel`, { method: 'POST' })
    source?.close()
  } catch (cause) { error.value = (cause as Error).message }
  finally { cancelling.value = false }
}

async function loadExisting() {
  if (!props.taskId) return
  loading.value = true
  error.value = ''
  try {
    const existing = await aiRequest<AnalysisTask>(`/tasks/${props.taskId}`)
    if (disposed) return
    acceptTask(existing)
  } catch (cause) { if (!disposed) error.value = (cause as Error).message }
  finally { loading.value = false }
}
onMounted(async () => {
  if (props.taskId) await loadExisting()
  else if (props.autoStart) await start()
})
onBeforeUnmount(() => { disposed = true; source?.close(); emit('active', false) })
</script>

<template>
  <section :id="`panel-${page}`" class="ai-analysis workflow-page" role="tabpanel" :aria-labelledby="`tab-${page}`" tabindex="0">
    <header class="workflow-page-heading"><div><span class="eyebrow">{{ pageHeading.eyebrow }}</span><h2>{{ pageHeading.title }}</h2><p>{{ pageHeading.description }}</p></div><span class="workflow-leaf" aria-hidden="true"><AppIcon :name="page === 'requirements' ? 'edit' : page === 'solutions' ? 'layers' : 'sprout'" :size="31" /></span></header>
    <div class="ai-analysis-summary"><span class="preview-icon"><AppIcon name="sparkles" :size="22" /></span><div><h3>{{ task?.input.name || name || '未命名项目' }}<span class="workflow-revision">第 {{ task?.revision || 1 }} 版</span></h3><p role="status">{{ statusLabel }}</p></div><span class="ai-protocol">{{ task?.model || 'LangGraph' }}</span></div>
    <div v-if="managedProjectId" class="workflow-confirmed"><div><span>项目已创建</span><p>后续需求更新、方案调整和功能迭代，请在我的已有项目中处理。</p></div><button type="button" class="secondary-button" @click="emit('manage', managedProjectId)">编辑已有项目</button></div>
    <p v-if="reconnecting && running" class="ai-feedback" role="status">连接中断，正在重连。后台任务会继续执行，重连后恢复完整内容。</p>
    <div v-show="page === 'requirements'" class="ai-output-grid">
      <AiClarifications v-if="task && hasClarifications && !managedProjectId" ref="clarificationPanel" :task="task" :questions="questions" :busy="busy || running || generating" :error="error" @submit="refine" />
      <section class="ai-output-card">
        <h3><span>02</span>需求拆解<AppIcon v-if="task && (task.stage === 'solutions' || task.status === 'completed')" name="check" :size="17" /></h3>
        <div v-if="task?.output.requirements" class="ai-output-text"><MarkdownPreview :content="task.output.requirements" /></div>
        <div v-else class="ai-output-empty"><AppIcon name="edit" :size="25" /><p>从你的想法里，整理清晰的功能清单。</p></div>
      </section>
    </div>
    <div v-show="page === 'solutions'" class="workflow-solutions">
      <div v-if="questions.length" class="workflow-clarification-notice"><AppIcon name="edit" :size="17" /><p>还有 {{ questions.length }} 个需求细节待确认。回复后，AI 会据此更新需求与技术方案。</p><button type="button" class="subtle-button" @click="focusClarifications">回复待确认问题<AppIcon name="arrow-right" :size="14" /></button></div>
      <section class="ai-output-card">
        <h3><span>03</span>技术方案<button v-if="task?.status === 'completed' && !managedProjectId" type="button" class="ai-review-link" @click="reviewPanel?.focus()">选择方案 / 继续补充<AppIcon name="arrow-right" :size="13" /></button></h3>
        <div v-if="task?.output.solutions" class="ai-output-text"><MarkdownPreview :content="task.output.solutions" /></div>
        <div v-else class="ai-output-empty"><AppIcon name="layers" :size="25" /><p>需求分析后，为你比较合适的技术路线。</p></div>
      </section>
      <AiReview v-if="task && !managedProjectId" ref="reviewPanel" :task="task" :busy="busy || generating" @confirm="confirmSelection" @refine="refine" />
    </div>
    <div v-show="page === 'generation'" class="workflow-generation">
      <div v-if="task?.decision" class="workflow-confirmed"><AppIcon name="check" :size="18" /><div><span>本次使用的技术方案</span><p>{{ task.decision.selection }}</p></div><button type="button" class="subtle-button" @click="emit('navigate', 'solutions')">查看 / 修改方案<AppIcon name="arrow-right" :size="14" /></button></div>
      <AiGeneration v-if="task?.status === 'completed' && task.decision" :analysis-id="task.id" :decision="task.decision" :disabled="busy || running" @active="generating = $event" @change="emit('generation', $event)" @manage="emit('manage', $event)" />
    </div>
    <p v-if="error" class="ai-feedback error" role="alert">{{ error }}</p>
    <p class="ai-muted">切换页签或打开设置时，后台任务会继续。补充需求会创建新版本，并需要重新确认方案。</p>
    <div class="workflow-actions"><button class="secondary-button" @click="emit('navigate', page === 'generation' ? 'solutions' : page === 'solutions' ? 'requirements' : 'description')">{{ page === 'generation' ? '返回技术方案' : page === 'solutions' ? '返回需求拆解' : '返回需求描述' }}</button><div><button class="subtle-button" @click="emit('settings')">AI 设置</button><button v-if="running" class="secondary-button" :disabled="cancelling" @click="cancel">{{ cancelling ? '正在停止…' : '停止分析' }}</button><button v-else-if="!starting && !loading && page !== 'generation'" class="secondary-button" :disabled="busy || generating" @click="start">{{ managedProjectId ? '编辑已有项目' : !task && taskId ? '重新读取结果' : task?.status === 'completed' ? '重新分析此版本' : '重试分析' }}</button><button v-if="page === 'requirements'" class="primary-button" :disabled="!task?.output.solutions && task?.status !== 'completed'" @click="emit('navigate', 'solutions')">查看技术方案<AppIcon name="arrow-right" :size="16" /></button><button v-if="page === 'solutions' && task?.decision" class="primary-button" @click="emit('navigate', 'generation')">前往生成项目<AppIcon name="arrow-right" :size="16" /></button></div></div>
  </section>
</template>
