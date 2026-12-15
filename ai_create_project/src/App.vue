<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue'
import AppIcon from './components/AppIcon.vue'
import AiSettings from './components/AiSettings.vue'
import AiAnalysis from './components/AiAnalysis.vue'
import ManagedProjects from './components/ManagedProjects.vue'
import { aiRequest, type AnalysisTask, type GenerationTask, type ImportedRequirementDocument, type ManagedProject } from './services/ai'
import { pendingClarifications } from './utils/clarifications'
import { appendRequirementDocument, MAX_REQUIREMENT_CHARACTERS, REQUIREMENT_DOCUMENT_ACCEPT, validateRequirementFile } from './utils/requirement-documents'

type ProjectType = 'web' | 'admin' | 'mobile' | 'other'
type WorkflowStep = 'description' | 'requirements' | 'solutions' | 'generation'
type Modal = 'preview' | 'templates' | 'drafts' | 'help' | 'settings' | null
interface Draft { name: string; type: ProjectType; description: string; attachments: string[]; updatedAt: number }

const DRAFT_KEY = 'sprout-project-draft-v1'
const AUTOSAVE_KEY = 'sprout-autosave-v1'
const LAST_TASK_KEY = 'sprout-last-analysis-v1'
const WORKFLOW_STEP_KEY = 'sprout-workflow-step-v1'
const WORKSPACE_KEY = 'sprout-workspace-view-v1'
const PROJECT_KEY = 'sprout-managed-project-v1'
const workflowSteps: { id: WorkflowStep; number: string; label: string }[] = [
  { id: 'description', number: '01', label: '需求描述' },
  { id: 'requirements', number: '02', label: '需求拆解' },
  { id: 'solutions', number: '03', label: '技术方案' },
  { id: 'generation', number: '04', label: '生成项目' },
]
const MAX_DESCRIPTION = MAX_REQUIREMENT_CHARACTERS
const types: { id: ProjectType; label: string; icon: string }[] = [
  { id: 'web', label: 'Web 网站', icon: 'globe' },
  { id: 'admin', label: '管理后台', icon: 'layout' },
  { id: 'mobile', label: '移动应用', icon: 'phone' },
  { id: 'other', label: '其他项目', icon: 'layers' },
]
const examples = [
  {
    name: '团队任务管理', category: '效率工具', icon: 'check-square', color: 'mint', type: 'web' as ProjectType,
    description: '我想做一个适合小型团队的任务管理网站，让团队成员能清楚地了解项目进度。\n\n目标用户：5–20 人的创业团队和项目小组。\n\n核心功能：\n1. 创建项目，邀请成员加入，并设置管理员和普通成员权限。\n2. 使用看板管理任务，支持待办、进行中、已完成三种状态。\n3. 为任务设置负责人、截止日期和优先级，支持评论。\n4. 在概览页面查看任务统计和即将到期的事项。\n\n设计偏好：清爽简洁，以浅色为主，适配电脑和手机浏览器。\n首版优先完成项目与任务管理，暂不需要付费订阅功能。',
  },
  {
    name: '个人作品集', category: '展示网站', icon: 'palette', color: 'peach', type: 'web' as ProjectType,
    description: '我想做一个设计师个人作品集网站，用来展示作品并获得合作机会。\n\n目标用户：潜在客户、招聘方和设计同行。\n\n核心功能：\n1. 首页介绍我的专长，并展示精选项目。\n2. 作品列表支持按品牌、网页、插画分类筛选。\n3. 作品详情展示项目背景、设计过程和图片。\n4. 关于我页面包含个人经历和联系方式。\n\n设计偏好：留白充足、排版精致，支持手机浏览，图片加载流畅。\n首版无需登录和管理后台，使用本地内容维护作品。',
  },
  {
    name: '在线预约平台', category: '生活服务', icon: 'calendar', color: 'lavender', type: 'web' as ProjectType,
    description: '我想为一家独立咖啡工作室做一个课程预约网站，方便顾客预约体验课程。\n\n目标用户：想学习咖啡制作的顾客，以及工作室的运营人员。\n\n核心功能：\n1. 展示课程介绍、价格、时长和剩余名额。\n2. 顾客选择日期和时段，填写姓名、手机号码并提交预约。\n3. 顾客可以通过预约编号查询和取消预约。\n4. 管理员可以维护课程、开放时段并查看预约名单。\n\n设计偏好：温暖、自然、操作简单，优先适配手机。\n首版采用到店付款，暂不接入在线支付。',
  },
]

function readDraft(): Draft | null {
  try {
    const raw = localStorage.getItem(DRAFT_KEY)
    if (!raw) return null
    const value = JSON.parse(raw)
    if (!value || typeof value.name !== 'string' || typeof value.description !== 'string' ||
      !types.some(type => type.id === value.type) || !Array.isArray(value.attachments) ||
      !value.attachments.every((name: unknown) => typeof name === 'string') || typeof value.updatedAt !== 'number') return null
    return { name: value.name.slice(0, 80), type: value.type, description: value.description.slice(0, MAX_DESCRIPTION), attachments: value.attachments, updatedAt: value.updatedAt }
  } catch { return null }
}

