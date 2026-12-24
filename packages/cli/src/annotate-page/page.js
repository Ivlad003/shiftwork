/*
 * The page of `shiftwork annotate`: a rendered markdown document, marks on selected text, and
 * a search for the selection in this file and the others. Plain browser JavaScript, served as
 * it is. Marks are painted with the CSS Custom Highlight API, so the document's DOM is never
 * changed; a browser without it still lists the marks on the right.
 */
import { findAll, findQuote, lowerSameLength, mergeAnnotations, squash } from "/assets/anchor.js";

const KINDS = {
	comment: { label: "Comment", key: "c", ask: "Your comment" },
	question: { label: "Question", key: "q", ask: "Your question" },
	delete: { label: "Delete", key: "d" },
	verify: { label: "Verify", key: "v" },
	unclear: { label: "Unclear", key: "u" },
	replace: { label: "Replace", key: "r", ask: "The text to put in its place" },
};
/** Elements whose text reads as one piece: a selection crossing two of them gets a space between. */
const PIECES = "p,li,td,th,h1,h2,h3,h4,h5,h6,pre,.tight";
/** Blocks whose text keeps the source's line breaks, so a position in them maps to one line. */
const LINED = "p,.tight,pre";

/** A quote shorter than this (in squashed characters) is trusted only within `NEARBY` characters of its lines. */
const SHORT_QUOTE = 12;
const NEARBY = 800;

const $ = (id) => document.getElementById(id);
const scroller = $("scroll");
const article = $("doc");
const popover = $("popover");

function el(tag, props = {}, ...children) {
	const node = document.createElement(tag);
	for (const [key, value] of Object.entries(props)) {
		if (value === undefined || value === false) continue;
		if (key === "class") node.className = value;
		else if (key === "text") node.textContent = value;
		else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
		else node.setAttribute(key, value === true ? "" : value);
	}
	node.append(...children.filter((child) => child != null && child !== false));
	return node;
}

const state = {
	files: [],
	path: null,
	doc: null,
	index: null,
	marks: [],
	active: -1,
	editing: null, // the mark whose note is being edited in its card
	typed: null, // what has been typed into that note so far: it outlives the list being drawn again
	pending: null, // the selection being annotated: { start, end, range }
	find: { query: "", hits: [], current: -1, found: null }, // `found`: the server's last answer
	unsaved: false, // the last save of this document failed: its marks are on this page only
	ended: null, // Done's answer, once the session is over: { annotations, documents, text }
};

const ENDED = "This session has ended: the page can be read, not changed. Run shiftwork annotate again to go on.";

