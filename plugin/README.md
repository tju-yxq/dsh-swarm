# dsh-swarm

`/swarm` 蜂群插件：一个协调者会话 + N 个各自独立会话的 worker，通过一块共享消息板协作。
工具契约、数据布局、唤醒语义 1:1 移植自 **Antigravity native swarm**（逆向依据：`swarm-re/`）。

零外部依赖（只用 node 内置模块），因此不随 dsh 版本漂移。

## 安装

```bash
# 从本地目录（本机开发）
dsh plugin --profile web add "file:/path/to/dsh-swarm/plugin"

# 从 npm（发布后）
dsh plugin --profile web add dsh-swarm
```

包内自带 `cordis.patch.yml`，并通过 `package.json` 的 `dsh.bundle.patch` 声明为**图层**：

```json
"dsh": { "bundle": { "patch": ["./cordis.patch.yml"] } }
```

所以 `dsh plugin add` 安装后**自动生效**，不需要手改 profile 的 patch 层（已在本机 dsh 0.2.0-rc.2 验证：
`dsh --profile web --dump-config` 会组合出 `# == dsh-swarm` + `- id: swarm`）。

需要覆盖默认配置时，再在 profile 的 `cordis.patch.yml` 写单条覆盖：

```yaml
- id: swarm
  config:
    storageRoot: "~/.dsh/storages/swarm"   # 省略则为 $DSH_HOME/storages/swarm
    waitBudgetMs: 3000                      # swarm_wait 单次工具调用内的轮询预算
```

重启 dsh（或 `dsh web`）后，`/swarm <任务>` 可用。加载证据：`<storageRoot>/.loaded`。

## 能力

| 面 | 内容 | 状态 |
|---|---|---|
| `/swarm` 命令 | 建群、注入协调者规则（四工具 + 分工/汇报/等待纪律） | ✅ 已在本机 dsh 0.2.0-rc.2 实测加载 |
| 四个工具 | `swarm`（status/models/add/model/kill/title/channel）、`post_message`、`read_board`、`swarm_wait` | ✅ |
| 板子落盘 | 每 swarm 一目录：`board.jsonl`（append-only）/`members.json`/`channels.json`/`meta.json`/`index.json` | ✅ |
| 浏览器面板 | 每次板子变化重写 `view.html`（roster + feed + unread + `[done]` 高亮，2s 自动刷新），路径出现在每次工具结果与 `/swarm` 回复里 | ✅ 已截图验证 |
| 原生 UI 面板（composer dock 胶囊） | `lib/client.js` 已按 dsh 的模块格式注册 `conversation.composer.dock` | ⚠️ 见下「原生面板的阻塞点」 |

## 原生面板的阻塞点（实测结论）

`lib/client.js` 的胶囊需要读板子数据。原计划由 host 半注册一条 HTTP 路由
`GET /swarm-board?format=json|html`，实测**在 dsh web 里不可达**：

- 路由注册成功，但请求落到 SPA fallback（400），plugin 的 `resource` 从未被调用；
- 探针显示 `ctx.inject(['webServer'])` 拿到的实例与 `ctx.root.webServer` **不是同一个**（`same=false`），
  而真正监听端口的是 web-app bundle 组内的第三个实例；
- 结论：**根层的 out-of-tree 插件无法把路由注册到正在监听的 WebServer 上**（cordis 隔离）。

可行的两条路（都需要更多工作，已不是"拷一个包"的量级）：

1. **加入 web-app 的 group/隔离域**：把插件写进 web bundle 的 `cordis:group`，路由才落在监听实例上；
   代价是插件不再是纯独立包，升级 dsh 时要跟着改。
2. **走官方 client↔host RPC**（`@deepseek-ai/dsh-api-remotes` + typert 生成的 remote）：
   与其它 `dsh-client-ui-*` 插件同构，代价是要引入 build 与版本绑定。

在那之前，面板以 **`view.html`** 形式提供（浏览器直接打开，效果见 `swarm-re` 里的截图）：
反重力的 roster/feed 信息一个不少，只是不在 dsh 窗口内。

## 数据布局

```
<storageRoot>/
  index.json                       会话 → swarm
  <swarmId>/board.jsonl            {"seq","agent","text","time","channel"}
  <swarmId>/members.json           {"title","members":{name:{conversation_id,model,role,wake_mode,
                                     wait_since,last_read_seq,last_nudged_seq,killed,channels,...}}}
  <swarmId>/channels.json          {name:{topic,creator,subscribers,archived}}
  <swarmId>/meta.json              {"swarm_id","title","coordinator_conv","created_at"}
  <swarmId>/view.html              给人看的面板
```

## 与 Antigravity 的三处必要差异

| Antigravity | 本插件 | 原因 |
|---|---|---|
| `add` 内部 spawn worker 会话 | `add` 登记成员并返回 `spawn[]`，协调者用内置 `subagent` 落地 | dsh 拥有 agent 创建权 |
| `swarm_wait` 跨轮 park，被叫醒自动开新一轮 | 单次调用内轮询 `waitBudgetMs` → 返回 `PARKED`，之后命中提及用 `agent.followup()` 唤醒 | dsh 无 out-of-turn 调度器 |
| worker 工具天然绑定身份 | 每个板子工具接受 `name`，首次调用绑定 `conversation_id` | 新会话首次发言时插件还不知道它是谁 |

## 开发

```bash
cd plugin
npm test            # node --test，16 条 1:1 行为断言
node --check lib/index.js lib/client.js
```

发布：`npm publish`（`files` 只带 `lib/*.js` 与 README；`dsh.client.inject` 声明对 `ui-chat` 的 UI 依赖）。
