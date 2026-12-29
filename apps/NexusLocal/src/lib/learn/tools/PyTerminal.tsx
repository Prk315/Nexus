/**
 * Python-terminal til værktøjs-docken: skal føles som `python3` i Terminal,
 * så det man øver her er det man skriver der.
 *
 *  - `>>> ` / `... `-prompter; Enter kører linjen, ufærdige blokke fortsætter
 *    (afgjort i workeren af codeop — CPythons egen regel), tom linje lukker.
 *  - Udtryk ekkoes med repr, tracebacks er Pythons egne (InteractiveConsole).
 *  - ↑/↓ historik (gemmes på enheden), Tab fuldfører via rlcompleter (flere
 *    forslag listes som readline gør) eller indrykker, Ctrl+C afbryder linjen
 *    — eller genstarter sessionen hvis en kørsel hænger —, Ctrl+L rydder.
 *  - Indsat tekst med flere linjer køres linje for linje, som i en terminal.
 *  - På touch: en lille tasterække (Tab ↑ ↓ ^C) — iOS-tastaturet har ingen.
 *
 * Transskriptet lever på modulniveau, så det overlever at docken lukkes og
 * åbnes igen, så længe sessionen lever (præcis som et terminalvindue).
 */

import { useEffect, useRef, useState } from "react";
import { pyBanner, pyComplete, pyPush, pyReset, type Chunk } from "./pySession";
import { ErrText, HlCode } from "./pyHighlight";

type LineKind = "in" | "out" | "err" | "info" | "sys";
interface Line { kind: LineKind; text: string }

const HIST_KEY = "nl-pyterm-history";
const MAX_LINES = 3000;
const PS1 = ">>> ", PS2 = "... ";

const term: { lines: Line[]; buf: string[]; booted: boolean; booting: boolean } = { lines: [], buf: [], booted: false, booting: false };

function readHist(): string[] {
  try { const h = JSON.parse(localStorage.getItem(HIST_KEY) ?? "[]"); return Array.isArray(h) ? h : []; } catch { return []; }
}
function saveHist(h: string[]) {
  try { localStorage.setItem(HIST_KEY, JSON.stringify(h.slice(-300))); } catch { /* convenience */ }
}

/** Saml output-stumper til linjer af samme slags; én afsluttende newline er
    linjeskiftet, ikke en tom linje. */
function chunksToLines(chunks: Chunk[]): Line[] {
  const out: Line[] = [];
  for (const c of chunks) {
    const last = out[out.length - 1];
    if (last && last.kind === c.kind) last.text += c.text;
    else out.push({ kind: c.kind, text: c.text });
  }
  return out.map((l) => ({ ...l, text: l.text.replace(/\n$/, "") })).filter((l) => l.text.length > 0 || l.kind === "out");
}