const initialDraft = readDraft()
const form = reactive({ name: initialDraft?.name ?? '', type: initialDraft?.type ?? 'web' as ProjectType, description: initialDraft?.description ?? '', attachments: initialDraft?.attachments ?? [] as string[] })
const storedDraft = ref<Draft | null>(initialDraft)
const modal = ref<Modal>(null)
const workspaceView = ref<'create' | 'projects'>('create')
const managedProjectId = ref<string>()
try {
  if (localStorage.getItem(WORKSPACE_KEY) === 'projects') workspaceView.value = 'projects'
  const id = localStorage.getItem(PROJECT_KEY)
  if (id && /^[0-9a-f-]{36}$/i.test(id)) managedProjectId.value = id
} catch { /* Navigation works without browser storage. */ }
watch(workspaceView, value => { try { localStorage.setItem(WORKSPACE_KEY, value) } catch { /* Optional history. */ } })
watch(managedProjectId, value => {
  try { if (value) localStorage.setItem(PROJECT_KEY, value); else localStorage.removeItem(PROJECT_KEY) } catch { /* Optional history. */ }
})
function openManagedProject(id: string) { managedProjectId.value = id; workspaceView.value = 'projects' }
const lastTaskId = ref<string | null>(null)
try {
  const saved = localStorage.getItem(LAST_TASK_KEY)
  if (saved && /^[0-9a-f-]{36}$/i.test(saved)) lastTaskId.value = saved
} catch { /* History is optional. */ }
const activeStep = ref<WorkflowStep>('description')
try {
  const saved = localStorage.getItem(WORKFLOW_STEP_KEY)
  if (lastTaskId.value && workflowSteps.some(step => step.id === saved)) activeStep.value = saved as WorkflowStep
} catch { /* The workflow also works without browser storage. */ }
let sessionNumber = 0
const analysisSession = ref(lastTaskId.value ? {
  key: sessionNumber, taskId: lastTaskId.value as string | null, autoStart: false,
  name: form.name, projectType: form.type, description: form.description,
} : null)
const analysisTask = ref<AnalysisTask | null>(null)
const generationTask = ref<GenerationTask | null>(null)
const existingProjectId = ref<string>()
function updateGenerationTask(task: GenerationTask | null) {
  if (!analysisSession.value || (task && task.analysisTaskId !== analysisTask.value?.id)) return
  generationTask.value = task
  if (task?.status === 'completed' && task.commit && task.projectId) {
    const projectId = task.projectId
    resetCreation()
    openManagedProject(projectId)
    notify('项目创建成功，已保存到「我的已有项目」')
  }
}
function handleDeletedProject(id: string) {
  if (existingProjectId.value === id) existingProjectId.value = undefined
  if (generationTask.value?.projectId === id) {
    generationTask.value = null
    if (analysisSession.value) analysisSession.value = { ...analysisSession.value, key: ++sessionNumber, taskId: analysisTask.value?.id || lastTaskId.value, autoStart: false }
  }
}
const pendingQuestionCount = computed(() => analysisTask.value?.status === 'completed' ? pendingClarifications(analysisTask.value.output).length : 0)
const workflowBusy = ref(false)
const draftChanged = computed(() => Boolean(analysisTask.value && (
  form.name !== (analysisTask.value.input.name || '') || form.type !== analysisTask.value.input.type ||
  form.description !== analysisTask.value.input.description
)))
watch(activeStep, value => {
  try {
    if (analysisSession.value) localStorage.setItem(WORKFLOW_STEP_KEY, value)
    else localStorage.removeItem(WORKFLOW_STEP_KEY)
  } catch { /* Navigation still works. */ }
})

