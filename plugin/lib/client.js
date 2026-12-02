window.__ModuleLoader__.load({
	id: "dsh-swarm",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		var react = require("react");

		/**
		 * 反重力 swarm_pane 的等价物：composer 上方一枚常驻胶囊，显示蜂群规模与忙碌状态，
		 * 点一下打开完整面板（roster + feed，由 host 半的 /plugin/swarm/board 渲染）。
		 * 数据每 3 秒轮询一次；没有蜂群时整枚胶囊不渲染，不占位。
		 */
		function SwarmDock() {
			var state = react.useState(null);
			var snapshot = state[0];
			var setSnapshot = state[1];
			react.useEffect(function () {
				var alive = true;
				var load = function () {
					fetch("/swarm-board?format=json", { headers: { accept: "application/json" }, credentials: "same-origin" })
						.then(function (response) {
							return response.ok ? response.json() : null;
						})
						.then(function (body) {
							if (alive) setSnapshot(body && body.swarm ? body.swarm : null);
						})
						.catch(function () {
							/* a dropped poll keeps the last reading */
						});
				};
				load();
				var timer = setInterval(load, 3000);
				return function () {
					alive = false;
					clearInterval(timer);
				};
			}, []);
			if (!snapshot) return null;
			var counts = snapshot.counts || {};
			var working = counts.working || 0;
			var waiting = counts.waiting || 0;
			var open = function (event) {
				event.preventDefault();
				window.open("/swarm-board?id=" + encodeURIComponent(snapshot.id), "_blank", "noopener");
			};
			var pill = {
				display: "inline-flex",
				alignItems: "center",
				gap: "6px",
				height: "24px",
				padding: "0 10px",
				borderRadius: "999px",
				border: "1px solid rgba(120,160,255,0.35)",
				background: "rgba(78,161,255,0.12)",
				color: "inherit",
				font: "11px/1 ui-monospace, monospace",
				cursor: "pointer",
				letterSpacing: "0.02em"
			};
			var dot = function (color) {
				return {
					width: "6px",
					height: "6px",
					borderRadius: "50%",
					background: color,
					display: "inline-block"
				};
			};
			return react.createElement(
				"button",
				{
					type: "button",
					onClick: open,
					style: pill,
					title: "打开蜂群面板（" + (snapshot.title || snapshot.id) + "）",
					"data-testid": "swarm-dock"
				},
				react.createElement("span", { style: dot("#4ea1ff") }),
				react.createElement("span", null, "swarm"),
				react.createElement("span", { style: { opacity: 0.75 } }, snapshot.title || snapshot.id),
				react.createElement("span", { style: { opacity: 0.9 } }, "· " + working + " working · " + waiting + " waiting"),
				react.createElement("span", { style: { opacity: 0.6 } }, "#" + snapshot.head)
			);
		}

		const inject = ["slots"];

		/**
		 * 注册到 composer 的 dock 条（`conversation.composer.dock`，list slot，session 作用域）。
		 * 不依赖任何 host RPC：面板数据走同源 HTTP 路由，登录态由浏览器 cookie 承担。
		 */
		function apply(ctx) {
			ctx.slots.inject("conversation.composer.dock", function () {
				return ctx.slots.register(
					{ name: "conversation.composer.dock", id: "swarm", order: 10 },
					SwarmDock
				);
			});
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
