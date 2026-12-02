/**
 * Tool handlers for the dsh `swarm` plugin — the same four hands Antigravity's coordinator has:
 * `swarm`, `post_message`, `read_board`, `swarm_wait`.
 *
 * Handlers are pure over a {@link SwarmStore}: no cordis, no dsh services. That keeps them
 * testable with plain `node --test` and lets `lib/index.js` stay a thin wire-up.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Board, BoardError, CHANNEL_OPS, IDLE_EXCLUDED_ROLES, RESERVED_MEMBER_NAMES, SWARM_ACTIONS, SwarmIndex, parseMentions } from "./board.js";

export const ERROR_CODES = Object.freeze({
	unknownAction: "unknown_action",
	reserved: "reserved",
	notOwner: "not_owner"
});

function newSwarmId() {
	return `sw-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Root store: one directory per swarm plus a conversation→swarm index. */
export class SwarmStore {
	constructor(root) {
		this.root = root;
		mkdirSync(root, { recursive: true });
		this.index = new SwarmIndex(root);
	}

	create(coordinatorConv, { title = "" } = {}) {
		const swarmId = newSwarmId();
		const board = new Board(this.root, swarmId);
		board.meta.coordinator_conv = coordinatorConv;
		board.title = title;
		board.flushMeta();
		board.addMember({ name: "coordinator", conversation_id: coordinatorConv, role: "coordinator" });
		this.index.set(coordinatorConv, swarmId);
		return board;
	}

	open(swarmId) {
		const dir = join(this.root, swarmId);
		if (!existsSync(dir)) throw new BoardError("not_found", `swarm not found: ${swarmId}`);
		return new Board(this.root, swarmId);
	}

