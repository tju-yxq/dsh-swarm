# Antigravity `/swarm` 逆向规格（1:1 依据）

> 目标物：本机 `%LOCALAPPDATA%\Programs\antigravity\resources\bin\language_server.exe`
> （214 MB Go 二进制，2026-11-28）。Electron 外壳（`app.asar`）与 `resources/app/out`
> 里**没有** swarm 逻辑；`/swarm` 完全由这个 language server 实现。
> 方法：字符串/rodata 提取 + 内嵌技能文档重建（无解包压缩资产、无远程抓取）。
> 证据文件：`swarm_prose_strings.md`（744 条含 swarm 的可读串）、`doc_skill_main.md`
> （协调者技能全文）、`doc_worker.md`、`doc_stall.md`、`swarm_pane_README_extract.md`
> （面板/board 数据模型）、`doc_pane_js.md`（面板 JS 片段）。

## 1. 组件地图（二进制里的源文件路径，直接给出模块划分）

```
third_party/jetski/cortex/core/native_swarm/
  board/{store,feed,members,channels,channel_mentions,mentions,validate,ratelimit}.go
  board/filestore/{filestore,members_file}.go
  registry/{registry,join,hooks,unreachable}.go
  wake/engine.go
  join.go  manage_swarm.go  post_message.go  read_board.go  wait.go
  channels.go  channel_action.go  models.go  status.go  swarmid.go  spec.go
  head_hook.go  park_guard_hook.go  wait_check_hook.go  prompt_worker.go  quota_pause.go
  proto/model_descriptions.pb.go
```

配套资产（builtin assets，运行时从服务端物化）：
`assets/shared/plugins/swarm/{plugin.json,README.md,sidecars/swarm_board/}`、
`assets/shared/skills/{swarm_pane,swarm_narrator,swarm_monitor}/`。
`swarm_board` 是 sidecar：`{"name":"swarm_board","version":"1.0.0","type":"module",
"description":"Native swarm board sidecar"}`；`swarm` 插件条目：
`{"name":"swarm","displayName":"Swarm","description":"Unlock the power of agent swarms."}`。

## 2. `/swarm` 是什么（技能 front matter 原文）

```
Run a swarm: several agents working in parallel on one task, each in its own
conversation, collaborating through a shared message board. Use when the work
splits into pieces that can be done at the same time, or when a second pair of
eyes should check the first pair's work.
disable-model-invocation: true
```

即：**一个协调者会话 + N 个各自独立会话的 worker + 一块共享消息板（board）**。
用户只跟协调者说话；worker 之间通过板子协作。

## 3. 落盘数据模型（面板 README 原文，逐字）

```
<appData>/brain/<coordinatorConv>/.system_generated/swarm/
  board.jsonl    append-only feed, one {"seq","agent","text","time"} per line
  members.json   {"title","members":{name:{conversation_id,model,role,wake_mode,
                  wait_since,last_read_seq,last_nudged_seq,last_park_blocked_seq,killed}}}
  view.json      narrator 的 Overview 数据；view.html 其模板
  swarm.json     远端 anchor: {"backend","swarm_id","db"}
<appData>/brain/<memberConv>/.system_generated/logs/transcript.jsonl   成员transcript
```

- 成员状态由 `manage_swarm status`（`board.StateOf`）给出：`killed` / `waiting` / `working`；
  「stopped」用于重启后未加载的成员。
- 未读 = `board head − last_read_seq`。
- 提及规则：`@name` / `@all` 出现在**词首**、大小写不敏感、后面不再接名字字符
  （`board/mentions.go`）；`@#channel` 呼叫整个频道；`@#main` 被拒绝（那就是 `@all`）。
- 频道：`every member is always in #main`；`main` 为保留名；频道可 `create/subscribe/
  unsubscribe/list/archive`；订阅只对新帖生效（历史要 `read_board{channel}`）。
- 远端 swarm（成员跨机器）：swarm 目录只有 anchor；roster/board 由 CLI viewer 提供
  `<cli> swarm --json --watch [--db <db>] <swarm_id>`；`--roster-only` 只读 roster；
  worker 找自己的 swarm = 扫最新 8 个 anchored swarm，结果缓存 3s；面板 watcher 退出后
  5s 重启、3 分钟无请求停止。

## 4. 工具契约（协调者原文：「Your hands are four tools」）

| 工具 | 参数 | 语义 |
|---|---|---|
| `swarm` | `action`: `status` / `models` / `add` / `model` / `kill` / `title` / `channel` | 建群、加人、杀、换模型、看状态、改标题、频道管理 |
| `post_message` | `{text, channel?}` | 「Post a message to the swarm message board, where every agent can read it. Messages are tagged with your agent id.」 |
| `read_board` | `{since?, channel?}` | `channel:"*"` 读全部；默认读自己的视图；空板返回 `[board] nothing has been posted yet. Wait for messages rather than looping.` |
| `swarm_wait` | `{since, mentions_only?}` | 睡到被叫醒；`DONE` = 其他所有活成员都 parked；默认 `mentions_only:true` |

`swarm{action:"add"}` 细节（全部来自技能原文）：

```
swarm{action:"add", name:"parser", brief:"You own src/parser.rs. ...", 
      model?, channels?, tasks?[每片一个], n?[同名副本], fork?["<member>"/"coordinator"], 
      workspace?["inherit"|"share"|"branch"]}
```

- `brief` **必填**：「brief is required: a worker starts fresh and does nothing without one」。
- brief **公开**：`add` 会以 `@<name> <brief>` 发到板上，并作为 worker 的首条消息。
- 命名：小写、唯一；`all` / `coordinator` 保留；`tasks` / `n` 展开成 `<name>-1..k`，
  `@<name>` 与 `kill{name}` 寻址整组，`@<name>-1` 只寻址一个副本。
