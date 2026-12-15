<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { aiRequest, type GenerationTask } from '../services/ai'
import MarkdownPreview from './MarkdownPreview.vue'

const props = defineProps<{ task: GenerationTask }>()
const markdown = ref('')
const error = ref('')
const opened = ref(false)
const loading = ref(false)
const labels = { passed: '通过', failed: '失败', blocked: '未执行 / 受阻' }
const passed = computed(() => props.task.tests?.cases.filter(item => item.status === 'passed').length || 0)
let epoch = 0
watch(() => [props.task.id, props.task.tests?.checkedAt], () => { ++epoch; markdown.value = ''; opened.value = false; loading.value = false; error.value = '' })
async function toggle() {
  opened.value = !opened.value
  if (!opened.value || markdown.value || loading.value) return
  const current = ++epoch
  loading.value = true
  try {
    const result = await aiRequest<{ markdown: string }>(`/generations/${props.task.id}/test-report`)
    if (current === epoch) markdown.value = result.markdown
  } catch (cause) { if (current === epoch) error.value = (cause as Error).message }
  finally { if (current === epoch) loading.value = false }
}
</script>

<template>
  <section v-if="task.tests" class="test-report" aria-label="功能测试结果">
    <div class="report-heading"><strong>功能测试报告</strong><span :class="['test-state', task.tests.status]">{{ labels[task.tests.status] }}</span></div>
    <p>构建：{{ labels[task.tests.build.status] }} · 验收通过 {{ passed }} / {{ task.tests.cases.length }} 项</p>
    <p v-if="task.tests.status === 'blocked'" class="report-note">{{ task.tests.build.message }}</p>
    <p v-else-if="task.tests.status === 'failed'" class="report-note">存在失败的构建或功能验收，请查看报告，并通过迭代修复后复测。</p>
    <p>项目内附 SPROUT_TEST_REPORT.md，包含逐项结果与未覆盖范围。</p>
    <button class="subtle-button" type="button" :aria-expanded="opened" @click="toggle">{{ opened ? '收起报告' : '预览测试报告' }}</button>
    <div v-if="opened" class="report-preview"><p v-if="loading" role="status">正在读取报告…</p><p v-if="error" role="alert">{{ error }}</p><MarkdownPreview v-if="markdown" :content="markdown" /></div>
  </section>
</template>

<style scoped>
.test-report { margin-top: 20px; border: 1px solid #dfe9db; border-radius: 12px; padding: 18px; background: #fbfdf9; min-width: 0; }
.report-heading { display: flex; gap: 12px; align-items: center; justify-content: space-between; color: #426349; font-size: 13px; }
.test-state { border-radius: 20px; padding: 4px 9px; font-size: 11px; background: #ecf0e8; color: #798175; }
.test-state.passed { background: #e1f2e5; color: #34744a; }.test-state.failed { background: #fae8e3; color: #a34e3a; }.test-state.blocked { background: #fbefd8; color: #8d672b; }
p { color: #7a8d73; font-size: 12px; line-height: 1.8; margin-top: 9px; }.report-note { color: #9c723d; }
.subtle-button { margin-top: 8px; font-size: 12px; }.report-preview { border-top: 1px solid #e5ecdf; margin-top: 15px; padding-top: 18px; max-height: 560px; overflow: auto; }
</style>
