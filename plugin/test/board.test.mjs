/**
 * Behavioural tests for the dsh `swarm` plugin: pure board/handler logic, no dsh runtime needed.
 *
 *   node --test ~/.dsh/plugins/dsh-swarm/test/
 *
 * Every assertion maps to a rule recovered from Antigravity's native swarm implementation
 * (see swarm-re/ANTIGRAVITY-SWARM-RE.md).
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parseMentions, RESERVED_MEMBER_NAMES } from "../lib/board.js";
import { SwarmStore, postMessageHandler, readBoardHandler, swarmHandler, swarmWaitHandler } from "../lib/handlers.js";

function freshSwarm() {
	const root = mkdtempSync(join(tmpdir(), "dsh-swarm-"));
	const store = new SwarmStore(root);
	const board = store.create("conv-coordinator", { title: "" });
	return { store, board, root };
}

const noSleep = async () => {};

test("swarm dir layout and append-only feed mirror the recovered contract", () => {
	const { board } = freshSwarm();
	const post = postMessageHandler(board, { actor: "coordinator", args: { text: "hello" } });
	assert.equal(post.ok, true);
	assert.equal(post.seq, 1);
	const second = postMessageHandler(board, { actor: "coordinator", args: { text: "again" } });
	assert.equal(second.seq, 2);
	assert.deepEqual(
		board.posts.map((row) => row.seq),
		[1, 2]
	);
	assert.deepEqual(Object.keys(board.posts[0]).sort(), ["agent", "channel", "seq", "text", "time"]);
});

test("add requires a brief and publishes it as `@name brief`", () => {
	const { store, board } = freshSwarm();
	const missing = swarmHandler(store, board, { actor: "coordinator", args: { action: "add", name: "parser" } });
	assert.equal(missing.ok, false);
	assert.match(missing.error, /brief is required/u);

	const added = swarmHandler(store, board, {
		actor: "coordinator",
		args: { action: "add", name: "parser", brief: "You own src/parser.rs." }
	});
	assert.equal(added.ok, true);
	assert.deepEqual(added.added, ["parser"]);
	const brief = board.posts.at(-1);
	assert.equal(brief.agent, "coordinator");
	assert.match(brief.text, /^@parser You own src\/parser\.rs\.$/u);
	assert.match(added.notice, /not available until your next turn/u);
	assert.equal(added.spawn[0].tool, "subagent");
	assert.match(added.spawn[0].arguments.prompt, /You are @parser/u);
});

test("reserved and duplicate member names are rejected", () => {
	const { store, board } = freshSwarm();
	for (const name of RESERVED_MEMBER_NAMES) {
		const result = swarmHandler(store, board, { actor: "coordinator", args: { action: "add", name, brief: "x" } });
		assert.equal(result.ok, false, `${name} must be reserved`);
	}
	assert.equal(swarmHandler(store, board, { actor: "coordinator", args: { action: "add", name: "parser", brief: "b" } }).ok, true);
	const duplicate = swarmHandler(store, board, { actor: "coordinator", args: { action: "add", name: "parser", brief: "b" } });
	assert.equal(duplicate.ok, false);
	assert.match(duplicate.error, /already used in this swarm/u);
});

test("tasks and n fan out into numbered groups", () => {
	const { store, board } = freshSwarm();
	const sharded = swarmHandler(store, board, {
		actor: "coordinator",
		args: { action: "add", name: "shard", brief: "shared rules", tasks: ["a", "b", "c"] }
	});
	assert.deepEqual(sharded.added, ["shard-1", "shard-2", "shard-3"]);
	assert.match(sharded.spawn[1].arguments.prompt, /## Your slice\nb/u);
	const copies = swarmHandler(store, board, {
		actor: "coordinator",
		args: { action: "add", name: "copy", brief: "same", n: 2 }
	});
	assert.deepEqual(copies.added, ["copy-1", "copy-2"]);
	assert.equal(board.member("shard-1").group, "shard");
});

test("mentions follow the documented grammar", () => {
	const parsed = parseMentions("@Parser fix it and @all note @#ui");
	assert.deepEqual([...parsed.names], ["parser"]);
	assert.deepEqual([...parsed.channels], ["ui"]);
	assert.equal(parsed.all, true);
	assert.deepEqual([...parseMentions("mail bob@parser.com").names], []);
	assert.deepEqual([...parseMentions("@parser: ping").names], ["parser"]);
});

test("@#main is refused and channels are validated", () => {
	const { store, board } = freshSwarm();
	const refused = postMessageHandler(board, { actor: "coordinator", args: { text: "@#main everyone read this" } });
	assert.equal(refused.ok, false);
	assert.match(refused.error, /refused/u);
	assert.equal(swarmHandler(store, board, { actor: "coordinator", args: { action: "channel", op: "create", channel: "main" } }).ok, false);
	assert.equal(swarmHandler(store, board, { actor: "coordinator", args: { action: "channel", op: "create", channel: "Bad Name" } }).ok, false);
	assert.equal(swarmHandler(store, board, { actor: "coordinator", args: { action: "channel", op: "create", channel: "parser", topic: "lexer" } }).ok, true);
});

test("archived channels stop accepting posts", () => {
	const { store, board } = freshSwarm();
	swarmHandler(store, board, { actor: "coordinator", args: { action: "channel", op: "create", channel: "parser" } });
	swarmHandler(store, board, { actor: "coordinator", args: { action: "channel", op: "archive", channel: "parser" } });
	const post = postMessageHandler(board, { actor: "coordinator", args: { text: "late", channel: "parser" } });
	assert.equal(post.ok, false);
	assert.match(post.error, /archived/u);
	const listed = swarmHandler(store, board, { actor: "coordinator", args: { action: "channel", op: "list" } });
	assert.equal(listed.channels[0].archived, true);
});

test("read_board honours channel views and reports an empty board", () => {
	const { store, board } = freshSwarm();
	const empty = readBoardHandler(board, { actor: "coordinator", args: { since: 0 } });
	assert.match(empty.text, /nothing has been posted yet/u);
	swarmHandler(store, board, { actor: "coordinator", args: { action: "channel", op: "create", channel: "ui" } });
	postMessageHandler(board, { actor: "coordinator", args: { text: "in main" } });
	postMessageHandler(board, { actor: "coordinator", args: { text: "in ui", channel: "ui" } });
	assert.equal(readBoardHandler(board, { actor: "coordinator", args: { channel: "*" } }).posts.length, 2);
	assert.equal(readBoardHandler(board, { actor: "coordinator", args: { channel: "ui" } }).posts.length, 1);
});

test("kill is permanent and owner-scoped", () => {
	const { store, board } = freshSwarm();
	swarmHandler(store, board, { actor: "coordinator", args: { action: "add", name: "parser", brief: "own it" } });
	swarmHandler(store, board, { actor: "coordinator", args: { action: "add", name: "helper", brief: "help" } });
	const denied = swarmHandler(store, board, { actor: "parser", args: { action: "kill", name: "helper" } });
	assert.equal(denied.ok, false);
	assert.match(denied.error, /ask @coordinator on the board/u);
	assert.equal(swarmHandler(store, board, { actor: "coordinator", args: { action: "kill", name: "helper" } }).ok, true);
	assert.equal(swarmHandler(store, board, { actor: "coordinator", args: { action: "kill", name: "helper" } }).ok, false);
});

test("a worker manages only the helpers it added", () => {
	const { store, board } = freshSwarm();
	swarmHandler(store, board, { actor: "coordinator", args: { action: "add", name: "parser", brief: "own it" } });
	assert.equal(swarmHandler(store, board, { actor: "parser", args: { action: "add", name: "lexer", brief: "lex" } }).ok, true);
	assert.equal(board.member("lexer").added_by, "parser");
	assert.equal(swarmHandler(store, board, { actor: "parser", args: { action: "model", name: "lexer", model: "m-2" } }).ok, true);
	const denied = swarmHandler(store, board, { actor: "lexer", args: { action: "model", name: "parser", model: "m-2" } });
	assert.equal(denied.ok, false);
});

test("status reports one state per member and excludes narrator/monitor from idle", () => {
	const { store, board } = freshSwarm();
	swarmHandler(store, board, { actor: "coordinator", args: { action: "add", name: "parser", brief: "own it" } });
	swarmHandler(store, board, { actor: "coordinator", args: { action: "add", name: "narrator", brief: "narrate" } });
	board.markParked("parser", { since: 1, mentionsOnly: true });
	board.markParked("narrator", { since: 1, mentionsOnly: true });
	const status = swarmHandler(store, board, { actor: "coordinator", args: { action: "status" } });
	const states = Object.fromEntries(status.members.map((member) => [member.name, member.state]));
	assert.equal(states.coordinator, "working");
	assert.equal(states.parser, "waiting");
	assert.deepEqual(status.idle, ["parser"]);
	assert.equal(board.member("narrator").role, "narrator");
});

test("wait wakes only on a mention, then DONE once everyone else is parked", async () => {
	const { store, board } = freshSwarm();
	swarmHandler(store, board, { actor: "coordinator", args: { action: "add", name: "parser", brief: "own it" } });
	swarmHandler(store, board, { actor: "coordinator", args: { action: "add", name: "docs", brief: "docs it" } });
	// 派活时那两条 `@<name> <brief>` 已经上板，先从 head 之后开始等
	const head = board.head;

	const parked = await swarmWaitHandler(board, { actor: "parser", args: { since: head, name: "parser" }, budgetMs: 0, sleep: noSleep });
	assert.notEqual(parked.status, "WOKEN");

	postMessageHandler(board, { actor: "coordinator", args: { text: "@docs write the changelog" } });
	const stillParked = await swarmWaitHandler(board, { actor: "parser", args: { since: head }, budgetMs: 0, sleep: noSleep });
	assert.notEqual(stillParked.status, "WOKEN");

	const woken = await swarmWaitHandler(board, { actor: "docs", args: { since: head }, budgetMs: 20, sleep: noSleep });
	assert.equal(woken.status, "WOKEN");
	assert.equal(woken.seq, head + 1);
});

test("mentions_only:false wakes for any post in the member's own channel", async () => {
	const { store, board } = freshSwarm();
	swarmHandler(store, board, { actor: "coordinator", args: { action: "channel", op: "create", channel: "parser" } });
	swarmHandler(store, board, { actor: "coordinator", args: { action: "add", name: "parser", brief: "own it", channels: ["parser"] } });
	const head = board.head;
	postMessageHandler(board, { actor: "coordinator", args: { text: "status update", channel: "parser" } });
	const woken = await swarmWaitHandler(board, { actor: "parser", args: { since: head, mentions_only: false }, budgetMs: 20, sleep: noSleep });
	assert.equal(woken.status, "WOKEN");
	assert.equal(woken.seq, head + 1);
});

test("wait returns DONE when every other live member is parked", async () => {
	const { store, board } = freshSwarm();
	swarmHandler(store, board, { actor: "coordinator", args: { action: "add", name: "narrator", brief: "narrate" } });
	const head = board.head;
	board.markParked("narrator", { since: head, mentionsOnly: true });
	const done = await swarmWaitHandler(board, { actor: "coordinator", args: { since: head }, budgetMs: 20, sleep: noSleep });
	assert.equal(done.status, "DONE");
	assert.match(done.text, /nobody is coming/u);
});

test("a worker resolves its swarm from the roster and binds its conversation id", () => {
	const { store, board } = freshSwarm();
	swarmHandler(store, board, { actor: "coordinator", args: { action: "add", name: "parser", brief: "own it" } });
	assert.equal(store.findForConversation("conv-worker"), undefined);
	store.bindMember(board.swarmId, "parser", "conv-worker");
	const found = store.findForConversation("conv-worker");
	assert.equal(found.swarmId, board.swarmId);
	assert.equal(store.actorOf(found, "conv-worker"), "parser");
	assert.equal(store.actorOf(board, "conv-coordinator"), "coordinator");
});

test("title is coordinator-only and drives the roster file", () => {
	const { store, board } = freshSwarm();
	assert.equal(swarmHandler(store, board, { actor: "coordinator", args: { action: "title", title: "parser rewrite" } }).ok, true);
	assert.equal(board.title, "parser rewrite");
	assert.equal(swarmHandler(store, board, { actor: "parser", args: { action: "title", title: "mine" } }).ok, false);
});