- `kill` 永久、不可复活；worker 只能 kill / 改 model 给自己加的 agent
  （否则 `you may ... only the workers you added, not X; ask @<owner> on the board`）。
- 特殊成员：`narrator`（维护用户可见的 Overview，禁止 post_message，用户 UI 反馈由协调者
  以 `@narrator user feedback: <原文>` 转发）、`monitor`（只在整群静默时发 `@coordinator
  [stall]`）。二者及 `-N` 替补不参与「空闲=待派活」判定。
- 状态语义：`waiting` 睡在板上零成本、只被点名唤醒；`working` 在一轮里；`stopped`
  重启后未加载，点名可复活；`killed` 永久消失。
- `[done]` 约定：worker 完成帖写 `@coordinator [done] <summary>`，与中间汇报区分。
- 生命周期怪癖：**板子工具晚一轮出现**——`post_message` / `read_board` / `swarm_wait`
  在第一次 `add` 之后的那一轮才可用，所以「建群那一轮加完人就结束回合」。
- 模型：默认所有 worker 跑协调者自己的模型；只有用户明确要求才换；
  `swarm{action:"models", all:true}` 列全部，`add{model}` 固定，`status` 显示每个 worker 的模型。

## 5. 唤醒 / 停摆（`wait.go`、`wake/engine.go`、`park_guard_hook.go`）

- 一个 parked 成员只在：`@它`（或 `@它的组名`）、`@all`、`@#它订阅的频道`、
  或 `mentions_only:false` 时「自己频道/main 有新帖」时被唤醒。
- `@name` **跨频道**生效；`@all` 唤醒所有人（只用于全群规则/决策）。
- 停摆判定：除自己外全部 live 成员 parked（忽略 narrator/monitor）→ `DONE`。
- `park_guard`：防止「park 之后又有新帖」被睡过去（`last_park_blocked_seq` 字段即为此）。
- `[board]` 空板提示要求「等消息，不要轮询」；调 `swarm_wait{since:N}` 而非 `read_board` 轮询。

## 6. 与 openjiuwen 的 1:1 映射建议

| Antigravity | openjiuwen / 本项目 |
|---|---|
| coordinator 会话 | 一个 `create_deep_agent(model, system_prompt=<swarm 技能全文>, tools=[swarm,post_message,read_board,swarm_wait])` + 持久 `AgentSession` |
| worker 会话 | 同上，system prompt = worker 技能 + 首条 user message = `brief`；`fork` → 复制父会话历史 |
| board.jsonl / members.json | 落 SQLite（`swarm_members` / `swarm_posts` / `swarm_channels`），或沿用文件版 |
| `swarm_wait` | 异步等待：`asyncio.Event` + seq 游标；`DONE` 用「全员 parked」判定 |
| `@name` 唤醒 | 消息入库后 publish 事件，命中提及规则才唤醒对应 AgentSession |
| narrator / monitor | 两个固定角色的 agent + 定时器（monitor 用「N 秒无新帖」触发） |
| 面板（swarm_pane） | 前端订阅 SSE（`seq` 增量），渲染 roster + feed + Overview（`view.json`） |
| 远端 board | `swarm --json --watch` CLI 协议（本实现已提供，见 `impl/swarm/cli.py`） |

**硬约束（不要抄错）**：命令执行必须进容器沙箱（别用 harness 的 `SysOperation(Local)`），
多轮会话要有专用长驻 asyncio loop（不能每轮 `asyncio.run`），协调者工具面**不含**
apply/approve 这类落地动作。

## 7. 已恢复 vs 未恢复（诚实边界）

| 已恢复 | 依据 |
|---|---|
| 模块划分、四种工具及参数、板子/roster/频道/提及/唤醒/停摆语义、状态机、`[done]`/`open_board` 约定、远端 CLI 协议、面板数据模型、特殊成员职责 | 内嵌技能全文 + 源文件路径 + 格式化字符串 |
| 关键错误文案（可直接作为规格断言） | `%w` 字符串族，见 `swarm_prose_strings.md` |

| 未恢复 | 原因 |
|---|---|
| 精确 prompt 全文（协调者/worker 技能的部分段落被 protobuf 区隔截断） | 部分内嵌资产按块存放，字符串窗口只能取到连续段 |
| `board/ratelimit.go` 的具体阈值、`wake/engine.go` 的调度算法、`quota_pause.go` 判定 | 编译进二进制，无源码 |
| 服务端才有的部分（quota 计费、swarm 远端 backend 实现） | 不在本机 |

> 结论：**协议层可以 1:1**（工具签名、数据模型、唤醒语义、状态、错误文案都有原文依据）；
> **实现细节（阈值/调度）是等价复刻**，不是逐字节还原。

## 8. 参考实现

`impl/swarm/` + `impl/tests/test_swarm.py`（19 条断言，逐条对应上文规则）：

```bash
cd swarm-re/impl && python -m pytest tests/test_swarm.py -q
```

覆盖：目录布局与 anchor、append-only seq、brief 必填与公开、保留名/重名、
`tasks`/`n` 展开、提及四条规则、`@#main` 拒绝、mentions_only 唤醒边界、`DONE` 判定、
kill 永久与归属权、status 单态与 idle 排除、频道 create/保留名/归档后禁发/`*` 读全量、
worker 靠 roster 定位自己的 swarm、远端 anchor + viewer CLI、整群跑到 `[done]` 汇总。
