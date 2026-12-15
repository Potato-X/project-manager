<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { API_BASE, aiRequest, type GenerationTask, type ManagedProject } from '../services/ai'
import AppIcon from './AppIcon.vue'
import ProjectTestReport from './ProjectTestReport.vue'
import MarkdownPreview from './MarkdownPreview.vue'

const props = defineProps<{ projectId?: string }>()
const emit = defineEmits<{ create: []; select: [id: string | undefined]; deleted: [id: string] }>()
const projects = ref<ManagedProject[]>([])
const selected = ref<ManagedProject | null>(null)
const task = ref<GenerationTask | null>(null)
const request = ref('')
const error = ref('')
const loading = ref(true)
const pending = ref(false)
const downloading = ref(false)
const deleting = ref(false)
const reconnecting = ref(false)
const running = computed(() => task.value?.status === 'queued' || task.value?.status === 'running')
const busy = computed(() => loading.value || pending.value || running.value || deleting.value)
const scopes = { frontend: '前端项目', backend: '后端项目', fullstack: '全栈项目' }
const stages = { planning: '规划功能变更', coding: '编写代码与测试', testing: '逐项执行测试', committing: '汇总 Git 提交', packaging: '打包版本' }
const status = computed(() => task.value?.status === 'completed' ? '版本已保存' : task.value?.status === 'failed' ? '本次任务失败' : task.value?.status === 'cancelled' ? '本次任务已停止' : task.value?.stage ? stages[task.value.stage] : '准备中')
let source: EventSource | null = null
let epoch = 0
let disposed = false

function draftKey(id: string) { return `sprout-project-iteration-v1:${id}` }
function saveRequest() {
  if (!selected.value) return
  try { localStorage.setItem(draftKey(selected.value.id), request.value) } catch { /* Editing still works. */ }
}
function clearRequest(id: string) {
  try { localStorage.removeItem(draftKey(id)) } catch { /* The server stores submitted requirements. */ }
}

