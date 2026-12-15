<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import ProjectTestReport from './ProjectTestReport.vue'
import { API_BASE, aiRequest, type AnalysisTask, type GenerationScope, type GenerationTask } from '../services/ai'

const props = defineProps<{ analysisId: string; decision: NonNullable<AnalysisTask['decision']>; disabled: boolean }>()
const emit = defineEmits<{ active: [value: boolean]; change: [task: GenerationTask | null]; manage: [id: string] }>()
const task = ref<GenerationTask | null>(null)
const loading = ref(true)
const starting = ref(false)
const cancelling = ref(false)
const downloading = ref(false)
const managing = ref(false)
const error = ref('')
const reconnecting = ref(false)
const loadFailed = ref(false)
const scope = ref<GenerationScope>('frontend')
const scopes: { id: GenerationScope; label: string; icon: string; description: string; detail: string }[] = [
  { id: 'frontend', label: '只生成前端', icon: 'layout', description: '页面、交互与界面样式', detail: '沿用已确认的前端框架，使用示例数据或本地存储独立演示。' },
  { id: 'backend', label: '只生成后端', icon: 'layers', description: 'NestJS 服务与数据接口', detail: '生成 Node.js + NestJS 后端，包含业务接口、数据持久化和 API 文档。' },
  { id: 'fullstack', label: '全栈项目', icon: 'folder', description: '前端 + NestJS 后端', detail: '配套生成 frontend / backend，统一接口约定，支持在根目录启动两端。' },
]
const selectedScope = computed(() => scopes.find(item => item.id === scope.value)!)
const scopeStorageKey = computed(() => `sprout-generation-scope-v1:${props.analysisId}:${props.decision.confirmedAt}`)
const panel = ref<HTMLElement | null>(null)
const running = computed(() => task.value?.status === 'queued' || task.value?.status === 'running')
const active = computed(() => loading.value || starting.value || cancelling.value || running.value)
const percent = computed(() => task.value?.status === 'completed' ? 100 : task.value?.stage === 'committing' ? 98 : task.value?.stage === 'packaging' ? 96 : task.value?.stage === 'testing' ? 88 : task.value?.totalFiles ? Math.min(85, Math.round(task.value.files.length / task.value.totalFiles * 85)) : 0)
const stageLabels = { planning: '规划文件清单', coding: '编写代码与测试', testing: '逐项功能验证', committing: '汇总 Git 提交', packaging: '整理与打包' }
const label = computed(() => {
  if (loading.value) return '正在读取项目生成记录…'
  if (starting.value) return '正在创建项目生成任务…'
  if (!task.value) return '让方案变成可以运行的项目'
  if (task.value.status === 'completed') return '项目源码已准备好'
  if (task.value.status === 'failed') return '这次生成未完成，可以继续创建'
  if (task.value.status === 'cancelled') return '项目生成已停止'
  if (task.value.stage === 'testing') return '正在验证构建并逐项测试功能…'
  if (task.value.stage === 'committing') return '正在汇总功能并保存 Git 版本…'
  if (task.value.stage === 'packaging') return '正在整理项目并打包…'
  if (task.value.stage === 'coding') return task.value.currentFiles && task.value.currentFiles.length > 1 ? '正在编写 ' + task.value.currentFiles.length + ' 个项目文件…' : '正在编写项目文件…'
  return '正在规划项目结构…'
})
let source: EventSource | null = null
let epoch = 0
let disposed = false

watch(active, value => emit('active', value), { immediate: true })
watch(task, value => emit('change', value), { deep: true, immediate: true })

function accept(next: GenerationTask) {
  source?.close()
  source = null
  scope.value = next.scope || 'frontend'
  rememberScope()
  task.value = next
  error.value = next.error?.message || ''
  reconnecting.value = false
  if (!running.value) return
  const stream = new EventSource(`${API_BASE}/ai/generations/${next.id}/events`)
  source = stream
  stream.onopen = () => { if (source === stream && !disposed) reconnecting.value = false }
  stream.onmessage = event => {
    if (source !== stream || disposed) return
    try {
      const data = JSON.parse(event.data)
      if (['snapshot', 'progress', 'finished'].includes(data.kind)) {
        task.value = data.task
        error.value = task.value?.error?.message || ''
        if (!running.value) stream.close()
      }
    } catch { error.value = '生成进度读取异常，请刷新页面后重新查看。' }
  }
  stream.onerror = () => { if (source === stream && !disposed) reconnecting.value = true }
}