async function api(method, url, body) {
	// The server stopped with the command: say so, not that a request failed.
	if (state.ended) throw new Error(ENDED);
	let response;
	try {
		response = await fetch(url, {
			method,
			headers: body === undefined ? {} : { "Content-Type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	} catch {
		// The browser's own words ("Failed to fetch") do not say what happened or what to do.
		throw Object.assign(new Error("cannot reach shiftwork annotate (is the command still running?)"), { offline: true });
	}
	const data = await response.json().catch(() => ({}));
	if (!response.ok) throw Object.assign(new Error(data.error ?? `${method} ${url}: ${response.status}`), { status: response.status, data });
	return data;
}

function setStatus(text, error = false) {
	$("status").textContent = text;
	$("status").title = text; // the bar cuts a long line short
	$("status").classList.toggle("error", error);
}

/* The text index: every text node of the document, with where its squashed text starts. */

function buildIndex(root) {
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	const nodes = [];
	const starts = [];
	const blocks = [];
	let text = "";
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		nodes.push(node);
		starts.push(text.length);
		blocks.push(node.parentElement.closest("[data-l]"));
		text += squash(node.data);
	}
	return { nodes, starts, blocks, text, lower: lowerSameLength(text) };
}

/** The DOM position of the squashed character at `offset`: its node, the offset in it, the node's index. */
function locate(offset) {
	const { nodes, starts } = state.index;
	let low = 0;
	let high = nodes.length - 1;
	while (low < high) {
		const middle = (low + high + 1) >> 1;
		if (starts[middle] <= offset) low = middle;
		else high = middle - 1;
	}
	const data = nodes[low].data;
	let seen = starts[low];
	for (let i = 0; i < data.length; i++) {
		if (/\s/.test(data[i])) continue;
		if (seen === offset) return { node: nodes[low], offset: i, k: low };
		seen++;
	}
	return { node: nodes[low], offset: data.length, k: low };
}

function rangeOf(start, end) {
	const from = locate(start);
	const to = locate(end - 1);
	const range = document.createRange();
	range.setStart(from.node, from.offset);
	range.setEnd(to.node, to.offset + 1);
	return range;
}

/** The source line of a position: the block's first line, plus the line breaks before it in a lined block. */
function lineAt(position, edge) {
	const block = state.index.blocks[position.k];
	if (!block) return 1;
	const first = Number(block.dataset.l);
	const last = Number(block.dataset.e);
	if (!block.matches(LINED)) return edge === "end" ? last : first;
	const before = document.createRange();
	before.selectNodeContents(block);
	before.setEnd(position.node, position.offset);
	const breaks = before.toString().split("\n").length - 1;
	return Math.min(last, first + Number(block.dataset.o ?? 0) + breaks);
}

const linesOf = (start, end) => [lineAt(locate(start), "start"), lineAt(locate(end - 1), "end")];

/** The squashed offset where the block holding source line `line` starts. */
function offsetOfLine(line) {
	const { blocks, starts, text } = state.index;
	for (let k = 0; k < blocks.length; k++) {
		if (blocks[k] && Number(blocks[k].dataset.e) >= line && Number(blocks[k].dataset.l) <= line) return starts[k];
	}
	for (let k = 0; k < blocks.length; k++) if (blocks[k] && Number(blocks[k].dataset.l) >= line) return starts[k];
	return text.length;
}

/** The selected text between two squashed offsets, on one line. */
function quoteOf(start, end) {
	const { nodes } = state.index;
	const from = locate(start);
	const to = locate(end - 1);
	let quote = "";
	let piece = null;
	for (let k = from.k; k <= to.k; k++) {
		const data = nodes[k].data.slice(k === from.k ? from.offset : 0, k === to.k ? to.offset + 1 : undefined);
		if (!data) continue;
		const own = nodes[k].parentElement.closest(PIECES);
		if (piece && own !== piece) quote += " ";
		piece = own;
		quote += data;
	}
	return quote.replace(/\s+/g, " ").trim();
}

/** The current selection as squashed offsets `[start, end)`, or null when nothing in the document is selected. */
function selectionOffsets() {
	const selection = getSelection();
	if (!selection.rangeCount || selection.isCollapsed || !state.index) return null;
	const range = selection.getRangeAt(0);
	if (!range.intersectsNode(article)) return null;
	const { nodes, starts } = state.index;
	let start = -1;
	let end = -1;
	for (let k = 0; k < nodes.length; k++) {
		const node = nodes[k];
		if (!range.intersectsNode(node)) {
			if (start >= 0) break;
			continue;
		}
		const from = node === range.startContainer ? range.startOffset : 0;
		const to = node === range.endContainer ? range.endOffset : node.data.length;
		const before = squash(node.data.slice(0, from)).length;
		const inside = squash(node.data.slice(from, to)).length;
		if (!inside) continue;
		if (start < 0) start = starts[k] + before;
		end = starts[k] + before + inside;
	}
	return start < 0 ? null : [start, end];
}

/* Marks */

function anchor(annotation) {
	const mark = { ...annotation, start: null, end: null, range: null };
	if (!annotation.lines) return mark;
	const hint = offsetOfLine(annotation.lines[0]);
	const found = findQuote(state.index.text, annotation.quote, hint);
	// A few characters can turn up anywhere, inside other words too: far from their lines they are not the quote.
	const stray = found && found[1] - found[0] < SHORT_QUOTE && Math.abs(found[0] - hint) > NEARBY;
	if (found && !stray) {
		[mark.start, mark.end] = found;
		mark.range = rangeOf(found[0], found[1]);
	}
	return mark;
}

/** Where a mark sorts: whole-document notes first, then by place in the text. */
const place = (mark) => (!mark.lines ? -1 : (mark.start ?? offsetOfLine(mark.lines[0])));

const shownLines = (mark) => (mark.range ? linesOf(mark.start, mark.end) : mark.lines);

function paint() {
	const registry = window.CSS?.highlights;
	if (!registry || !window.Highlight) return;
	const set = (name, ranges, priority) => {
		if (!ranges.length) return registry.delete(name);
		const highlight = new Highlight(...ranges);
		highlight.priority = priority;
		registry.set(name, highlight);
	};
	for (const type of Object.keys(KINDS)) {
		set(`sw-${type}`, state.marks.filter((mark) => mark.type === type && mark.range).map((mark) => mark.range), 0);
	}
	const active = state.marks[state.active]?.range;
	set("sw-active", active ? [active] : [], 2);
	set("sw-pending", state.pending ? [state.pending.range] : [], 3);
	const { hits, current } = state.find;
	set("sw-find", hits.filter((_hit, index) => index !== current).map((hit) => hit.range), 4);
	set("sw-find-current", hits[current] ? [hits[current].range] : [], 5);
}

function scrollToRange(range) {
	const rect = range.getBoundingClientRect();
	const frame = scroller.getBoundingClientRect();
	if (rect.top < frame.top + 20 || rect.bottom > frame.bottom - 20) scroller.scrollTop += rect.top - frame.top - scroller.clientHeight / 3;
}

function activate(index, { scroll = false, reveal = false } = {}) {
	state.active = index;
	[...$("mark-list").children].forEach((card, k) => card.classList.toggle("active", k === index));
	paint();
	const mark = state.marks[index];
	if (scroll && mark?.range) scrollToRange(mark.range);
	if (reveal) {
		showPane("marks");
		revealRight();
		$("mark-list").children[index]?.scrollIntoView({ block: "nearest" });
	}
}

/**
 * The note editors on the page. One whose text is not what it opened with is a draft: words the
 * reader typed and has not saved. The page never lets one go without asking (`settle`).
 */
const editors = new Set();

function drafts() {
	for (const draft of editors) if (!draft.box.isConnected) editors.delete(draft);
	return [...editors].filter((draft) => draft.area.value.trim() !== draft.initial.trim());
}

/** `initial` is the saved text when `value` is not it (a note typed before the list was drawn again). */
function editor({ value = "", initial = value, placeholder = "", required = false, before, onInput, onSave, onCancel }) {
	const area = el("textarea", { placeholder, rows: "3", "aria-label": placeholder || "Note" });
	area.value = value;
	if (onInput) area.addEventListener("input", () => onInput(area.value));
	const save = () => {
		const text = area.value.trim();
		if (required && !text) return area.focus();
		onSave(text);
	};
	area.addEventListener("keydown", (event) => {
		if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
			event.preventDefault();
			save();
		} else if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			onCancel();
		}
	});
	const box = el(
		"div",
		{ class: "editor", onclick: (event) => event.stopPropagation() },
		...(before ? [before] : []),
		area,
		el(
			"div",
			{ class: "row" },
			el("span", { class: "hint", text: "Enter saves · Shift+Enter new line" }),
			el("button", { type: "button", text: "Cancel", onclick: onCancel }),
			el("button", { type: "button", class: "primary", text: "Save", onclick: save }),
		),
	);
	editors.add({ box, area, initial, save, discard: onCancel });
	return box;
}