function stepAvailable(step: WorkflowStep) {
  if (step === 'description') return true
  if (step === 'requirements') return Boolean(analysisSession.value)
  if (step === 'solutions') return Boolean(analysisTask.value?.output.solutions || analysisTask.value?.status === 'completed')
  return analysisTask.value?.status === 'completed' && Boolean(analysisTask.value.decision)
}
function stepStatus(step: WorkflowStep) {
  const task = analysisTask.value
  if (step === 'description') return task ? '已提交' : '填写中'
  if (step === 'requirements') {
    if (!task) return analysisSession.value ? '读取中' : ''
    if (pendingQuestionCount.value) return pendingQuestionCount.value + ' 项待回复'
    if (task.stage === 'solutions' || task.status === 'completed') return '已完成'
    return task.status === 'failed' ? '待重试' : task.status === 'cancelled' ? '已停止' : '拆解中'
  }
  if (step === 'solutions') return task?.decision ? '已确认' : task?.status === 'completed' ? '待确认' : task?.stage === 'solutions' ? '分析中' : ''
  if (!task?.decision) return ''
  return generationTask.value?.status === 'completed' ? '可下载' : generationTask.value?.status === 'failed' ? '待重试'
    : generationTask.value?.status === 'cancelled' ? '已停止' : generationTask.value ? '生成中' : '待生成'
}
function selectStep(step: WorkflowStep) {
  if (stepAvailable(step)) activeStep.value = step
}
function handleTabKeydown(event: KeyboardEvent) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
  event.preventDefault()
  const available = workflowSteps.filter(step => stepAvailable(step.id))
  const index = available.findIndex(step => step.id === activeStep.value)
  const next = event.key === 'Home' ? available[0] : event.key === 'End' ? available.at(-1)
    : available[(index + (event.key === 'ArrowRight' ? 1 : -1) + available.length) % available.length]
  if (!next) return
  selectStep(next.id)
  document.getElementById(`tab-${next.id}`)?.focus()
}
function updateAnalysisTask(task: AnalysisTask | null) {
  if (!analysisSession.value) return
  const changed = analysisTask.value?.id !== task?.id
  if (analysisTask.value?.id !== task?.id || analysisTask.value?.decision?.confirmedAt !== task?.decision?.confirmedAt) generationTask.value = null
  analysisTask.value = task
  if (changed) {
    existingProjectId.value = undefined
    if (task) void aiRequest<ManagedProject[]>('/projects').then(projects => {
      if (analysisTask.value?.id === task.id) existingProjectId.value = projects.find(project => project.analysisTaskId === task.id)?.id || existingProjectId.value
    }).catch(() => { /* Generation records also restore the project link. */ })
  }
  if (task && !stepAvailable(activeStep.value)) activeStep.value = task.status === 'completed' ? 'solutions' : 'requirements'
}
const autoSave = ref(true)
try { autoSave.value = localStorage.getItem(AUTOSAVE_KEY) !== 'false' } catch { /* Editing still works without storage. */ }
const saveState = ref<'idle' | 'pending' | 'saved' | 'error'>(initialDraft ? 'saved' : 'idle')
const toast = ref('')
const fileInput = ref<HTMLInputElement | null>(null)
const descriptionInput = ref<HTMLTextAreaElement | null>(null)
const importing = ref(false)
const importStatus = ref('')
const importIssues = ref<string[]>([])
const importWarnings = ref<string[]>([])
let importController: AbortController | null = null
const modalPanel = ref<HTMLDialogElement | null>(null)
let previousFocus: HTMLElement | null = null
let previousOverflow = ''
let saveTimer: ReturnType<typeof setTimeout> | undefined
let toastTimer: ReturnType<typeof setTimeout> | undefined
let creationEpoch = 0
const hasContent = computed(() => Boolean(form.name.trim() || form.description.trim() || form.attachments.length))
const canPreview = computed(() => !importing.value && form.description.trim().length >= 20)
const currentType = computed(() => types.find(type => type.id === form.type)!)
const checks = computed(() => [
  { label: '说明你想解决的问题', done: form.description.trim().length >= 40 },
  { label: '描述主要功能和使用场景', done: /功能|支持|可以|能够|需要|展示|管理|预约|登录/.test(form.description) },
  { label: '补充目标用户或设计偏好', done: /用户|人群|团队|顾客|客户|设计|风格|颜色|简洁|清爽|手机/.test(form.description) },
])
const completedChecks = computed(() => checks.value.filter(check => check.done).length)
const saveLabel = computed(() => ({ idle: autoSave.value ? '草稿自动保存' : '自动保存已关闭', pending: '正在保存…', saved: '草稿已保存', error: '保存失败，请导出备份' })[saveState.value])

