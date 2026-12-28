#!/usr/bin/env node
/**
 * search-delegate.js — PreToolUse hook (matcher: Grep|Glob|Bash|Agent|Task)
 * Counts searches the MAIN thread runs itself during one user prompt and pushes
 * the rest to Explore (which model-router.js pins to Haiku):
 *   1-2 pass, 3-5 nudge (additionalContext), 6+ deny. Agent/Task dispatch resets.
 * Subagents (agent_id set) are never counted. Read/Edit/Write/MCP never matched.
 * A worker of a running /oversee run gets the nudge where others get the deny: it has no one to ask.
 * SEARCH_DELEGATE_MODE=off|nudge|block (default block; nudge never denies).
 * Fail-open: any error -> exit 0, no output.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");

const STATE_DIR = path.join(os.homedir(), ".claude", "cache", "search-delegate");
// Same override as the oversee skill's marker.py.
const OVERSEE_DIR = process.env.OVERSEE_STATE_DIR || path.join(os.homedir(), ".claude", "state", "oversee");
const NUDGE_AT = 3;
const DENY_AT = 6;
// Bash counts when any chained step (split on ; && || newline) is a search command,
// optionally behind VAR=value prefixes. Pipe stages are not split: `ps | grep x`
// filters output, it is not a file search.
const SEARCH_STEP = /^\s*(?:[A-Za-z_]\w*=\S*\s+)*(grep|rg|find|fd|ag|ack)\s/;
// A non-recursive grep/rg whose every path operand is an existing regular file (or a file an
// earlier chained step downloads with `curl -o f`) is a targeted read of a known file, not a search.
// A word is a run of quoted parts and bare characters (`--regexp="a b"` stays one word); a stray
// unmatched quote is kept as a plain character.
const words = (s) => s.match(/(?:'[^']*'|"(?:[^"\\]|\\.)*"|[^\s'"]|['"])+/g) || [];
const unquote = (w) => w.replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"/gs, (_, a, b) => (a !== undefined ? a : b));
// Pipe stages, split on | outside quotes and not after a backslash (`grep -e 'a|b' f` keeps its pattern).
function pipeStages(step) {
  const out = [];
  let q = null, start = 0;
  for (let i = 0; i < step.length; i++) {
    const c = step[i];
    if (c === "\\" && q !== "'") { i++; continue; }
    if (q) { if (c === q) q = null; continue; }
    if (c === "'" || c === '"') q = c;
    else if (c === "|") { out.push(step.slice(start, i)); start = i + 1; }
  }
  out.push(step.slice(start));
  return out;
}
const resolveIn = (cwd, p) => path.resolve(cwd || process.cwd(), unquote(p).replace(/^~(?=\/)/, os.homedir()));
const isFile = (f) => { try { return fs.statSync(f).isFile(); } catch (_) { return false; } };
// Short flags that take a value (-A 8, -g GLOB, -m5, -t TYPE); every other letter is a plain flag.
// grep -r/-R means recursive; for rg, -r is --replace (takes a value) and recursion is the default.
// ponytail: fixed letter lists; a value-taking flag missing here makes its value look like a path,
// which fails toward counting.
const VALUE_SHORT = { grep: "ABCDdefm", rg: "ABCEefgjMmrTt" };
function knownFileGrep(step, cwd, written = new Set()) {
  const m = /^\s*(?:[A-Za-z_]\w*=\S*\s+)*(grep|rg)\s+(.*)$/s.exec(pipeStages(step)[0]);
  if (!m) return false;
  const tool = m[1], valueShort = VALUE_SHORT[tool];
  const toks = words(m[2].trim());
  if (toks.includes("--recursive") || toks.includes("--files")) return false; // rg --files lists a tree, no pattern
  // -e PATTERN / -f FILE: the next word is the option's value, never a search path;
  // an -f value must itself be a file. With either present, every other operand is a path.
  const operands = [];
  let patternGiven = false;
  // Forms: -e V, -f V, --regexp V, --file V, --regexp=V, --file=V, and short clusters (-ne V, -nefoo).
  const known = (f) => isFile(f) || (written.has(f) && !fs.existsSync(f)); // a download onto a dir fails
  const fileOk = (v) => known(resolveIn(cwd, v));
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (/^\d*[<>]/.test(t)) { if (/^\d*[<>]+&?$/.test(t)) i++; continue; } // 2>/dev/null, > out: a redirect, not an operand
    if (t === "--") { // after --, every word is an operand, except redirects
      for (let k = i + 1; k < toks.length; k++) {
        if (/^\d*[<>]/.test(toks[k])) { if (/^\d*[<>]+&?$/.test(toks[k])) k++; } else operands.push(toks[k]);
      }
      break;
    }
    let opt = null, val;
    if (t === "--regexp" || t === "--file") { opt = t === "--file" ? "f" : "e"; val = toks[++i]; }
    else if (/^--(regexp|file)=/.test(t)) { opt = t.startsWith("--file=") ? "f" : "e"; val = t.slice(t.indexOf("=") + 1); }
    else if (/^-[a-zA-Z]/.test(t) && !t.startsWith("--")) {
      // Walk the short cluster: plain flags, then at most one value-taking letter whose value is
      // the rest of the word (or the next word).
      for (let j = 1; j < t.length; j++) {
        const L = t[j];
        if (tool === "grep" && (L === "r" || L === "R")) return false;
        if (L === "e" || L === "f") { opt = L; val = j + 1 < t.length ? t.slice(j + 1) : toks[++i]; break; }
        if (valueShort.includes(L)) { if (j + 1 === t.length) i++; break; } // -A 8, -g GLOB, -m5: skip the value
      }
    }
    if (opt) {
      patternGiven = true;
      if (val === undefined || (opt === "f" && !fileOk(val))) return false;
    } else if (!t.startsWith("-")) operands.push(t);
  }
  const paths = patternGiven ? operands : operands.slice(1);
  if (!paths.length) return false;
  return paths.every((p) => known(resolveIn(cwd, p)));
}
// Files a step downloads: `curl -o f` / `--output f` / `--output=f`.
function writtenBy(step, cwd) {
  const out = [];
  const ws = words(step);
  if (ws.some((w) => /(?:^|\/)curl$/.test(w))) {
    for (let i = 0; i < ws.length; i++) {
      if ((ws[i] === "-o" || ws[i] === "--output") && ws[i + 1]) out.push(ws[i + 1]);
      else if (ws[i].startsWith("--output=")) out.push(ws[i].slice(9));
    }
  }
  return out.map((p) => resolveIn(cwd, p));
}
// A search piped into jq / python / node / uniq -c (or find -exec jq|python) is the file-list
// half of a counting job over data, not a hunt for code: not counted (2026-12-04 hook audit:
// jq/python transcript counts tripped the 6-search deny).
const COUNTING_STAGE = /^\s*(?:xargs\s+(?:-\S+\s+)*)?(?:\S*\/)?(?:jq|python3?|node)\b|^\s*uniq\s+(?:-\S+\s+)*-c\b/;
const countingJob = (step) =>
  pipeStages(step).slice(1).some((s) => COUNTING_STAGE.test(s)) || /\s-exec\s+(?:\S*\/)?(?:jq|python3?|node)\b/.test(step);
// ponytail: plain split, ignores quoting; a `;` inside a quoted arg can over-split.
function isBashSearch(cmd, cwd) {
  const written = new Set();
  return cmd.split(/;|&&|\|\||\n/).some((step) => {
    const hit = SEARCH_STEP.test(step) && !knownFileGrep(step, cwd, written) && !countingJob(step);
    for (const f of writtenBy(step, cwd)) written.add(f);
    return hit;
  });
}

const NUDGE =
  "3+ searches this turn. Hand remaining search to Explore (runs on Haiku). Read known files directly.";
const DENY =
  "6+ searches this turn on the main thread. Dispatch an Explore agent for the remaining search " +
  "(runs on Haiku; say \"very thorough\" for a hard one). Read still allowed for known files. " +
  "Kill switch: SEARCH_DELEGATE_MODE=nudge or off.";

function isSearch(input) {
  const t = input.tool_name;
  if (t === "Grep" || t === "Glob") return true;
  if (t === "Bash") return isBashSearch(String((input.tool_input || {}).command || ""), input.cwd);
  return false;
}

// Read only when a deny would fire. Any read or shape error leaves that run out, so the deny stands.
function isOverseenWorker(session) {
  let names = [];
  try { names = fs.readdirSync(OVERSEE_DIR); } catch (_) { return false; }
  return names.some((name) => {
    if (!name.endsWith(".json")) return false;
    try {
      const run = JSON.parse(fs.readFileSync(path.join(OVERSEE_DIR, name), "utf8"));
      return run.status === "running" && run.workers.some((w) => w.session === session);
    } catch (_) { return false; }
  });
}

// Parallel tool calls run this hook concurrently for one session: hold an O_EXCL lock around the
// read-increment-write so two searches cannot both read count 4 and both pass. Stale lock (>2 s,
// a crashed run) is broken; no lock within ~300 ms -> fail open without counting.
function withLock(file, fn) {
  const lock = file + ".lock";
  fs.mkdirSync(STATE_DIR, { recursive: true });
  // ponytail: stale-lock breaking can race (two contenders both see the same stale lock); the
  // cost is one overlapping count update after a crashed run, never a crash or a hang.
  for (let i = 0; i < 60; i++) {
    try {
      fs.closeSync(fs.openSync(lock, "wx"));
      try { return fn(); } finally { try { fs.unlinkSync(lock); } catch (_) {} }
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 2000) fs.unlinkSync(lock); } catch (_) {}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  return null;
}

function run(input, mode) {
  if (mode === "off" || input.agent_id || !input.session_id) return null;
  const file = path.join(STATE_DIR, path.basename(String(input.session_id)) + ".json");
  return withLock(file, () => runLocked(input, mode, file));
}

function runLocked(input, mode, file) {
  let st = {};
  try { st = JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) {}
  // New prompt = fresh count. The UserPromptSubmit hook is the sure boundary;
  // a changed prompt_id (when the payload has one) is a second signal.
  const isNewPrompt = input.hook_event_name === "UserPromptSubmit";
  if (isNewPrompt || typeof st.n !== "number" || st.prompt_id !== input.prompt_id) st = { prompt_id: input.prompt_id, n: 0, after_explore: false };
  if (isNewPrompt) {
    save(file, st);
    return null;
  }

  const t = input.tool_name;
  if (t === "Agent" || t === "Task") {
    st.n = 0;
    if ((input.tool_input || {}).subagent_type === "Explore") st.after_explore = true;
    save(file, st);
    return null;
  }
  if (!isSearch(input)) return null;

  st.n += 1;
  save(file, st);
  const verdict = st.n >= DENY_AT && mode !== "nudge" ? "deny" : st.n >= NUDGE_AT ? "nudge" : "pass";

  if (verdict === "deny" && !isOverseenWorker(input.session_id)) {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: DENY } };
  }
  if (verdict !== "pass") {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: NUDGE } };
  }
  return null;
}

function save(file, st) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(st));
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (raw += d));
process.stdin.on("end", () => {
  try {
    const out = run(JSON.parse(raw), (process.env.SEARCH_DELEGATE_MODE || "block").toLowerCase());
    if (out) process.stdout.write(JSON.stringify(out));
  } catch (_) { /* fail-open */ }
  process.exit(0);
});
process.stdin.on("error", () => process.exit(0));