function rememberScope() {
  try { localStorage.setItem(scopeStorageKey.value, scope.value) } catch { /* The server still stores generated scope. */ }
}
async function selectScope(value: GenerationScope) {
  if (value === scope.value || active.value || props.disabled || downloading.value) return
  scope.value = value
  rememberScope()
  await load()
}
async function load(restore = false) {
  const current = ++epoch
  source?.close()
  source = null
  task.value = null
  loading.value = true
  error.value = ''
  loadFailed.value = false
  let query = `?scope=${scope.value}`
  if (restore) {
    let saved: string | null = null
    try { saved = localStorage.getItem(scopeStorageKey.value) } catch { /* Fall back to latest server record. */ }
    if (scopes.some(item => item.id === saved)) { scope.value = saved as GenerationScope; query = `?scope=${scope.value}` }
    else { scope.value = 'frontend'; query = '' }
  }
  try {
    const existing = await aiRequest<GenerationTask | null>(`/tasks/${props.analysisId}/generation${query}`)
    if (!disposed && epoch === current && existing) accept(existing)
  } catch (cause) { if (!disposed && epoch === current) { error.value = (cause as Error).message; loadFailed.value = true } }
  finally { if (!disposed && epoch === current) loading.value = false }
}
watch(() => [props.analysisId, props.decision.confirmedAt, props.decision.selection], () => load(true), { immediate: true })

async function generate(restart = false) {
  if (active.value || props.disabled) return
  if (loadFailed.value) { await load(); return }
  if (restart && !window.confirm('确定重新生成吗？将创建新的任务并从文件规划开始。当前任务和已保存文件仍会保留。')) return
  starting.value = true
  error.value = ''
  const current = epoch
  try {
    const path = task.value && ['failed', 'cancelled'].includes(task.value.status)
      ? `/generations/${task.value.id}/${restart ? 'retry' : 'resume'}` : `/tasks/${props.analysisId}/generate`
    const next = await aiRequest<GenerationTask>(path, { method: 'POST', body: JSON.stringify({ scope: scope.value }) })
    if (!disposed && epoch === current) accept(next)
  } catch (cause) { if (!disposed && epoch === current) error.value = (cause as Error).message }
  finally { starting.value = false }
}
async function cancel() {
  if (!task.value || !running.value || cancelling.value) return
  cancelling.value = true
  try {
    const saved = await aiRequest<GenerationTask>(`/generations/${task.value.id}/cancel`, { method: 'POST' })
    if (!disposed) accept(saved)
  } catch (cause) { if (!disposed) error.value = (cause as Error).message }
  finally { cancelling.value = false }
}
async function download() {
  if (!task.value?.artifact || downloading.value) return
  downloading.value = true
  error.value = ''
  try {
    const response = await fetch(`${API_BASE}/ai/generations/${task.value.id}/download`)
    if (!response.ok) {
      const body = await response.json().catch(() => null)
      throw new Error(body?.message || '项目下载失败，请稍后重试。')
    }
    const url = URL.createObjectURL(await response.blob())
    const link = document.createElement('a')
    link.href = url
    link.download = task.value.artifact.filename
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 60000)
  } catch (cause) { if (!disposed) error.value = (cause as Error).message }
  finally { downloading.value = false }
}
async function manage() {
  if (!task.value || managing.value) return
  managing.value = true
  try {
    const project = await aiRequest<{ id: string }>(`/generations/${task.value.id}/manage`, { method: 'POST' })
    if (!disposed) emit('manage', project.id)
  } catch (cause) { if (!disposed) error.value = (cause as Error).message }
  finally { managing.value = false }
}
onBeforeUnmount(() => { disposed = true; ++epoch; source?.close(); emit('active', false) })
function focus() {
  panel.value?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' })
  panel.value?.focus({ preventScroll: true })
}
defineExpose({ focus })
</script>

