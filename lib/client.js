/**
 * dsh-milestone — client half.
 *
 * - right-click a chat block: mark it as a milestone (auto one-or-two-word name, editable)
 * - coloured OneNote-style section tabs in the View tab row at the very top of the
 *   conversation box (next to Dialog / Traces / Context / Memory system); click a
 *   tab to jump to the block
 * - `@` in the composer lists the milestones visible to the current session
 * - right-click a chip: rename, visibility (project / workplace / global), hide, delete
 *
 * Bookmarks live on the host (storage domain `dsh_milestone`); this half only
 * reads and writes them through `/dsh-milestone/api`.
 */

window.__ModuleLoader__.load({
	id: "dsh-milestone",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const React = require("react");
		const { useEffect, useRef, useState, useSyncExternalStore } = React;

		const API_PREFIX = "/dsh-milestone/api";
		const SCHEME = "dsh-milestone:";
		const SCOPES = [
			{ value: "project", label: "project" },
			{ value: "workplace", label: "workplace" },
			{ value: "global", label: "global" }
		];
		const REFRESH_MS = 20000;
		const DETECT_MS = 700;
		const PAGE_TRIES = 25;

		//#region shared state

		/** Everything the overlay renders from; `version` drives re-renders. */
		const state = {
			version: 0,
			ctx: null,
			marks: [],
			profile: "unknown",
			sessionId: null,
			cwd: null,
			showHidden: false,
			menu: null,
			error: null
		};
		const listeners = new Set();
		const bump = () => {
			state.version += 1;
			for (const listener of listeners) listener();
		};
		const subscribe = (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		};
		const useVersion = () => useSyncExternalStore(subscribe, () => state.version, () => state.version);

		let mounts = 0;
		let globalsInstalled = false;
		let detectTimer = null;
		let refreshTimer = null;
		let sourceHolders = 0;
		let sourceDisposer = null;

		//#endregion
		//#region host API

		/** One JSON POST to the host route; the `value` of the envelope comes back. */
		async function api(method, params) {
			const response = await fetch(`${API_PREFIX}/${method}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(params ?? {})
			});
			const body = await response.json().catch(() => null);
			if (!response.ok || body === null || body.ok !== true) {
				throw new Error(body?.error?.message ?? `milestone API ${method} failed (${response.status})`);
			}
			return body.value;
		}

		async function refresh() {
			try {
				const value = await api("list");
				state.marks = (Array.isArray(value?.marks) ? value.marks : []).sort(chatOrder);
				state.profile = typeof value?.profile === "string" ? value.profile : "unknown";
				state.error = null;
			} catch (error) {
				state.error = `milestone list failed: ${error?.message ?? error}`;
			}
			bump();
		}

		async function putMark(mark) {
			await api("put", { mark });
			await refresh();
		}

		async function deleteMark(id) {
			await api("delete", { id });
			await refresh();
		}

		async function patchMark(mark, patch) {
			await putMark({ ...mark, ...patch });
		}

		//#endregion
		//#region DOM and session helpers

		function sessionsOf() {
			try {
				return state.ctx?.get?.("sessions") ?? null;
			} catch (error) {
				return null;
			}
		}

		function cwdOf(sessionId) {
			if (typeof sessionId !== "string" || sessionId === "") return null;
			const summary = sessionsOf()?.list?.getSnapshot?.()?.byId?.[sessionId];
			return typeof summary?.cwd === "string" ? summary.cwd : null;
		}

		function chatRegion() {
			return document.querySelector('[data-conversation-region="chat"][data-conversation-session]');
		}

		function cssEscape(value) {
			const text = String(value ?? "");
			return typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(text) : text.replace(/["\\]/gu, "\\$&");
		}

		function regionFor(sessionId) {
			return document.querySelector(`[data-conversation-region="chat"][data-conversation-session="${cssEscape(sessionId)}"]`);
		}

		function rowOnce(mark) {
			const region = regionFor(mark.sessionId);
			if (region === null) return null;
			return region.querySelector(`[data-chat-node-key="${cssEscape(mark.nodeKey)}"]`);
		}

		function detectSession() {
			const element = chatRegion();
			const sessionId = element?.getAttribute("data-conversation-session") ?? null;
			const cwd = sessionId === null ? null : cwdOf(sessionId);
			if (sessionId !== state.sessionId || cwd !== state.cwd) {
				state.sessionId = sessionId;
				state.cwd = cwd;
				bump();
			}
		}

		function blockText(row) {
			const raw = row.innerText ?? row.textContent ?? "";
			return String(raw).replace(/\s+/gu, " ").trim();
		}

		/** The event sequence of a chat node, when the conversation store exposes it. */
		function anchorSeqOf(nodeKey) {
			try {
				const conversation = state.ctx?.get?.("conversation");
				const nodes = conversation?.snapshot?.getSnapshot?.()?.views?.get?.("chat")?.nodes;
				if (nodes === undefined || nodes === null) return null;
				let node = typeof nodes.get === "function" ? nodes.get(nodeKey) : undefined;
				if (node === undefined && typeof nodes.values === "function") {
					for (const candidate of nodes.values()) {
						if (candidate?.key === nodeKey) {
							node = candidate;
							break;
						}
					}
				}
				return typeof node?.anchorSeq === "number" ? node.anchorSeq : null;
			} catch (error) {
				return null;
			}
		}

		function numberAttr(row, name) {
			const raw = row.getAttribute(name);
			if (raw === null || raw === "") return null;
			const parsed = Number(raw);
			return Number.isFinite(parsed) ? parsed : null;
		}

		function newId() {
			if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
			return `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
		}

		function autoName(text) {
			const line = String(text ?? "")
				.replace(/```[\s\S]*?```/gu, " ")
				.split(/\r?\n/u)
				.map((part) => part.trim())
				.find((part) => part !== "") ?? "";
			const words = line
				.replace(/[#>*_`~[\]()]/gu, " ")
				.split(/\s+/u)
				.filter((word) => word !== "")
				.slice(0, 2);
			let name = words.join(" ").trim();
			if (name.length > 24) name = name.slice(0, 24).trim();
			if (name === "") name = "Milestone";
			return name.charAt(0).toUpperCase() + name.slice(1);
		}

		function samePath(a, b) {
			const norm = (value) => String(value ?? "").replace(/[\\/]+$/u, "").replace(/\\/gu, "/").toLowerCase();
			return norm(a) !== "" && norm(a) === norm(b);
		}

		/** Visibility rule: project (same cwd), workplace (same profile), global. */
		function visibleTo(mark, cwd, profile) {
			if (mark.scope === "global") return true;
			if (mark.scope === "workplace") return mark.profile === profile || mark.profile === "unknown" || profile === "unknown";
			return cwd !== null && typeof mark.projectPath === "string" && samePath(mark.projectPath, cwd);
		}

		function marksFor(cwd, profile, includeHidden) {
			return state.marks.filter((mark) => (includeHidden || mark.hidden !== true) && visibleTo(mark, cwd, profile));
		}

		/**
		 * Chat-time order: sessions by their earliest event, blocks inside a
		 * session by event sequence, then by turn. Bookmarks whose session time
		 * is unknown sort last, by creation time.
		 */
		function chatOrder(a, b) {
			const ta = typeof a.sessionTime === "number" ? a.sessionTime : null;
			const tb = typeof b.sessionTime === "number" ? b.sessionTime : null;
			if (ta !== null && tb !== null && ta !== tb) return ta - tb;
			if (ta !== null && tb === null) return -1;
			if (ta === null && tb !== null) return 1;
			if (a.sessionId !== b.sessionId) return a.sessionId < b.sessionId ? -1 : 1;
			const sa = typeof a.anchorSeq === "number" ? a.anchorSeq : Number.POSITIVE_INFINITY;
			const sb = typeof b.anchorSeq === "number" ? b.anchorSeq : Number.POSITIVE_INFINITY;
			if (sa !== sb) return sa - sb;
			const ua = typeof a.turn === "number" ? a.turn : Number.POSITIVE_INFINITY;
			const ub = typeof b.turn === "number" ? b.turn : Number.POSITIVE_INFINITY;
			if (ua !== ub) return ua - ub;
			return (a.createdAt ?? 0) - (b.createdAt ?? 0);
		}

		function ageOf(mark) {
			const created = typeof mark.createdAt === "number" ? mark.createdAt : Date.now();
			const minutes = Math.max(0, Math.round((Date.now() - created) / 60000));
			if (minutes < 1) return "just now";
			if (minutes < 60) return `${minutes} min ago`;
			const hours = Math.round(minutes / 60);
			if (hours < 48) return `${hours} h ago`;
			return `${Math.round(hours / 24)} d ago`;
		}

		//#endregion
		//#region jumping

		const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

		async function waitFor(predicate, timeoutMs) {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (predicate()) return true;
				await sleep(120);
			}
			return predicate();
		}

		async function openSession(sessionId) {
			const ctx = state.ctx;
			const services = [ctx?.get?.("uiWorkspace"), ctx?.get?.("workspaceNavigation"), ctx?.uiWorkspace, ctx?.workspaceNavigation];
			for (const service of services) {
				if (service !== undefined && service !== null && typeof service.openSession === "function") {
					await service.openSession(sessionId);
					return true;
				}
			}
			return false;
		}

		async function loadOlder(sessionId) {
			const binding = sessionsOf()?.binding?.(sessionId);
			const session = binding?.session ?? binding;
			if (session !== undefined && session !== null && typeof session.loadOlder === "function") {
				await session.loadOlder();
				return true;
			}
			return false;
		}

		async function findRow(mark) {
			for (let attempt = 0; attempt < PAGE_TRIES; attempt += 1) {
				const row = rowOnce(mark);
				if (row !== null) return row;
				let paged = false;
				try {
					paged = await loadOlder(mark.sessionId);
				} catch (error) {
					paged = false;
				}
				if (!paged) break;
				await sleep(120);
			}
			return rowOnce(mark);
		}

		function land(row) {
			row.scrollIntoView({ block: "center", behavior: "smooth" });
			row.classList.add("dsh-milestone-flash");
			setTimeout(() => row.classList.remove("dsh-milestone-flash"), 1800);
		}

		async function jumpTo(mark) {
			try {
				if (mark.sessionId !== state.sessionId) {
					const opened = await openSession(mark.sessionId);
					if (!opened) {
						state.error = `cannot open session ${mark.sessionId} for milestone "${mark.name}"`;
						bump();
						return;
					}
					await waitFor(() => state.sessionId === mark.sessionId, 5000);
				}
				const row = await findRow(mark);
				if (row === null) {
					state.error = `the block of milestone "${mark.name}" is not loaded in that session`;
					bump();
					return;
				}
				state.error = null;
				bump();
				land(row);
			} catch (error) {
				state.error = `jump to milestone "${mark.name}" failed: ${error?.message ?? error}`;
				bump();
			}
		}

		//#endregion
		//#region menu model

		function openMenu(menu) {
			state.menu = menu;
			bump();
		}

		function closeMenu() {
			if (state.menu === null) return;
			state.menu = null;
			bump();
		}

		function editorMenu(at, title, label, value, onCommit) {
			openMenu({ x: at.x, y: at.y, title, editor: { label, value, onCommit } });
		}

		function scopeItems(at, mark) {
			return [
				{ header: true, label: `Visibility of "${mark.name}"` },
				...SCOPES.map((scope) => ({
					label: `Visible in: ${scope.label}`,
					hint: mark.scope === scope.value ? "current" : "",
					onSelect: () => {
						void patchMark(mark, { scope: scope.value }).catch((error) => {
							state.error = `scope change failed: ${error?.message ?? error}`;
							bump();
						});
					}
				}))
			];
		}

		function markItems(at, mark) {
			return [
				{
					label: "Jump to this milestone",
					onSelect: () => {
						void jumpTo(mark);
					}
				},
				{
					label: "Rename…",
					onSelect: () => editorMenu(at, "Rename milestone", "Name", mark.name, (name) => {
						void patchMark(mark, { name }).catch((error) => {
							state.error = `rename failed: ${error?.message ?? error}`;
							bump();
						});
					})
				},
				{
					label: mark.hidden === true ? "Show again" : "Hide for now",
					onSelect: () => {
						void patchMark(mark, { hidden: mark.hidden !== true }).catch((error) => {
							state.error = `visibility change failed: ${error?.message ?? error}`;
							bump();
						});
					}
				},
				{
					label: "Delete milestone",
					onSelect: () => {
						void deleteMark(mark.id).catch((error) => {
							state.error = `delete failed: ${error?.message ?? error}`;
							bump();
						});
					}
				},
				...scopeItems(at, mark),
				{ header: true, label: "Milestones" },
				{
					label: state.showHidden ? "Hide the hidden milestones" : "Show hidden milestones",
					onSelect: () => {
						state.showHidden = !state.showHidden;
						bump();
					}
				},
				{
					label: "Reload milestones",
					onSelect: () => {
						void refresh();
					}
				}
			];
		}

		function blockMenu(at, sessionId, row) {
			const nodeKey = row.getAttribute("data-chat-node-key");
			const text = blockText(row);
			const existing = state.marks.filter((mark) => mark.sessionId === sessionId && mark.nodeKey === nodeKey);
			const items = [
				{
					label: "Mark as milestone…",
					hint: autoName(text),
					onSelect: () => editorMenu(at, "New milestone", "Name", autoName(text), (name) => {
						const mark = {
							id: newId(),
							name,
							sessionId,
							nodeKey,
							anchorSeq: anchorSeqOf(nodeKey),
							turn: numberAttr(row, "data-chat-turn"),
							kind: row.getAttribute("data-chat-flow-kind") ?? row.getAttribute("data-chat-group-part") ?? "",
							excerpt: text.slice(0, 400),
							projectPath: cwdOf(sessionId) ?? "",
							profile: state.profile,
							scope: "project",
							hidden: false,
							createdAt: Date.now()
						};
						void putMark(mark).catch((error) => {
							state.error = `marking failed: ${error?.message ?? error}`;
							bump();
						});
					})
				},
				...existing.flatMap((mark) => [{ header: true, label: `Milestone "${mark.name}"` }, ...markItems(at, mark)])
			];
			return { x: at.x, y: at.y, title: "Milestone", items };
		}

		function barMenu(at) {
			return {
				x: at.x,
				y: at.y,
				title: "Milestones",
				items: [
					{
						label: state.showHidden ? "Hide the hidden milestones" : "Show hidden milestones",
						onSelect: () => {
							state.showHidden = !state.showHidden;
							bump();
						}
					},
					{
						label: "Reload milestones",
						onSelect: () => {
							void refresh();
						}
					}
				]
			};
		}

		function onContextMenu(event) {
			const target = event.target;
			if (!(target instanceof Element)) return;
			const chip = target.closest("[data-dsh-milestone-chip]");
			if (chip !== null) {
				const mark = state.marks.find((item) => item.id === chip.getAttribute("data-dsh-milestone-chip"));
				if (mark === undefined) return;
				event.preventDefault();
				event.stopPropagation();
				openMenu({ x: event.clientX, y: event.clientY, title: mark.name, items: markItems({ x: event.clientX, y: event.clientY }, mark) });
				return;
			}
			if (target.closest("[data-dsh-milestone-bar]") !== null) {
				event.preventDefault();
				event.stopPropagation();
				openMenu(barMenu({ x: event.clientX, y: event.clientY }));
				return;
			}
			const row = target.closest("[data-chat-node-key]");
			if (row === null) return;
			const region = row.closest('[data-conversation-region="chat"][data-conversation-session]');
			const sessionId = region?.getAttribute("data-conversation-session") ?? null;
			if (sessionId === null) return;
			event.preventDefault();
			event.stopPropagation();
			openMenu(blockMenu({ x: event.clientX, y: event.clientY }, sessionId, row));
		}

		function onPointerDown(event) {
			if (state.menu === null) return;
			const target = event.target;
			if (target instanceof Element && target.closest("[data-dsh-milestone-menu]") !== null) return;
			closeMenu();
		}

		function onKeyDown(event) {
			if (event.key === "Escape") closeMenu();
		}

		function ensureStyle() {
			if (document.getElementById("dsh-milestone-style") !== null) return;
			const element = document.createElement("style");
			element.id = "dsh-milestone-style";
			element.textContent = [
				"@keyframes dsh-milestone-flash { 0% { outline-color: #f5a524; } 100% { outline-color: transparent; } }",
				".dsh-milestone-flash { outline: 2px solid #f5a524; outline-offset: 4px; border-radius: 6px; animation: dsh-milestone-flash 1.8s ease-out 1; }",
				"[data-dsh-milestone-chip] { transition: filter .12s ease, transform .12s ease; }",
				"[data-dsh-milestone-chip]:hover { filter: brightness(1.12); }",
				"[data-dsh-milestone-chip]:focus-visible { outline: 2px solid #f5a524; outline-offset: 1px; }",
				"[data-dsh-milestone-dots]:hover { background: rgba(128,128,128,.18); }",
				"[data-dsh-milestone-overflow]::-webkit-scrollbar { width: 6px; }",
				"[data-dsh-milestone-overflow]::-webkit-scrollbar-thumb { background: rgba(128,128,128,.45); border-radius: 3px; }"
			].join("\n");
			document.head.appendChild(element);
		}

		function installGlobals() {
			if (globalsInstalled) return;
			globalsInstalled = true;
			ensureStyle();
			document.addEventListener("contextmenu", onContextMenu, true);
			document.addEventListener("pointerdown", onPointerDown, true);
			document.addEventListener("keydown", onKeyDown, true);
			detectTimer = setInterval(detectSession, DETECT_MS);
			refreshTimer = setInterval(() => {
				void refresh();
			}, REFRESH_MS);
		}

		function uninstallGlobals() {
			if (!globalsInstalled) return;
			globalsInstalled = false;
			document.removeEventListener("contextmenu", onContextMenu, true);
			document.removeEventListener("pointerdown", onPointerDown, true);
			document.removeEventListener("keydown", onKeyDown, true);
			if (detectTimer !== null) clearInterval(detectTimer);
			if (refreshTimer !== null) clearInterval(refreshTimer);
			detectTimer = null;
			refreshTimer = null;
		}

		//#endregion
		//#region components

		const MENU_STYLE = {
			position: "fixed",
			zIndex: 2147483000,
			minWidth: 230,
			maxWidth: 340,
			padding: 6,
			borderRadius: 10,
			border: "1px solid rgba(128,128,128,.4)",
			background: "rgba(255,255,255,.98)",
			boxShadow: "0 8px 28px rgba(0,0,0,.18)",
			fontSize: 13,
			lineHeight: 1.35
		};
		const TITLE_STYLE = { padding: "4px 8px 6px", fontSize: 12, opacity: 0.65, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" };
		const ITEM_STYLE = {
			display: "flex",
			justifyContent: "space-between",
			gap: 12,
			width: "100%",
			textAlign: "left",
			font: "inherit",
			padding: "6px 8px",
			border: "none",
			borderRadius: 6,
			background: "transparent",
			color: "inherit",
			cursor: "pointer"
		};
		const HEADER_STYLE = { padding: "6px 8px 2px", fontSize: 11, textTransform: "uppercase", letterSpacing: 0.4, opacity: 0.55 };
		const HINT_STYLE = { opacity: 0.55, fontSize: 12, whiteSpace: "nowrap" };
		const INPUT_STYLE = { width: "100%", boxSizing: "border-box", padding: "6px 8px", borderRadius: 6, border: "1px solid rgba(128,128,128,.5)", font: "inherit", margin: "2px 0 6px" };

		function Menu() {
			useVersion();
			const menu = state.menu;
			const [draft, setDraft] = useState("");
			useEffect(() => {
				setDraft(menu?.editor?.value ?? "");
			}, [menu]);
			if (menu === null) return null;
			const left = Math.max(8, Math.min(menu.x, window.innerWidth - 300));
			const top = Math.max(8, Math.min(menu.y, window.innerHeight - 260));
			const commit = (value) => {
				const name = String(value ?? "").trim();
				if (name === "") return;
				menu.editor.onCommit(name);
				closeMenu();
			};
			const children = [React.createElement("div", { key: "title", style: TITLE_STYLE }, menu.title)];
			if (menu.editor !== undefined) {
				children.push(
					React.createElement("div", { key: "label", style: { padding: "0 8px 2px", fontSize: 12 } }, menu.editor.label),
					React.createElement("input", {
						key: "input",
						value: draft,
						autoFocus: true,
						maxLength: 64,
						style: INPUT_STYLE,
						onChange: (event) => setDraft(event.target.value),
						onKeyDown: (event) => {
							if (event.key === "Enter") {
								event.preventDefault();
								commit(draft);
							} else if (event.key === "Escape") {
								event.preventDefault();
								closeMenu();
							}
						}
					}),
					React.createElement("div", { key: "actions", style: { display: "flex", gap: 6, padding: "0 2px 2px" } },
						React.createElement("button", { style: { ...ITEM_STYLE, justifyContent: "center", border: "1px solid rgba(128,128,128,.4)" }, onClick: () => commit(draft) }, "Save"),
						React.createElement("button", { style: { ...ITEM_STYLE, justifyContent: "center", border: "1px solid rgba(128,128,128,.4)" }, onClick: closeMenu }, "Cancel"))
				);
			} else {
				menu.items.forEach((item, index) => {
					if (item.header === true) {
						children.push(React.createElement("div", { key: `h${index}`, style: HEADER_STYLE }, item.label));
						return;
					}
					children.push(React.createElement("button", {
						key: `i${index}`,
						style: ITEM_STYLE,
						disabled: item.disabled === true,
						onClick: () => {
							if (item.disabled === true) return;
							item.onSelect();
							if (state.menu === menu) closeMenu();
						}
					}, React.createElement("span", null, item.label), item.hint ? React.createElement("span", { style: HINT_STYLE }, item.hint) : null));
				});
			}
			return React.createElement("div", {
				"data-dsh-milestone-menu": "1",
				style: { ...MENU_STYLE, left, top },
				onContextMenu: (event) => event.preventDefault()
			}, children);
		}

		/** OneNote section colours: a background plus a foreground that stays readable on it. */
		const TAB_COLORS = [
			{ bg: "#7719AA", fg: "#FFFFFF" },
			{ bg: "#0560C1", fg: "#FFFFFF" },
			{ bg: "#0078D4", fg: "#FFFFFF" },
			{ bg: "#00B7C3", fg: "#10323A" },
			{ bg: "#107C10", fg: "#FFFFFF" },
			{ bg: "#498205", fg: "#FFFFFF" },
			{ bg: "#986F0B", fg: "#FFFFFF" },
			{ bg: "#CA5010", fg: "#FFFFFF" },
			{ bg: "#D13438", fg: "#FFFFFF" },
			{ bg: "#C30052", fg: "#FFFFFF" },
			{ bg: "#B146C2", fg: "#FFFFFF" },
			{ bg: "#605E5C", fg: "#FFFFFF" }
		];

		/** A stable colour per milestone: the id decides, so a tab never changes hue. */
		function colorOf(mark) {
			const id = String(mark.id ?? mark.name ?? "");
			let hash = 0;
			for (let index = 0; index < id.length; index += 1) hash = (hash * 31 + id.charCodeAt(index)) >>> 0;
			return TAB_COLORS[hash % TAB_COLORS.length];
		}

		/** The View tab row at the top of the conversation box (Dialog / Traces / Context / Memory system). */
		function tabRow() {
			return document.querySelector("[data-conversation-tabs]");
		}

		function boxOf(element) {
			if (element === null) return null;
			const box = element.getBoundingClientRect();
			return { top: box.top, left: box.left, right: box.right, bottom: box.bottom, width: box.width, height: box.height };
		}

		function signatureOf(box) {
			if (box === null) return "none";
			return [box.top, box.left, box.right, box.bottom, box.width, box.height].map((value) => Math.round(value)).join(",");
		}

		/** The rectangles the tabs align to: the View tab row and the chat region. */
		function useAnchors() {
			const [anchors, setAnchors] = useState(null);
			useEffect(() => {
				let alive = true;
				const measure = () => {
					if (!alive) return;
					const next = { tabs: boxOf(tabRow()), chat: boxOf(chatRegion()) };
					next.signature = `${signatureOf(next.tabs)}|${signatureOf(next.chat)}`;
					if (next.tabs === null && next.chat === null) {
						setAnchors(null);
						return;
					}
					setAnchors((previous) => (previous !== null && previous.signature === next.signature ? previous : next));
				};
				measure();
				const timer = setInterval(measure, DETECT_MS);
				window.addEventListener("resize", measure);
				window.addEventListener("scroll", measure, true);
				return () => {
					alive = false;
					clearInterval(timer);
					window.removeEventListener("resize", measure);
					window.removeEventListener("scroll", measure, true);
				};
			}, []);
			return anchors;
		}

		/** Gap between tabs, in pixels; the measurement adds it to every tab width. */
		const TAB_GAP = 4;
		/** Width reserved for the overflow button whenever at least one tab stays hidden. */
		const DOTS_WIDTH = 34;
		/** Width of the unfolded overflow list. */
		const OVERFLOW_WIDTH = 280;

		/** Where the tabs sit and how wide they may grow for the current anchors. */
		function placementOf(anchors) {
			const { tabs, chat } = anchors;
			const rightEdge = chat !== null ? chat.right : window.innerWidth;
			if (tabs !== null) {
				const beside = rightEdge - tabs.right - 28;
				return beside >= 220
					? { top: tabs.top, left: tabs.right + 12, maxWidth: beside, height: tabs.height, alignItems: "flex-end" }
					: { top: tabs.bottom + 2, left: tabs.left, maxWidth: Math.max(160, rightEdge - tabs.left - 16), alignItems: "flex-start" };
			}
			if (chat !== null) return { top: chat.top + 6, left: chat.left + 12, maxWidth: Math.max(120, chat.width - 24), alignItems: "flex-start" };
			return null;
		}

		/** The style shared by a visible tab and its measuring twin. */
		function tabStyle(mark, color, elsewhere) {
			return {
				flexShrink: 0,
				font: "inherit",
				fontSize: 12,
				fontWeight: 600,
				lineHeight: 1.2,
				padding: "6px 10px",
				border: "none",
				borderRadius: "6px 6px 0 0",
				background: color.bg,
				color: color.fg,
				whiteSpace: "nowrap",
				maxWidth: 200,
				overflow: "hidden",
				textOverflow: "ellipsis",
				boxShadow: "0 1px 2px rgba(0,0,0,.18)",
				opacity: mark.hidden === true ? 0.55 : 1,
				borderBottom: elsewhere ? "2px dotted rgba(255,255,255,.85)" : `2px solid ${color.bg}`
			};
		}

		/**
		 * One coloured tab per visible milestone, sitting in the View tab row. Tabs that
		 * do not fit collapse into a grey overflow button that unfolds a vertical list.
		 */
		function BookmarkBar() {
			useVersion();
			const anchors = useAnchors();
			const rowRef = useRef(null);
			const ghostRef = useRef(null);
			const [fit, setFit] = useState(null);
			const [open, setOpen] = useState(false);
			const marks = state.sessionId === null ? [] : marksFor(state.cwd, state.profile, state.showHidden);
			const marksKey = marks.map((mark) => `${mark.id}:${mark.name}:${mark.hidden === true ? 1 : 0}`).join("|");
			const placement = anchors === null ? null : placementOf(anchors);
			const available = placement === null ? 0 : placement.maxWidth;

			useEffect(() => {
				const ghost = ghostRef.current;
				if (ghost === null) return;
				const widths = Array.from(ghost.children, (child) => child.getBoundingClientRect().width + TAB_GAP);
				let used = 0;
				let count = 0;
				for (let index = 0; index < widths.length; index += 1) {
					const last = index === widths.length - 1;
					if (used + widths[index] + (last ? 0 : DOTS_WIDTH) > available) break;
					used += widths[index];
					count = index + 1;
				}
				setFit((previous) => (previous === count ? previous : count));
			}, [marksKey, available]);

			useEffect(() => {
				if (!open) return undefined;
				const onDown = (event) => {
					const target = event.target;
					if (target instanceof Element && (target.closest("[data-dsh-milestone-overflow]") !== null || target.closest("[data-dsh-milestone-dots]") !== null)) return;
					setOpen(false);
				};
				const onKey = (event) => {
					if (event.key === "Escape") setOpen(false);
				};
				document.addEventListener("pointerdown", onDown, true);
				document.addEventListener("keydown", onKey, true);
				return () => {
					document.removeEventListener("pointerdown", onDown, true);
					document.removeEventListener("keydown", onKey, true);
				};
			}, [open]);

			if (placement === null || marks.length === 0) return null;
			const shown = fit === null ? marks : marks.slice(0, fit);
			const hidden = fit === null ? [] : marks.slice(fit);
			const more = `${hidden.length} more milestone${hidden.length === 1 ? "" : "s"}`;

			const row = React.createElement("div", {
				key: "row",
				ref: rowRef,
				"data-dsh-milestone-bar": "1",
				style: {
					position: "fixed",
					zIndex: 40,
					display: "flex",
					gap: TAB_GAP,
					flexWrap: "nowrap",
					overflow: "hidden",
					pointerEvents: "none",
					...placement
				}
			},
				shown.map((mark) => {
					const color = colorOf(mark);
					const elsewhere = mark.sessionId !== state.sessionId;
					return React.createElement("button", {
						key: mark.id,
						type: "button",
						"data-dsh-milestone-chip": mark.id,
						"data-hidden": mark.hidden === true ? "1" : "0",
						"data-elsewhere": elsewhere ? "1" : "0",
						style: { ...tabStyle(mark, color, elsewhere), pointerEvents: "auto", cursor: "pointer" },
						title: `${mark.name} — ${elsewhere ? "another session" : "this session"} · ${mark.scope} · ${ageOf(mark)}`,
						onClick: () => {
							void jumpTo(mark);
						}
					}, mark.name);
				}),
				hidden.length > 0 ? React.createElement("button", {
					key: "dots",
					type: "button",
					"data-dsh-milestone-dots": "1",
					"aria-expanded": open ? "true" : "false",
					style: {
						pointerEvents: "auto",
						flexShrink: 0,
						alignSelf: "flex-end",
						font: "inherit",
						fontSize: 14,
						fontWeight: 700,
						lineHeight: 1.2,
						padding: "6px 9px",
						border: "1px solid rgba(128,128,128,.45)",
						borderRadius: "6px 6px 0 0",
						background: "transparent",
						color: "rgba(128,128,128,.95)",
						cursor: "pointer"
					},
					title: more,
					onClick: () => setOpen((value) => !value)
				}, "…") : null,
				React.createElement("div", {
					key: "ghost",
					ref: ghostRef,
					"aria-hidden": "true",
					style: { position: "absolute", left: 0, top: 0, display: "flex", gap: TAB_GAP, visibility: "hidden", pointerEvents: "none" }
				}, marks.map((mark) => {
					const color = colorOf(mark);
					const elsewhere = mark.sessionId !== state.sessionId;
					return React.createElement("span", { key: mark.id, style: tabStyle(mark, color, elsewhere) }, mark.name);
				}))
			);

			const box = rowRef.current === null ? null : rowRef.current.getBoundingClientRect();
			const top = box === null ? 8 : Math.max(8, Math.min(box.bottom + 4, window.innerHeight - 160));
			const left = box === null ? 8 : Math.max(8, Math.min(box.right - OVERFLOW_WIDTH, window.innerWidth - OVERFLOW_WIDTH - 8));
			const panel = open && hidden.length > 0 ? React.createElement("div", {
				key: "overflow",
				"data-dsh-milestone-overflow": "1",
				style: {
					...MENU_STYLE,
					left,
					top,
					width: OVERFLOW_WIDTH,
					maxHeight: Math.max(120, Math.min(420, window.innerHeight - top - 16)),
					overflowY: "auto",
					pointerEvents: "auto"
				}
			},
				React.createElement("div", { style: TITLE_STYLE }, more),
				hidden.map((mark) => {
					const color = colorOf(mark);
					const elsewhere = mark.sessionId !== state.sessionId;
					return React.createElement("button", {
						key: mark.id,
						type: "button",
						"data-dsh-milestone-chip": mark.id,
						style: { ...ITEM_STYLE, alignItems: "center" },
						title: `${mark.name} — ${elsewhere ? "another session" : "this session"} · ${mark.scope} · ${ageOf(mark)}`,
						onClick: () => {
							setOpen(false);
							void jumpTo(mark);
						}
					},
						React.createElement("span", { style: { display: "flex", alignItems: "center", gap: 8, minWidth: 0 } },
							React.createElement("span", { style: { width: 10, height: 10, borderRadius: 3, background: color.bg, flexShrink: 0 } }),
							React.createElement("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, mark.name)),
						React.createElement("span", { style: HINT_STYLE }, elsewhere ? "another session" : "this session"));
				})
			) : null;

			return React.createElement(React.Fragment, null, row, panel);
		}

		function Overlay() {
			return React.createElement(React.Fragment, null, React.createElement(BookmarkBar), React.createElement(Menu));
		}

		//#endregion
		//#region `@` source

		function mentionFor(mark) {
			const label = String(mark.name ?? "").replace(/[\\\]]/gu, (character) => `\\${character}`);
			return `@[${label}](${SCHEME}${mark.id})`;
		}

		function idOfRef(ref) {
			const match = /dsh-milestone:([A-Za-z0-9_-]+)/u.exec(String(ref ?? ""));
			return match === null ? null : match[1];
		}

		const source = {
			trigger: "@",
			name: "milestone",
			showGroupTitle: true,
			async candidates(session, { query }) {
				const cwd = cwdOf(session?.sessionId) ?? state.cwd;
				const needle = String(query ?? "").trim().toLowerCase();
				return marksFor(cwd, state.profile, false)
					.filter((mark) => needle === "" || String(mark.name ?? "").toLowerCase().includes(needle))
					.slice(0, 20)
					.map((mark) => ({
						name: mark.name,
						description: `${mark.sessionId === state.sessionId ? "this session" : mark.projectPath || "another session"} · ${mark.scope} · ${ageOf(mark)}`,
						icon: "session",
						section: "Milestones",
						value: JSON.stringify({ kind: "milestone", id: mark.id, name: mark.name, mention: mentionFor(mark) })
					}));
			},
			onPick({ candidate }) {
				let value;
				try {
					value = JSON.parse(candidate?.value ?? "null");
				} catch (error) {
					return undefined;
				}
				if (value?.kind !== "milestone") return undefined;
				return {
					insert: {
						source: "milestone",
						ref: value.mention,
						label: value.name,
						appearance: "session",
						clipboardText: value.mention
					}
				};
			},
			openReference(_session, { ref }) {
				const id = idOfRef(ref);
				const mark = id === null ? undefined : state.marks.find((item) => item.id === id);
				if (mark === undefined) return false;
				void jumpTo(mark);
				return true;
			},
			codec: {
				clipboardText: (ref) => ref,
				serialize: (ref) => Promise.resolve(String(ref))
			}
		};

		function registerSource(ctx) {
			let triggers;
			try {
				triggers = ctx.get?.("inputTriggers");
			} catch (error) {
				triggers = undefined;
			}
			if (triggers === undefined || triggers === null || typeof triggers.registerSource !== "function") return () => {};
			if (sourceHolders === 0) {
				try {
					sourceDisposer = triggers.registerSource(source);
				} catch (error) {
					console.warn("[dsh-milestone] the @milestone source could not be registered:", error);
					sourceDisposer = null;
				}
			}
			sourceHolders += 1;
			return () => {
				sourceHolders -= 1;
				if (sourceHolders <= 0) {
					sourceHolders = 0;
					try {
						if (typeof sourceDisposer === "function") sourceDisposer();
					} catch (error) {
						// The host is already tearing the source down.
					}
					sourceDisposer = null;
				}
			};
		}

		//#endregion
		//#region plugin entry

		function apply(ctx) {
			state.ctx = ctx;
			mounts += 1;
			installGlobals();
			try {
				ctx.slots.inject("shell.overlay", () => ctx.slots.register({
					name: "shell.overlay",
					id: "dsh-milestone-overlay",
					order: 120
				}, Overlay));
			} catch (error) {
				console.warn("[dsh-milestone] the bookmark strip could not be registered:", error);
			}
			const disposeSource = registerSource(ctx);
			const dispose = () => {
				disposeSource();
				mounts -= 1;
				if (mounts <= 0) {
					mounts = 0;
					uninstallGlobals();
				}
			};
			if (typeof ctx.effect === "function") {
				ctx.effect(() => {
					detectSession();
					void refresh();
					return dispose;
				}, "dsh-milestone: client");
			} else {
				detectSession();
				void refresh();
			}
		}

		exports.name = "dsh-milestone";
		exports.inject = ["slots"];
		exports.apply = apply;
		return module.exports;
	}
});
