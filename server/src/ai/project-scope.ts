import { type GenerationScope } from './generation.types';

const DATABASE_HANDOFF = '数据库交付必须含连接配置、实际连接初始化入口、业务实体及版本化迁移，提供可重复执行且不清空数据的 db:migrate 命令；TypeORM 使用 migrations，synchronize=false，不以自动同步代替迁移。SQLite 相对路径固定以后端目录为基准（开发和编译后保持一致），连接前自动创建父目录，默认 DATABASE_PATH=./data/app.sqlite；数据库文件是运行时生成的二进制，不规划到源码包。未指定数据库驱动时可使用 better-sqlite3，依赖需匹配所选 Node.js 版本；README 写明 Node 版本、实际环境变量、迁移和启动命令、数据库最终位置及连接代码在哪些文件。为依赖构建保留正常安装步骤，不使用 ignore-scripts 或 ignoredBuiltDependencies 禁用 SQLite 驱动。全栈兼容 npm workspaces 与 pnpm 工作区。根 pnpm-workspace.yaml 与后端 BACKEND_SETUP.md 由交付步骤补齐，README 链接该说明即可；如规划这些文件，保留其余业务配置，后端说明由服务器据最终源码更新。测试须验证新数据库建表、重复迁移不清空数据、实际 API 读写和服务重启后的持久化，使用隔离的测试库，不修改用户数据库。用户明确指定其他数据库时尊重原选型，并提供对应连接参数、迁移与本地准备说明。';

export const PROJECT_SCOPES: Record<GenerationScope, { label: string; maxBytes: number; instructions: string }> = {
  frontend: {
    label: '前端项目', maxBytes: 1_000_000,
    instructions: '只交付前端，采用已确认的前端框架。页面、交互、样式和主要按钮完整可用；以本地存储和示例数据实现独立演示，在 README 说明后端接入点。移动应用交付可在浏览器展示的响应式首版。界面清新精致，中文可用，无需密钥或在线图片即可展示。',
  },
  backend: {
    label: '后端项目', maxBytes: 1_500_000,
    instructions: '只交付 Node.js + NestJS + TypeScript 后端。根目录必须含 src/main.ts、src/app.module.ts、tsconfig.json、至少一个业务 .controller.ts 和 .service.ts、.env.example 和 API.md。实现需求对应的真实 REST API、DTO 参数校验、异常处理和持久化；如未明确数据库，默认 SQLite + TypeORM，不能以临时内存数组冒充持久化。使用 NestFactory、ValidationPipe、@Module、@Controller 和 @Injectable，配置端口与 /api 前缀。安装 @nestjs/common、@nestjs/core、@nestjs/platform-express、reflect-metadata、rxjs 及所用依赖；tsconfig 显式启用 experimentalDecorators 和 emitDecoratorMetadata。dev 脚本启动开发服务，build 脚本编译后端。API.md 描述方法、路径、请求、响应和调用示例，README 写明数据文件、数据库初始化、配置与启动方式。无需生成前端页面。' + DATABASE_HANDOFF,
  },
  fullstack: {
    label: '全栈项目', maxBytes: 2_000_000,
    instructions: '交付可配合运行的前后端项目：frontend/ 放已确认的 Vue 或 React 等前端，backend/ 放 Node.js + NestJS + TypeScript 后端。根 package.json 使用 npm workspaces 数组包含 frontend、backend，npm install 一次安装全部依赖；根 dev 用 concurrently 同时启动两端，根 build 构建两端，两侧 package.json 也各有 dev/build。必须含 frontend/package.json、frontend/index.html、前端入口、backend/package.json、backend/src/main.ts、backend/src/app.module.ts、backend/tsconfig.json、至少一个后端业务 .controller.ts 和 .service.ts、backend/.env.example 以及根 API.md。后端使用 NestFactory、ValidationPipe、/api 前缀，DTO 校验、异常处理及真实数据库持久化；数据库未明确时用 SQLite + TypeORM，配置 tsconfig 装饰器选项和完整 NestJS 依赖。frontend 真实调用 backend 接口，不用本地存储或假数据替代后端业务。architecture 和 API.md 统一规定端口、路径、HTTP 方法、DTO、响应结构、错误码和数据模型；前端配置 Vite /api 代理，后端允许对应前端来源，避免端口冲突。覆盖加载、空数据和接口错误状态。README 说明目录、环境配置、数据库初始化和一键启动步骤。' + DATABASE_HANDOFF,
  },
};
