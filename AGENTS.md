# Zhexin Cloud (Cloudflare Monorepo)

本项目是基于 Cloudflare Workers + Astro + Hono + D1 + Durable Objects 的多子域全栈 Monorepo。

## 仓库结构

```text
workers/
├── auth/             # 统一认证中心（auth.zhexin.org），Better Auth + D1 + AuthService RPC
├── codemode-sandbox/ # 独立 QuickJS-WASI Codemode 沙箱 Worker
├── mcp/              # 公共 MCP 服务（mcp.zhexin.org）
├── pi-durable/       # 多人实时 AI 对话工作台（pi.zhexin.org），@earendil-works/pi-durable + Durable Object + D1
└── unkernel-sandbox/ # 独立 Unkernel 沙箱 Worker
```

## 工具链与命令

- 全仓统一使用 `nub`（禁止使用 `node`、`npm`、`pnpm`、`npx`、`yarn`）。
- 根目录格式化与检查：
  - `nub run fmt`（`oxfmt`）
  - `nub run lint`（`oxlint`）
- 单个 Worker 常用命令（在 `workers/<name>` 下执行）：
  - `nub run dev:init`：初始化开发环境
  - `nub run dev`：启动本地开发服务（`cf dev`）
  - `nub run check`：跨项目类型检查（`tsc -b --runExternalCode`）
  - `nub run build`：构建静态资源与 Worker 产物（`cf build`）
  - `nub run deploy`：部署到 Cloudflare（`cf deploy`）
- 改动完成后应确保对应 Worker 的 `nub run check` 与根目录的 `nub run fmt` / `nub run lint` 全部通过。

## 核心架构原则

### 1. 严格前后端分离

- **前端全部静态预渲染**：`astro.config.ts` 使用 `output: "server"`，所有 `.astro` 页面显式声明 `export const prerender = true`，编译为静态 HTML/CSS/JS。不在 `.astro` 的服务端 frontmatter 中查询数据库或读取运行时请求状态；动态实体页面统一采用查询参数路由（如 `/project?id=...`、`/project/settings?id=...`）。
- **后端统一使用 Hono 在前、Astro 在后**：顶层入口应用位于 `src/server/index.ts`，通过 `app.route("/api", api)` 等挂载各业务 Hono 子路由，未匹配请回退给 Astro。
- **Worker 入口保持精简**：`src/index.ts` 仅导出默认 Hono `app` 及必要的 Durable Object / `WorkerEntrypoint` 类，不在入口文件中堆积路由逻辑。
- **输入校验**：API 请求体与参数统一使用 `valibot` 配合 `@hono/standard-validator`。

### 2. 端到端静态类型推导

- **拒绝手写冗余 DTO**：类型一律从源头推导。
- **Hono RPC**：服务端路由必须链式注册并显式标明 HTTP 状态码（如 `c.json(data, 200)`），导出 `type ApiType = typeof api`；前端通过 `hc<ApiType>("/api")` 调用。
- **跨 Worker RPC**：在 `cloudflare.config.ts` 使用 `bindings.worker` 绑定目标 Worker 的 `WorkerEntrypoint`，并在 `tsconfig.json` 配置 TypeScript Project References（`references`），直接复用目标 Worker 与 Better Auth 的返回类型。
- **严格 TypeScript**：遵循根目录 `exactOptionalPropertyTypes: true` 与 `noUncheckedIndexedAccess: true`，构造含可选属性的对象时避免显式传入 `undefined`。

### 3. 统一认证与多子域约定

- 认证逻辑集中在 `workers/auth`（生产域 `auth.zhexin.org`），业务 Worker（如 `pi.zhexin.org`）通过 `AUTH` Service Binding 调用 `getSession` / `getUsersByIds`，不重复实现登录与会话管理。
- 自有服务地址只在各 Worker 的 `cloudflare.config.ts` 中按 `mode` 用 `bindings.text()` 声明（`AUTH_ORIGIN`、`PI_ORIGIN`、`MCP_ORIGIN`）。统一使用 `http(s)://host[:port]`，不带尾斜杠、路径、查询或片段。路径以 `/` 开头，直接拼接，不在运行时清理尾斜杠或从请求推导服务地址。
- 本地开发使用 `localhost` 和固定端口。可信来源（`trustedOrigins` / CORS / WebSocket）按需使用上述 Origin 精确匹配；生产环境跨子域 Cookie 使用独立的 `COOKIE_DOMAIN`。
- 静态页面在 Astro frontmatter 从 `cloudflare:workers` 的 `env` 读取公开配置；仅将浏览器需要的公开值通过 HTML 属性传递，不暴露 Secret。
- 前端请求返回 `401` 时统一跳转至认证中心 `/login?callbackURL=<当前地址>`。

