/**
 * Persistent Python-session til værktøjs-docken — samme sikkerhedsgrænse som
 * code/runners.ts (Pyodide i en WORKER, aldrig samme-origin med Supabase-
 * sessionen), men workeren LEVER mellem kørsler, så variabler overlever som i
 * en rigtig terminal. Stop terminerer workeren og nulstiller dermed hele
 * sessionen — det siger UI'et højt i stedet for at lade som om den kan
 * afbryde pænt (ingen SharedArrayBuffer uden COOP/COEP, samme grænse som
 * Vault-kernen).
 *
 * Workeren er en ÆGTE Python-REPL, ikke en eval-boks: hver linje går gennem
 * `code.InteractiveConsole` med "single"-kompilering, præcis som `python3` i
 * Terminal — udtryk ekkoes med repr, blokke kræver fortsættelseslinjer (afgjort
 * af `codeop.compile_command`, samme regel som CPython), tracebacks er
 * Pythons egne, og Tab-fuldførelse er `rlcompleter` over sessionens navne.
 */

const PYODIDE_URL = "https://cdn.jsdelivr.net/pyodide/v0.26.4/full/pyodide.js";
const RUN_TIMEOUT_MS = 60_000;
const BOOT_TIMEOUT_MS = 120_000;

export type ChunkKind = "out" | "err" | "info";
export interface Chunk { kind: ChunkKind; text: string }
export interface PushResult { more: boolean; chunks: Chunk[]; timedOut: boolean }

// Python-siden af REPL'en. Ingen backslashes her: strengen lever inde i en
// JS-streng inde i en TS-template.
const SETUP_PY = [
  "import code, codeop, sys, rlcompleter, traceback, linecache",
  // Pyodide installs its own sys.excepthook, and then InteractiveConsole hands
  // it the FULL traceback — code.py's runcode frame included, which python3
  // never prints. Format it ourselves from the user's first frame.
  "class _Console(code.InteractiveConsole):",
  "    def showtraceback(self):",
  "        t, v, tb = sys.exc_info()",
  "        sys.last_type, sys.last_value, sys.last_traceback = t, v, tb",
  "        self.write(''.join(traceback.format_exception(t, v, tb.tb_next if tb else None)))",
  "    def showsyntaxerror(self, filename=None, **kw):",
  "        t, v, tb = sys.exc_info()",
  "        sys.last_type, sys.last_value, sys.last_traceback = t, v, tb",
  // codeop re-raises with offset 0, which drops the caret; plain compile()
  // still knows the column, so ask it once more.
  "        if not getattr(v, 'offset', None) and _last[0] is not None:",
  "            try:",
  "                compile(_last[0] + chr(10), v.filename or '<stdin>', 'single')",
  "            except SyntaxError as e2:",
  "                if e2.offset:",
  "                    t, v = type(e2), e2",
  "            except Exception:",
  "                pass",
  "        self.write(''.join(traceback.format_exception_only(t, v)))",
  "_con = _Console({'__name__': '__main__', '__doc__': None})",
  "_cmp = rlcompleter.Completer(_con.locals)",
  "def _more(src):",
  "    try:",
  "        return codeop.compile_command(src, '<stdin>', 'single') is None",
  "    except (SyntaxError, OverflowError, ValueError):",
  "        return False",
  // Every input gets its own name in linecache, exactly like 3.13's REPL —
  // that is what lets a traceback print the offending line and its ~~^^
  // markers (Python 3.12 computes them but has no source for '<stdin>').
  "_n = [0]",
  "_last = [None]",
  "def _run(src):",
  "    name = '<python-input-%d>' % _n[0]",
  "    _n[0] += 1",
  "    _last[0] = src",
  "    linecache.cache[name] = (len(src), None, [l + chr(10) for l in src.split(chr(10))], name)",
  "    _con.runsource(src, name, 'single')",
  "def _complete(text):",
  "    out = []",
  "    for i in range(300):",
  "        m = _cmp.complete(text, i)",
  "        if m is None:",
  "            break",
  "        if m not in out:",
  "            out.append(m)",
  "    return out",
  "def _banner():",
  "    return 'Python ' + sys.version + ' on ' + sys.platform",
].join("\n");

