# 灵芽 Server

基于 Node.js 22+、NestJS 11、TypeScript 和 LangGraph 的本地 API 服务。

在 `server` 目录中安装依赖并启动：

```sh
pnpm install
npm run start:dev
```

默认监听 `http://127.0.0.1:3000`，修改代码后自动重启。也可运行 `npm start` 启动普通模式。

当前工作区本地 `.env` 使用 `PORT=3002`；前端 `.env.local` 的 `API_PROXY_TARGET` 同步指向 `http://127.0.0.1:3002`。服务可通过 `http://127.0.0.1:3002/api/health` 访问，这两个本地配置文件均不提交版本控制。开发时使用 `npm run start:dev`，确保新增接口随代码修改自动加载。

若模型请求报 `NETWORK_ACCESS_DENIED`（`EACCES` / `EPERM`），表示后端进程连接模型地址时被运行环境或系统权限拒绝。由受限自动化环境启动的服务可能继承其出站网络限制；请停止该实例，在本机正常的 PowerShell 终端进入 `server` 目录运行 `npm run start:dev`，再回到页面点击「重试生成项目」。已有 API Key、需求分析和方案选择均从 `.data` 恢复，无需重新填写。若本机终端启动后仍报同样错误，再检查该 Node.js 进程的出站规则。

| 接口 | 用途 |
| --- | --- |
| `GET /api` | 服务基本信息 |
| `GET /api/health` | 服务健康状态、当前时间和进程运行秒数 |
| `GET /api/ai/config` | 模型设置与是否配置 Key，不返回 Key |
| `PUT /api/ai/config` | 保存模型 ID、API 根地址及 API Key |
| `POST /api/ai/config/test` | 用已保存配置发起一次简短的真实模型请求 |
| `POST /api/ai/requirements` | 创建需求分析任务，返回 HTTP 202 和任务 ID |
| `GET /api/ai/tasks/:id` | 查询完整任务状态与累计输出 |
| `POST /api/ai/tasks/:id/decision` | 提交 `{ "selection": "选择方案 A，采用 Vue 3 + Vite" }`，确认或修改本版选择 |
| `POST /api/ai/tasks/:id/feedback` | 提交 `{ "message": "改用 React，首版不做登录" }`，基于当前完整分析创建新版本并返回 202 |
| `POST /api/ai/tasks/:id/retry` | 保留原始需求和历次补充重新分析，返回新版本与 202 |
| `GET /api/ai/tasks/:id/events` | SSE 订阅任务快照、阶段、文本增量和完成事件 |
| `POST /api/ai/tasks/:id/cancel` | 取消分析并中止上游请求 |
| `POST /api/ai/tasks/:id/generate` | 提交 `{ "scope": "frontend" }` 创建生成任务，scope 为 frontend/backend/fullstack，省略默认 frontend；同方案同范围重复请求复用执行中或已完成任务，返回 202 |
| `GET /api/ai/tasks/:id/generation?scope=backend` | 查询本版当前选择、指定范围的最近一次生成任务；不传 scope 返回全部范围中最近任务，没有记录返回空 |
| `GET /api/ai/generations/:id` | 查询生成状态、阶段、文件清单和压缩包信息 |
| `GET /api/ai/generations/:id/events` | SSE 推送生成任务完整快照和进度 |
| `POST /api/ai/generations/:id/cancel` | 停止生成并中止正在进行的模型请求 |
| `POST /api/ai/generations/:id/retry` | 为失败或停止的任务创建新的生成任务，沿用其生成范围，保留原任务记录 |
| `GET /api/ai/generations/:id/download` | 下载完成的项目 ZIP；未完成返回 409 |

无需创建环境文件即可启动。需要修改配置时，将 `.env.example` 复制为 `.env`：

```powershell
Copy-Item .env.example .env
```

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `NODE_ENV` | `development` | `development`、`test` 或 `production` |
| `HOST` | `127.0.0.1` | 监听地址 |
| `PORT` | `3000` | 服务端口，1–65535 |
| `CORS_ORIGINS` | `http://localhost:5173,http://127.0.0.1:5173` | 允许跨域的前端来源，逗号分隔，不包含路径和尾斜杠 |
| `AI_MODEL` | `gpt-6.1-sol` | 请求使用的模型 ID，可在页面覆盖 |
| `AI_BASE_URL` | `https://api.openai.com/v1` | 支持 Responses API 的接口根地址 |
| `OPENAI_API_KEY` | 空 | 首次启动的 API Key，可在页面配置 |
| `AI_REQUEST_TIMEOUT_MS` | `180000` | 单次模型请求超时，范围 1000–600000 毫秒 |
| `AI_MAX_OUTPUT_TOKENS` | `8192` | 每个分析节点的输出预算，范围 256–32768 |
| `AI_DATA_DIR` | `.data` | 服务端配置与任务文件存放目录 |