/** Put the cursor in the editor that was just placed inside `container`, after what is typed there. */
function focusEditor(container) {
	const area = container.querySelector(".editor textarea");
	if (!area) return;
	area.focus();
	area.setSelectionRange(area.value.length, area.value.length);
}

function stopEditing() {
	state.editing = null;
	state.typed = null;
}

/** Save the note being typed in a card, as Enter would, when it has changed: true when no such draft is left. */
function commitNote() {
	const inCard = (draft) => $("mark-list").contains(draft.box);
	drafts().find(inCard)?.save();
	return !drafts().some(inCard);
}

function card(mark, index) {
	const kind = KINDS[mark.type];
	const lines = shownLines(mark);
	const stale = Boolean(mark.lines) && !mark.range;
	const where = lines ? (lines[0] === lines[1] ? `L${lines[0]}` : `L${lines[0]}–${lines[1]}`) : "whole document";
	const node = el(
		"div",
		{
			class: `card tone-${mark.type}${index === state.active ? " active" : ""}${stale ? " stale" : ""}`,
			onclick: () => {
				activate(index, { scroll: true });
				// On a narrow window the list covers the text it points at.
				if (mark.range) closeDrawers();
			},
		},
		el(
			"div",
			{ class: "card-head" },
			el("span", { class: "chip", text: kind.label }),
			el("span", { class: "where", text: where }),
			// A finished session's cards are there to be read: nothing on them changes anything.
			state.ended
				? null
				: el("button", {
						type: "button",
						class: "remove",
						title: "Remove this annotation",
						"aria-label": "Remove this annotation",
						text: "×",
						onclick: (event) => {
							event.stopPropagation();
							removeMark(index);
						},
					}),
		),
	);
	if (mark.quote) node.append(el("p", { class: "quote", text: `“${mark.quote}”` }));
	if (stale) node.append(el("p", { class: "stale-note", text: "This text is no longer where it was in the document." }));
	if (state.editing === mark) {
		node.append(
			editor({
				value: state.typed ?? mark.note,
				initial: mark.note,
				placeholder: kind.ask ?? "A note (optional)",
				required: Boolean(kind.ask),
				onInput: (text) => {
					state.typed = text;
				},
				onSave: (text) => {
					mark.note = text;
					stopEditing();
					renderMarks();
					save();
				},
				onCancel: () => {
					stopEditing();
					renderMarks();
				},
			}),
		);
	} else {
		if (mark.note) node.append(el("p", { class: "note", text: mark.note }));
		if (state.ended) return node;
		node.append(
			el("button", {
				type: "button",
				class: "link",
				text: mark.note ? "Edit note" : "Add a note",
				onclick: (event) => {
					event.stopPropagation();
					// A note being typed on another card is saved first: it is never dropped for this one.
					if (!commitNote()) return;
					state.editing = mark;
					state.typed = null;
					renderMarks();
				},
			}),
		);
	}
	return node;
}

function renderMarks() {
	$("mark-list").replaceChildren(...state.marks.map(card));
	if (state.editing) focusEditor($("mark-list"));
	$("marks-empty").hidden = state.marks.length > 0;
	// The same count on the panel's tab and on the button that opens the panel on a narrow window.
	for (const id of ["mark-count", "note-count"]) {
		$(id).hidden = state.marks.length === 0;
		$(id).textContent = String(state.marks.length);
	}
}

/** A note being typed in another card stays open with its text (`state.typed`): only its own mark's removal ends it. */
function addMark(mark) {
	state.marks.push(mark);
	state.marks.sort((a, b) => place(a) - place(b));
	state.active = state.marks.indexOf(mark);
	renderMarks();
	paint();
	save();
}

function removeMark(index) {
	const [gone] = state.marks.splice(index, 1);
	if (state.editing === gone) stopEditing();
	state.active = -1;
	renderMarks();
	paint();
	save();
}

const locked = () => Boolean(state.doc?.claimedBy) || Boolean(state.ended);

/*
 * Saving: the whole list goes to the server, which rewrites the document's block. The list names
 * the version of the annotations it was made from; when the file holds others by now (a second
 * tab, an agent that deleted an item) the server writes nothing and answers with what is there,
 * and this list is merged with that and sent again: what either side added stays. A save that
 * fails leaves the marks on the page as they are (`state.unsaved`), for Retry to send again.
 */

let saving = Promise.resolve();
let saves = 0;
/** Per document, the annotations the server last answered with, and their version. */
const synced = new Map();
const MERGE_TRIES = 4;

function save() {
	const path = state.path;
	// The list these marks were made from: what is missing from the marks now was removed here.
	const base = state.doc.annotations;
	const mine = state.marks.map((mark) => ({ type: mark.type, lines: shownLines(mark), quote: mark.quote, note: mark.note }));
	const turn = ++saves;
	setStatus("Saving…");
	saving = saving.then(async () => {
		try {
			let merged = false;
			let doc;
			for (let attempt = 1; ; attempt++) {
				const theirs = synced.get(path) ?? { version: state.doc.version, annotations: base };
				const annotations = mergeAnnotations(base, mine, theirs.annotations);
				try {
					doc = await api("PUT", `/api/doc?path=${encodeURIComponent(path)}`, { annotations, base: theirs.version });
					break;
				} catch (error) {
					if (!error.data?.conflict || attempt >= MERGE_TRIES) throw error;
					synced.set(path, { version: error.data.doc.version, annotations: error.data.doc.annotations });
					merged = true;
				}
			}
			synced.set(path, { version: doc.version, annotations: doc.annotations });
			setCount(path, doc.annotations.length);
			// A newer save is on its way: its answer is the one to show.
			if (turn !== saves) return;
			setUnsaved(false);
			// A note still being typed keeps the page as it is: the next refresh picks the document up.
			if (path === state.path && !state.editing && !drafts().length) showDoc(doc, false);
			setStatus(merged ? "Saved · merged with another tab's" : "Saved in the document");
		} catch (error) {
			if (turn !== saves) return;
			// Nothing was written. The marks stay on the page as the reader left them — reading the
			// document again here would take them away — and Retry sends them again.
			setUnsaved(true);
			setStatus(`Not saved: ${error.message.replace(/\.$/, "")}. Your annotations are still on this page: Retry sends them again.`, true);
		}
	});
}