async function list() { projects.value = await aiRequest<ManagedProject[]>('/projects') }
function accept(next: GenerationTask) {
  source?.close(); source = null
  task.value = next
  clearSubmittedRequest(next)
  reconnecting.value = false
  if (!['queued', 'running'].includes(next.status)) return
  const stream = new EventSource(`${API_BASE}/ai/generations/${next.id}/events`)
  source = stream
  stream.onopen = () => { if (source === stream) reconnecting.value = false }
  stream.onerror = () => { if (source === stream && running.value) reconnecting.value = true }
  stream.onmessage = event => {
    if (source !== stream || disposed) return
    try {
      const value = JSON.parse(event.data)
      if (!value.task) return
      task.value = value.task
      if (!running.value) {
        stream.close(); source = null
        clearSubmittedRequest(value.task)
        const current = epoch
        void Promise.all([aiRequest<ManagedProject>(`/projects/${next.projectId}`), aiRequest<ManagedProject[]>('/projects')]).then(([project, all]) => {
          if (!disposed && current === epoch) { selected.value = project; projects.value = all }
        }).catch(cause => { if (!disposed && current === epoch) error.value = (cause as Error).message })
      }
    } catch { error.value = '进度读取失败，请刷新项目列表。' }
  }
}
function clearSubmittedRequest(next: GenerationTask) {
  if (next.status === 'completed' && next.model !== 'test-only' && next.changeRequest && next.changeRequest === request.value.trim()) {
    request.value = ''; clearRequest(next.projectId!)
  }
}
async function open(id: string) {
  const current = ++epoch
  source?.close(); source = null
  selected.value = null; task.value = null; loading.value = true; error.value = ''; request.value = ''
  try {
    const project = await aiRequest<ManagedProject>(`/projects/${id}`)
    const latest = project.latestTask || await aiRequest<GenerationTask>(`/generations/${project.generationId}`)
    if (disposed || current !== epoch) return
    selected.value = project
    try { request.value = localStorage.getItem(draftKey(id)) || '' } catch { /* Browser storage is optional. */ }
    accept(latest)
    emit('select', id)
  } catch (cause) { if (!disposed && current === epoch) error.value = (cause as Error).message }
  finally { if (!disposed && current === epoch) loading.value = false }
}
async function refresh() {
  loading.value = true; error.value = ''
  try {
    await list()
    const preferred = selected.value?.id || props.projectId
    const id = projects.value.find(project => project.id === preferred)?.id || projects.value[0]?.id
    if (id) await open(id)
    else { ++epoch; source?.close(); source = null; selected.value = null; task.value = null; emit('select', undefined) }
  } catch (cause) { if (!disposed) error.value = (cause as Error).message }
  finally { if (!disposed) loading.value = false }
}
async function run(mode: 'iterate' | 'test' | 'retry' | 'resume' | 'cancel') {
  if (!selected.value || pending.value || deleting.value || loading.value || (running.value && mode !== 'cancel')) return
  if (mode === 'iterate' && request.value.trim().length < 5) return
  if (mode === 'retry' && !window.confirm('确定重新生成本次迭代吗？新任务会从文件规划开始，当前已保存的项目版本会保留。')) return
  const current = epoch
  pending.value = true; error.value = ''
  try {
    const path = ['retry', 'resume', 'cancel'].includes(mode) ? `/generations/${task.value!.id}/${mode}` : `/projects/${selected.value.id}/${mode}`
    const body = mode === 'iterate' ? { request: request.value.trim(), baseCommit: selected.value.head } : mode === 'test' ? { baseCommit: selected.value.head } : {}
    const next = await aiRequest<GenerationTask>(path, { method: 'POST', body: JSON.stringify(body) })
    if (!disposed && current === epoch) accept(next)
  } catch (cause) { if (!disposed && current === epoch) error.value = (cause as Error).message }
  finally { if (!disposed) pending.value = false }
}
async function deleteProject() {
  if (!selected.value || busy.value || downloading.value) return
  const project = selected.value
  if (!window.confirm(`确定删除项目「${project.name}」吗？\n\n项目源码、全部 Git 版本、测试报告和下载包都会永久删除，无法恢复。`)) return
  deleting.value = true; error.value = ''
  try {
    await aiRequest<void>(`/projects/${project.id}`, { method: 'DELETE' })
    clearRequest(project.id)
    emit('deleted', project.id)
    if (disposed) return
    ++epoch; source?.close(); source = null
    projects.value = projects.value.filter(item => item.id !== project.id)
    selected.value = null; task.value = null; request.value = ''
    const next = projects.value[0]
    if (next) await open(next.id)
    else emit('select', undefined)
  } catch (cause) { if (!disposed) error.value = (cause as Error).message }
  finally { if (!disposed) deleting.value = false }
}
async function version(id: string) {
  if (busy.value || task.value?.id === id) return
  const current = epoch
  pending.value = true
  try { const next = await aiRequest<GenerationTask>(`/generations/${id}`); if (!disposed && current === epoch) accept(next) }
  catch (cause) { if (!disposed && current === epoch) error.value = (cause as Error).message }
  finally { pending.value = false }
}
async function download() {
  if (!task.value?.artifact || downloading.value || deleting.value) return
  downloading.value = true; error.value = ''
  try {
    const response = await fetch(`${API_BASE}/ai/generations/${task.value.id}/download`)
    if (!response.ok) throw new Error('版本下载失败，请稍后重试。')
    const url = URL.createObjectURL(await response.blob())
    const link = document.createElement('a'); link.href = url; link.download = task.value.artifact.filename; link.click()
    setTimeout(() => URL.revokeObjectURL(url), 60000)
  } catch (cause) { if (!disposed) error.value = (cause as Error).message }
  finally { downloading.value = false }
}
watch(() => props.projectId, id => { if (id && id === selected.value?.id) return; void refresh() }, { immediate: true })
onBeforeUnmount(() => { disposed = true; ++epoch; source?.close() })
</script>

