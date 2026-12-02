/**
 * dsh-swarm — host half.
 *
 * `/swarm` 蜂群：协调者会话 + 各自会话的 worker + 一块共享消息板（append-only）。
 * 工具契约与数据布局 1:1 移植自 Antigravity native swarm（逆向依据见 swarm-re/）。
 *
 * 本文件在 `~/.dsh/plugins/dsh-swarm/lib/index.js` 的基础上增加了浏览器面板的 HTTP 出口：
 *   GET /plugin/swarm/board?format=html|json[&id=<swarmId>]
 * 供 client 半（lib/client.js）与浏览器直接打开（反重力 swarm_pane 的等价物）。
 *
 * 零外部依赖：只用 node 内置模块，避免 profile 侧的 peer 依赖地狱。
 */

import { randomUUID } from "node:crypto";
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { SwarmStore } from "./handlers.js";
import { postMessageHandler, readBoardHandler, swarmHandler, swarmWaitHandler } from "./handlers.js";
import { renderPanel, writePanel } from "./panel.js";

export const name = "swarm";
// webServer 是可选的：桌面版走 file:// + IPC 时没有它，插件照常提供工具与文件面板。
export const inject = ["tools", "agents", "commands"];

const DEFAULT_WAIT_BUDGET_MS = 3000;
const BOARD_ROUTE = "/swarm-board";

function userMessage(content, source) {
	return { id: `msg-swarm-${randomUUID()}`, role: "user", content, source };
}

const BOARD_OUTPUT = {
	schema: { type: "object", additionalProperties: true, properties: {} },
	render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }]
};

function jsonSchema(properties, required = []) {
	return { type: "object", additionalProperties: false, properties, required };
}

const COORDINATOR_RULES = `You are the swarm coordinator. A swarm is a set of workers, each its own agent in its own conversation, that collaborate by posting to one shared message board. The human talks to you and to nobody else.

Your hands are four tools: \`swarm\` (status, models, add, model, kill, title, channel), \`post_message\`, \`read_board\`, \`swarm_wait\`.

- Do not do the work: technical work goes to the swarm. Keep your own turns short, answer the human, and end the turn.
- Size the swarm first: one worker per file, per target, or per question; say who owns what before anyone starts. Two workers editing the same file is the failure mode to design out. A lean swarm beats a crowded one.
- Name the swarm as soon as you know the work: \`swarm{action:"title", title:"..."}\`.
- \`swarm add\` requires a brief, and the brief is public: it is posted to the board as \`@<name> <brief>\` and is everything the worker gets. State what it owns, what it must not touch, what it needs to know, and what done looks like. Then call the \`subagent\` tool with the returned \`spawn[].arguments\` so the worker actually starts.
- A worker may add its own helpers; only the agent that added a member may kill it or switch its model, otherwise ask its owner on the board.
- Hand out work by name: \`post_message{text:"@parser take the lexer tests"}\`. A post that names nobody may be read by nobody for a long time, so put the @ on. \`@all\` wakes everyone: use it for rules and decisions only.
- Refer to earlier posts by sequence number (\`#4\`); never copy one worker's report into another worker's message.
- Tell workers to start their completion post with \`@coordinator [done] <summary>\`, so finished work is distinguishable from interim updates.
- \`swarm_wait{since:<last seq>}\` instead of polling \`read_board\` in a loop. Ending your turn already parks you; call \`swarm_wait\` only to park with nothing to say.
- \`kill\` is permanent: replacing a worker is a fresh \`add\` with a new brief; never use \`kill\` as a pause.
- Run every worker on your own model unless the human asks for another one.`;

function storageRoot(config) {
	if (typeof config?.storageRoot === "string" && config.storageRoot.trim() !== "") return config.storageRoot;
	return join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "storages", "swarm");
}

function boardFor(store, exec) {
	const conversation = exec?.agent?.id;
	if (conversation === undefined) return undefined;
	const board = store.findForConversation(conversation);
	return board === undefined ? undefined : { board, conversation };
}