function setUnsaved(on) {
	state.unsaved = on;
	$("retry").hidden = !on;
}

/* Leaving: another file, Done */

let leaveAnswer = null;

/** Ask what to do with the notes that are typed and not saved: resolves "save", "discard" or "stay". */
function askLeave(count, leaving) {
	const one = count === 1;
	$("leave-title").textContent = one ? "A note is not saved yet" : `${count} notes are not saved yet`;
	$("leave-text").textContent = `${leaving === "finish" ? "Finishing" : "Opening another file"} now would lose what you typed. Save ${one ? "it" : "them"}, discard ${one ? "it" : "them"}, or stay and go on writing.`;
	$("leave").hidden = false;
	$("leave-save").focus();
	return new Promise((resolve) => {
		leaveAnswer = (answer) => {
			leaveAnswer = null;
			$("leave").hidden = true;
			resolve(answer);
		};
	});
}

/**
 * Before the page lets go of what is on it — another file opened, Done pressed. A note that is
 * typed and not saved is the reader's to decide on (save it, discard it, or stay), and a save
 * that failed is sent once more. True when nothing unsaved is left; false keeps the page here.
 */
async function settle(leaving) {
	if (leaveAnswer) return false; // the question is on screen already
	let open = drafts();
	if (open.length) {
		const answer = await askLeave(open.length, leaving);
		if (answer !== "stay") for (const draft of open) answer === "save" ? draft.save() : draft.discard();
		// Staying, or a note that cannot be saved as it is (a comment with no words): back to it.
		open = drafts();
		if (open.length) {
			open[0].area.focus();
			return false;
		}
	}
	await saving;
	if (state.unsaved) {
		save();
		await saving;
	}
	return !state.unsaved;
}

const hashOf = (path) => `#/${path.split("/").map(encodeURIComponent).join("/")}`;

/** Open a document on the reader's own action: first settle what is unsaved in this one. */
async function go(path, options) {
	if (!(await settle("leave"))) {
		// The address may name the other file by now (the back button, a pasted link): it is put back.
		if (state.path && location.hash !== hashOf(state.path)) history.replaceState(null, "", hashOf(state.path));
		return;
	}
	await openDoc(path, options);
	closeDrawers();
}

async function finish() {
	if (state.ended) return showFinished();
	if (!(await settle("finish"))) return;
	let result;
	try {
		result = await api("POST", "/api/done", {});
	} catch (error) {
		// Not finished: the command is still waiting, or gone. "Done" on screen would be untrue.
		return setStatus(`Not finished: ${error.message.replace(/\.$/, "")}. Nothing is lost: the annotations saved so far are in the documents.`, true);
	}
	state.ended = { annotations: result.annotations ?? 0, documents: result.documents ?? 0, text: result.text ?? "" };
	// The server has stopped with the command: what is on the page stays to be read.
	stopEditing();
	getSelection().removeAllRanges();
	hidePopover();
	$("doc-note").replaceChildren();
	$("add-note").disabled = true;
	$("banner").hidden = false;
	$("banner").textContent = ENDED;
	$("done").title = "Show what was written";
	setStatus("Finished");
	renderMarks();
	showFinished();
}

function showFinished() {
	const { annotations, documents, text } = state.ended;
	const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
	$("finished-text").textContent = annotations
		? `${count(annotations, "annotation")} in ${count(documents, "document")}: saved in ${documents === 1 ? "the document" : "the documents"} and printed by the command.`
		: "No annotations were written: the command has said so and exited.";
	$("finished-copy").hidden = !text;
	$("finished-copied").textContent = "";
	$("finished").hidden = false;
	(text ? $("finished-copy") : $("finished-back")).focus();
}

/** This page's marks as text, for when the server that formats them cannot be reached. */
function pageText() {
	const item = (mark) => {
		const lines = shownLines(mark);
		const where = lines ? (lines[0] === lines[1] ? `L${lines[0]}` : `L${lines[0]}-${lines[1]}`) : "whole document";
		const head = `- ${KINDS[mark.type].label} · ${where}${mark.quote ? ` · "${mark.quote}"` : ""}`;
		return mark.note ? `${head}\n  ${mark.note.replace(/\n/g, "\n  ")}` : head;
	};
	return [`Annotations of ${state.path}, not saved in the document yet`, "", ...state.marks.map(item)].join("\n");
}

/** Put `text` on the clipboard. The browser's own refusal names an API, not what to do. */
async function copyText(text) {
	try {
		await navigator.clipboard.writeText(text);
	} catch {
		throw new Error("The browser did not let this page copy: click in the page and press Copy again.");
	}
}

async function copyAnnotations() {
	try {
		const text = state.ended ? state.ended.text : (await api("GET", "/api/export")).text;
		if (!text) return setStatus("No annotations to copy");
		await copyText(text);
		setStatus(state.ended ? "Copied what the command printed" : "Copied every file's annotations");
	} catch (error) {
		if (!error.offline || !state.marks.length) return report(error);
		// The server is gone; the reader's words are not. This page's own marks, as text.
		await copyText(pageText()).then(() => setStatus("Copied this page's annotations: the server cannot be reached", true), report);
	}
}

/* The document */

