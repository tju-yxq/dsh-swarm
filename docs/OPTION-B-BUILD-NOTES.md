# 方案 B：原生面板（dsh 窗口内）—— 现状与技术笔记

> 目标：`/swarm` 蜂群在 dsh 自己的界面里有一个**实时面板**（对应反重力的 `swarm_pane`），
> 而不是只能另开浏览器看 `view.html`。

结论先行：**可以做，但必须走他们的构建管线**（`pnpm run build`），不能在"拷一个包"的层面完成。
本文件记录已核实的事实、卡点证据与落地步骤，供下一段工作直接执行。

---

## 1. 已核实的事实（读源码 + 本机实测）

### 1.1 浏览器侧的插件就是预构建模块，不需要我们编译

`window.__ModuleLoader__.load({ id, factory })`，`factory` 里用
`require("react")` / `require("react/jsx-runtime")`，导出 `apply` 与 `inject`。
`package.json` 里 `dsh.client: { inject: [...], platform: "web" }` 决定它被编进哪个组合。

→ 我们手写的 `lib/client.js`（composer dock 胶囊）**已经是合法的 client 插件**，不需要构建。

### 1.2 卡点不是"能不能写 UI"，而是**数据怎么过去**

实测（本机 `dsh web`，路由 `/swarm-board`，注册代码见 `plugin/lib/index.js`）：

| 观察 | 结果 |
|---|---|
| 注册路由 | 成功（`webServer.register()` 不抛错） |
| 请求 `/swarm-board` | HTTP **400**，落到 SPA fallback |
| plugin 的 `resource()` | **一次都没被调用**（探针未触发） |
| `ctx.inject(['webServer'])` 的实例 vs `ctx.root.webServer` | `same=false`（两个不同实例） |
| 结论 | 真正监听端口的 WebServer 在 **web-app bundle 的 group/隔离域**里；根层 out-of-tree 插件注册的路由不可达（cordis 隔离） |

### 1.3 官方跨边界通道就是 typert Remote

`packages/api/job-controller` 是最小可抄的模板：

```ts
export class JobController extends TypertRemoteService {
  static inject = ['jobs', 'typert']
  constructor(ctx: Context, config: Config) {
    super(ctx, 'jobController', { namespace: 'job' })
  }
  @Remote({ mode: 'stream' }) list(req: JobListRequest, signal: AbortSignal): AsyncIterable<JobListFrame> { … }
  @Remote('kill') kill(req: JobKillRequest): JobKillValue { … }
}
export default JobController
```

- 客户端：`ctx.remote.<namespace>.<method>()`，`inject` 里写 `['remote', 'remote.job']`。
- 产物由 **typert 构建期生成器** 发出，`package.json` 必须声明：

```json
"exports": {
  "./typert": { "types": "./lib/typert.host.d.ts", "default": "./lib/typert.host.js" },
  "./remote": { "types": "./lib/typert.remote-client.d.ts", "default": "./lib/typert.remote-client.js" }
}
```

### 1.4 构建顺序有硬依赖（实测）

- `pnpm install` ✅ 成功（1158 包，4 分钟，Windows 上 Node 24.21.0 只报 engine WARN）。
- 单包构建 ❌：
  - `pnpm --filter @deepseek-ai/dsh-client-ui-goal run bundle` → `[UNRESOLVED_ENTRY] Cannot resolve entry module lib/types/index.js`（缺少 tsc 产物）；
  - `tsc -b packages/client/ui-goal` → 报 `Property 'goals' does not exist on type 'ClientRemote'` 等一串错。
  - 原因：`ClientRemote` 的 namespace 合并来自 **typert 生成器发出的 `./remote` 产物**，而生成器在
    `pnpm run build`（`scripts/build.ts` / `build:lib:host`）里跑。→ **必须走整仓构建**。

---

## 2. 要加的包（各一个）

| 包 | 位置 | 作用 |
|---|---|---|
| `dsh-swarm-remote` | `packages/swarm/swarm-remote/` | host 半：`SwarmRemoteService extends TypertRemoteService`，`namespace: 'swarm'`，方法 `snapshot({ sessionId? })` 读板子目录返回 roster + 最近帖子 |
| `dsh-swarm-ui` | `packages/client/ui-swarm/` | client 半：`inject: ['remote', 'remote.swarm', 'slots']`，注册 composer dock 胶囊 + `conversation.chat.aside` 面板（或 `conversation.session.panel.section`） |

`dsh-swarm`（现有零依赖 JS 包，`lib/index.js`）保持不变，继续管工具/命令/`view.html`；
两个新包只负责"把板子读给 UI"。

### 关键实现点

1. **只读**板子文件，不重复写逻辑：`readBoard(root, swarmId?)` 解析 `meta.json` /
   `members.json` / `board.jsonl` / `channels.json`，产出与 `panel.js` 里同一份 snapshot 结构。
2. `snapshot` 用默认 request/response 模式即可（面板 2s 轮询），避免 stream 载体的复杂度；
   要"零轮询"再升级成 `@Remote({ mode: 'stream' })`（照抄 job-controller 的 `list`）。
3. 客户端不要自己发起 fetch：`ctx.remote.swarm.snapshot({})` 走 gateway，认证/隔离都由框架处理。
4. `conversation.chat.aside` 是 **single** slot，已被 `ui-session-panel` 占用 →
   面板改用 `conversation.session.panel.section`（list，可多插件共存）；
   胶囊放 `conversation.composer.dock`（list），`order: 10`。

---

## 3. 执行步骤（下段工作直接跑）

```bash
cd "C:\Users\26517\Desktop\竞赛\openjiuwen\dsh-swarm\repo"

# 1. 两个新包的源码（host remote + client panel），package.json 声明 ./typert 与 ./remote
# 2. 整仓构建（生成 typert 产物 + 编译 host/client）
pnpm run build                     # 或 pnpm run build:lib 后 pnpm --filter <新包> run bundle
# 3. 把构建产物装进本机 profile
dsh plugin --profile web add "file:.../packages/swarm/swarm-remote"
dsh plugin --profile web add "file:.../packages/client/ui-swarm"
# 4. patch 里插两条 insert（swarm-remote、swarm-ui），重启 dsh web
# 5. 验证：开一个会话 → /swarm … → composer 上方出现胶囊；点开面板看 roster/feed 实时刷新
```

完整构建预计 **20–40 分钟**（首次），之后增量 1–3 分钟。

---

## 4. 风险清单

- `pnpm run build` 在 Windows 上可能需要 MSVC/原生模块（`native/system`），失败则退回只构建
  `--scope artifacts` 或仅 `tsc -b` + 目标包 bundle。
- 顺序陷阱：必须先 host 后 client（`build:lib:host` → 生成 `./remote` → `build:lib:client`）。
- 版本漂移：typert 产物与 dsh 版本强绑定，发布时要写明 `peerDependencies` 的 dsh 版本区间。
- 隔离结论若在新版本变化（例如 dsh 提供"插件可注册路由"的正式 API），路线 1（HTTP 路由）会更便宜，
  届时 `plugin/lib/index.js` 里已写好的 route 直接可用。