<template>
  <section ref="panel" tabindex="-1" class="ai-output-card ai-generation" aria-labelledby="generation-title" :aria-busy="active">
    <h3 id="generation-title"><span>04</span>生成你的项目<AppIcon :name="task?.status === 'completed' ? 'check' : 'folder'" :size="17" /></h3>
    <div class="generation-body">
      <fieldset class="generation-scope" :disabled="active || disabled || downloading">
        <legend>生成范围<span>这一次，你想交付哪些部分？</span></legend>
        <div class="generation-scope-options">
          <label v-for="item in scopes" :key="item.id" :class="['generation-scope-option', { selected: scope === item.id }]">
            <input type="radio" name="generation-scope" :value="item.id" :checked="scope === item.id" :aria-label="item.label" @change="selectScope(item.id)" />
            <span class="scope-option-icon"><AppIcon :name="item.icon" :size="20" /></span>
            <span class="scope-option-copy"><strong>{{ item.label }}</strong><small>{{ item.description }}</small></span>
            <span class="scope-option-check"><AppIcon v-if="scope === item.id" name="check" :size="11" /></span>
          </label>
        </div>
        <p class="generation-scope-detail" role="status">{{ selectedScope.detail }}<span v-if="running">生成中，范围已锁定。</span></p>
      </fieldset>
      <div class="generation-heading"><span class="generation-icon"><AppIcon :name="task?.status === 'completed' ? 'check' : 'sparkles'" :size="23" /></span><div><h4 role="status">{{ label }}</h4><p>{{ task?.status === 'completed' ? `${task.projectName} · ${task.files.length} 个文件 · ZIP 源码包` : '依据本版需求拆解、补充记录和已确认的技术方案生成。' }}</p></div></div>
      <p v-if="!task && !loading" class="generation-intro">{{ selectedScope.label }}将使用本版需求与方案生成，并附上本地启动说明。切换范围可以分别生成和下载对应项目。</p>
      <template v-if="task">
        <div class="generation-progress-meta"><span>{{ task.stage ? stageLabels[task.stage] : '准备生成' }}</span><span>{{ task.files.length }} / {{ task.totalFiles || '—' }}</span></div>
        <div class="generation-progress" role="progressbar" aria-label="项目生成进度" :aria-valuenow="percent" aria-valuemin="0" aria-valuemax="100"><span :style="{ width: `${Math.max(percent, running ? 4 : 0)}%` }"></span></div>
        <p v-if="running && task.currentFile" class="generation-current"><AppIcon name="edit" :size="13" /><code>{{ task.currentFile }}</code></p>
        <details v-if="task.files.length" class="generation-files"><summary>查看已生成的文件 · {{ task.files.length }}</summary><ul><li v-for="file in task.files" :key="file.path"><AppIcon name="file" :size="13" /><code>{{ file.path }}</code><AppIcon name="check" :size="13" /></li></ul></details>
        <div v-if="task.status === 'completed'" class="generation-ready"><p>下载解压后，按 README 配置环境，再在项目根目录运行：</p><code>npm install<br />npm run dev</code><p v-if="scope === 'fullstack'">frontend 为前端，backend 为 NestJS 服务；根目录命令会启动两端，接口约定见 API.md。</p><p v-else-if="scope === 'backend'">配置参考 .env.example，接口调用方式见 API.md，数据初始化步骤见 README。</p><p>构建：<code>npm run build</code>；测试：<code>npm test</code>。实际执行状态与覆盖范围见测试报告。</p><p v-if="task.commit">已保存到我的已有项目 · Git {{ task.commit.slice(0, 8) }}。后续需求更新请进入该项目，继续迭代代码与测试。</p></div>
        <ProjectTestReport :task="task" />
      </template>
      <p v-if="reconnecting && running" class="ai-feedback" role="status">连接中断，正在重连；后台生成会继续。</p>
      <p v-if="running && task?.progressMessage" class="ai-feedback" role="status">{{ task.progressMessage }}</p>
      <p v-if="error" class="ai-feedback error" role="alert">{{ error }}</p>
      <p v-if="task?.status === 'failed' || task?.status === 'cancelled'" class="generation-hint resume-hint" role="status">已保存 {{ task.files.length }} 个完整文件。继续创建会沿用当前任务和进度，从未完成的文件继续；单个文件中断时会重新生成该文件。</p>
      <div class="generation-actions">
        <span v-if="running" class="generation-hint">切换页签后仍会继续生成</span>
        <button v-if="running" type="button" class="secondary-button" :disabled="cancelling" @click="cancel">{{ cancelling ? '正在停止…' : '停止生成' }}</button>
        <template v-else-if="task?.status === 'completed'"><button type="button" class="secondary-button" :disabled="managing" @click="manage">{{ managing ? '正在打开…' : task.commit ? '编辑已有项目' : '纳入项目管理' }}</button><button type="button" class="primary-button" :disabled="downloading" @click="download"><AppIcon name="download" :size="16" />{{ downloading ? '正在下载…' : '下载项目 ZIP' }}</button></template>
        <template v-else><button v-if="task?.status === 'failed' || task?.status === 'cancelled'" type="button" class="secondary-button" :disabled="active || disabled" @click="generate(true)">重新生成</button><button type="button" class="primary-button" :disabled="active || disabled" @click="generate()">{{ loading ? '正在读取…' : starting ? '正在开始…' : loadFailed ? '重新读取记录' : task ? '继续创建' : '生成项目' }}<AppIcon name="arrow-right" :size="16" /></button></template>
      </div>
    </div>
  </section>
</template>

