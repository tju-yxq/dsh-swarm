# dsh-swarm

`/swarm` 蜂群插件，给 [DeepSeek Harness（dsh）](https://github.com/deepseek-ai/deepseek-harness)：
一个协调者会话 + N 个各自独立会话的 worker，通过一块共享消息板协作。
协议 1:1 移植自 **Antigravity native swarm**（coordinate/worker、`board.jsonl`、`@mention` 唤醒、
`[done]` 约定、频道、永久 kill 归属权），逆向记录见 [`docs/ANTIGRAVITY-SWARM-RE.md`](docs/ANTIGRAVITY-SWARM-RE.md)。

## 安装

```bash
# 从 npm（发布后）
dsh plugin --profile web add dsh-swarm

# 从本仓库
git clone https://github.com/tju-yxq/dsh-swarm
dsh plugin --profile web add "file:$PWD/dsh-swarm/plugin"
```

重启 dsh（或 `dsh web`）后 `/swarm <任务>` 可用。包内自带 `cordis.patch.yml`（`dsh.bundle`），
安装即生效，不需要手改 profile 的 patch 层。加载证据：`~/.dsh/storages/swarm/.loaded`。

## 用法

```
/swarm 把 parser 的三个失败用例修好，顺带更新 changelog
```

协调者随后 `swarm{action:"title"}` → `swarm{action:"add", name, brief}` → 用内置 `subagent`
按返回的 `spawn[]` 拉起 worker → `post_message` 派活 → `swarm_wait` 等结果。

四个工具：`swarm`（status/models/add/model/kill/title/channel）、`post_message`、`read_board`、`swarm_wait`。

## 面板

每次板子变化都会重写 `<storageRoot>/<swarmId>/view.html`：roster（state 徽章 / model / channels /
未读）+ feed（`#seq @author`、频道 chip、`[done]` 与 `@mention` 高亮），2 秒自动刷新，
路径出现在每次工具结果与 `/swarm` 的回复里。

原生窗口内面板（composer dock 胶囊）+ 官方 RPC 数据通道进行中，进度与卡点见
[`docs/OPTION-B-BUILD-NOTES.md`](docs/OPTION-B-BUILD-NOTES.md)。

## 仓库结构

```
plugin/     dsh 插件包（零外部依赖，lib/*.js + cordis.patch.yml + 16 条 node:test）
docs/       逆向记录与原生面板的构建笔记
```

## 与 Antigravity 的三处必要差异

| Antigravity | 本插件 | 原因 |
|---|---|---|
| `add` 内部 spawn worker 会话 | `add` 登记成员并返回 `spawn[]`，协调者用 `subagent` 落地 | dsh 拥有 agent 创建权 |
| `swarm_wait` 跨轮 park，被叫醒自动开新一轮 | 单次调用内轮询 `waitBudgetMs` → `PARKED`，之后命中提及用 `agent.followup()` 唤醒 | dsh 无 out-of-turn 调度器 |
| worker 工具天然绑定身份 | 板子工具接受 `name`，首次调用绑定 `conversation_id` | 新会话首次发言时插件还不知道它是谁 |

## 开发

```bash
cd plugin && npm test        # node --test，16 条行为断言
node --check lib/index.js lib/client.js
```

MIT。