const WORKER_SRC = `
importScripts("${PYODIDE_URL}");
let sink = null;
const decOut = new TextDecoder(), decErr = new TextDecoder();
const ready = (async () => {
  const py = await loadPyodide();
  py.setStdout({ write: (b) => { if (sink) sink.push({ kind: "out", text: decOut.decode(b, { stream: true }) }); return b.length; } });
  py.setStderr({ write: (b) => { if (sink) sink.push({ kind: "err", text: decErr.decode(b, { stream: true }) }); return b.length; } });
  py.runPython(${JSON.stringify(SETUP_PY)});
  return py;
})();
self.onmessage = async (e) => {
  const { id, op, src } = e.data;
  sink = [];
  try {
    const py = await ready;
    if (op === "banner") {
      self.postMessage({ id, result: py.globals.get("_banner")() });
    } else if (op === "complete") {
      const r = py.globals.get("_complete")(src);
      const list = r.toJs(); r.destroy();
      self.postMessage({ id, result: list });
    } else {
      if (py.globals.get("_more")(src)) { self.postMessage({ id, more: true, chunks: sink }); return; }
      await py.loadPackagesFromImports(src, { messageCallback: (m) => sink.push({ kind: "info", text: m + "\\n" }) });
      py.globals.get("_run")(src);
      self.postMessage({ id, more: false, chunks: sink });
    }
  } catch (err) {
    sink.push({ kind: "err", text: String(err) + "\\n" });
    self.postMessage({ id, more: false, chunks: sink, result: null });
  } finally {
    sink = null;
  }
};`;

let worker: Worker | null = null;

function ensureWorker(): Worker {
  if (worker) return worker;
  const blob = new Blob([WORKER_SRC], { type: "application/javascript" });
  worker = new Worker(URL.createObjectURL(blob));
  return worker;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function call(msg: { op: string; src?: string }, timeoutMs: number): Promise<any> {
  return new Promise((resolve, reject) => {
    let w: Worker;
    try { w = ensureWorker(); } catch (e) { reject(e); return; }
    const id = Math.random().toString(36).slice(2);
    const timer = window.setTimeout(() => {
      w.removeEventListener("message", onMsg);
      reject(new Error("timeout"));
    }, timeoutMs);
    const onMsg = (e: MessageEvent) => {
      if (e.data?.id !== id) return;
      window.clearTimeout(timer);
      w.removeEventListener("message", onMsg);
      resolve(e.data);
    };
    w.addEventListener("message", onMsg);
    w.postMessage({ id, ...msg });
  });
}

/** Startlinjen som `python3` skriver den — starter også sessionen. */
export async function pyBanner(): Promise<string> {
  try {
    const r = await call({ op: "banner" }, BOOT_TIMEOUT_MS);
    return String(r.result ?? "Python (Pyodide)");
  } catch (e) {
    pyReset();
    return `Python kunne ikke starte: ${String(e)}`;
  }
}

/**
 * Giv REPL'en en kildetekst: alle linjer i den igangværende blok samlet med
 * "\n". `more` = blokken er ufærdig (vis "... "-prompten); ellers er den kørt.
 */
export async function pyPush(src: string): Promise<PushResult> {
  try {
    const r = await call({ op: "push", src }, RUN_TIMEOUT_MS);
    return { more: !!r.more, chunks: r.chunks ?? [], timedOut: false };
  } catch (e) {
    // En hængende kørsel tager sessionen med sig — det er prisen for at
    // kunne stoppe den overhovedet.
    pyReset();
    const timedOut = String(e).includes("timeout");
    return {
      more: false, timedOut,
      chunks: [{ kind: "err", text: timedOut
        ? "KeyboardInterrupt — kørslen tog over 60 s; sessionen er genstartet (variabler er væk).\n"
        : `Python-fejl: ${String(e)}\n` }],
    };
  }
}

/** rlcompleter-forslag for `text` (fx "np.li" → ["np.linalg", "np.linspace", …]). */
export async function pyComplete(text: string): Promise<string[]> {
  try {
    const r = await call({ op: "complete", src: text }, 5_000);
    return Array.isArray(r.result) ? r.result.map(String) : [];
  } catch {
    return [];
  }
}

/** Stop/nulstil: terminér workeren. Næste kørsel starter en frisk session. */
export function pyReset(): void {
  try { worker?.terminate(); } catch { /* allerede død */ }
  worker = null;
}