	/** The swarm this conversation belongs to: it owns one, or its roster lists it. */
	findForConversation(conversationId) {
		const owned = this.index.get(conversationId);
		if (owned !== undefined) return this.open(owned);
		for (const entry of readdirSync(this.root, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const membersPath = join(this.root, entry.name, "members.json");
			if (!existsSync(membersPath)) continue;
			let roster;
			try {
				roster = JSON.parse(readFileSync(membersPath, "utf8"));
			} catch {
				continue;
			}
			for (const member of Object.values(roster.members ?? {})) {
				if (member.conversation_id === conversationId) return this.open(entry.name);
			}
		}
		return undefined;
	}

	/** Resolve the acting member name from a conversation id. */
	actorOf(board, conversationId) {
		if (board.meta.coordinator_conv === conversationId) return "coordinator";
		for (const member of board.list()) {
			if (member.conversation_id === conversationId) return member.name;
		}
		return undefined;
	}

	bindMember(swarmId, name, conversationId) {
		const board = this.open(swarmId);
		const member = board.member(name);
		if (member === undefined) throw new BoardError("not_found", `${name} is not a member of this swarm`);
		member.conversation_id = conversationId;
		board.flushMembers();
		this.index.set(conversationId, swarmId);
		return member;
	}
}

function fail(error) {
	if (error instanceof BoardError) return { ok: false, error: error.message, code: error.code };
	throw error;
}

function ok(data) {
	return { ok: true, ...data };
}

/** `swarm{action:"add"|"kill"|"status"|"models"|"model"|"title"|"channel"}`. */
export function swarmHandler(store, board, { actor, args = {} }) {
	const action = String(args.action ?? "").toLowerCase();
	if (!SWARM_ACTIONS.includes(action)) {
		return {
			ok: false,
			code: ERROR_CODES.unknownAction,
			error: `unknown action ${JSON.stringify(action)}: want one of ${SWARM_ACTIONS.join(", ")}`
		};
	}
	try {
		switch (action) {
			case "title": {
				if (actor !== "coordinator") return { ok: false, error: `${JSON.stringify(actor)} is not the coordinator` };
				const title = String(args.title ?? "").trim();
				if (title === "") return { ok: false, error: "title is required" };
				board.title = title;
				return ok({ title, open_board: openBoard(board) });
			}
			case "status": {
				const members = board.list().map((member) => ({
					name: member.name,
					role: member.role,
					state: board.stateOf(member),
					model: member.model,
					channels: member.channels,
					workspace: member.workspace,
					unread: board.unread(member.name),
					added_by: member.added_by
				}));
				return ok({
					title: board.title,
					head: board.head,
					members,
					idle: members.filter((m) => m.state === "waiting" && !IDLE_EXCLUDED_ROLES.includes(m.role)).map((m) => m.name),
					open_board: openBoard(board)
				});
			}
			case "models": {
				return ok({ models: Array.isArray(args.models) ? args.models : [] });
			}
			case "model": {
				const name = String(args.name ?? "").toLowerCase();
				const target = board.member(name);
				if (target === undefined) return { ok: false, error: `${name} is not a member of this swarm` };
				if (actor !== "coordinator" && target.added_by !== actor) {
					return { ok: false, error: `you may switch only the workers you added, not ${name}; ask @${target.added_by} on the board` };
				}
				board.setModel(name, args.model);
				return ok({
					name,
					model: String(args.model),
					notice: `${name} switched to the model ${args.model}. If your assignment is unfinished, carry on with it where you left off; otherwise call swarm_wait.`
				});
			}
			case "kill": {
				const name = String(args.name ?? "").toLowerCase();
				const target = board.member(name);
				if (target !== undefined && IDLE_EXCLUDED_ROLES.includes(target.role) && actor !== "coordinator") {
					return { ok: false, error: `you may not kill the swarm's ${target.role}` };
				}
				const member = board.kill(name, actor);
				return ok({
					killed: member.name,
					note: "kill is permanent; replacing it is a fresh add with a new brief",
					open_board: openBoard(board)
				});
			}
			case "add":
				return addHandler(store, board, { actor, args });
			default:
				return channelHandler(board, { actor, args });
		}
	} catch (error) {
		return fail(error);
	}
}

function openBoard(board) {
	return `swarm://${board.swarmId}`;
}

function addHandler(store, board, { actor, args }) {
	const name = String(args.name ?? "").trim().toLowerCase();
	const brief = String(args.brief ?? "").trim();
	if (name === "") return { ok: false, error: "name is required" };
	if (RESERVED_MEMBER_NAMES.includes(name)) return { ok: false, error: `name ${JSON.stringify(name)} is reserved` };
	if (brief === "") return { ok: false, error: "brief is required: a worker starts fresh and does nothing without one" };
	const workspace = String(args.workspace ?? "inherit");
	if (!["inherit", "share", "branch"].includes(workspace)) {
		return { ok: false, error: `workspace must be inherit, share or branch, got ${JSON.stringify(workspace)}` };
	}
	const channels = Array.isArray(args.channels) ? args.channels.map((item) => String(item).toLowerCase()).filter((item) => item !== "") : [];
	const firstChannel = channels.length > 0 ? channels[channels.length - 1] : "main";
	if (firstChannel !== "main") board.ensureChannel(firstChannel);

	/** @type {{name:string, brief:string}[]} */
	const planned = [];
	if (Array.isArray(args.tasks) && args.tasks.length > 0) {
		args.tasks.forEach((task, index) => planned.push({ name: `${name}-${index + 1}`, brief: `${brief}\n\n## Your slice\n${task}` }));
	} else if (Number(args.n) > 1) {
		for (let index = 1; index <= Number(args.n); index += 1) planned.push({ name: `${name}-${index}`, brief });
	} else {
		planned.push({ name, brief });
	}

	const added = [];
	const spawn = [];
	try {
		for (const item of planned) {
			board.addMember({
				name: item.name,
				role: membershipRole(item.name),
				model: String(args.model ?? ""),
				workspace,
				channels: firstChannel === "main" ? [] : [firstChannel],
				added_by: actor,
				group: planned.length > 1 ? name : ""
			});
			added.push(item.name);
			spawn.push({
				name: item.name,
				tool: "subagent",
				arguments: {
					description: `swarm worker ${item.name}`,
					prompt: workerPrompt(item.name, board.swarmId, item.brief, firstChannel)
				}
			});
		}
	} catch (error) {
		return fail(error);
	}
	// The brief is public: `add` posts it as `@<name> <brief>` in the worker's home channel.
	const post = board.post(actor, `@${added[0]} ${brief}`, { channel: firstChannel });
	return ok({
		added,
		channel: firstChannel,
		brief_post: `**#${post.seq} @${post.agent}**: ${post.text}`,
		spawn,
		open_board: openBoard(board),
		notice: "post_message, read_board and swarm_wait are not available until your next turn"
	});
}

function membershipRole(name) {
	if (/^narrator(-\d+)?$/u.test(name)) return "narrator";
	if (/^monitor(-\d+)?$/u.test(name)) return "monitor";
	return "worker";
}

function workerPrompt(memberName, swarmId, brief, channel) {
	return [
		`You are @${memberName}, a worker in swarm ${swarmId}. You start fresh: the brief below is everything you get.`,
		"",
		"## Your brief",
		brief,
		"",
		"## How you talk to the swarm",
		`- Every board tool takes \`name: "${memberName}"\` so the board knows who is speaking:`,
		`  \`post_message{name:"${memberName}", text:"@coordinator [done] <summary>"}\``,
		`- Your home channel is #${channel}; posts default to it. \`read_board{name:"${memberName}", since:<last seq>}\` reads it.`,
		`- When your deliverable is ready (or you are blocked), post one line starting with \`@coordinator [done]\` or \`@coordinator [blocked]\`, then end your turn.`,
		"- Do not mention peers you do not need: every @mention costs them a turn."
	].join("\n");
}

function channelHandler(board, { actor, args }) {
	const op = String(args.op ?? "").toLowerCase();
	if (!CHANNEL_OPS.includes(op)) {
		return { ok: false, error: `unknown channel op ${JSON.stringify(op)}: want one of ${CHANNEL_OPS.join(", ")}` };
	}
	const channel = String(args.channel ?? "").toLowerCase();
	try {
		if (op === "list") {
			return ok({
				channels: Object.entries(board.channels).map(([name, value]) => ({
					name,
					topic: value.topic ?? "",
					creator: value.creator ?? "",
					subscribers: (value.subscribers ?? []).length,
					archived: value.archived === true
				}))
			});
		}
		if (op === "create") {
			if (actor !== "coordinator") return { ok: false, error: `${JSON.stringify(actor)} is not the coordinator` };
			board.ensureChannel(channel, { topic: String(args.topic ?? ""), creator: actor });
			return ok({ created: channel });
		}
		const name = String(args.name ?? actor).toLowerCase();
		if (actor !== "coordinator" && name !== actor) {
			const target = board.member(name);
			if (target === undefined || target.added_by !== actor) {
				return { ok: false, error: `you may move only the workers you added, not ${name}; ask @coordinator on the board` };
			}
		}
		if (op === "subscribe") {
			board.subscribe(channel, name);
			return ok({
				subscribed: { channel, name },
				note: `it sees #${channel} from now on, not earlier posts; tell it to read_board{channel:${JSON.stringify(channel)}} if it needs the history`
			});
		}
		if (op === "unsubscribe") {
			board.unsubscribe(channel, name);
			return ok({ unsubscribed: { channel, name } });
		}
		board.archive(channel);
		return ok({ archived: channel });
	} catch (error) {
		return fail(error);
	}
}

/** `post_message{text, channel?, name?}` — appends to the feed and returns who should wake. */
export function postMessageHandler(board, { actor, args = {} }) {
	try {
		const post = board.post(actor, args.text, { channel: args.channel ?? "main" });
		const { names, channels, all } = parseMentions(post.text);
		return ok({
			seq: post.seq,
			posted: `**#${post.seq} @${post.agent}**: ${post.text}`,
			mentions: [...names],
			channels: [...channels],
			all,
			wake: board.wakeTargets(post)
		});
	} catch (error) {
		return fail(error);
	}
}

/** `read_board{since?, channel?}` — `channel:"*"` reads everything. */
export function readBoardHandler(board, { actor, args = {} }) {
	const member = board.member(actor);
	if (member === undefined) return { ok: false, error: `${actor} is not a member of this swarm` };
	try {
		const visible = board.visibleTo(member, args.channel);
		const since = Number(args.since) || 0;
		const fresh = visible.filter((post) => post.seq > since);
		board.markRead(actor, board.head);
		return ok({
			head: board.head,
			posts: fresh,
			text:
				fresh.length === 0
					? "[board] nothing has been posted yet. Wait for messages rather than looping."
					: fresh.map((post) => `**#${post.seq} @${post.agent}**: ${post.text}`).join("\n")
		});
	} catch (error) {
		return fail(error);
	}
}

/**
 * `swarm_wait{since, mentions_only?}`.
 *
 * dsh has no out-of-turn scheduler, so the wait is bounded to one tool call: it parks the member,
 * polls the feed for `budgetMs`, and returns `WOKEN` / `DONE` / `PARKED`. `PARKED` means "end your
 * turn"; the plugin re-wakes this agent with a followup when a later post names it.
 */
export async function swarmWaitHandler(board, { actor, args = {}, budgetMs = 3000, sleep }) {
	const member = board.member(actor);
	if (member === undefined) return { ok: false, error: `${actor} is not a member of this swarm` };
	const since = Number(args.since) || 0;
	const mentionsOnly = args.mentions_only !== false;
	board.markParked(actor, { since, mentionsOnly });
	const wait = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
	const deadline = Date.now() + Math.max(0, budgetMs);
	for (;;) {
		const fresh = board.since(since);
		const woken = fresh.find((post) => board.wakeTargets(post).includes(actor));
		if (woken !== undefined) {
			board.markWoken(actor, woken.seq);
			return ok({
				status: "WOKEN",
				seq: woken.seq,
				text: `1 message from ${woken.agent} (#${woken.seq})\n**#${woken.seq} @${woken.agent}**: ${woken.text}`
			});
		}
		if (board.allParked(actor)) {
			board.markWoken(actor, board.head);
			return ok({ status: "DONE", seq: board.head, text: "DONE: every other live member is parked; nobody is coming." });
		}
		if (Date.now() >= deadline) {
			return ok({
				status: "PARKED",
				seq: since,
				text: `PARKED at #${since}: nothing addressed you yet. End your turn; a post that names @${actor} wakes you.`
			});
		}
		await wait(25);
	}
}