<template>
  <section class="managed-projects">
    <div class="page-heading"><div><h1>我的已有项目<span class="title-dot">.</span></h1><p>后续需求更新与功能迭代，都在已有项目中继续。</p></div><button class="subtle-button" :disabled="pending || loading || deleting" @click="refresh"><AppIcon name="cloud-check" :size="16" />刷新项目</button></div>
    <p v-if="error" class="ai-feedback error" role="alert">{{ error }}</p>
    <div v-if="!projects.length && !loading" class="projects-empty"><span><AppIcon name="sprout" :size="36" /></span><h2>你的作品，将在这里继续生长</h2><p>新生成的项目会自动纳入管理。已有项目可以在生成页面点击“纳入项目管理”。</p><button class="primary-button" @click="emit('create')">去创建项目<AppIcon name="arrow-right" :size="16" /></button></div>
    <div v-else class="projects-layout">
      <aside class="project-list" aria-label="已生成项目"><p class="list-heading">我的作品 <span>{{ projects.length }}</span></p><button v-for="item in projects" :key="item.id" :class="['project-item', { selected: item.id === selected?.id }]" :disabled="pending || loading || deleting" @click="open(item.id)"><AppIcon name="folder" :size="20" /><span><strong>{{ item.name }}</strong><small>{{ scopes[item.scope] }} · {{ item.versions.length }} 个版本</small></span></button></aside>
      <div class="project-detail" :aria-busy="busy">
        <p v-if="loading" class="loading-note" role="status">正在读取项目与 Git 版本…</p>
        <template v-else-if="selected">
          <div class="project-title"><span class="project-symbol"><AppIcon name="layers" :size="25" /></span><div><h2>{{ selected.name }}</h2><p>{{ scopes[selected.scope] }} · <code>{{ selected.head.slice(0, 8) }}</code> · {{ selected.versions.length }} 次完整提交</p></div><button type="button" class="delete-project" :disabled="busy || downloading" :title="running ? '请先停止任务再删除项目' : '永久删除项目及全部版本'" @click="deleteProject">{{ deleting ? '正在删除…' : '删除项目' }}</button></div>
          <div v-if="task" class="project-progress" role="status"><span :class="['progress-dot', { running }]"></span><strong>{{ status }}</strong><small v-if="running">{{ task.progressMessage || task.currentFile || '后台任务持续进行中' }}</small><button v-if="running" class="subtle-button" :disabled="pending" @click="run('cancel')">停止任务</button></div>
          <p v-if="reconnecting && running" class="ai-feedback">正在重连，后台任务继续执行。</p>
          <p v-if="task?.error" class="ai-feedback error" role="alert">{{ task.error.message }}</p>
          <div v-if="task?.status === 'failed' || task?.status === 'cancelled'" class="failed-actions"><button class="primary-button" :disabled="busy" @click="run('resume')">继续本次任务</button><button class="secondary-button" :disabled="busy" @click="run('retry')">重新生成本次迭代</button><span>已保存 {{ task.files.length }} 个文件，继续时沿用当前进度，保留已提交版本。</span></div>
          <details v-if="selected.requirements" class="project-requirements"><summary>查看当前项目需求与更新记录</summary><MarkdownPreview :content="selected.requirements" /></details>
          <form class="iteration-form" @submit.prevent="run('iterate')"><label for="iteration-request">更新项目需求</label><p>在这个项目中描述新增、修改或删除的需求。AI 将基于当前代码更新功能与回归测试，并保存需求记录和新版本。</p><textarea id="iteration-request" v-model="request" :disabled="busy" @input="saveRequest" minlength="5" maxlength="6000" placeholder="例如：增加任务状态筛选，保留现有新增与搜索功能；补上空列表和状态切换的测试。"></textarea><div class="iteration-actions"><small>基于 {{ selected.head.slice(0, 8) }} · 每轮汇总为一次提交</small><button class="primary-button" :disabled="busy || request.trim().length < 5">{{ pending ? '正在提交…' : '更新需求并开始迭代' }}<AppIcon name="arrow-right" :size="16" /></button></div></form>
          <div class="version-tools"><button class="secondary-button" :disabled="busy" @click="run('test')">复测当前项目</button><button v-if="task?.status === 'completed' && task.artifact" class="secondary-button" :disabled="downloading" @click="download"><AppIcon name="download" :size="15" />{{ downloading ? '下载中…' : '下载所选版本' }}</button></div>
          <ProjectTestReport v-if="task" :task="task" />
          <section class="version-history" aria-label="Git 版本历史"><h3>功能迭代记录</h3><p>每个版本包含本轮完整功能、测试脚本与测试报告。</p><button v-for="(item, index) in [...selected.versions].reverse()" :key="item.commit" :class="['version-item', { current: task?.id === item.generationId }]" :disabled="busy" @click="version(item.generationId)"><span class="version-number">{{ selected.versions.length - index }}</span><span class="version-copy"><strong>{{ item.summary }}</strong><small><code>{{ item.commit.slice(0, 8) }}</code> · {{ new Date(item.createdAt).toLocaleString('zh-CN') }}</small></span><span :class="['version-test', item.tests?.status]">{{ item.tests?.status === 'passed' ? '测试通过' : item.tests?.status === 'failed' ? '测试失败' : '测试待验证' }}</span></button></section>
        </template>
      </div>
    </div>
  </section>
</template>