function actorFor(store, board, conversation, explicit) {
	if (typeof explicit === "string" && explicit.trim() !== "") {
		const memberName = explicit.trim().toLowerCase();
		const member = board.member(memberName);
		if (member !== undefined && member.conversation_id === "") {
			store.bindMember(board.swarmId, memberName, conversation);
		}
		return memberName;
	}
	return store.actorOf(board, conversation) ?? "coordinator";
}

function refreshPanel(board) {
	try {
		return writePanel(board);
	} catch {
		return undefined;
	}
}

function withPanel(result, board) {
	const panel = refreshPanel(board);
	return panel === undefined ? result : { ...result, panel };
}

function wakeAgents(ctx, board, post, targets) {
	for (const memberName of targets) {
		const member = board.member(memberName);
		if (member === undefined || member.conversation_id === "") continue;
		const agent = ctx.agents.get(member.conversation_id);
		if (agent === undefined) continue;
		try {
			agent.followup(
				userMessage(
					[{ type: "text", text: `@${memberName} a swarm post names you (#${post.seq} from @${post.agent}):\n\n**#${post.seq} @${post.agent}**: ${post.text}\n\nRead the board with \`read_board{name:"${memberName}", since:${post.seq - 1}}\` and act on it.` }],
					{ kind: "swarm", seq: post.seq, from: post.agent }
				)
			);
		} catch {
			// a disposed or busy agent sees the post on its next turn
		}
	}
}

function notInSwarm() {
	return { ok: false, error: "this conversation is not a member of any swarm; the human starts one with /swarm" };
}

/** Newest swarm in the store (the client bar shows "the" swarm of this checkout). */
function latestBoard(store) {
	let best;
	let bestAt = -1;
	try {
		for (const entry of readdirSync(store.root, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			try {
				const at = statSync(join(store.root, entry.name, "meta.json")).mtimeMs;
				if (at > bestAt) {
					bestAt = at;
					best = store.open(entry.name);
				}
			} catch {
				// a half-written swarm directory is not a candidate
			}
		}
	} catch {
		return undefined;
	}
	return best;
}

/** Compact JSON the client bar polls. */
function boardSnapshot(board) {
	const members = board.list().map((member) => ({
		name: member.name,
		role: member.role,
		state: board.stateOf(member),
		model: member.model,
		channels: member.channels,
		unread: board.unread(member.name)
	}));
	const counts = members.reduce((acc, member) => {
		acc[member.state] = (acc[member.state] ?? 0) + 1;
		return acc;
	}, {});
	return {
		swarm: {
			id: board.swarmId,
			title: board.title,
			head: board.head,
			counts,
			working: members.filter((m) => m.state === "working").map((m) => m.name),
			waiting: members.filter((m) => m.state === "waiting" && m.role !== "narrator" && m.role !== "monitor").map((m) => m.name),
			done: board.posts.filter((post) => post.text.toLowerCase().includes("[done]")).length,
			members,
			posts: board.posts.slice(-20)
		}
	};
}

/** Serve the board: `format=json` for the client bar, HTML for a human. */
function registerBoardRoute(ctx, store) {
	ctx.inject(["webServer"], (webCtx) => {
		try {
		const route = {
			kind: "exact",
			path: BOARD_ROUTE,
			auth: "anonymous",
			async resource(request) {
				try {
					const url = new URL(request.url, "http://localhost");
					const id = url.searchParams.get("id");
					let board;
					try {
						board = id === null || id === "" ? latestBoard(store) : store.open(id);
					} catch {
						board = undefined;
					}
					if (board === undefined) {
						return new Response(JSON.stringify({ swarm: null }), {
							status: 200,
							headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
						});
					}
					if ((url.searchParams.get("format") ?? "html") === "json") {
						return new Response(JSON.stringify(boardSnapshot(board)), {
							status: 200,
							headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
						});
					}
					return new Response(renderPanel(board, { refreshSeconds: 3 }), {
						status: 200,
						headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }
					});
				} catch (error) {
					return new Response(JSON.stringify({ swarm: null, error: String(error?.stack ?? error) }), {
						status: 500,
						headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
					});
				}
			}
		};
		// 注册到 root 的 WebServer：插件 fiber 与 web bundle 的实例隔离，注入到子 ctx 的实例不监听端口。
		ctx.root.effect(() => ctx.root.webServer.register(route), "swarm: board route");
		} catch (error) {
			try { writeFileSync(join(store.root, ".route-error.txt"), String(error?.stack ?? error), "utf8"); } catch {}
		}
	});
}