function showDoc(doc, fresh) {
	const same = !fresh && state.doc && state.doc.html === doc.html && state.index;
	state.doc = doc;
	synced.set(doc.path, { version: doc.version, annotations: doc.annotations });
	if (!same) {
		const top = fresh ? 0 : scroller.scrollTop;
		hidePopover();
		article.innerHTML = doc.html; // rendered by this server's own renderer, which escapes the source
		state.index = buildIndex(article);
		scroller.scrollTop = top;
		state.find.hits = [];
		renderContents();
		if (state.find.query) findInPage(state.find.query);
		// Which results are "this file" depends on the file shown.
		if (state.find.query && state.find.found) renderResults(state.find.found, state.find.query);
	}
	state.marks = doc.annotations.map(anchor).sort((a, b) => place(a) - place(b));
	if (state.active >= state.marks.length) state.active = -1;
	stopEditing();
	$("doc-path").textContent = doc.path;
	$("doc-path").title = doc.path; // a narrow bar cuts a long path short
	document.title = `${doc.path} · shiftwork annotate`;
	$("banner").hidden = !doc.claimedBy;
	$("banner").textContent = doc.claimedBy
		? `A runner (pid ${doc.claimedBy}) is working this ticket. Its file is the runner's until the shift ends: annotations cannot be saved now.`
		: "";
	$("add-note").disabled = locked();
	renderMarks();
	paint();
}

/** Show `path`. What is unsaved on the page is gone after this: a reader's own action goes through `go`. */
async function openDoc(path, { line, until, find, anchorId } = {}) {
	const doc = await api("GET", `/api/doc?path=${encodeURIComponent(path)}`);
	state.path = path;
	state.active = -1;
	$("doc-note").replaceChildren();
	setUnsaved(false);
	setStatus("");
	const hash = hashOf(path);
	if (location.hash !== hash) history.replaceState(null, "", hash);
	if (find !== undefined) {
		state.find.query = find;
		$("query").value = find;
	}
	showDoc(doc, true);
	renderFiles();
	$("file-list").querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
	if (line) goToLine(line, until);
	else if (anchorId) headingOf(anchorId)?.scrollIntoView();
}

/** The heading a link's `#fragment` names: the renderer prefixes heading ids with `h-`. */
const headingOf = (fragment) => document.getElementById(`h-${fragment.toLowerCase()}`);

function renderContents() {
	$("contents").replaceChildren(
		...state.doc.headings.map((heading) =>
			el(
				"button",
				{
					type: "button",
					class: `heading level-${heading.level}`,
					onclick: () => {
						closeDrawers(); // on a narrow window the contents cover the heading they point at
						document.getElementById(heading.id)?.scrollIntoView();
					},
				},
				el("span", { text: heading.text }),
			),
		),
	);
	if (!state.doc.headings.length) $("contents").append(el("p", { class: "hint", text: "This document has no headings." }));
}

/**
 * Scroll to source line `line`: to the search match on or after it when there is one (no
 * further than line `until`, when given), else to its block.
 */
function goToLine(line, until = Infinity) {
	const hit = state.find.hits.findIndex((h) => {
		const at = linesOf(h.start, h.end)[0];
		return at >= line && at <= until;
	});
	if (hit >= 0) return goToHit(hit);
	const block = [...article.querySelectorAll("[data-l]")].findLast((node) => Number(node.dataset.l) <= line);
	if (!block) return;
	block.scrollIntoView({ block: "center" });
	block.classList.remove("flash");
	void block.offsetWidth;
	block.classList.add("flash");
}

/* Files */

function setCount(path, count) {
	const file = state.files.find((f) => f.path === path);
	if (file && file.annotations !== count) {
		file.annotations = count;
		renderFiles();
	}
}

function renderFiles() {
	const filter = $("file-filter").value.trim().toLowerCase();
	const only = $("only-annotated").checked;
	const shown = state.files.filter((file) => (!filter || file.path.toLowerCase().includes(filter)) && (!only || file.annotations > 0));
	const rows = [];
	let dir = null;
	for (const file of shown) {
		const cut = file.path.lastIndexOf("/");
		const own = cut === -1 ? "" : file.path.slice(0, cut);
		if (own !== dir) {
			dir = own;
			rows.push(el("div", { class: "dir", text: own || "." }));
		}
		rows.push(
			el(
				"button",
				{ type: "button", class: "file", title: file.path, "aria-current": file.path === state.path ? "true" : undefined, onclick: () => go(file.path).catch(report) },
				el("span", { text: file.path.slice(cut + 1) }),
				...(file.annotations ? [el("span", { class: "badge", title: "Annotations in this file", text: String(file.annotations) })] : []),
			),
		);
	}
	if (!rows.length) rows.push(el("p", { class: "hint", text: state.files.length ? "No file matches." : "No markdown files here." }));
	$("file-list").replaceChildren(...rows);
}

async function loadFiles() {
	const listed = await api("GET", "/api/files");
	state.files = listed.files;
	// Done ends a `shiftwork annotate` command; a page the TUI opened has no command to end.
	$("done").hidden = !listed.done;
	renderFiles();
}

/* The selection popover */

function placePopover() {
	if (!state.pending) return;
	const rects = state.pending.range.getClientRects();
	const last = rects[rects.length - 1] ?? state.pending.range.getBoundingClientRect();
	const first = rects[0] ?? last;
	let top = last.bottom + 8;
	if (top + popover.offsetHeight > innerHeight - 8) top = Math.max(8, first.top - popover.offsetHeight - 8);
	popover.style.top = `${top}px`;
	popover.style.left = `${Math.max(8, Math.min(last.left, innerWidth - popover.offsetWidth - 8))}px`;
}

function showPopover([start, end]) {
	state.pending = { start, end, range: rangeOf(start, end) };
	$("pop-note").replaceChildren();
	$("pop-types").hidden = false;
	popover.hidden = false;
	placePopover();
	paint();
}