### 4. 数据库与 Reylo 规范

- 使用 Cloudflare D1 + **Reylo** 管理 Schema、迁移与强类型查询：
  - Schema 定义：`reylo/schema.sql`
  - 迁移目录：`reylo/migrations/`
  - 查询语句：`src/sql/*.sql`
- **禁止通过路径别名导入 `.sql` 文件**：导入 `.sql` 必须使用相对路径（`./` 或 `../`），不要使用 `@/sql/...`。`reylo/vite` 的 `resolveId` 仅拦截相对路径，路径别名会落入默认静态资源处理导致运行时缺少 `.run()` 方法。
- 修改 `reylo/schema.sql` 后的标准流程：
  1. `nub run reylo migrate new <name>`
  2. `nub run reylo migrate dev`
  3. 应用本地 D1 迁移（`cf d1 migrations apply <id> --local --dir reylo/migrations` 或 `nub run dev:init`）

### 5. 对话界面与 Harness 的通信边界

- **对话交互统一走 WebSocket**：Chat 界面与 Durable Object / `@earendil-works/pi-durable` Harness 之间的所有直接交互（包括发送消息、中止生成、打开/分离/重命名/删除/分叉对话、拉取历史条目与对话树、调整对话级模型与思考等级等）一律通过项目的 WebSocket 协议（`src/shared/protocol.ts` + `PiSessionClient`）完成，**禁止**为对话级 Harness 操作新增或使用 HTTP RPC（Hono 路由 + DO RPC）。
- **HTTP RPC 仅限控制面与项目级设置**：HTTP API 与 DO RPC 仅用于工作台/项目级控制面操作（如项目增删改查、项目级设置 `settings`、凭证与 MCP 授权同步、成员管理与踢出、销毁 DO 等）以及页面初始化所需的项目元信息与模型目录。

## 前端实现与设计规范

### 1. 零框架与原生 Web 能力优先

- 不引入 React/Vue/Svelte 等前端框架；交互组件采用 **Light-DOM Web Components** + `<template>` + `AbortController`（在 `disconnectedCallback` 中统一清理事件监听器与连接）。
- 高频状态更新（如流式回复）按 key 原地更新 DOM 节点，避免清空整棵列表；列表引用未变时跳过重渲染。
- **弹窗与菜单统一使用 Popover API**：
  - 模态/确认/表单弹窗使用 `<dialog popover="auto">` + `showPopover()` / `hidePopover()`，取消按钮优先声明式 `popovertarget` + `popovertargetaction="hide"`，原生支持点击弹窗外部和按 `Esc` 关闭。
  - 浮层菜单使用 `<div popover="auto">` 配合 CSS Anchor Positioning（`position-area`、`position-try-fallbacks`，并对不支持的浏览器提供轻量坐标回退）。
- 表单与输入细节：
  - 多行自适应输入框优先使用 `field-sizing: content`。
  - Enter 发送消息必须兼容中文等 IME 输入法（检查 `event.isComposing || event.keyCode === 229`）。
- 滚动条在全局布局统一使用标准 `scrollbar-width: thin` 与 `scrollbar-color`（透明轨道 + 低对比干扰柔和滑块），并适配 `@media (prefers-contrast: more)` 与旧版 WebKit 回退。

### 2. 视觉体系与交互模式

- **主题与色彩**：各子站点沿用与 `workers/auth` 一致的 OKLCH 暖纸白（light）/ 暖炭黑（dark）配色体系与 CSS 变量（`--bg`、`--surface`、`--surface-subtle`、`--border`、`--fg`、`--accent`、`--accent-fg`、`--ring` 等）。
- **聚焦样式**：输入框、下拉框、组合输入容器激活态统一使用单色边框（`border-color: var(--ring); outline: 1px solid var(--ring); outline-offset: 0;`），避免出现双层异色边框。
- **克制的分割线与边框**：优先用留白与轻柔底色区分层级，避免多余细线（例如对话页顶栏与主体之间、侧边栏分区之间、消息区与底部输入框之间不加分隔线；次级图标操作按钮不套多余边框）。
- **「列表 + 新增」卡片模式**：凡是同时具备列表展示与创建/添加操作的卡片（如工作台的项目/凭证、项目设置的凭证授权/协作成员），默认直接展示列表；新增操作收拢为标题说明右侧、右对齐的无边框 `+` 按钮（使用 `var(--accent-fg)` 强调），点击弹出 Popover 弹窗完成添加。
