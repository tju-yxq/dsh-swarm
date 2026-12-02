/**
 * Board panel: the Antigravity `swarm_pane` equivalent for a plain browser.
 *
 * Antigravity renders its pane inside Electron from `board.jsonl` + `members.json` (+ the
 * narrator's `view.json`/`view.html`). dsh's own UI needs a compiled client plugin; this module
 * ships the same information as one self-contained, auto-refreshing HTML file next to the board,
 * so a human can watch the swarm today with no build step.
 *
 * Layout mirrors the recovered pane: header (title, head, state counts), roster (name / role /
 * state / model / channels / unread), then the feed with `#seq @author` badges, channel chips and
 * `[done]` markers. The snapshot is embedded because `file://` pages cannot fetch siblings.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";

function escapeHtml(value) {
	return String(value ?? "").replace(/[&<>"']/gu, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
}

/** Highlight @mentions, `[done]` and `#seq` references the way the pane does. */
function renderText(text) {
	const escaped = escapeHtml(text);
	return escaped
		.replace(/@(?:#)?[\w*-]+/gu, (match) => `<span class="mention">${match}</span>`)
		.replace(/\[(done|blocked|stall)\]/giu, (_match, tag) => `<span class="tag tag-${tag.toLowerCase()}">[${tag.toLowerCase()}]</span>`)
		.replace(/(^|\s)#(\d+)\b/gu, '$1<span class="seqref">#$2</span>');
}

function statePill(state) {
	return `<span class="pill pill-${escapeHtml(state)}">${escapeHtml(state)}</span>`;
}

/**
 * Render one swarm as a standalone HTML document.
 * @param {import("./board.js").Board} board
 * @param {{refreshSeconds?: number, now?: Date}} [options]
 * @returns {string}
 */
export function renderPanel(board, options = {}) {
	const refresh = Math.max(1, Number(options.refreshSeconds ?? 2));
	const now = options.now ?? new Date();
	const members = board.list();
	const counts = members.reduce((acc, member) => {
		const state = board.stateOf(member);
		acc[state] = (acc[state] ?? 0) + 1;
		return acc;
	}, {});
	const posts = [...board.posts].reverse();
	const doneCount = board.posts.filter((post) => post.text.toLowerCase().includes("[done]")).length;

	const roster = members
		.map((member) => {
			const state = board.stateOf(member);
			const unread = board.unread(member.name);
			return `<tr class="row-${state}">
      <td class="name">@${escapeHtml(member.name)}</td>
      <td>${escapeHtml(member.role)}</td>
      <td>${statePill(state)}</td>
      <td class="mono">${escapeHtml(member.model || "—")}</td>
      <td class="channels">${member.channels.map((ch) => `<span class="chip">#${escapeHtml(ch)}</span>`).join(" ")}</td>
      <td class="num">${unread > 0 ? `<span class="unread">${unread}</span>` : "0"}</td>
    </tr>`;
		})
		.join("\n");

	const feed = posts
		.map((post) => {
			const isDone = post.text.toLowerCase().includes("[done]");
			return `<article class="post${isDone ? " post-done" : ""}">
      <div class="post-head">
        <span class="badge">#${post.seq}</span>
        <span class="author">@${escapeHtml(post.agent)}</span>
        <span class="chip">#${escapeHtml(post.channel)}</span>
        <time>${new Date(post.time * 1000).toLocaleTimeString()}</time>
      </div>
      <div class="post-body">${renderText(post.text)}</div>
    </article>`;
		})
		.join("\n");

	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>swarm · ${escapeHtml(board.title || board.swarmId)}</title>
<style>
  :root { color-scheme: dark; --bg:#0f1216; --panel:#161b22; --line:#232a34; --fg:#e6edf3; --muted:#8b949e;
          --accent:#4ea1ff; --ok:#3fb950; --warn:#d29922; --bad:#f85149; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:14px/1.55 ui-sans-serif,system-ui,"Segoe UI",sans-serif; }
  header { position:sticky; top:0; z-index:2; background:linear-gradient(180deg,#161b22f2,#161b22d0); backdrop-filter:blur(6px);
           border-bottom:1px solid var(--line); padding:14px 20px 12px; }
  h1 { margin:0 0 6px; font-size:16px; font-weight:600; letter-spacing:.2px; }
  .meta { display:flex; gap:14px; flex-wrap:wrap; color:var(--muted); font-size:12px; align-items:center; }
  .meta b { color:var(--fg); font-weight:600; }
  kbd { font:12px ui-monospace,monospace; background:#21262d; border:1px solid var(--line); border-radius:5px; padding:1px 5px; }
  main { display:grid; grid-template-columns:minmax(460px,46%) 1fr; gap:16px; padding:16px 20px 40px; align-items:start; }
  @media (max-width: 900px) { main { grid-template-columns:1fr; } }
  section { background:var(--panel); border:1px solid var(--line); border-radius:10px; overflow:hidden; min-width:0; }
  section.over { overflow-x:auto; }
  section > h2 { margin:0; padding:10px 14px; font-size:12px; text-transform:uppercase; letter-spacing:.08em;
                 color:var(--muted); border-bottom:1px solid var(--line); display:flex; justify-content:space-between; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th,td { text-align:left; padding:7px 8px; border-bottom:1px solid #1d232b; vertical-align:top; white-space:nowrap; }
  th { color:var(--muted); font-weight:500; font-size:11px; text-transform:uppercase; letter-spacing:.06em; }
  tr:last-child td { border-bottom:0; }
  td.name { font-weight:600; }
  .post-body { min-width:0; }
  .mono { font-family:ui-monospace,monospace; font-size:12px; color:var(--muted); }
  .num { text-align:right; font-family:ui-monospace,monospace; }
  .unread { color:#0f1216; background:var(--accent); border-radius:10px; padding:0 7px; font-size:11px; font-weight:700; }
  .pill { display:inline-block; padding:1px 8px; border-radius:999px; font-size:11px; font-weight:600; }
  .pill-working { background:#1f6feb22; color:#79c0ff; border:1px solid #1f6feb55; }
  .pill-waiting { background:#d2992222; color:#e3b341; border:1px solid #d2992255; }
  .pill-killed  { background:#f8514922; color:#ff7b72; border:1px solid #f8514955; }
  .chip { display:inline-block; padding:0 6px; border-radius:5px; background:#21262d; border:1px solid var(--line);
          color:var(--muted); font:11px ui-monospace,monospace; }
  .feed { max-height:calc(100vh - 190px); overflow:auto; padding:6px 0; }
  .post { padding:10px 14px; border-bottom:1px solid #1d232b; }
  .post:last-child { border-bottom:0; }
  .post-done { background:linear-gradient(90deg,#3fb95012,transparent 60%); }
  .post-head { display:flex; gap:8px; align-items:center; color:var(--muted); font-size:11px; margin-bottom:4px; }
  .post-head time { margin-left:auto; }
  .badge { font:600 11px ui-monospace,monospace; color:#79c0ff; }
  .author { color:var(--fg); font-weight:600; }
  .post-body { white-space:pre-wrap; word-break:break-word; }
  .mention { color:#79c0ff; background:#1f6feb1f; border-radius:4px; padding:0 2px; }
  .seqref { color:#d2a8ff; }
  .tag { font-weight:700; font-size:11px; padding:0 4px; border-radius:4px; }
  .tag-done { color:#3fb950; background:#3fb9501f; }
  .tag-blocked { color:#f85149; background:#f851491f; }
  .tag-stall { color:#d29922; background:#d299221f; }
  .empty { padding:22px 14px; color:var(--muted); font-size:13px; }
  footer { padding:10px 20px 26px; color:var(--muted); font-size:11px; display:flex; gap:12px; flex-wrap:wrap; }
  footer .path { font-family:ui-monospace,monospace; }
</style>
</head>
<body>
<header>
  <h1>${escapeHtml(board.title || "untitled swarm")} <span class="chip">${escapeHtml(board.swarmId)}</span></h1>
  <div class="meta">
    <span>head <b>#${board.head}</b></span>
    <span>members <b>${members.length}</b></span>
    <span>working <b>${counts.working ?? 0}</b></span>
    <span>waiting <b>${counts.waiting ?? 0}</b></span>
    <span>killed <b>${counts.killed ?? 0}</b></span>
    <span>done posts <b>${doneCount}</b></span>
    <span>每 ${refresh}s 自动刷新 · <kbd>Ctrl</kbd>+<kbd>R</kbd> 手动</span>
  </div>
</header>
<main>
  <section>
    <h2><span>Roster</span><span>${members.length}</span></h2>
    <table>
      <thead><tr><th>member</th><th>role</th><th>state</th><th>model</th><th>channels</th><th>unread</th></tr></thead>
      <tbody>${roster || '<tr><td colspan="6" class="empty">还没有成员</td></tr>'}</tbody>
    </table>
  </section>
  <section>
    <h2><span>Board</span><span>#${board.head}</span></h2>
    <div class="feed">${feed || '<div class="empty">[board] nothing has been posted yet. Wait for messages rather than looping.</div>'}</div>
  </section>
</main>
<footer>
  <span class="path">${escapeHtml(join(board.dir, "board.jsonl"))}</span>
  <span>生成于 ${escapeHtml(now.toLocaleString())}</span>
</footer>
<script>
  // file:// 页面不能 fetch 同级文件，所以整页重载 + 保留滚动位置。
  const key = "swarm-scroll-" + ${JSON.stringify(board.swarmId)};
  const feed = document.querySelector(".feed");
  const saved = sessionStorage.getItem(key);
  if (saved !== null && feed) feed.scrollTop = Number(saved);
  if (feed) feed.addEventListener("scroll", () => sessionStorage.setItem(key, String(feed.scrollTop)));
  setTimeout(() => location.reload(), ${refresh * 1000});
</script>
</body>
</html>
`;
}

/** Write `view.html` next to the board; returns its absolute path. */
export function writePanel(board, options = {}) {
	const path = join(board.dir, "view.html");
	writeFileSync(path, renderPanel(board, options), "utf8");
	return path;
}