<style scoped>
.project-title > div { flex: 1; min-width: 0; }.delete-project { flex-shrink: 0; border: 1px solid #e7c4bd; background: #fff9f6; border-radius: 8px; padding: 9px 12px; color: #ac5f50; font: inherit; font-size: 12px; cursor: pointer; }.project-requirements { margin-top: 22px; }.project-requirements summary { color: #658255; cursor: pointer; font-size: 12px; margin-bottom: 12px; }@media(max-width: 600px) { .project-title { flex-wrap: wrap; }.delete-project { margin-left: auto; } }
.projects-layout { display: grid; grid-template-columns: 230px minmax(0, 1fr); gap: 22px; margin-top: 25px; }.project-list,.project-detail { border: 1px solid #e1e9db; background: #fffefb; border-radius: 16px; }.project-list { padding: 16px 10px; align-self: start; }.list-heading { padding: 0 10px 14px; color: #8d9b83; font-size: 11px; display: flex; justify-content: space-between; }.project-item { border: 0; background: transparent; width: 100%; padding: 15px 10px; border-radius: 10px; display: flex; gap: 10px; text-align: left; color: #799373; cursor: pointer; }.project-item.selected { background: #edf5e7; color: #4e7750; }.project-item strong { display: block; overflow-wrap: anywhere; font-weight: 500; font-size: 12px; }.project-item small { display: block; color: #96a28d; font-size: 10px; margin-top: 7px; }.project-detail { padding: 28px; min-width: 0; }.project-title { display: flex; align-items: center; gap: 13px; }.project-symbol { display: grid; place-items: center; background: #edf5e6; width: 52px; height: 52px; border-radius: 14px; color: #709362; }.project-title h2 { font-size: 20px; color: #456640; overflow-wrap: anywhere; font-weight: 500; }.project-title p { color: #92a087; font-size: 11px; margin-top: 6px; }.project-progress { padding: 15px; border-radius: 9px; background: #f6f9f2; margin: 22px 0; display: flex; flex-wrap: wrap; align-items: center; gap: 9px; font-size: 12px; color: #68865c; }.project-progress strong { font-weight: 500; }.project-progress small { width: 100%; font-size: 11px; overflow-wrap: anywhere; color: #90a181; }.project-progress button { margin-left: auto; }.progress-dot { width: 7px; height: 7px; border-radius: 50%; background: #91b17c; }.progress-dot.running { animation: pulse 1.5s infinite; }.iteration-form { margin-top: 24px; }.iteration-form label { color: #4d6a43; font-size: 14px; font-weight: 500; }.iteration-form p,.version-history > p { color: #95a18c; font-size: 11px; line-height: 1.9; margin: 8px 0 13px; }.iteration-form textarea { width: 100%; min-height: 120px; resize: vertical; border: 1px solid #dce6d5; border-radius: 10px; background: #fdfefa; padding: 14px; font: inherit; font-size: 12px; line-height: 1.9; color: #506b46; box-sizing: border-box; }.iteration-form textarea:focus { outline: 2px solid #a3c493; outline-offset: 2px; }.iteration-form textarea::placeholder { color: #abb5a4; }.iteration-actions { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 13px; }.iteration-actions small { font-size: 10px; color: #9ba78f; }.version-tools { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 24px; }.version-history { margin-top: 30px; border-top: 1px solid #e9eee4; padding-top: 22px; }.version-history h3 { color: #5d7952; font-size: 13px; font-weight: 500; }.version-item { display: flex; align-items: center; gap: 12px; border: 1px solid #e7edde; background: transparent; border-radius: 10px; width: 100%; padding: 15px 12px; margin-top: 9px; text-align: left; cursor: pointer; }.version-item.current { background: #f3f8ed; border-color: #bbd2ac; }.version-number { border-radius: 50%; background: #eaf2e3; color: #729162; width: 25px; height: 25px; display: grid; place-items: center; font-size: 11px; flex-shrink: 0; }.version-copy { min-width: 0; flex: 1; }.version-copy strong { display: block; font-size: 12px; line-height: 1.7; font-weight: 500; color: #5b7550; overflow-wrap: anywhere; }.version-copy small { display: block; font-size: 10px; color: #9aa68e; margin-top: 6px; }.version-test { color: #9f864e; font-size: 10px; white-space: nowrap; }.version-test.passed { color: #548561; }.version-test.failed { color: #b06a56; }.projects-empty { padding: 80px 30px; background: #fcfdf8; border: 1px dashed #d4e1cb; border-radius: 18px; text-align: center; margin-top: 25px; }.projects-empty > span { color: #91b17c; }.projects-empty h2 { font-size: 20px; font-weight: 500; color: #668354; margin: 18px 0 10px; }.projects-empty p { font-size: 12px; line-height: 1.9; color: #94a086; margin-bottom: 24px; }.loading-note { color: #8b9f7d; font-size: 12px; padding: 30px 0; }.failed-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; font-size: 11px; color: #9b9b83; }button:disabled { cursor: default; opacity: .6; }button:focus-visible { outline: 2px solid #82b092; outline-offset: 3px; }@keyframes pulse { 50% { opacity: .4; } }@media(prefers-reduced-motion: reduce) { .progress-dot.running { animation: none; } }@media(max-width: 1050px) { .projects-layout { grid-template-columns: 1fr; }.project-list { display: flex; overflow-x: auto; gap: 8px; }.list-heading { display: none; }.project-item { min-width: 190px; }.project-detail { padding: 20px; } }@media(max-width: 600px) { .iteration-actions { align-items: flex-end; flex-direction: column; }.version-test { display: none; }.project-title h2 { font-size: 17px; } }
</style>
