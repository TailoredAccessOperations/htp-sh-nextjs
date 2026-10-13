/* htp.sh — carrier tty + python3 front-end.
 * Output is DOM-only (textContent / createElement); no innerHTML anywhere.
 * Depends (optionally) on window.HTPPython from /js/py-shell.js.
 * Public API: window.HTPTerminal { exec, reboot, writeRaw, prompt, focus, clear }
 */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const term = $("terminal");
  const wrap = $("term-wrap");
  const input = $("cmd");
  const form = $("term-form");
  if (!term || !input) {
    if (term || input) console.warn("[htp terminal] markup incomplete; shell disabled");
    return;
  }

  const motionQuery = matchMedia("(prefers-reduced-motion: reduce)");
  const reducedMotion = () => motionQuery.matches;
  const MAX_NODES = 4000; // scrollback cap so long sessions don't leak DOM
  const HISTORY_KEY = "htp.term.history.v1";
  const HISTORY_MAX = 100;
  const SHELL_PROMPT = "master@htp.sh:~$";

  /* ---------- tiny rich-text model: [cls, text] segments, never HTML ---------- */
  const seg = (cls, text) => ({ cls, text });
  const t = (text) => seg("", text);
  const line = (...parts) => parts.concat(t("\n"));

  const PAGES = {
    home: "/",
    resources: "/#resources",
    money: "/money.html",
    lulz: "/lulz/",
    leet: "/1.3.3.7",
    madmonero: "/x.ai/MadMonero",
    bitcoin: "/bitcoin.pdf",
    osint: "/osint/",
    love: "/love.html",
    malware: "/malware.html",
  };

  const RESOURCES = [
    ["/x.ai/MadMonero", "MadMonero raw feed (text/plain)"],
    ["https://ai.htp.sh/v1", "AI gateway (Cloudflare Access)"],
    ["https://github.com/TailoredAccessOperations", "GitHub — TailoredAccessOperations"],
    ["/lulz/", "Lulz stair"],
    ["/money.html", "Money board"],
    ["/bitcoin.pdf", "bitcoin.pdf — the whitepaper"],
  ];

  const DISCONNECT = [seg("gray", "[DISCONNECT]"), t("\nCarrier lost. Good choice.")];

  /** Static responses. Values: string | segment[] */
  const CMDS = {
    whoami: "nobody\nliterally.",
    id: "uid=1337(elite) gid=0(root) groups=0(root),1(bin),666(blackhat),31337(leethe)",
    "uname -a": "Linux htp.sh 6.6.6-htp #1 SMP PREEMPT Thu Oct 13 1987 i686 GNU/Linux\nUp 1337 days, 13:37, 1 user, load average: 0.00, 0.00, 0.00",
    ls: "bin  boot  dev  etc  home  lib  mnt  proc  root  sbin  tmp  usr  var\nflag.txt  backdoor.exe  nsa_keylogger.ko  resources.txt",
    pwd: "/home/nobody (you wish it was /root)",
    "cat flag.txt": "flag{y0u_4r3_n0t_3l1t3_l0l_jk_w3lc0m3}",
    "cat resources.txt": null, // dynamic → resources
    "cat backdoor.exe": "MZ\u0090... nah. It's a JPEG of a cat. Lulz.",
    "cat nsa_keylogger.ko": "insmod: ERROR: could not insert module: Operation not permitted (and not real)",
    sudo: "sudo: command not found... because you don't have permission, meatbag.",
    root: "Nice try, skid.",
    2600: [t("☎ 2600 Hz tone engaged ☎\n"), seg("blink red", "TRUNK SEIZED — ALL CIRCUITS BUSY — ROUTING TO FBI TIP LINE")],
    phreak: "Old-school. Respect.\nWelcome, Captain Crunch.\nHere's your free call: 1-800-OWN-ED",
    hackers: [
      seg("gray", "<BL4D3>"), t(" What do you want?\n"),
      seg("cyan", "<CRASH_0V3RR1D3>"), t(" We come in peace?\n"),
      seg("red", "<AC1D_BURN>"), t(" We need your help.\n"),
      seg("green", "<R4Z0R>"), t(" She's buff. Ballsy.\n"),
      seg("gray", "<BL4D3>"), t(" Let's keep her.\n"),
      seg("green", "<R4Z0R>"), t(" Waste the dude.\n"),
      seg("red", "<AC1D_BURN>"), t(" Help us overload the Gibson!\n"),
      seg("green", "<R4Z0R>"), t(" Hackers of the World, Unite!"),
    ],
    nuke: "Launching ICBM in 3... 2... 1...\nJust kidding. Or am I?",
    defcon: [t("DEFCON 1 — ALL SYSTEMS ARMED\n"), seg("blink red", "NORAD reports inbound warheads from 127.0.0.1")],
    master: "master@htp.sh: Permission denied... and you're ugly.",
    warez: "Warez? In 2026? Go touch grass.",
    lulz: "We do it for the lulz. Logic > loud. Masks on, brains on.",
    expect: "We are Anonymous (lab edition). We do not forgive bad TLS. We do not forget to patch. Expect us.",
    ping: "PONG. 0.1337 ms. The carrier is alive.",
    ghost: "boo. 👻  (scroll up to 0x539 — it shape-shifts)",
    q: DISCONNECT,
    exit: DISCONNECT,
    logout: DISCONNECT,
  };

  const HELP = [
    seg("cyan", "carrier tty — commands\n"),
    t("  help  man <cmd>  whoami  id  pwd  uname -a  ls  cat <file>  date  echo <txt>\n"),
    t("  history  clear  resources  feed  open <page>  pages  ping  lulz  expect  ghost\n"),
    t("  sudo  root  2600  phreak  hackers  nuke  defcon  warez  master  exit | q\n"),
    t("  python | py  → python3 REPL      (in python: type shell to come back)\n"),
    seg("gray", "keys: Tab complete · ↑/↓ history · Ctrl+L clear · Ctrl+C cancel · Esc leave prompt"),
  ];

  const MAN = {
    feed: "feed [n] — print the first n (default 12) lines of the live MadMonero raw feed.",
    open: "open <page> — navigate. pages: " + Object.keys(PAGES).join(", "),
    echo: "echo <text> — prints text. Rendered as text; your <script> stays a string.",
    history: "history [-c] — list or clear command history (kept in localStorage).",
    python: "python — switch to the in-page python3 interpreter. No network, step-limited.",
    resources: "resources — curated links (same list as the Loot table).",
  };

  const INSULTS = ["Access denied.", "GTFO", "You are not 0x539.", "Nice try.", "l0l no", "Go away.", "Logging attempt #42069", "command not found (but your vibe was)"];

  /* ---------- state ---------- */
  let busy = false;
  let disconnected = false;
  let cursorEl = null;
  const history = loadHistory();
  let histIdx = history.length;
  let draft = "";

  function loadHistory() {
    try {
      const v = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
      return Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(-HISTORY_MAX) : [];
    } catch {
      return [];
    }
  }
  function saveHistory() {
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(-HISTORY_MAX))); } catch { /* private mode */ }
  }
  function pushHistory(cmd) {
    if (!cmd || history[history.length - 1] === cmd) { histIdx = history.length; return; }
    history.push(cmd);
    if (history.length > HISTORY_MAX) history.splice(0, history.length - HISTORY_MAX);
    histIdx = history.length;
    saveHistory();
  }

  /* ---------- output ---------- */
  const scrollBottom = () => requestAnimationFrame(() => { term.scrollTop = term.scrollHeight; });

  function trim() {
    while (term.childNodes.length > MAX_NODES) term.removeChild(term.firstChild);
  }
  function dropCursor() {
    if (cursorEl) cursorEl.remove();
    cursorEl = null;
  }
  function showCursor() {
    dropCursor();
    cursorEl = document.createElement("span");
    cursorEl.className = "cursor";
    cursorEl.setAttribute("aria-hidden", "true");
    cursorEl.textContent = " ";
    term.appendChild(cursorEl);
  }
  function appendText(text, cls) {
    if (text == null || text === "") return;
    const parts = String(text).split("\n");
    const frag = document.createDocumentFragment();
    const target = cls ? document.createElement("span") : frag;
    if (cls) target.className = cls;
    parts.forEach((p, i) => {
      if (p) target.appendChild(document.createTextNode(p));
      if (i < parts.length - 1) target.appendChild(document.createElement("br"));
    });
    if (cls) frag.appendChild(target);
    term.appendChild(frag);
  }
  function write(content) {
    dropCursor();
    if (Array.isArray(content)) content.forEach((s) => appendText(s.text, s.cls));
    else appendText(content);
    trim();
    scrollBottom();
  }
  function writeLink(href, label) {
    dropCursor();
    const a = document.createElement("a");
    a.href = href;
    a.textContent = label;
    a.className = "term-link";
    if (/^https?:/i.test(href)) { a.target = "_blank"; a.rel = "noopener noreferrer"; }
    term.appendChild(a);
  }

  /** Typewriter for plain strings; instant for segments or reduced motion. */
  function typeOut(content) {
    return new Promise((resolve) => {
      if (reducedMotion() || typeof content !== "string" || content.length > 600) {
        write(content);
        write("\n");
        return resolve();
      }
      dropCursor();
      let i = 0;
      const tick = () => {
        if (i >= content.length) { write("\n"); return resolve(); }
        const next = Math.min(i + 4, content.length);
        appendText(content.slice(i, next));
        i = next;
        scrollBottom();
        setTimeout(tick, 6);
      };
      tick();
    });
  }

  /* ---------- prompt / banner ---------- */
  const py = () => window.HTPPython || null;
  const inPython = () => { const a = py(); return !!(a && a.mode !== "shell"); };

  function setPromptLabel() {
    const label = $("term-prompt");
    const a = py();
    const text = inPython() ? (a.pending() ? "..." : ">>>") : SHELL_PROMPT;
    if (label) label.textContent = text;
    input.setAttribute("aria-label", inPython() ? "Python prompt" : "Shell prompt");
  }
  function promptLine() {
    setPromptLabel();
    input.value = "";
    showCursor();
    scrollBottom();
  }

  function bootBanner() {
    term.replaceChildren();
    disconnected = false;
    input.disabled = false;
    const modeEl = $("term-mode");
    const a = py();
    if (a && inPython()) {
      if (modeEl) modeEl.textContent = "repl.py";
      write(a.banner());
    } else {
      if (modeEl) modeEl.textContent = "tty1";
      write([
        seg("blink yellow", "⚡ HTP.SH – PRIVATE PROPERTY – TRESPASSERS WILL BE LULZED ⚡\n"),
        seg("red", "CARRIER DETECTED — 33600 bps — WELCOME TO HELL\n"),
        seg("cyan", "⚡ HTP.SH – LulzBoat ⚡ — SHENRON\n"),
        seg("gray", "type help · python for python3 · Ctrl+D disconnect · logs are real\n"),
      ]);
    }
    promptLine();
  }

  /* ---------- dynamic commands ---------- */
  async function cmdFeed(arg) {
    const n = Math.min(Math.max(parseInt(arg, 10) || 12, 1), 80);
    write([seg("gray", "GET /x.ai/MadMonero …\n")]);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 6000);
    try {
      const res = await fetch("/x.ai/MadMonero", { signal: ctl.signal, headers: { accept: "text/plain" } });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const body = await res.text();
      const lines = body.split("\n").filter((l) => l.trim()).slice(0, n);
      write(lines.join("\n") + "\n");
      write([seg("gray", "… full feed: "), ]);
      writeLink("/x.ai/MadMonero", "/x.ai/MadMonero");
      write("\n");
    } catch (e) {
      write([seg("red", "feed: " + (e.name === "AbortError" ? "timed out" : e.message) + " (it only exists on live htp.sh)\n")]);
    } finally {
      clearTimeout(timer);
    }
  }

  function cmdResources() {
    write([seg("cyan", "loot table:\n")]);
    RESOURCES.forEach(([href, label]) => {
      write("  ");
      writeLink(href, label);
      write("\n");
    });
  }

  function cmdOpen(arg) {
    const key = (arg || "").trim().toLowerCase();
    const href = PAGES[key];
    if (!href) {
      write("open: unknown page. try: " + Object.keys(PAGES).join(" ") + "\n");
      return;
    }
    write([seg("green", "→ " + href + "\n")]);
    if (href.startsWith("/#")) {
      const target = document.querySelector(href.slice(1));
      if (target) { target.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth" }); return; }
    }
    setTimeout(() => { location.href = href; }, reducedMotion() ? 0 : 250);
  }

  function cmdHistory(arg) {
    if (arg === "-c") {
      history.length = 0;
      histIdx = 0;
      saveHistory();
      write("history cleared\n");
      return;
    }
    write(history.map((h, i) => String(i + 1).padStart(4) + "  " + h).join("\n") + (history.length ? "\n" : ""));
  }

  /* ---------- dispatcher ---------- */
  async function runShell(raw) {
    const typed = raw.trim();
    const low = typed.toLowerCase();
    const [head, ...rest] = low.split(/\s+/);
    const argRaw = typed.slice(head.length).trim();

    if (!typed) return;
    if (low === "python" || low === "py" || low === "python3") {
      const a = py();
      if (!a) { write("python: interpreter failed to load\n"); return; }
      a.setMode("python");
      bootBanner();
      return "rebooted";
    }
    if (low === "clear") { bootBanner(); return "rebooted"; }
    if (low === "help" || low === "?") { write(HELP); write("\n"); return; }
    if (head === "man") { write((MAN[rest[0]] || (rest[0] ? "No manual entry for " + rest[0] : "What manual page do you want?")) + "\n"); return; }
    if (head === "echo") { write(argRaw + "\n"); return; }
    if (low === "date") { write(new Date().toString() + "\n"); return; }
    if (head === "history") { cmdHistory(rest[0]); return; }
    if (low === "resources" || low === "cat resources.txt" || low === "loot") { cmdResources(); return; }
    if (head === "feed" || low === "madmonero") { await cmdFeed(rest[0]); return; }
    if (low === "pages") { write(Object.entries(PAGES).map(([k, v]) => "  " + k.padEnd(10) + v).join("\n") + "\n"); return; }
    if (head === "open" || head === "cd") { cmdOpen(rest[0]); return; }

    let out = Object.prototype.hasOwnProperty.call(CMDS, low) ? CMDS[low] : null;
    if (/\b(fuck|shit|bitch)\b/i.test(low)) {
      out = "TRACE PROGRAM INITIATED — YOUR ISP HAS BEEN NOTIFIED\nSending your coordinates to local authorities... (jk. language.)";
    }
    if (out == null) {
      out = head + ": " + INSULTS[(Math.random() * INSULTS.length) | 0];
    }
    await typeOut(out);
    if (out === DISCONNECT) disconnect(false);
  }

  function runPython(raw) {
    const a = py();
    const typed = raw.replace(/\s+$/, "");
    write((a.pending() ? "... " : ">>> ") + typed + "\n");
    if (typed === "shell" || typed === "exit()" || typed === "quit()") {
      a.resetBuffer();
      a.setMode("shell");
      bootBanner();
      return "rebooted";
    }
    if (typed === "clear") { a.resetBuffer(); bootBanner(); return "rebooted"; }
    let res;
    try {
      res = a.pushLine(typed);
    } catch (e) {
      a.resetBuffer();
      res = { output: "", error: "InternalError: " + (e && e.message ? e.message : String(e)) };
    }
    if (res.incomplete) return;
    if (res.output) write(res.output.endsWith("\n") ? res.output : res.output + "\n");
    if (res.error) write([seg("red", res.error.endsWith("\n") ? res.error : res.error + "\n")]);
  }

  async function exec(raw) {
    if (busy) return;
    if (disconnected) bootBanner();
    busy = true;
    wrap && wrap.setAttribute("aria-busy", "true");
    try {
      const value = String(raw == null ? "" : raw);
      pushHistory(value.trim());
      let r;
      if (inPython()) r = runPython(value);
      else {
        write(SHELL_PROMPT + " " + value.trim() + "\n");
        r = await runShell(value);
      }
      if (r !== "rebooted" && !disconnected) promptLine();
    } catch (e) {
      console.error("[htp terminal]", e);
      write([seg("red", "kernel panic (not really): " + (e && e.message ? e.message : e) + "\n")]);
      promptLine();
    } finally {
      busy = false;
      wrap && wrap.removeAttribute("aria-busy");
    }
  }

  function disconnect(echo = true) {
    if (echo) write(DISCONNECT), write("\n");
    disconnected = true;
    dropCursor();
    const label = $("term-prompt");
    if (label) label.textContent = "[no carrier]";
    input.value = "";
    input.placeholder = "press Enter to redial";
  }

  /* ---------- completion ---------- */
  function completions(cur) {
    if (inPython()) return py().complete(cur);
    const names = new Set([...Object.keys(CMDS), "help", "man", "echo", "date", "history", "resources", "feed", "open", "pages", "clear", "python"]);
    const low = cur.toLowerCase();
    if (low.startsWith("open ")) return Object.keys(PAGES).filter((k) => k.startsWith(low.slice(5))).map((k) => "open " + k);
    return [...names].filter((k) => k.startsWith(low.trim())).sort();
  }

  /* ---------- input wiring ---------- */
  input.addEventListener("keydown", (e) => {
    const { key } = e;
    if (busy && key === "Enter") { e.preventDefault(); return; }

    // Tab completes only when there's something to complete; otherwise focus moves on (no keyboard trap).
    if (key === "Tab" && !e.shiftKey && input.value.trim()) {
      e.preventDefault();
      const hits = completions(input.value);
      if (hits.length === 1) input.value = hits[0];
      else if (hits.length > 1) { write(hits.join("  ") + "\n"); showCursor(); }
      return;
    }
    if (key === "Enter") {
      e.preventDefault();
      const v = input.value;
      input.value = "";
      input.placeholder = "";
      if (disconnected) { bootBanner(); return; }
      exec(v);
      return;
    }
    if (key === "ArrowUp") {
      if (!history.length) return;
      e.preventDefault();
      if (histIdx === history.length) draft = input.value;
      histIdx = Math.max(0, histIdx - 1);
      input.value = history[histIdx] || "";
      return;
    }
    if (key === "ArrowDown") {
      e.preventDefault();
      if (histIdx < history.length - 1) { histIdx++; input.value = history[histIdx]; }
      else { histIdx = history.length; input.value = draft; }
      return;
    }
    if (key === "Escape") { input.blur(); return; }
    if (e.ctrlKey && !e.metaKey && !e.altKey) {
      const k = key.toLowerCase();
      if (k === "l") { e.preventDefault(); bootBanner(); return; }
      if (k === "c" && input.selectionStart === input.selectionEnd) { // with a selection, let copy work
        e.preventDefault();
        if (py()) py().resetBuffer();
        write("^C\n");
        promptLine();
        return;
      }
      if (k === "d") { e.preventDefault(); disconnect(true); }
    }
  });
  if (form) form.addEventListener("submit", (e) => e.preventDefault());

  // Click on the scrollback focuses the prompt — unless the user is selecting text or hit a control.
  if (wrap) {
    wrap.addEventListener("click", (e) => {
      const tgt = e.target;
      if (!tgt || tgt === input) return;
      if (tgt.closest && tgt.closest("textarea, button, a, input, label, select, .py-editor")) return;
      const sel = window.getSelection && window.getSelection();
      if (sel && String(sel)) return;
      focus();
    });
  }

  function focus() {
    try { input.focus({ preventScroll: true }); } catch { input.focus(); }
  }

  // Ghost crew "SHELL MOVES" buttons (rendered by htp-app.js) — delegated, no synthetic key events.
  document.addEventListener("click", (e) => {
    const b = e.target && e.target.closest && e.target.closest(".ghost-cmd[data-cmd]");
    if (!b) return;
    e.preventDefault();
    const a = py();
    if (a && a.mode !== "shell") a.setMode("shell");
    if (wrap) wrap.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "center" });
    exec(b.dataset.cmd || "");
    focus();
  });

  // Music link (was in htp-app.js terminal block)
  const music = $("music-link");
  const bgm = $("bgmusic");
  if (music && bgm) {
    music.addEventListener("click", (e) => {
      e.preventDefault();
      bgm.volume = 0.45;
      if (bgm.paused) bgm.play().catch(() => {});
      else bgm.pause();
    });
  }

  /* ---------- boot ---------- */
  term.setAttribute("role", "log");
  term.setAttribute("aria-live", "polite");
  term.setAttribute("aria-relevant", "additions");
  term.setAttribute("aria-label", "Terminal output");
  const staticTerm = $("terminal-static");
  if (staticTerm) staticTerm.hidden = true;

  window.HTPTerminal = {
    exec,
    reboot: bootBanner,
    clear: bootBanner,
    writeRaw(text) { write(String(text)); },
    writeError(text) { write([seg("red", String(text))]); },
    prompt: promptLine,
    focus,
  };

  bootBanner();
})();