<style scoped>
.ai-generation { margin-top: 20px; scroll-margin-top: 18px; }
.ai-generation:focus-visible { outline: 2px solid #9dcca5; outline-offset: 3px; }
.generation-body { padding: 20px 18px; }
.generation-scope { border: 0; padding: 0 0 21px; margin: 0 0 23px; border-bottom: 1px solid #e8eee3; min-width: 0; }
.generation-scope legend { font-size: 12px; color: #506c4c; font-weight: 500; margin-bottom: 13px; }
.generation-scope legend > span { color: #94a38c; font-weight: 400; font-size: 10px; margin-left: 12px; }
.generation-scope-options { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.generation-scope-option { display: flex; position: relative; align-items: center; gap: 10px; padding: 17px 14px; border: 1px solid #e2eadc; border-radius: 9px; background: #fcfdfb; cursor: pointer; }
.generation-scope-option.selected { border-color: #78af8a; background: #f0f8ee; box-shadow: 0 0 0 1px #78af8a18; }
.generation-scope-option:focus-within { outline: 2px solid #70bda5; outline-offset: 3px; }
.generation-scope-option > input { position: absolute; opacity: 0; width: 1px; height: 1px; }
.scope-option-icon { display: grid; place-items: center; width: 34px; height: 34px; color: #8da086; background: #f0f4ed; border-radius: 9px; flex-shrink: 0; }
.selected .scope-option-icon { color: #4a8a5e; background: #e3f0df; }
.scope-option-copy { flex: 1; min-width: 0; }
.scope-option-copy strong { display: block; font-size: 12px; font-weight: 500; color: #536e4e; }
.scope-option-copy small { display: block; font-size: 10px; color: #95a28d; line-height: 1.8; margin-top: 5px; }
.scope-option-check { display: grid; place-items: center; width: 15px; height: 15px; border: 1px solid #d5e2cd; border-radius: 50%; color: white; flex-shrink: 0; }
.selected .scope-option-check { background: #68a47b; border-color: #68a47b; }
.generation-scope:disabled .generation-scope-option { cursor: default; opacity: .75; }
.generation-scope-detail { color: #8c9d82; font-size: 10px; line-height: 1.9; margin: 11px 0 0; }
.generation-scope-detail > span { margin-left: 10px; color: #5d8f66; }
@media (max-width: 850px) { .generation-scope-options { grid-template-columns: 1fr; gap: 9px; } .generation-scope-option { padding: 13px; } }
@media (max-width: 600px) { .generation-scope legend > span { display: block; margin: 5px 0 0; } }
.generation-heading { display: flex; align-items: center; gap: 12px; }
.generation-icon { display: grid; place-items: center; width: 43px; height: 43px; flex-shrink: 0; border-radius: 12px; background: #eaf4e4; color: #5a8e52; }
.generation-heading h4 { font-size: 13px; font-weight: 500; color: #4c7048; }
.generation-heading p, .generation-intro { color: #91a085; font-size: 10px; line-height: 1.9; margin-top: 5px; }
.generation-intro { margin-top: 17px; }
.generation-progress-meta { display: flex; justify-content: space-between; font-size: 10px; color: #90a183; margin: 21px 0 8px; }
.generation-progress { height: 5px; border-radius: 4px; background: #edf3e8; overflow: hidden; }
.generation-progress > span { display: block; height: 100%; border-radius: inherit; background: #78b096; transition: width .3s; }
.generation-current { display: flex; align-items: center; gap: 7px; margin-top: 10px; color: #7d9571; font-size: 10px; }
.generation-current code { overflow-wrap: anywhere; }
.generation-files { margin-top: 18px; font-size: 10px; color: #8d9e81; }
.generation-files summary { cursor: pointer; padding: 4px 0; }
.generation-files ul { list-style: none; padding: 10px; background: #f8fbf5; border-radius: 7px; margin-top: 8px; max-height: 180px; overflow-y: auto; }
.generation-files li { display: flex; align-items: center; gap: 7px; padding: 5px; }
.generation-files li code { flex: 1; overflow-wrap: anywhere; }
.generation-files li > svg { flex-shrink: 0; }
.generation-ready { margin-top: 18px; padding: 14px; border: 1px solid #e4eddc; background: #f7fbf3; border-radius: 8px; }
.generation-ready p { font-size: 10px; color: #8a9b7e; line-height: 1.9; }
.generation-ready > code { display: block; margin: 9px 0; color: #56734a; font-size: 11px; line-height: 1.9; }
.generation-actions { display: flex; justify-content: flex-end; gap: 12px; align-items: center; margin-top: 20px; }
.generation-hint { margin-right: auto; font-size: 10px; color: #95a18c; }
.resume-hint { margin-top: 12px; line-height: 1.9; }
@media (max-width: 600px) { .generation-body { padding: 16px 14px; } .generation-actions { flex-wrap: wrap; } }
</style>