function notify(message: string) {
  toast.value = message
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toast.value = '' }, 3200)
}
function saveDraft(silent = false) {
  clearTimeout(saveTimer)
  const draft: Draft = { ...form, attachments: [...form.attachments], updatedAt: Date.now() }
  try {
    localStorage.setItem(DRAFT_KEY, JSON.stringify(draft))
    storedDraft.value = draft
    saveState.value = 'saved'
    if (!silent) notify('草稿已保存，下次回来可以继续编辑')
    return true
  } catch {
    saveState.value = 'error'
    if (!silent) notify('浏览器暂时无法保存，请预览并下载需求文档')
    return false
  }
}
watch(form, () => {
  clearTimeout(saveTimer)
  if (!hasContent.value && form.type === 'web') {
    storedDraft.value = null
    saveState.value = 'idle'
    try { localStorage.removeItem(DRAFT_KEY) } catch { /* Editing still works without storage. */ }
    return
  }
  saveState.value = autoSave.value ? 'pending' : 'idle'
  if (autoSave.value) saveTimer = setTimeout(() => saveDraft(true), 500)
}, { deep: true })
watch(autoSave, value => {
  try { localStorage.setItem(AUTOSAVE_KEY, String(value)) } catch { notify('无法保存偏好设置，本次设置仍然有效') }
  if (value && hasContent.value) saveDraft(true)
  else { clearTimeout(saveTimer); saveState.value = 'idle' }
})
watch(modal, async (value, previous) => {
  if (value) {
    if (!previous) {
      previousFocus = document.activeElement as HTMLElement | null
      previousOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
    }
    await nextTick()
    if (modal.value) modalPanel.value?.querySelector<HTMLButtonElement>('.close-modal')?.focus()
  } else {
    document.body.style.overflow = previousOverflow
    await nextTick()
    previousFocus?.focus()
  }
})
function useExample(index: number) {
  const example = examples[index]
  if (!example) return
  if (hasContent.value && !window.confirm('使用示例会替换当前填写的内容，是否继续？')) return
  cancelDocumentImport()
  form.name = example.name
  form.type = example.type
  form.description = example.description
  form.attachments = []
  modal.value = null
  activeStep.value = 'description'
  notify('已填入示例，你可以继续修改成自己的想法')
}
function resetCreation() {
  const analysisIds = new Set([
    lastTaskId.value, analysisSession.value?.taskId, analysisTask.value?.id,
    analysisTask.value?.parentTaskId, generationTask.value?.analysisTaskId,
  ].filter((id): id is string => Boolean(id)))
  cancelDocumentImport()
  clearTimeout(saveTimer)
  form.name = ''
  form.type = 'web'
  form.description = ''
  form.attachments = []
  modal.value = null
  analysisSession.value = null
  analysisTask.value = null
  generationTask.value = null
  existingProjectId.value = undefined
  workflowBusy.value = false
  lastTaskId.value = null
  activeStep.value = 'description'
  storedDraft.value = null
  saveState.value = 'idle'
  try {
    const keys = [DRAFT_KEY, LAST_TASK_KEY, WORKFLOW_STEP_KEY]
    // Clear this creation's local selections; keep managed-project drafts and preferences.
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index)
      if (key && [...analysisIds].some(id => key === `sprout-clarification-draft-v1:${id}` ||
        key.startsWith(`sprout-generation-scope-v1:${id}:`))) keys.push(key)
    }
    for (const key of keys) localStorage.removeItem(key)
  } catch { /* Current session has been reset even when storage is unavailable. */ }
}
function newProject() {
  if (workflowBusy.value) { notify('当前任务仍在执行，请先等待完成或在对应页签停止任务'); return }
  if (hasContent.value && !window.confirm('新建项目会清空当前表单，是否继续？建议先下载需求文档。')) return
  resetCreation()
  workspaceView.value = 'create'
  nextTick(() => descriptionInput.value?.focus())
}
function restoreDraft() {
  const draft = storedDraft.value
  if (!draft) return
  if (hasContent.value && !window.confirm('将表单恢复到最近保存的草稿，是否继续？')) return
  cancelDocumentImport()
  form.name = draft.name
  form.type = draft.type
  form.description = draft.description
  form.attachments = [...draft.attachments]
  modal.value = null
  activeStep.value = 'description'
  notify('已恢复最近保存的草稿')
}
function cancelDocumentImport() {
  ++creationEpoch
  importController?.abort()
  importController = null
  importing.value = false
  importStatus.value = ''
  importIssues.value = []
  importWarnings.value = []
  if (fileInput.value) fileInput.value.value = ''
}
function stopDocumentImport() {
  cancelDocumentImport()
  importStatus.value = '已停止导入，已合并的文字保留在下方。'
}
async function importFiles(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  if (!files.length || importing.value || workflowBusy.value) return
  const current = creationEpoch
  const controller = new AbortController()
  importController = controller
  importing.value = true
  importIssues.value = []
  importWarnings.value = []
  let imported = 0
  try {
    for (const [index, file] of files.entries()) {
      const validation = validateRequirementFile(file)
      if (validation) { importIssues.value.push(`「${file.name}」${validation}`); continue }
      if (form.attachments.includes(file.name)) { importIssues.value.push(`「${file.name}」已导入，可直接编辑下方文字。`); continue }
      importStatus.value = `正在解析「${file.name}」（${index + 1}/${files.length}）…`
      const data = new FormData()
      data.append('file', file)
      try {
        const document = await aiRequest<ImportedRequirementDocument>('/requirements/import', {
          method: 'POST', body: data, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
        })
        if (current !== creationEpoch) return
        form.description = appendRequirementDocument(form.description, file.name, document.text)
        form.attachments.push(file.name)
        importWarnings.value.push(...document.warnings.map(warning => `「${file.name}」${warning}`))
        imported++
      } catch (cause) {
        if (current !== creationEpoch) return
        importIssues.value.push(`「${file.name}」${(cause as Error).message}`)
      }
    }
    importStatus.value = imported ? `已将 ${imported} 份文档的文字合并到下方，可编辑、预览后开始 AI 拆解。` : '本次未导入文档，请查看提示后重试。'
    if (imported) { notify(`已导入 ${imported} 份需求文档`); await nextTick(); descriptionInput.value?.focus() }
  } finally { if (current === creationEpoch) { importing.value = false; importController = null; input.value = '' } }
}
function preview() {
  if (importing.value) { notify('请等待文档解析完成，或停止导入后预览'); return }
  if (!canPreview.value) { notify('请至少输入 20 个字，让项目想法更清楚'); descriptionInput.value?.focus(); return }
  if (autoSave.value) saveDraft(true)
  modal.value = 'preview'
}
function analyze() {
  if (importing.value) { notify('请等待文档解析完成后再开始分析'); return }
  if (existingProjectId.value) { modal.value = null; openManagedProject(existingProjectId.value); return }
  if (!canPreview.value) { notify('请至少输入 20 个字，再开始 AI 分析'); return }
  if (workflowBusy.value) { notify('当前任务仍在执行，可通过上方页签查看进度'); return }
  if (autoSave.value) saveDraft(true)
  analysisTask.value = null
  generationTask.value = null
  analysisSession.value = { key: ++sessionNumber, taskId: null, autoStart: true,
    name: form.name, projectType: form.type, description: form.description }
  modal.value = null
  activeStep.value = 'requirements'
}
function openRecentAnalysis() {
  if (!analysisSession.value) return
  activeStep.value = pendingQuestionCount.value ? 'requirements' : analysisTask.value?.decision ? 'generation' : analysisTask.value?.status === 'completed' ? 'solutions' : 'requirements'
}
function rememberAnalysis(id: string) {
  if (!analysisSession.value) return
  lastTaskId.value = id
  try { localStorage.setItem(LAST_TASK_KEY, id) } catch { /* The current session still works. */ }
}
function exportRequirements() {
  const name = form.name.trim() || '未命名项目'
  const markdown = `# ${name}\n\n- 项目类型：${currentType.value.label}\n- 整理时间：${new Date().toLocaleString('zh-CN')}\n\n## 项目需求\n\n${form.description.trim()}\n${form.attachments.length ? '\n## 导入的参考资料\n\n' + form.attachments.map(name => '- ' + name).join('\n') + '\n' : ''}`
  const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = `${name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 70)}-项目需求.md`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
  notify('需求文档已导出')
}
function closeDialog(event: MouseEvent) { if (event.target === event.currentTarget) modal.value = null }
function handleModalKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') { event.preventDefault(); modal.value = null; return }
  if (event.key !== 'Tab') return
  const controls = Array.from(modalPanel.value?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], summary, [tabindex="0"]') ?? [])
  const first = controls[0]
  const last = controls.at(-1)
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
}
function handlePageHide() { if (autoSave.value && saveState.value === 'pending') saveDraft(true) }
window.addEventListener('pagehide', handlePageHide)
onBeforeUnmount(() => {
  cancelDocumentImport()
  document.body.style.overflow = previousOverflow
  handlePageHide()
  clearTimeout(saveTimer)
  clearTimeout(toastTimer)
  window.removeEventListener('pagehide', handlePageHide)
})
</script>

