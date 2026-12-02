/**
 * Swarm board store — file layout and rules ported 1:1 from Antigravity's native swarm
 * (`language_server.exe`, `third_party/jetski/cortex/core/native_swarm/board/*`):
 *
 *   <root>/<swarmId>/board.jsonl     one {"seq","agent","text","time","channel"} per line, append-only
 *   <root>/<swarmId>/members.json    {"title","members":{name:{conversation_id,model,role,wake_mode,
 *                                     wait_since,last_read_seq,last_nudged_seq,killed,channels,...}}}
 *   <root>/<swarmId>/meta.json       {"swarm_id","title","coordinator_conv","created_at"}
 *   <root>/index.json                {conversationId: swarmId}  (coordinator + members)
 *
 * Rules kept verbatim from the reverse-engineered contract:
 *  - every member is always in `#main`; `main` is a reserved channel name;
 *  - `@name` / `@all` / `@#channel` at a word start, case-insensitive, not followed by name chars;
 *  - mentions cross channels; `mentions_only:false` only wakes for own channels + main;
 *  - `@#main` is refused (that is `@all`);
 *  - unread = head − last_read_seq;
 *  - `all` and `coordinator` are reserved member names;
 *  - `kill` is permanent; an agent may only kill/retarget the members it added.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";

export const RESERVED_MEMBER_NAMES = Object.freeze(["all", "coordinator", "main"]);
export const RESERVED_CHANNELS = Object.freeze(["main"]);
export const SWARM_ACTIONS = Object.freeze([
	"add",
	"kill",
	"status",
	"models",
	"model",
	"title",
	"channel"
]);
export const CHANNEL_OPS = Object.freeze(["create", "subscribe", "unsubscribe", "list", "archive"]);
export const IDLE_EXCLUDED_ROLES = Object.freeze(["narrator", "monitor"]);
export const MAX_TEXT = 8000;

const MENTION_RE = /(?<![\w@])@(?:(?<hash>#)(?<channel>[\w-]+)|(?<name>[\w*-]+))/gu;

/** Parse `@name` / `@all` / `@#channel` occurrences into the sets they address. */
export function parseMentions(text) {
	const names = new Set();
	const channels = new Set();
	let all = false;
	for (const match of String(text ?? "").matchAll(MENTION_RE)) {
		if (match.groups.hash !== undefined) {
			channels.add(match.groups.channel.toLowerCase());
			continue;
		}
		const name = match.groups.name.toLowerCase();
		if (name === "") continue;
		if (name === "all") all = true;
		else names.add(name);
	}
	return { names, channels, all };
}

function readJson(path, fallback) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return fallback;
	}
}