function indentFor(prev: string): string {
  const ind = prev.match(/^\s*/)?.[0] ?? "";
  return /:\s*(#.*)?$/.test(prev) ? ind + "    " : ind;
}

function commonPrefix(xs: string[]): string {
  if (!xs.length) return "";
  let p = xs[0];
  for (const x of xs) while (!x.startsWith(p)) p = p.slice(0, -1);
  return p;
}

export function PyTerminal() {
  const [lines, setLinesState] = useState<Line[]>(term.lines);
  const [buf, setBufState] = useState<string[]>(term.buf);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(!term.booted);
  const hist = useRef<string[]>(readHist());
  const hIdx = useRef<number | null>(null);
  const draft = useRef("");
  const inputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const hlRef = useRef<HTMLDivElement>(null);
  // The highlighted copy sits under a transparent <input>; when a long line
  // scrolls the input sideways, the copy has to follow.
  const syncHl = () => requestAnimationFrame(() => {
    if (hlRef.current && inputRef.current) hlRef.current.style.transform = `translateX(${-inputRef.current.scrollLeft}px)`;
  });
  const coarse = typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)")?.matches;

  const setLines = (f: (l: Line[]) => Line[]) => setLinesState((prev) => { const n = f(prev).slice(-MAX_LINES); term.lines = n; return n; });
  const setBuf = (b: string[]) => { term.buf = b; setBufState(b); };
  const print = (...ls: Line[]) => setLines((l) => [...l, ...ls]);

  async function boot() {
    if (term.booting) return;          // one banner per session (StrictMode mounts effects twice)
    term.booting = true;
    setBusy(true);
    const b = await pyBanner();
    term.booted = !b.startsWith("Python kunne ikke");
    term.booting = false;
    print({ kind: "sys", text: b }, { kind: "sys", text: 'Type "help", "copyright", "credits" or "license" for more information.' });
    setBusy(false);
  }

  useEffect(() => { if (!term.booted) void boot(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);
  useEffect(() => { scrollRef.current?.scrollTo(0, scrollRef.current.scrollHeight); }, [lines, busy, buf]);
  useEffect(() => { if (!busy) inputRef.current?.focus({ preventScroll: true }); }, [busy]);

  /** Kør én linje gennem REPL'en; returnerer om blokken fortsætter. */
  async function submit(raw: string, block: string[]): Promise<string[]> {
    // the auto-indent leaves spaces on a continuation line: a blank-looking line closes the block (as in 3.13's REPL)
    const line = block.length && !raw.trim() ? "" : raw;
    print({ kind: "in", text: (block.length ? PS2 : PS1) + line });
    if (line.trim()) {
      const h = hist.current;
      if (h[h.length - 1] !== line) { h.push(line); saveHist(h); }
    }
    hIdx.current = null;
    const src = [...block, line].join("\n");
    setBusy(true);
    const r = await pyPush(src);
    print(...chunksToLines(r.chunks));
    setBusy(false);
    if (r.timedOut) { term.booted = false; void boot(); return []; }
    return r.more ? [...block, line] : [];
  }

  async function runLines(ls: string[]) {
    let block = buf;
    for (const l of ls) block = await submit(l, block);
    setBuf(block);
    setInput(block.length ? indentFor(block[block.length - 1]) : "");
  }

  function interrupt() {
    if (busy) {
      pyReset();
      print({ kind: "err", text: "KeyboardInterrupt" }, { kind: "sys", text: "— sessionen er genstartet (variabler er væk) —" });
      setBuf([]); setInput("");
      term.booted = false; void boot();
      return;
    }
    print({ kind: "in", text: (buf.length ? PS2 : PS1) + input + "^C" }, { kind: "err", text: "KeyboardInterrupt" });
    setBuf([]); setInput(""); hIdx.current = null;
  }

  function historyStep(dir: -1 | 1) {
    const h = hist.current;
    if (!h.length) return;
    if (hIdx.current === null) { if (dir === 1) return; draft.current = input; hIdx.current = h.length; }
    const next = hIdx.current + dir;
    if (next < 0) return;
    if (next >= h.length) { hIdx.current = null; setInput(draft.current); return; }
    hIdx.current = next; setInput(h[next]);
  }

  async function tab() {
    const el = inputRef.current;
    const pos = el?.selectionStart ?? input.length;
    const before = input.slice(0, pos), after = input.slice(pos);
    const tok = before.match(/[A-Za-z_][\w.]*$/)?.[0] ?? "";
    if (!tok) { const ins = "    "; setInput(before + ins + after); requestAnimationFrame(() => el?.setSelectionRange(pos + ins.length, pos + ins.length)); return; }
    const ms = (await pyComplete(tok)).map((m) => m.replace(/\($/, "("));
    if (!ms.length) return;
    const pre = ms.length === 1 ? ms[0] : commonPrefix(ms);
    if (pre.length > tok.length) {
      const v = before.slice(0, before.length - tok.length) + pre + after;
      setInput(v);
      const c = pos - tok.length + pre.length;
      requestAnimationFrame(() => el?.setSelectionRange(c, c));
    } else if (ms.length > 1) {
      print({ kind: "in", text: (buf.length ? PS2 : PS1) + input }, { kind: "out", text: ms.map((m) => m.split(".").pop()).join("    ") });
    }
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") { e.preventDefault(); if (!busy) { const v = input; setInput(""); void runLines([v]); } return; }
    if (e.key === "ArrowUp") { e.preventDefault(); historyStep(-1); return; }
    if (e.key === "ArrowDown") { e.preventDefault(); historyStep(1); return; }
    if (e.key === "Tab") { e.preventDefault(); void tab(); return; }
    if (e.ctrlKey && (e.key === "c" || e.key === "C")) {
      if ((inputRef.current?.selectionStart ?? 0) !== (inputRef.current?.selectionEnd ?? 0)) return; // kopiér markeret tekst
      e.preventDefault(); interrupt(); return;
    }
    if (e.ctrlKey && (e.key === "l" || e.key === "L")) { e.preventDefault(); setLines(() => []); return; }
    if (e.ctrlKey && (e.key === "u" || e.key === "U")) { e.preventDefault(); setInput(""); return; }
  }

  function onPaste(e: React.ClipboardEvent<HTMLInputElement>) {
    const text = e.clipboardData.getData("text");
    if (!/\r?\n/.test(text)) return;
    e.preventDefault();
    const el = inputRef.current, pos = el?.selectionStart ?? input.length;
    const all = (input.slice(0, pos) + text + input.slice(pos)).split(/\r?\n/);
    const rest = all.pop() ?? "";
    setInput("");
    void runLines(all).then(() => { if (rest) setInput(rest); });
  }

  const focus = () => { if (!window.getSelection()?.toString()) inputRef.current?.focus({ preventScroll: true }); };
  const key = (label: string, fn: () => void) => (
    <button key={label} type="button" onPointerDown={(e) => { e.preventDefault(); fn(); }}
      className="rounded-md border border-white/15 bg-white/[0.06] px-2.5 py-1 font-mono text-[12px] text-white/80 active:bg-white/20">{label}</button>
  );
  const color: Record<LineKind, string> = {
    in: "text-[#E8E6E3]", out: "text-[#E8E6E3]", err: "text-[#F28B82]", info: "text-white/40", sys: "text-white/55",
  };

  return (
    <div className="flex h-full flex-col overflow-hidden rounded-xl bg-[#111116] text-[#E8E6E3] shadow-inner">
      <div className="flex items-center gap-2 border-b border-white/10 px-3 py-1.5 font-mono text-[11px] text-white/45">
        <span className="h-2 w-2 rounded-full bg-[#F28B82]/70" /><span className="h-2 w-2 rounded-full bg-[#FBBC04]/70" /><span className="h-2 w-2 rounded-full bg-[#81C995]/70" />
        <span className="ml-1">python3 — Pyodide</span>
        <span className="ml-auto hidden sm:inline">⏎ kør · ↑↓ historik · ⇥ fuldfør · ^C afbryd · ^L ryd</span>
        <button type="button" onClick={() => setLines(() => [])} className="rounded px-1.5 hover:bg-white/10 hover:text-white/80">ryd</button>
        <button type="button" onClick={() => { pyReset(); setLines(() => []); setBuf([]); setInput(""); term.booted = false; void boot(); }}
          className="rounded px-1.5 hover:bg-white/10 hover:text-white/80">genstart</button>
      </div>
      <div ref={scrollRef} onClick={focus}
        className="flex-1 cursor-text overflow-y-auto px-3 py-2 font-mono text-[13px] leading-[1.45]">
        {lines.map((l, i) => (
          <div key={i} className={`whitespace-pre-wrap break-words ${color[l.kind]}`}>
            {l.kind === "in"
              ? <><span className="text-[#9D9DF5]">{l.text.slice(0, 4)}</span><HlCode text={l.text.slice(4)} /></>
              : l.kind === "err" ? <ErrText text={l.text} />
              : l.text || "\u00a0"}
          </div>
        ))}
        {/* The input stays mounted while code runs (only the prompt goes away, as in a terminal):
            unmounting it would close the iOS keyboard after every command. */}
        <div className="flex whitespace-pre">
          {busy
            ? <span className="text-white/40">{term.booted ? "" : "starter Python…"}<span className="ml-0.5 inline-block h-[1.05em] w-[0.55em] translate-y-[2px] animate-pulse bg-white/50" /></span>
            : <span className="text-[#9D9DF5]">{buf.length ? PS2 : PS1}</span>}
          <div className="relative min-w-0 flex-1 overflow-hidden">
            <div ref={hlRef} aria-hidden className="pointer-events-none absolute inset-y-0 left-0 whitespace-pre font-mono text-[13px] text-[#E8E6E3]">
              {!busy && <HlCode text={input} />}
            </div>
            <input ref={inputRef} value={busy ? "" : input} readOnly={busy}
              onChange={(e) => { setInput(e.target.value); hIdx.current = null; syncHl(); }}
              onKeyDown={(e) => { onKeyDown(e); syncHl(); }} onKeyUp={syncHl} onSelect={syncHl} onScroll={syncHl} onPaste={onPaste}
              spellCheck={false} autoCapitalize="off" autoCorrect="off" autoComplete="off" enterKeyHint="send"
              aria-label="Python-prompt"
              className={`relative w-full bg-transparent p-0 font-mono text-[13px] text-transparent outline-none selection:bg-white/20 ${busy ? "caret-transparent" : "caret-[#E8E6E3]"}`} />
          </div>
        </div>
      </div>
      {coarse && (
        <div className="flex gap-1.5 border-t border-white/10 px-3 py-1.5">
          {key("Tab", () => void tab())}{key("↑", () => historyStep(-1))}{key("↓", () => historyStep(1))}{key("^C", interrupt)}
        </div>
      )}
    </div>
  );
}