function hidePopover() {
	if (!state.pending && popover.hidden) return;
	state.pending = null;
	popover.hidden = true;
	$("pop-note").replaceChildren();
	paint();
}

const popoverEditing = () => $("pop-note").childElementCount > 0;

function choose(type) {
	if (!state.pending) return;
	if (locked()) return setStatus(state.ended ? ENDED : "A runner is working this ticket: annotations cannot be saved now.", true);
	const { start, end } = state.pending;
	const make = (note) => {
		const mark = { type, lines: linesOf(start, end), quote: quoteOf(start, end), note, start, end, range: rangeOf(start, end) };
		getSelection().removeAllRanges();
		hidePopover();
		showPane("marks");
		addMark(mark);
	};
	const kind = KINDS[type];
	if (!kind.ask) return make("");
	$("pop-types").hidden = true;
	$("pop-note").replaceChildren(
		editor({
			placeholder: kind.ask,
			required: true,
			before: el("div", { class: `chip tone-${type}`, text: kind.label }),
			onSave: make,
			onCancel: () => {
				getSelection().removeAllRanges();
				hidePopover();
			},
		}),
	);
	placePopover();
	focusEditor($("pop-note"));
}

function findSelection() {
	if (!state.pending) return;
	const query = quoteOf(state.pending.start, state.pending.end).slice(0, 200);
	getSelection().removeAllRanges();
	hidePopover();
	showPane("search");
	revealRight();
	$("query").value = query;
	search(query);
}

function buildPopover() {
	const buttons = Object.entries(KINDS).map(([type, kind]) =>
		el("button", { type: "button", class: `tone-${type}`, title: `${kind.label} (${kind.key})`, onclick: () => choose(type) }, el("span", { text: kind.label }), el("kbd", { text: kind.key })),
	);
	buttons.push(el("button", { type: "button", title: "Find the selection in this file and the others (f)", onclick: findSelection }, el("span", { text: "Find" }), el("kbd", { text: "f" })));
	$("pop-types").replaceChildren(...buttons);
	// A press on the popover must not drop the selection it acts on.
	popover.addEventListener("mousedown", (event) => {
		if (!event.target.closest("textarea")) event.preventDefault();
	});
}

function onSelectionSettled(event) {
	// A note being typed in the popover keeps it; a finished session has nothing to add.
	if (popover.contains(event.target) || popoverEditing() || state.ended || leaveAnswer) return;
	setTimeout(() => {
		const offsets = selectionOffsets();
		if (offsets) showPopover(offsets);
		else hidePopover();
	}, 0);
}

/* Search */

function findInPage(query) {
	const needle = lowerSameLength(squash(query));
	state.find.hits = needle.length >= 2 ? findAll(state.index.lower, needle).map(([start, end]) => ({ start, end, range: rangeOf(start, end) })) : [];
	state.find.current = state.find.hits.length ? 0 : -1;
	paint();
	renderFindNav();
}

function renderFindNav() {
	const { hits, current } = state.find;
	$("find-nav").hidden = hits.length === 0;
	$("find-count").textContent = hits.length ? `${current + 1} of ${hits.length} in the page` : "";
}

function goToHit(index) {
	const { hits } = state.find;
	if (!hits.length) return;
	state.find.current = (index + hits.length) % hits.length;
	paint();
	renderFindNav();
	scrollToRange(hits[state.find.current].range);
}

let searches = 0;
let searchTimer;

function search(query, { wait = 0 } = {}) {
	state.find.query = query;
	findInPage(query);
	if (state.find.hits.length) scrollToRange(state.find.hits[0].range);
	clearTimeout(searchTimer);
	const turn = ++searches;
	state.find.found = null;
	if (squash(query).length < 2) return $("results").replaceChildren(el("p", { class: "hint", text: query ? "Type at least two characters." : "" }));
	const ask = async () => {
		try {
			const found = await api("GET", `/api/search?q=${encodeURIComponent(query)}`);
			if (turn !== searches) return;
			renderResults(found, query);
			// The documents are still being embedded: ask again, the answer gets better.
			if (found.semantic?.state === "indexing") searchTimer = setTimeout(ask, 1500);
		} catch (error) {
			report(error);
		}
	};
	searchTimer = setTimeout(ask, wait);
}

/** What the best matches were ranked by, for their heading. */
function rankedBy(semantic) {
	switch (semantic?.state) {
		case "ready":
			return { text: "by words and meaning", title: `Meaning: ${semantic.model}` };
		case "indexing":
			return { text: `by words · meaning ${semantic.done}/${semantic.total}`, title: `Embedding the documents with ${semantic.model}` };
		case "error":
			return { text: "by words · meaning failed", title: semantic.error };
		default:
			return { text: "by words", title: 'Search by meaning is off: set "embeddings" in .shiftwork/shiftwork.json to turn it on' };
	}
}