function writeJsonAtomic(path, value) {
	const tmp = `${path}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
	renameSync(tmp, path);
}

export class BoardError extends Error {
	constructor(code, message) {
		super(message ?? code);
		this.code = code;
	}
}

/** One swarm: roster + feed + channels, persisted as plain files. */
export class Board {
	constructor(root, swarmId) {
		this.root = root;
		this.swarmId = swarmId;
		this.dir = join(root, swarmId);
		mkdirSync(this.dir, { recursive: true });
		this.feedPath = join(this.dir, "board.jsonl");
		this.membersPath = join(this.dir, "members.json");
		this.metaPath = join(this.dir, "meta.json");
		this.channelsPath = join(this.dir, "channels.json");
		const meta = readJson(this.metaPath, {});
		this.meta = {
			swarm_id: swarmId,
			title: typeof meta.title === "string" ? meta.title : "",
			coordinator_conv: typeof meta.coordinator_conv === "string" ? meta.coordinator_conv : "",
			created_at: typeof meta.created_at === "number" ? meta.created_at : Date.now() / 1000
		};
		const roster = readJson(this.membersPath, {});
		this.members = new Map(Object.entries(roster.members ?? {}));
		this.channels = readJson(this.channelsPath, {});
		this.posts = [];
		if (existsSync(this.feedPath)) {
			for (const line of readFileSync(this.feedPath, "utf8").split("\n")) {
				if (line.trim() === "") continue;
				try {
					this.posts.push(JSON.parse(line));
				} catch {
					// a torn trailing line must not lose the rest of the feed
				}
			}
		}
	}

	get title() {
		return this.meta.title;
	}

	set title(value) {
		this.meta.title = String(value ?? "").slice(0, 200);
		this.flushMeta();
	}

	get head() {
		return this.posts.length === 0 ? 0 : this.posts[this.posts.length - 1].seq;
	}

	flushMeta() {
		writeJsonAtomic(this.metaPath, this.meta);
	}

	flushMembers() {
		writeJsonAtomic(this.membersPath, {
			title: this.meta.title,
			members: Object.fromEntries(this.members)
		});
	}

	flushChannels() {
		writeJsonAtomic(this.channelsPath, this.channels);
	}

	member(name) {
		return this.members.get(String(name ?? "").toLowerCase());
	}

	list() {
		return [...this.members.values()];
	}

	addMember(member) {
		const key = member.name.toLowerCase();
		if (this.members.has(key)) throw new BoardError("name_conflict", `name already used in this swarm: ${key}`);
		this.members.set(key, {
			name: key,
			conversation_id: member.conversation_id ?? "",
			model: member.model ?? "",
			role: member.role ?? "worker",
			wake_mode: member.wake_mode ?? "mentions",
			wait_since: member.wait_since ?? 0,
			last_read_seq: member.last_read_seq ?? 0,
			last_nudged_seq: member.last_nudged_seq ?? 0,
			last_park_blocked_seq: 0,
			killed: false,
			workspace: member.workspace ?? "inherit",
			channels: Array.isArray(member.channels) && member.channels.length > 0 ? [...new Set(["main", ...member.channels])] : ["main"],
			added_by: member.added_by ?? "coordinator",
			group: member.group ?? "",
			updated_at: Date.now() / 1000
		});
		this.flushMembers();
		return this.members.get(key);
	}

	kill(name, actor) {
		const target = this.member(name);
		if (target === undefined) throw new BoardError("not_found", `${name} is not a member of this swarm`);
		if (target.added_by !== actor && actor !== "coordinator") {
			throw new BoardError(
				"not_owner",
				`you may kill only the workers you added, not ${target.name}; ask @${target.added_by} on the board`
			);
		}
		if (target.killed) throw new BoardError("already_killed", `${target.name} is already killed`);
		target.killed = true;
		target.updated_at = Date.now() / 1000;
		this.flushMembers();
		return target;
	}

	setModel(name, model) {
		const target = this.member(name);
		if (target === undefined) throw new BoardError("not_found", `${name} is not a member of this swarm`);
		if (String(model ?? "") === "") throw new BoardError("invalid_input", "model is required");
		target.model = String(model);
		target.updated_at = Date.now() / 1000;
		this.flushMembers();
		return target;
	}

	markParked(name, { since, mentionsOnly }) {
		const target = this.member(name);
		if (target === undefined) throw new BoardError("not_found", `${name} is not a member of this swarm`);
		target.wait_since = Math.max(0, Number(since) || 0);
		target.wake_mode = mentionsOnly ? "mentions" : "any";
		target.updated_at = Date.now() / 1000;
		this.flushMembers();
	}

	markWoken(name, seq) {
		const target = this.member(name);
		if (target === undefined) return;
		target.wait_since = 0;
		target.last_nudged_seq = Math.max(target.last_nudged_seq, Number(seq) || 0);
		target.updated_at = Date.now() / 1000;
		this.flushMembers();
	}

	markRead(name, seq) {
		const target = this.member(name);
		if (target === undefined) return;
		target.last_read_seq = Math.max(target.last_read_seq, Number(seq) || 0);
		target.updated_at = Date.now() / 1000;
		this.flushMembers();
	}

	unread(name) {
		const target = this.member(name);
		return target === undefined ? this.head : Math.max(0, this.head - target.last_read_seq);
	}

	ensureChannel(channel, { topic = "", creator = "coordinator" } = {}) {
		const key = String(channel ?? "").trim().toLowerCase();
		if (key === "") throw new BoardError("invalid_input", "channel name is required");
		if (!/^[a-z0-9][a-z0-9_-]{0,31}$/u.test(key)) throw new BoardError("invalid_input", `invalid channel name: ${channel}`);
		if (RESERVED_CHANNELS.includes(key)) throw new BoardError("reserved", `channel name ${JSON.stringify(key)} is reserved`);
		if (this.channels[key] === undefined) {
			this.channels[key] = { topic: String(topic).slice(0, 120), creator, subscribers: [creator], archived: false };
			this.flushChannels();
		}
		return this.channels[key];
	}

	channel(name) {
		return this.channels[String(name ?? "").toLowerCase()];
	}

	subscribe(channel, name) {
		const record = this.ensureChannel(channel);
		if (!record.subscribers.includes(name)) {
			record.subscribers.push(name);
			this.flushChannels();
		}
		const target = this.member(name);
		if (target !== undefined && !target.channels.includes(channel.toLowerCase())) {
			target.channels.push(channel.toLowerCase());
			this.flushMembers();
		}
	}

	unsubscribe(channel, name) {
		const key = String(channel ?? "").toLowerCase();
		const record = this.channels[key];
		if (record !== undefined) {
			record.subscribers = record.subscribers.filter((item) => item !== name);
			this.flushChannels();
		}
		const target = this.member(name);
		if (target !== undefined && key !== "main") {
			target.channels = target.channels.filter((item) => item !== key);
			this.flushMembers();
		}
	}

	archive(channel) {
		const record = this.channel(channel);
		if (record === undefined) throw new BoardError("not_found", `channel not found: ${channel}`);
		record.archived = true;
		this.flushChannels();
	}

	post(agent, text, { channel = "main" } = {}) {
		const body = String(text ?? "").trim();
		if (body === "") throw new BoardError("invalid_input", "text is required");
		if (body.length > MAX_TEXT) throw new BoardError("invalid_input", `text too long (${body.length} > ${MAX_TEXT})`);
		const chan = String(channel ?? "main").trim().toLowerCase();
		if (chan !== "main") {
			const record = this.channel(chan);
			if (record === undefined) throw new BoardError("not_found", `channel not found: ${chan}`);
			if (record.archived === true) throw new BoardError("archived", `channel ${JSON.stringify(chan)} is archived`);
		}
		if (chan === "main" && body.toLowerCase().includes("@#main")) {
			throw new BoardError("invalid_input", "@#main is refused: that is @all");
		}
		const post = { seq: this.head + 1, agent: String(agent), text: body, time: Date.now() / 1000, channel: chan };
		this.posts.push(post);
		appendFileSync(this.feedPath, `${JSON.stringify(post)}\n`, "utf8");
		return post;
	}

	since(seq) {
		return this.posts.filter((post) => post.seq > (Number(seq) || 0));
	}

	visibleTo(member, channel) {
		if (channel === "*") return [...this.posts];
		if (channel !== undefined && channel !== null && channel !== "") {
			const key = String(channel).toLowerCase();
			if (key === "main") return this.posts.filter((post) => post.channel === "main");
			const privileged = ["coordinator", "narrator", "monitor"].includes(member.role);
			if (!privileged && !member.channels.includes(key)) {
				throw new BoardError("forbidden", `not subscribed to #${key}`);
			}
			return this.posts.filter((post) => post.channel === key);
		}
		const allowed = new Set(["main", ...member.channels]);
		if (["coordinator", "narrator", "monitor"].includes(member.role)) {
			for (const key of Object.keys(this.channels)) allowed.add(key);
		}
		return this.posts.filter((post) => allowed.has(post.channel));
	}

	/** The doorbell: who should wake for a freshly posted message. */
	wakeTargets(post) {
		const { names, channels, all } = parseMentions(post.text);
		const targets = new Set();
		for (const member of this.members.values()) {
			if (member.killed) continue;
			if (member.name === post.agent) continue;
			const own = new Set(["main", ...member.channels]);
			const privileged = ["coordinator", "narrator", "monitor"].includes(member.role);
			if (all) targets.add(member.name);
			else if (names.has(member.name)) targets.add(member.name);
			else if (member.group !== "" && names.has(member.group)) targets.add(member.name);
			else if ([...channels].some((name) => own.has(name) || privileged)) targets.add(member.name);
			else if (member.wake_mode === "any" && own.has(post.channel)) targets.add(member.name);
		}
		return [...targets];
	}

	allParked(exclude) {
		for (const member of this.members.values()) {
			if (member.killed || member.name === exclude) continue;
			if (IDLE_EXCLUDED_ROLES.includes(member.role)) continue;
			if (member.wait_since <= 0) return false;
		}
		return true;
	}

	stateOf(member) {
		if (member.killed) return "killed";
		return member.wait_since > 0 ? "waiting" : "working";
	}
}

/** Conversation → swarm mapping (a member resolves its swarm from the roster, as upstream does). */
export class SwarmIndex {
	constructor(root) {
		this.path = join(root, "index.json");
		mkdirSync(root, { recursive: true });
		this.map = readJson(this.path, {});
	}

	get(conversationId) {
		return this.map[conversationId];
	}

	set(conversationId, swarmId) {
		this.map[conversationId] = swarmId;
		writeJsonAtomic(this.path, this.map);
	}

	remove(swarmId) {
		for (const [conversationId, value] of Object.entries(this.map)) {
			if (value === swarmId) delete this.map[conversationId];
		}
		writeJsonAtomic(this.path, this.map);
	}
}