现有前端可以请求 `http://127.0.0.1:3000/api/health` 验证连通性。浏览器跨域使用上表中的来源；其他前端端口需要同步加入 `CORS_ORIGINS`。

类型检查、构建和接口验证：

```sh
npm run typecheck
npm test
```

`npm test` 会先构建，再使用 Node 内置测试工具验证配置、HTTP 接口、LangGraph 两个节点、SSE 分片及断线恢复、取消、并发上限、凭据不回传、配置与结果持久化、服务重启处理。测试使用本地模拟模型接口和临时目录，不消耗真实 API 额度。

生产模式：

```sh
npm run build
npm run start:prod
```

在前端「偏好设置」中选择 GPT-6.1-Sol 或填写自定义模型 ID，输入接口根地址与 API Key，点击「保存并测试连接」。默认 `gpt-6.1-sol` 是按需求预设的可编辑值，并非已核实的公共 API 模型标识；实际可用 ID、模型权限和额度以你的 API 服务为准。当前 Codex 会话的登录凭据不会自动用于项目后台。

前端点击「AI 拆解需求」后，LangGraph 按 `START → analyze → recommend → END` 执行需求拆解和技术方案推荐。两个节点通过 Node 原生 fetch 调用 Responses API 的 `/responses` 流式接口。API Key 只在执行闭包中使用，不放入图状态、任务文件、SSE 事件或错误响应；上游原始错误正文也不会回传。连接测试会产生一次短模型请求，需求分析通常产生两次。

配置写入 `.data/ai-settings.json`，任务写入 `.data/tasks/:id.json`，均已加入 Git 忽略。Key 保存在本机服务端文件中，未做加密；这是默认只监听回环地址的个人开发版本。若要部署供多人使用，需要先加入登录、配置和任务的用户隔离以及凭据加密存储。环境变量用于初始配置；已保存的页面配置优先，页面留空 Key 表示保留，清除需显式操作。

创建分析任务示例：

```json
{
  "name": "团队任务管理",
  "type": "web",
  "description": "我想创建一个适合小型团队的任务管理网站，支持新增任务、状态筛选和查看进度。"
}
```

SSE 的 `data` 是 JSON，`kind` 为 `snapshot`、`stage`、`delta`、`finished` 或 `heartbeat`。每次连接先推送完整任务快照，因此重连时客户端应替换本地内容，然后继续追加增量。SSE 断开不会取消任务。当前单进程同时允许两个分析任务；运行状态保存在内存，阶段切换及结束时保存文件。服务重启后，完成结果可查询，未完成任务会标记为失败，用户可重新发起；尚未实现断点续跑。

服务已配置 `/api` 前缀、参数校验和优雅关闭。当前实现需求拆解、方案推荐、用户确认选型、多轮补充、项目文件生成和 ZIP 下载。

用户在主页「技术方案」页签确认方案后，进入「生成项目」页签，选择仅前端、仅后端或全栈，再点击「生成项目」。生成流程使用独立 LangGraph：规划文件 → 逐个生成文件 → 检查文件结构与本地引用 → 保存项目和打包 ZIP。每次模型请求沿用页面配置的模型与 API Key。

| 范围 | 结构与默认技术 | 源码文件上限 | 源码大小上限 |
| --- | --- | --- | --- |
| frontend | 用户确认的前端框架，独立演示 | 24 | 1 MB |
| backend | 根目录 NestJS + TypeScript，业务接口、DTO 校验、持久化、API.md、.env.example | 40 | 1.5 MB |
| fullstack | frontend/ + backend/ npm workspaces，前端真实调用 NestJS 后端，统一接口文档和根启动命令 | 64 | 2 MB |

未明确数据库时，提示词要求后端采用 SQLite + TypeORM。文件规划及源码校验会检查范围所需入口、控制器、服务、运行依赖、装饰器编译选项和工作区启动脚本；校验不替代构建及业务验证。每种范围额外附带 `SPROUT_REQUIREMENTS.md`，其中记录本次生成范围。单次模型输出仍受 `AI_MAX_OUTPUT_TOKENS` 控制。项目规模较大时应先缩小首版范围。