function renderResults(found, query) {
	const { results, truncated } = found;
	state.find.found = found;
	const here = results.filter((result) => result.path === state.path);
	const others = results.filter((result) => result.path !== state.path);
	const row = (result, onclick) =>
		el(
			"button",
			{ type: "button", class: "result", onclick },
			el("span", { class: "line", text: `L${result.line}` }),
			el("span", { class: "snippet" }, result.before, el("mark", { text: result.match }), result.after),
		);
	const rows = [];
	const { hits = [], corrected, semantic } = found;
	if (hits.length || semantic) {
		const by = rankedBy(semantic);
		rows.push(el("div", { class: "group", title: by.title, text: `Best matches · ${by.text}` }));
		if (corrected) rows.push(el("p", { class: "hint", text: `Read as: ${corrected}` }));
		if (semantic?.state === "error") rows.push(el("p", { class: "hint", text: `Search by meaning failed: ${semantic.error}` }));
		if (!hits.length) rows.push(el("p", { class: "hint", text: "Nothing close." }));
		for (const hit of hits) {
			const open = () => (hit.path === state.path ? showLine(hit.line, hit.end) : go(hit.path, { line: hit.line, until: hit.end }).catch(report));
			rows.push(
				el(
					"button",
					{ type: "button", class: "result ranked", onclick: open },
					el("span", { class: "where" }, el("span", { class: "path", text: hit.path === state.path ? `L${hit.line}` : `${hit.path}:${hit.line}` }), hit.by === "meaning" ? el("span", { class: "by", text: "meaning", title: "Found by its meaning, not its words" }) : null),
					hit.heading ? el("span", { class: "section", text: hit.heading }) : null,
					el("span", { class: "snippet" }, hit.before, hit.match ? el("mark", { text: hit.match }) : null, hit.after),
				),
			);
		}
	}
	rows.push(el("div", { class: "group", text: `This file · ${here.length}` }));
	for (const result of here) rows.push(row(result, () => showLine(result.line)));
	rows.push(el("div", { class: "group", text: `Other files · ${others.length}${truncated ? "+" : ""}` }));
	let path = null;
	for (const result of others) {
		if (result.path !== path) {
			path = result.path;
			const target = path;
			rows.push(el("button", { type: "button", class: "result-file", text: path, onclick: () => go(target, { find: query, line: 1 }).catch(report) }));
		}
		rows.push(row(result, () => go(result.path, { find: query, line: result.line }).catch(report)));
	}
	if (truncated) rows.push(el("p", { class: "hint", text: "More matches than shown: narrow the search." }));
	$("results").replaceChildren(...rows);
}

/** A place in this file, picked from a list that may cover it on a narrow window. */
function showLine(line, until) {
	closeDrawers();
	goToLine(line, until);
}

/*
 * The side panels on a narrow window. Up to 860px the files and contents are a drawer over the
 * document (`left-open` on the body), and the notes column can be closed (`right-closed`); up to
 * 640px the notes are a drawer too (`right-open`), so the document has the whole width. The
 * classes act only inside those widths (page.css): on a wide window both panels are just there.
 */

const single = matchMedia("(max-width: 640px)");

function sideOpen(side) {
	const body = document.body.classList;
	if (side === "left") return body.contains("left-open");
	return single.matches ? body.contains("right-open") : !body.contains("right-closed");
}

function syncSides() {
	for (const side of ["left", "right"]) $(`show-${side}`).setAttribute("aria-expanded", String(sideOpen(side)));
}

function setSide(side, open, { focus = false } = {}) {
	const body = document.body.classList;
	if (side === "left") body.toggle("left-open", open);
	else if (single.matches) body.toggle("right-open", open);
	else body.toggle("right-closed", !open);
	// One drawer at a time: each covers most of a narrow window.
	if (open) body.remove(side === "left" ? "right-open" : "left-open");
	syncSides();
	if (focus) (open ? $(side).querySelector('[role="tab"][aria-selected="true"]') : $(`show-${side}`))?.focus();
}

/** Close the drawers that cover the document, so what was just picked in one is seen. */
function closeDrawers() {
	document.body.classList.remove("left-open", "right-open");
	syncSides();
}

const drawerOpen = () => document.body.classList.contains("left-open") || (single.matches && document.body.classList.contains("right-open"));

/** Bring the notes and search panel on screen for something that was just put in it. */
function revealRight() {
	if (!sideOpen("right")) setSide("right", true);
}

/* Panes, links, keys */

function showPane(id) {
	const pane = $(id);
	// The panel's tabs only: the row also holds the button that closes the panel on a narrow window.
	for (const tab of pane.parentElement.querySelectorAll(".tabs [data-pane]")) {
		const on = tab.dataset.pane === id;
		tab.setAttribute("aria-selected", String(on));
		$(tab.dataset.pane).hidden = !on;
	}
}

function followLink(event, link) {
	const href = link.getAttribute("href");
	if (/^(?:https?:|mailto:)/i.test(href)) return;
	event.preventDefault();
	if (href.startsWith("#")) return headingOf(decodeURIComponent(href.slice(1)))?.scrollIntoView();
	const url = new URL(href, `http://repo/${state.path.split("/").map(encodeURIComponent).join("/")}`);
	const path = decodeURIComponent(url.pathname.slice(1));
	if (!/\.(?:md|markdown|mdx)$/i.test(path)) return setStatus(`${path} is not a markdown file`, true);
	go(path, { anchorId: decodeURIComponent(url.hash.slice(1)) || undefined }).catch(report);
}

function caretAt(x, y) {
	if (document.caretPositionFromPoint) {
		const position = document.caretPositionFromPoint(x, y);
		return position && { node: position.offsetNode, offset: position.offset };
	}
	const range = document.caretRangeFromPoint?.(x, y);
	return range && { node: range.startContainer, offset: range.startOffset };
}

function onDocClick(event) {
	const link = event.target.closest("a[href]");
	if (link) return followLink(event, link);
	if (!getSelection().isCollapsed) return;
	const position = caretAt(event.clientX, event.clientY);
	if (!position) return;
	let best = -1;
	state.marks.forEach((mark, index) => {
		if (!mark.range?.isPointInRange(position.node, position.offset)) return;
		if (best < 0 || mark.end - mark.start < state.marks[best].end - state.marks[best].start) best = index;
	});
	if (best >= 0) activate(best, { reveal: true });
}