<template>
  <div class="app-shell">
    <aside class="sidebar" aria-label="主导航" :inert="modal !== null">
      <a class="brand" href="#" @click.prevent="modal = null" aria-label="灵芽工作台"><span class="brand-mark"><AppIcon name="sprout" :size="27" /></span><span class="brand-name">灵芽<span>SPROUT AI</span></span></a>
      <div class="workspace-switch"><span class="workspace-avatar">S</span><span>个人工作空间<small>让想法，生长成作品</small></span><AppIcon name="chevrons" :size="14" /></div>
      <div class="nav-caption">工作空间</div>
      <nav class="navigation">
        <button :class="['nav-item', { active: workspaceView === 'create' }]" aria-label="创建项目" @click="modal = null; workspaceView = 'create'"><AppIcon name="sparkles" /><span>创建项目</span><span v-if="workspaceView === 'create'" class="active-dot"></span></button>
        <button :class="['nav-item', { active: workspaceView === 'projects' }]" aria-label="我的已有项目" @click="modal = null; workspaceView = 'projects'"><AppIcon name="layers" /><span>我的已有项目</span><span v-if="workspaceView === 'projects'" class="active-dot"></span></button>
        <button class="nav-item" aria-label="我的草稿" @click="modal = 'drafts'"><AppIcon name="folder" /><span>我的草稿</span><span v-if="storedDraft" class="nav-count">1</span></button>
        <button class="nav-item" aria-label="灵感模板" @click="modal = 'templates'"><AppIcon name="grid" /><span>灵感模板</span><span class="new-tag">NEW</span></button>
      </nav>
      <div class="sidebar-note"><span class="note-sparkle"><AppIcon name="sparkles" :size="20" /></span><p>小小灵感，大有可能</p><span>不必想得完美，<br />从第一个想法开始就好。</span><span class="note-decoration" aria-hidden="true">✳</span></div>
      <div class="sidebar-bottom">
        <button class="nav-item" aria-label="使用指南" @click="modal = 'help'"><AppIcon name="book" /><span>使用指南</span><AppIcon name="arrow-up-right" :size="15" /></button>
        <button class="nav-item" aria-label="偏好设置" @click="modal = 'settings'"><AppIcon name="settings" /><span>偏好设置</span></button>
        <div class="sidebar-user"><span class="user-avatar">我</span><span>我的工作空间<small>本地创作 · 自由生长</small></span><span class="user-status" title="草稿存储在当前浏览器"></span></div>
      </div>
    </aside>
    <div class="main-shell" :inert="modal !== null">
      <header class="topbar"><div class="breadcrumb"><AppIcon name="home" :size="17" /><span>工作空间</span><span class="breadcrumb-divider">/</span><strong>{{ workspaceView === 'projects' ? '我的已有项目' : '创建项目' }}</strong></div><div class="topbar-actions"><span class="local-badge"><span></span>本地草稿空间</span><span class="topbar-divider"></span><button class="icon-button help-button" aria-label="打开使用指南" @click="modal = 'help'"><AppIcon name="help" :size="19" /></button><button class="mini-avatar" aria-label="打开偏好设置" @click="modal = 'settings'">我</button></div></header>
      <main class="workspace">
        <ManagedProjects v-if="workspaceView === 'projects'" :project-id="managedProjectId" @create="newProject" @select="managedProjectId = $event" @deleted="handleDeletedProject" />
        <div v-show="workspaceView === 'create'">
        <div class="page-heading"><div><h1>创建一个新项目<span class="title-dot">.</span></h1><p>从一句想法，到一个可以运行的项目。</p></div><button class="subtle-button" aria-label="新建项目" @click="newProject"><AppIcon name="plus" :size="16" />新建项目</button></div>
        <nav class="workflow-tabs" role="tablist" aria-label="项目创建流程" @keydown="handleTabKeydown">
          <button v-for="step in workflowSteps" :id="`tab-${step.id}`" :key="step.id" role="tab" :aria-controls="`panel-${step.id}`" :aria-selected="activeStep === step.id" :tabindex="activeStep === step.id ? 0 : -1" :class="['workflow-tab', { selected: activeStep === step.id }]" :disabled="!stepAvailable(step.id)" :title="stepAvailable(step.id) ? `查看${step.label}` : step.id === 'generation' ? '确认技术方案后解锁' : '完成前序步骤后解锁'" @click="selectStep(step.id)"><span class="step-number">{{ step.number }}</span>{{ step.label }}<span v-if="stepStatus(step.id)" class="tab-current">{{ stepStatus(step.id) }}</span><AppIcon v-else-if="!stepAvailable(step.id)" name="lock" :size="13" /></button>
        </nav>
        <div v-show="activeStep === 'description'" id="panel-description" role="tabpanel" aria-labelledby="tab-description" tabindex="0">
        <section class="intro"><div class="intro-text"><div class="eyebrow"><span></span> EVERY GREAT PROJECT STARTS WITH AN IDEA</div><h2>你的下一个好项目，<span>从这里发芽。</span><svg class="heading-star" viewBox="0 0 28 28" aria-hidden="true"><path d="M14 2v24M2 14h24M5.5 5.5l17 17m0-17-17 17" /></svg></h2><p>说说你想做什么，灵芽陪你把想法一步步变成现实。</p></div><div class="idea-art" aria-hidden="true"><div class="art-orbit orbit-one"></div><div class="art-orbit orbit-two"></div><span class="art-plus plus-one">+</span><span class="art-plus plus-two">+</span><div class="art-window"><div class="art-window-dots"><i></i><i></i><i></i></div><div class="art-code"><span>&lt;</span> hello, idea <span>/&gt;</span></div><div class="art-code-line"></div><div class="art-code-line short"></div></div><span class="art-sprout"><AppIcon name="sprout" :size="28" /></span><span class="art-label"><span></span>让灵感发生</span></div></section>
        <div class="content-grid">
          <section class="form-card" aria-labelledby="form-heading">
            <div class="card-heading"><div class="card-title"><span class="section-icon"><AppIcon name="edit" :size="18" /></span><h3 id="form-heading">描述你的项目</h3></div><span class="save-status" role="status"><AppIcon :name="saveState === 'error' ? 'alert' : saveState === 'pending' ? 'clock' : 'cloud-check'" :size="15" />{{ saveLabel }}</span></div>
            <form @submit.prevent="preview">
              <div class="field"><label for="project-name">项目名称<span class="optional">选填</span></label><input id="project-name" v-model="form.name" type="text" maxlength="80" placeholder="给你的想法起个名字" autocomplete="off" /></div>
              <fieldset class="field type-field"><legend>项目类型</legend><div class="project-types"><button v-for="type in types" :key="type.id" type="button" :class="['type-option', { chosen: form.type === type.id }]" :aria-pressed="form.type === type.id" @click="form.type = type.id"><AppIcon :name="type.icon" :size="17" /><span>{{ type.label }}</span><AppIcon v-if="form.type === type.id" class="type-check" name="check" :size="13" /></button></div></fieldset>
              <div class="field description-field">
                <div class="label-row"><label for="project-description">项目需求<span class="required-dot">*</span></label><span>手动描述，或导入已有需求文档</span></div>
                <section class="document-import" aria-label="需求文档导入" :aria-busy="importing">
                  <div class="document-import-heading"><span><AppIcon name="file" :size="21" /></span><div><strong>从需求文档开始</strong><p>自动读取文档文字到下方，核对后即可开始需求拆解。</p></div></div>
                  <input ref="fileInput" class="visually-hidden" type="file" :accept="REQUIREMENT_DOCUMENT_ACCEPT" multiple aria-label="选择需求文档" @change="importFiles" />
                  <div class="document-import-actions"><button class="secondary-button" type="button" :disabled="importing || workflowBusy" @click="fileInput?.click()"><AppIcon name="paperclip" :size="15" />{{ importing ? '正在解析文档…' : '导入需求文档' }}</button><button v-if="importing" class="subtle-button" type="button" @click="stopDocumentImport">停止导入</button><span>PDF · Word（.docx / .doc）· Markdown · TXT<br />单份最多 20 MB，合并后最多 100,000 字</span></div>
                  <p class="document-import-note">读取正文、列表和表格中的文字；扫描件、图片和流程图请先转为文字。</p>
                  <p v-if="importStatus" class="document-import-status" role="status">{{ importStatus }}</p>
                  <ul v-if="importIssues.length" class="document-import-issues" role="alert"><li v-for="(issue, index) in importIssues" :key="index">{{ issue }}</li></ul>
                  <ul v-if="importWarnings.length" class="document-import-warnings" role="status"><li v-for="(warning, index) in importWarnings" :key="index">{{ warning }}</li></ul>
                </section>
                <div class="textarea-wrapper"><textarea id="project-description" ref="descriptionInput" v-model="form.description" :maxlength="MAX_DESCRIPTION" placeholder="可以直接导入需求文档，也可以在这里写下你的想法。&#10;&#10;它主要帮助谁，解决什么问题？&#10;需要哪些核心功能？&#10;有没有设计风格或其他特别的期待？&#10;&#10;文档解析后的文字会显示在这里，你可以继续修改和补充。" @keydown.ctrl.enter.prevent="preview" @keydown.meta.enter.prevent="preview"></textarea><div class="textarea-footer"><span><AppIcon name="text" :size="14" />支持自然语言和 Markdown</span><span :class="{ 'near-limit': form.description.length > MAX_DESCRIPTION * 0.9 }">{{ form.description.length.toLocaleString() }}<span class="count-divider">/</span>{{ MAX_DESCRIPTION.toLocaleString() }}</span></div></div>
                <div v-if="form.attachments.length" class="attachment-list" aria-label="已导入文档"><span v-for="file in form.attachments" :key="file"><AppIcon name="file" :size="13" />{{ file }}</span></div>
              </div>
              <div class="example-section"><div class="example-heading"><AppIcon name="lightbulb" :size="15" /><span>还没想好？从一个灵感开始</span><button type="button" @click="modal = 'templates'">查看模板<AppIcon name="arrow-right" :size="13" /></button></div><div class="example-grid"><button v-for="(example, index) in examples" :key="example.name" type="button" class="example-button" @click="useExample(index)"><span :class="['example-icon', example.color]"><AppIcon :name="example.icon" :size="16" /></span><span>{{ example.name }}</span><AppIcon class="example-arrow" name="arrow-up-right" :size="13" /></button></div></div>
              <div class="form-actions"><div class="privacy-note"><AppIcon name="shield" :size="15" /><span>文档在后台解析，确认后才开始 AI 分析</span></div><div class="action-buttons"><button type="button" class="secondary-button" :disabled="!hasContent" @click="saveDraft(false)">保存草稿</button><button type="submit" class="primary-button" :disabled="!canPreview"><span>预览项目需求</span><AppIcon name="arrow-right" :size="16" /></button></div></div>
              <div class="ai-launchbar"><div><span class="ai-launch-icon"><AppIcon name="sparkles" :size="18" /></span><span><strong>准备好了？让 AI 帮你理清思路</strong><small>{{ existingProjectId ? '项目已创建，后续需求更新请进入我的已有项目。' : draftChanged ? '需求已修改，重新拆解后将按新内容更新后续步骤。' : '拆解功能需求，比较技术方案，由你决定下一步。' }}</small></span></div><div class="ai-launch-actions"><button v-if="lastTaskId" type="button" class="subtle-button" @click="openRecentAnalysis">查看最近分析</button><button type="button" class="primary-button" :disabled="!canPreview || workflowBusy" @click="analyze">{{ existingProjectId ? '前往已有项目更新需求' : analysisTask ? '重新拆解当前需求' : 'AI 拆解需求' }}<AppIcon name="arrow-right" :size="16" /></button></div></div>
            </form>
          </section>
          <aside class="guidance" aria-label="需求填写建议">
            <section class="guide-card"><div class="guide-title"><span class="guide-icon"><AppIcon name="lightbulb" :size="18" /></span><h3>好想法，可以这样表达</h3></div><p class="guide-subtitle">不需要专业术语，只需要说清楚：</p><ol class="writing-tips"><li><span>01</span><div><h4>为谁而做？</h4><p>谁会使用它，他们遇到了什么问题。</p></div></li><li><span>02</span><div><h4>能做些什么？</h4><p>列出最重要的功能，先从核心体验开始。</p></div></li><li><span>03</span><div><h4>希望是什么感觉？</h4><p>喜欢的风格、参考产品，或特别的使用场景。</p></div></li></ol><div class="tip-note"><AppIcon name="sparkles" :size="15" /><p>一个小建议：先做一个简单可用的版本，再让它慢慢长大。</p></div></section>
            <section class="readiness-card"><div class="readiness-heading"><h3>让需求更清晰</h3><span>{{ completedChecks }}<i>/ 3</i></span></div><div class="readiness-track"><span :style="{ width: `${completedChecks / 3 * 100}%` }"></span></div><ul><li v-for="check in checks" :key="check.label" :class="{ completed: check.done }"><span class="check-circle"><AppIcon v-if="check.done" name="check" :size="11" /></span>{{ check.label }}</li></ul><p>仅作填写参考，不影响保存和预览。</p></section>
            <div class="next-step-note"><span><AppIcon name="route" :size="17" /></span><div><h4>接下来会发生什么？</h4><p>确认需求后，进入功能拆解，<br />再一起选择合适的技术方案。</p></div></div>
          </aside>
        </div>
        </div>
        <AiAnalysis v-if="analysisSession" v-show="activeStep !== 'description'" :key="analysisSession.key" :name="analysisSession.name" :project-type="analysisSession.projectType" :description="analysisSession.description" :task-id="analysisSession.taskId" :auto-start="analysisSession.autoStart" :page="activeStep === 'description' ? 'requirements' : activeStep" @created="rememberAnalysis" @change="updateAnalysisTask" :managed-project-id="existingProjectId" @generation="updateGenerationTask" @active="workflowBusy = $event" @navigate="selectStep" @settings="modal = 'settings'" @manage="openManagedProject" />
        </div>
        <footer class="page-footer"><span class="footer-sprout"><AppIcon name="sprout" :size="15" />让每一个想法，都有生长的可能。</span><span>MADE FOR YOUR NEXT IDEA<span class="footer-star">✳</span></span></footer>
      </main>
    </div>
    <Transition name="toast"><div v-if="toast" class="toast-message" role="status"><AppIcon name="info" :size="18" />{{ toast }}</div></Transition>
    <Transition name="modal"><div v-if="modal" class="modal-backdrop" @click="closeDialog"><dialog ref="modalPanel" open class="modal-panel" :class="{ 'wide-modal': modal === 'preview' || modal === 'templates' }" aria-modal="true" aria-labelledby="modal-title" @keydown="handleModalKeydown"><header class="modal-header"><div><span class="modal-eyebrow">SPROUT WORKSPACE</span><h2 id="modal-title">{{ ({ preview: '项目需求预览', templates: '从一个灵感开始', drafts: '我的草稿', help: '把想法说清楚，就从这里开始', settings: '偏好与 AI 设置' })[modal] }}</h2></div><button class="icon-button close-modal" aria-label="关闭弹窗" autofocus @click="modal = null"><AppIcon name="x" :size="20" /></button></header>
      <template v-if="modal === 'preview'"><div class="preview-meta"><span class="preview-icon"><AppIcon :name="currentType.icon" :size="22" /></span><div><h3>{{ form.name.trim() || '未命名项目' }}</h3><span>{{ currentType.label }}</span></div><span class="preview-badge">需求草稿</span></div><div class="preview-description">{{ form.description }}</div><div class="preview-notice"><AppIcon name="info" :size="17" /><p>这是你填写的原始需求。确认后可以开始 AI 分析，整理子需求并推荐技术方案。</p></div><div class="modal-actions"><button class="secondary-button" @click="modal = null">继续编辑</button><button class="secondary-button" @click="exportRequirements"><AppIcon name="download" :size="16" />下载需求文档</button><button class="primary-button" :disabled="workflowBusy" @click="analyze">开始拆解<AppIcon name="arrow-right" :size="16" /></button></div></template>
      <template v-else-if="modal === 'templates'"><p class="modal-description">选择一个与你的想法接近的例子，再把它变成自己的项目。</p><div class="template-list"><button v-for="(example, index) in examples" :key="example.name" class="template-item" @click="useExample(index)"><span :class="['template-icon', example.color]"><AppIcon :name="example.icon" :size="24" /></span><div><span class="template-category">{{ example.category }}</span><h3>{{ example.name }}</h3><p>{{ example.description.split('\n')[0] }}</p></div><AppIcon name="arrow-right" :size="19" /></button></div><p class="modal-footnote">使用示例前会询问是否替换已填写的内容。</p></template>
      <template v-else-if="modal === 'drafts'"><p class="modal-description">草稿保存在当前浏览器中，每次保存会更新同一份草稿。</p><button v-if="storedDraft" class="draft-item" @click="restoreDraft"><span class="preview-icon"><AppIcon name="file" :size="23" /></span><div><h3>{{ storedDraft.name.trim() || '未命名项目' }}</h3><p>{{ new Date(storedDraft.updatedAt).toLocaleString('zh-CN') }} 更新</p></div><AppIcon name="arrow-right" :size="18" /></button><div v-else class="empty-state"><AppIcon name="folder" :size="38" /><h3>还没有保存的草稿</h3><p>开始描述你的项目，灵芽会帮你记住想法。</p></div><div class="modal-actions"><button class="primary-button" @click="modal = null">继续创作<AppIcon name="arrow-right" :size="16" /></button></div></template>
      <template v-else-if="modal === 'help'"><p class="modal-description">不需要先写一份完整的产品文档，用你习惯的方式描述即可。</p><ol class="help-steps"><li><span>1</span><div><h3>写下项目想法</h3><p>告诉我们目标用户、想解决的问题和最重要的功能。至少填写 20 个字即可预览。</p></div></li><li><span>2</span><div><h3>补充参考和偏好</h3><p>可以导入 PDF、Markdown、Word（.docx / .doc）和 TXT。解析文字会合并进需求描述，可编辑后再开始 AI 拆解；扫描件请先做 OCR。</p></div></li><li><span>3</span><div><h3>预览并保存需求</h3><p>草稿默认自动保存在当前浏览器，也可以下载 Markdown 文档，方便后续开发。</p></div></li></ol><div class="help-shortcut"><span>快速预览</span><kbd>Ctrl / ⌘</kbd><span>+</span><kbd>Enter</kbd></div><div class="modal-actions"><button class="primary-button" @click="modal = null">开始创建项目<AppIcon name="arrow-right" :size="16" /></button></div></template>
      <template v-else-if="modal === 'settings'"><AiSettings @saved="notify('AI 配置已更新')" /><div class="settings-row"><div><h3>自动保存草稿</h3><p>编辑后自动保存，下次打开可继续。</p></div><label class="toggle"><input v-model="autoSave" type="checkbox" aria-label="自动保存草稿" /><span></span></label></div><div class="settings-storage"><AppIcon name="shield" :size="21" /><div><h3>你的想法，由你保管</h3><p>草稿默认保存在浏览器。点击 AI 分析后，需求会发送到后台和已配置的模型服务。清除浏览器数据会移除本地草稿。</p></div></div><div class="modal-actions"><button class="primary-button" @click="modal = null">完成</button></div></template>
    </dialog></div></Transition>
  </div>
</template>
