<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import AppIcon from './AppIcon.vue'
import { aiRequest, type PublicAiConfig } from '../services/ai'

const emit = defineEmits<{ saved: [] }>()
const form = reactive({ model: 'gpt-6.1-sol', baseUrl: 'https://api.openai.com/v1', apiKey: '' })
const preset = ref('gpt-6.1-sol')
const hasApiKey = ref(false)
const loading = ref(true)
const busy = ref(false)
const error = ref('')
const message = ref('')

async function load() {
  loading.value = true
  error.value = ''
  try {
    const config = await aiRequest<PublicAiConfig>('/config')
    form.model = config.model
    form.baseUrl = config.baseUrl
    hasApiKey.value = config.hasApiKey
    preset.value = config.model === 'gpt-6.1-sol' ? 'gpt-6.1-sol' : 'custom'
  } catch (cause) { error.value = (cause as Error).message }
  finally { loading.value = false }
}

function chooseModel() {
  if (preset.value === 'gpt-6.1-sol') form.model = 'gpt-6.1-sol'
}

async function save(test = false, clear = false) {
  busy.value = true
  error.value = ''
  message.value = ''
  try {
    const config = await aiRequest<PublicAiConfig>('/config', {
      method: 'PUT',
      body: JSON.stringify({
        model: form.model.trim(), baseUrl: form.baseUrl.trim(),
        ...(clear ? { clearApiKey: true } : form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
      }),
    })
    form.apiKey = ''
    hasApiKey.value = config.hasApiKey
    form.baseUrl = config.baseUrl
    emit('saved')
    message.value = clear ? 'API Key 已清除。' : '配置已保存在服务端。'
    if (test) {
      const result = await aiRequest<{ model: string; latencyMs: number }>('/config/test', { method: 'POST' })
      message.value = `连接成功 · ${result.model} · ${(result.latencyMs / 1000).toFixed(1)} 秒`
    }
  } catch (cause) { error.value = (cause as Error).message }
  finally { busy.value = false }
}
onMounted(load)
</script>

<template>
  <section class="ai-settings" aria-labelledby="ai-settings-title">
    <div class="ai-section-heading"><span class="section-icon"><AppIcon name="sparkles" :size="18" /></span><div><h3 id="ai-settings-title">AI 模型配置</h3><p>使用你的 API Key，让想法开始生长。</p></div><span class="ai-protocol">LangGraph</span></div>
    <p v-if="loading" class="ai-muted" role="status">正在读取服务端配置…</p>
    <form v-else class="ai-settings-form" @submit.prevent="save()">
      <div class="field"><label for="ai-preset">选择模型</label><select id="ai-preset" v-model="preset" :disabled="busy" @change="chooseModel"><option value="gpt-6.1-sol">GPT-6.1-Sol</option><option value="custom">自定义模型 ID</option></select></div>
      <div class="field"><label for="ai-model">模型 ID</label><input id="ai-model" v-model="form.model" required maxlength="120" :disabled="busy" placeholder="gpt-6.1-sol" /><p class="ai-field-hint">以你的 API 服务实际支持的 ID 为准，可在此调整。</p></div>
      <div class="field"><label for="ai-base-url">API 接口地址</label><input id="ai-base-url" v-model="form.baseUrl" required maxlength="2048" :disabled="busy" placeholder="https://api.openai.com/v1" /><p class="ai-field-hint">填写 API 根地址，服务需支持 Responses API。</p></div>
      <div class="field"><div class="label-row"><label for="ai-api-key">API Key</label><span :class="['ai-key-status', { configured: hasApiKey }]">{{ hasApiKey ? '已配置' : '待配置' }}</span></div><input id="ai-api-key" v-model="form.apiKey" type="password" autocomplete="new-password" maxlength="4096" :disabled="busy" :placeholder="hasApiKey ? '已保存在服务端，留空保留原 Key' : '输入你的 API Key'" /><p class="ai-field-hint">Key 不会写入浏览器存储，也不会从后台回传。</p></div>
      <p class="ai-muted">保存后点击连接测试，会发送一次简短的模型请求。</p>
      <div class="ai-settings-actions"><button v-if="hasApiKey" type="button" class="subtle-button" :disabled="busy" @click="save(false, true)">清除 Key</button><button type="submit" class="secondary-button" :disabled="busy">{{ busy ? '处理中…' : '保存配置' }}</button><button type="button" class="primary-button" :disabled="busy || (!hasApiKey && !form.apiKey.trim())" @click="save(true)"><AppIcon name="check" :size="15" />保存并测试连接</button></div>
    </form>
    <p v-if="message" class="ai-feedback success" role="status">{{ message }}</p>
    <p v-if="error" class="ai-feedback error" role="alert">{{ error }}<button v-if="!busy && loading === false" class="subtle-button" @click="load">重新读取</button></p>
  </section>
</template>