function onKey(event) {
	if (event.metaKey || event.ctrlKey || event.altKey) return;
	const typing = event.target.closest?.("input, textarea, select");
	if (event.key === "Escape") {
		if (leaveAnswer) {
			leaveAnswer("stay");
		} else if (!$("finished").hidden) {
			$("finished").hidden = true;
		} else if (!popover.hidden) {
			getSelection().removeAllRanges();
			hidePopover();
		} else if (drawerOpen()) {
			closeDrawers();
		} else if (typing === $("query")) {
			$("query").value = "";
			search("");
			$("query").blur();
		}
		return;
	}
	// A question on screen takes the keys: none of them reaches the page under it.
	if (typing || leaveAnswer || !$("finished").hidden) return;
	if (event.key === "/") {
		event.preventDefault();
		showPane("search");
		revealRight();
		$("query").focus();
		$("query").select();
		return;
	}
	if (!state.pending || popoverEditing()) return;
	const key = event.key.toLowerCase();
	if (key === "f") {
		event.preventDefault();
		return findSelection();
	}
	const type = Object.keys(KINDS).find((name) => KINDS[name].key === key);
	if (type) {
		event.preventDefault();
		choose(type);
	}
}

function addDocumentNote() {
	let type = "comment";
	const kinds = el(
		"div",
		{ class: "kinds" },
		...["comment", "question"].map((name) => {
			const radio = el("input", { type: "radio", name: "doc-note-kind", value: name, checked: name === type });
			radio.addEventListener("change", () => {
				type = name;
			});
			return el("label", {}, radio, ` ${KINDS[name].label}`);
		}),
	);
	const close = () => $("doc-note").replaceChildren();
	$("doc-note").replaceChildren(
		editor({
			placeholder: "A note on the whole document",
			required: true,
			before: kinds,
			onSave: (note) => {
				close();
				addMark({ type, lines: null, quote: "", note, start: null, end: null, range: null });
			},
			onCancel: close,
		}),
	);
	focusEditor($("doc-note"));
}

/** Pick up what changed on disk while the tab was away (an agent's edits, a shift's report). */
async function refresh() {
	// Never under the reader's hands: not while a note is open or typed, nor over marks that are not saved yet.
	if (state.ended || !state.path || state.editing || state.pending || state.unsaved || drafts().length || $("doc-note").childElementCount) return;
	try {
		const doc = await api("GET", `/api/doc?path=${encodeURIComponent(state.path)}`);
		if (doc.hash !== state.doc.hash || doc.claimedBy !== state.doc.claimedBy) showDoc(doc, false);
		await loadFiles();
	} catch {
		// The server is gone or the file moved: the next action says so.
	}
}

const report = (error) => setStatus(error.message, true);

/** The document the address names: `#/path/to/file.md`, with `?L=<line>` after it for a place in it. */
const pathFromHash = () =>
	location.hash.startsWith("#/")
		? location.hash
				.slice(2)
				.split("?")[0]
				.split("/")
				.map((part) => decodeURIComponent(part))
				.join("/")
		: null;

const lineFromHash = () => Number(new URLSearchParams(location.hash.split("?")[1] ?? "").get("L")) || undefined;

async function start() {
	buildPopover();
	for (const tab of document.querySelectorAll(".tabs [data-pane]")) tab.addEventListener("click", () => showPane(tab.dataset.pane));
	$("file-filter").addEventListener("input", renderFiles);
	$("only-annotated").addEventListener("change", renderFiles);
	$("query").addEventListener("input", () => search($("query").value, { wait: 200 }));
	$("query").addEventListener("keydown", (event) => {
		if (event.key === "Enter") goToHit(state.find.current + (event.shiftKey ? -1 : 1));
	});
	$("find-prev").addEventListener("click", () => goToHit(state.find.current - 1));
	$("find-next").addEventListener("click", () => goToHit(state.find.current + 1));
	$("add-note").addEventListener("click", addDocumentNote);
	$("copy").addEventListener("click", copyAnnotations);
	$("retry").addEventListener("click", () => {
		if (state.path && state.doc) save();
	});
	$("done").addEventListener("click", () => finish().catch(report));
	$("finished-back").addEventListener("click", () => {
		$("finished").hidden = true;
	});
	$("finished-copy").addEventListener("click", () => {
		copyText(state.ended.text).then(
			() => ($("finished-copied").textContent = "Copied."),
			() => ($("finished-copied").textContent = "Could not copy here: the command printed the same text in its terminal."),
		);
	});
	for (const answer of ["save", "discard", "stay"]) $(`leave-${answer}`).addEventListener("click", () => leaveAnswer?.(answer));
	for (const side of ["left", "right"]) $(`show-${side}`).addEventListener("click", () => setSide(side, !sideOpen(side), { focus: true }));
	for (const button of document.querySelectorAll(".close-side")) button.addEventListener("click", () => setSide(button.dataset.side, false, { focus: true }));
	$("scrim").addEventListener("click", closeDrawers);
	single.addEventListener("change", syncSides);
	syncSides();
	// Closing or reloading the tab is leaving too: the browser asks while something is unsaved.
	addEventListener("beforeunload", (event) => {
		if (state.ended || (!state.unsaved && !drafts().length)) return;
		event.preventDefault();
		event.returnValue = "";
	});
	article.addEventListener("click", onDocClick);
	document.addEventListener("mouseup", onSelectionSettled);
	document.addEventListener("keyup", (event) => {
		if (event.shiftKey || event.key === "Shift") onSelectionSettled(event);
	});
	document.addEventListener("keydown", onKey);
	scroller.addEventListener("scroll", placePopover, { passive: true });
	addEventListener("resize", placePopover);
	addEventListener("focus", refresh);
	addEventListener("hashchange", () => {
		const path = pathFromHash();
		const line = lineFromHash();
		if (path && (path !== state.path || line)) go(path, { line }).catch(report);
	});

	await loadFiles();
	const path = pathFromHash() ?? state.files.find((file) => file.annotations)?.path ?? state.files[0]?.path;
	if (!path) return setStatus("No markdown files here.");
	await openDoc(path, { line: lineFromHash() });
	if (!window.CSS?.highlights) setStatus("This browser does not paint marks in the text; they are listed on the right.");
}

start().catch(report);