源码保存在 `.data/projects/:generationId/:projectName/`，压缩包为 `.data/projects/:generationId/project.zip`，生成任务及当时已确认的需求快照保存在 `.data/generations/:id.json`。生成结果不会继承之后修改的选型；新选择、新需求版本需要重新生成。切换页签或 SSE 断开不会停止生成，返回「生成项目」或「查看最近分析」即可恢复。停止或失败后可重试，重试从文件规划重新开始；服务重启时尚未结束的生成会标记为失败。每个后端进程最多同时执行两个项目生成任务。

生成范围写入任务快照、进度事件和本地记录，重试沿用原范围。相同分析及方案下，三个范围分别复用对应结果；同一分析最多执行一个生成任务，切换范围需先完成或停止当前任务。旧生成记录缺少 scope 时恢复为 frontend，仍可下载。前端 ZIP 名称沿用原规则，后端与全栈下载文件分别带 `-backend` 和 `-fullstack` 后缀。

文件规划和源码生成优先使用 JSON Schema 结构化输出；网关明确返回不支持 `text.format` / `json_schema` 时，自动回退到提示词约束。解析兼容完整 JSON 外层的 Markdown 代码块和说明文字，优先读取 Responses 完成事件中的完整正文。格式错误或输出未完成时，自动重试当前步骤，每步最多请求 3 次，逐次将输出预算翻倍至最多 32768 tokens；已经完成的文件保留，页面实时显示自动重试提示。始终无法解析时，错误会说明是文件规划还是具体源码文件失败。手动点击「重试生成项目」仍会新建生成任务。路径检查、密钥错误和网络权限错误不会自动重试。

生成器仅写入项目文件并做结构检查，不执行生成代码、不安装依赖、不声称构建已通过。下载解压后按 README 配置环境并运行 `npm install`、`npm run dev` 或 `npm run build`。仅前端范围以示例数据、本地存储和文档中的后端接入点交付；后端及全栈范围要求生成实际业务 API 和持久化。自动安装依赖、构建修复和运行预览暂未接入。

方案确认仅在本轮完整分析完成后开放，不调用模型。选择与对应任务、需求和方案一起持久化。补充会创建新的任务版本，保留原始项目描述、父任务 ID 和按时间排列的补充记录；两个 LangGraph 节点均接收上一版完整分析、之前的选择和全部补充。新版不继承旧版确认，需要再次明确选择。失败或停止后可重试，重试仍保留补充并参考最近一版完整分析。旧版本会保留，历史任务文件在启动时自动兼容为第 1 版。选择和单次补充均限制为 1–3,000 字。

### 新增接口返回 404

方案确认接口使用 `POST /api/ai/tasks/:id/decision`，请求体为 `{ "selection": "选择方案 A" }`。如果响应是 `Cannot POST .../decision`，而同一任务的 GET 接口正常，说明请求到达的后端没有加载该路由。检查前端 `API_PROXY_TARGET` 与后端 `PORT` 是否一致，并在原后端终端停止旧进程，再运行 `npm run start:dev`；普通启动和 `node dist/main.js` 不会自动加载后续修改。重新构建磁盘文件也不会更新已经运行的 Node.js 进程。

如果响应是“分析任务不存在。”，则需要检查任务 ID 及 `AI_DATA_DIR`，确认连接的是保存该任务的后端实例。修改前端代理环境配置后，确认 Vite 已重启，再刷新页面。

### 连接测试返回 502

`POST /api/ai/config/test` 使用服务端已保存的配置调用模型接口。502 响应中的 `code` 和 `message` 会区分网络权限、DNS、连接超时、TLS 证书、接口重定向及 SSE 格式错误；上游原始错误与 Key 不会回传。

如果返回 `NETWORK_ACCESS_DENIED`，表示后端进程收到 `EACCES/EPERM`，连接在操作系统或运行环境层被拒绝。由受限自动化环境启动的 Node 进程可能无法访问外部网络。停止已有后台，在自己的本机终端进入 `server` 目录运行 `npm run start:dev`，再测试连接；若仍出现同样错误，检查 Node 进程的防火墙、网络权限和代理配置。

接口地址应填写支持 Responses API 的根地址（例如以 `/v1` 结尾），后端会追加 `/responses`。网络连通后仍需由服务商确认所配置模型 ID、Key 权限和 Responses API 兼容性。