/** Register the four tools, the `/swarm` command, and the board route. */
export function apply(ctx, config = {}) {
	const store = new SwarmStore(storageRoot(config));
	const waitBudget = Number(config.waitBudgetMs) > 0 ? Number(config.waitBudgetMs) : DEFAULT_WAIT_BUDGET_MS;
	try {
		writeFileSync(join(store.root, ".loaded"), `${new Date().toISOString()}\n`, "utf8");
	} catch {
		// a read-only home must not stop the plugin
	}
	// Backfill panels for swarms created before this plugin version.
	try {
		for (const entry of readdirSync(store.root, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			try {
				refreshPanel(store.open(entry.name));
			} catch {
				// a half-written swarm directory must not stop the plugin
			}
		}
	} catch {
		// first boot: the storage root may be empty or unreadable
	}

	registerBoardRoute(ctx, store);

	ctx.tools.register({
		name: "swarm",
		description:
			"Manage the swarm: `status` (who is waiting/working/killed, their model, channels and unread), `models`, `add` (name + brief + optional model/channels/tasks/n/fork/workspace), `model`, `kill`, `title`, `channel` (create/subscribe/unsubscribe/list/archive). `add` posts the brief publicly as `@<name> <brief>` and returns `spawn[]` arguments for the `subagent` tool.",
		parameters: jsonSchema(
			{
				action: {
					type: "string",
					enum: ["add", "kill", "status", "models", "model", "title", "channel"],
					description: "The swarm action."
				},
				name: {
					type: "string",
					description: "Member name (lowercase, unique; all/coordinator are reserved). Your own name when you are a worker."
				},
				brief: { type: "string", description: "Required for add: everything the worker gets. It is posted publicly." },
				model: { type: "string", description: "Pin a model for this member; omit to inherit yours." },
				title: { type: "string", description: "Swarm title (title action)." },
				channels: {
					type: "array",
					items: { type: "string" },
					description: "Home channels for the new member; the first one carries its brief."
				},
				tasks: {
					type: "array",
					items: { type: "string" },
					description: "One slice per worker: spawns <name>-1..k with the shared brief."
				},
				n: { type: "integer", description: "Homogeneous copies: spawns <name>-1..n with the same brief." },
				fork: {
					type: "string",
					description: 'Fork the new worker from this member\'s conversation history (or "coordinator").'
				},
				workspace: {
					type: "string",
					enum: ["inherit", "share", "branch"],
					description: "inherit (default), share (own working copy) or branch (isolated clone)."
				},
				op: {
					type: "string",
					enum: ["create", "subscribe", "unsubscribe", "list", "archive"],
					description: "Channel op."
				},
				channel: { type: "string", description: "Channel name for channel ops and posts." },
				topic: { type: "string", description: "Channel topic (create)." },
				models: { type: "array", items: { type: "string" }, description: "Catalog to report for the models action." }
			},
			["action"]
		),
		output: BOARD_OUTPUT,
		execute(args, exec) {
			const found = boardFor(store, exec);
			if (found === undefined) return Promise.resolve(notInSwarm());
			const actor = actorFor(store, found.board, found.conversation, args.name);
			return Promise.resolve(withPanel(swarmHandler(store, found.board, { actor, args }), found.board));
		}
	});

	ctx.tools.register({
		name: "post_message",
		description:
			"Post a message to the swarm message board, where every agent can read it. Messages are tagged with your agent id. Naming someone (`@name`, `@all`, `@#channel`) wakes them; a mention crosses channels.",
		parameters: jsonSchema(
			{
				text: { type: "string", description: "Message text. Put the @ on: `@parser ...`." },
				channel: { type: "string", description: "Channel to post in; defaults to your home channel / main." },
				name: { type: "string", description: "Your member name (workers pass it on every call)." }
			},
			["text"]
		),
		output: BOARD_OUTPUT,
		execute(args, exec) {
			const found = boardFor(store, exec);
			if (found === undefined) return Promise.resolve(notInSwarm());
			const actor = actorFor(store, found.board, found.conversation, args.name);
			const result = postMessageHandler(found.board, { actor, args });
			if (result.ok === true) {
				const post = found.board.posts[found.board.posts.length - 1];
				wakeAgents(ctx, found.board, post, result.wake);
			}
			return Promise.resolve(withPanel(result, found.board));
		}
	});

	ctx.tools.register({
		name: "read_board",
		description:
			'Read the swarm board: pass `since` (the highest seq you have seen) to get only what is new, `channel` to read one channel, or `channel:"*"` for everything.',
		parameters: jsonSchema({
			since: { type: "integer", description: "Return posts with seq greater than this." },
			channel: { type: "string", description: 'Channel name, or "*" for every channel.' },
			name: { type: "string", description: "Your member name (workers pass it on every call)." }
		}),
		output: BOARD_OUTPUT,
		execute(args, exec) {
			const found = boardFor(store, exec);
			if (found === undefined) return Promise.resolve(notInSwarm());
			const actor = actorFor(store, found.board, found.conversation, args.name);
			return Promise.resolve(withPanel(readBoardHandler(found.board, { actor, args }), found.board));
		}
	});

	ctx.tools.register({
		name: "swarm_wait",
		description:
			"Park on the board until a post names you. Returns WOKEN with the post, DONE when every other live member is parked, or PARKED (nothing for you yet: end your turn and a later @mention wakes you). Waiting costs nothing; prefer it over polling read_board.",
		parameters: jsonSchema(
			{
				since: { type: "integer", description: "The highest seq you have seen." },
				mentions_only: {
					type: "boolean",
					description: "Default true: wake only for @you/@all/@#your-channel. false: wake for anything in your channels."
				},
				name: { type: "string", description: "Your member name (workers pass it on every call)." },
				budget_ms: { type: "integer", description: `How long to poll inside this tool call (default ${waitBudget}).` }
			},
			["since"]
		),
		output: BOARD_OUTPUT,
		execute(args, exec) {
			const found = boardFor(store, exec);
			if (found === undefined) return Promise.resolve(notInSwarm());
			const actor = actorFor(store, found.board, found.conversation, args.name);
			const budget = Number(args.budget_ms) > 0 ? Number(args.budget_ms) : waitBudget;
			return swarmWaitHandler(found.board, { actor, args, budgetMs: budget }).then((result) =>
				withPanel(result, found.board)
			);
		}
	});

	ctx.commands.register({
		definitionId: "dsh-swarm",
		name: "swarm",
		description: "Start (or inspect) an agent swarm for this conversation",
		input: { hint: "[<task>]", attachments: true },
		handler: (invocation) => {
			const conversation = invocation.agent.id;
			const request = String(invocation.rawInput ?? "").trim();
			let board = store.findForConversation(conversation);
			const created = board === undefined;
			if (board === undefined) board = store.create(conversation, { title: request.split("\n")[0].slice(0, 80) });
			const panel = refreshPanel(board);
			const roster = board
				.list()
				.map((member) => `- ${member.name} (${member.role}) ${board.stateOf(member)}`)
				.join("\n");
			const lines = [
				created ? `Swarm started: ${board.swarmId}` : `Swarm ${board.swarmId} (${board.title || "untitled"})`,
				roster,
				panel === undefined ? "" : `Panel: ${panel}`,
				`Board: ${BOARD_ROUTE}?id=${board.swarmId}`,
				"",
				'Next: size the work, `swarm{action:"title"}`, then `swarm{action:"add"}` one worker per piece and call `subagent` with the returned spawn arguments.'
			];
			if (created) {
				invocation.agent.followup(
					userMessage(
						[{ type: "text", text: `${COORDINATOR_RULES}\n\n## The request that started this swarm\n${request === "" ? "(no task text; ask the human what the swarm should do)" : request}` }],
						{ kind: "swarm", role: "coordinator-boot" }
					)
				);
			}
			return { kind: "success", text: lines.filter((line) => line !== "").join("\n") };
		}
	});
}
