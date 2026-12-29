/**
 * Farver til Python-terminalen, i samme kategorier som Python 3.14's REPL:
 * nøgleord, indbyggede navne, strenge, tal, kommentarer og definitioner — og
 * tracebacks som 3.13 maler dem: fil/linje/funktion, fejltypen med fed rød,
 * og koden under ~~^^-markørerne rød, så man SER hvor det gik galt.
 *
 * Bevidst en lille linje-tokenizer, ikke en parser: den farver én linje ad
 * gangen (en streng med tre anførselstegn over flere linjer farves kun på
 * sin første linje). Ingen afhængigheder.
 */

import type { ReactNode } from "react";

const KEYWORDS = new Set(("False None True and as assert async await break class continue def del elif else " +
  "except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield").split(" "));
const BUILTINS = new Set(("abs all any ascii bin bool breakpoint bytearray bytes callable chr classmethod compile " +
  "complex delattr dict dir divmod enumerate eval exec filter float format frozenset getattr globals hasattr hash " +
  "help hex id input int isinstance issubclass iter len list locals map max memoryview min next object oct open " +
  "ord pow print property range repr reversed round set setattr slice sorted staticmethod str sum super tuple " +
  "type vars zip __import__ Exception BaseException StopIteration KeyboardInterrupt NotImplemented Ellipsis").split(" "));

export const C = {
  kw: "text-[#C792EA]",
  bi: "text-[#7FDBCA]",
  str: "text-[#C3E88D]",
  num: "text-[#F78C6C]",
  com: "italic text-[#697098]",
  def: "font-semibold text-[#82AAFF]",
  txt: "",
  // tracebacks
  dim: "text-white/45",
  loc: "text-[#E5A0E6]",
  fn: "text-[#82AAFF]",
  errType: "font-bold text-[#FF6B6B]",
  errMsg: "text-[#F28B82]",
  markHard: "font-bold text-[#FF6B6B] underline decoration-[#FF6B6B]/50 underline-offset-2",
  markSoft: "text-[#FF9E94]",
  caretHard: "font-bold text-[#FF6B6B]",
  caretSoft: "text-[#F28B82]/70",
};

const TOKEN = new RegExp([
  /(#.*)/.source,                                                                  // 1 comment
  /((?:[rRbBuUfF]{1,2})?(?:"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)))/.source, // 2 string
  /(0[xX][\da-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?[jJ]?)/.source, // 3 number
  /(@[A-Za-z_][\w.]*)/.source,                                                     // 4 decorator
  /([A-Za-z_]\w*)/.source,                                                         // 5 name
  /(\s+|.)/.source,                                                                // 6 anything else
].join("|"), "g");

/** Én CSS-klasse pr. tegn i `text`. */
export function pyClasses(text: string): string[] {
  const out: string[] = new Array(text.length).fill(C.txt);
  let prevWord = "";
  TOKEN.lastIndex = 0;
  for (let m = TOKEN.exec(text); m; m = TOKEN.exec(text)) {
    if (m[0] === "") { TOKEN.lastIndex++; continue; }
    let cls = C.txt;
    if (m[1]) cls = C.com;
    else if (m[2]) cls = C.str;
    else if (m[3]) cls = C.num;
    else if (m[4]) cls = C.def;
    else if (m[5]) {
      const w = m[5];
      if (prevWord === "def" || prevWord === "class") cls = C.def;
      else if (KEYWORDS.has(w)) cls = C.kw;
      else if (BUILTINS.has(w) || /^[A-Z]\w*(Error|Warning)$/.test(w)) cls = C.bi;
      else if ((w === "match" || w === "case") && m.index === text.search(/\S/) && /:\s*(#.*)?$/.test(text)) cls = C.kw;
    }
    for (let i = m.index; i < m.index + m[0].length; i++) out[i] = cls;
    if (m[5]) prevWord = m[5];
    else if (!/^\s+$/.test(m[0])) prevWord = "";
  }
  return out;
}

/** Saml nabotegn med samme klasse til spans. */
function paint(text: string, cls: string[], key = ""): ReactNode[] {
  const nodes: ReactNode[] = [];
  let start = 0;
  for (let i = 1; i <= text.length; i++) {
    if (i === text.length || cls[i] !== cls[start]) {
      const seg = text.slice(start, i);
      nodes.push(cls[start] ? <span key={key + start} className={cls[start]}>{seg}</span> : seg);
      start = i;
    }
  }
  return nodes;
}

export function HlCode({ text }: { text: string }) {
  return <>{paint(text, pyClasses(text))}</>;
}

const FILE_RE = /^(\s*File )("[^"]*")(, line )(\d+)(?:(, in )(.+))?$/;
const CARET_RE = /^\s*[~^]+\s*$/;
const EXC_RE = /^([A-Za-z_][\w.]*)(:\s.*|:)?$/;
const NAMED_EXC_RE = /^[A-Za-z_][\w.]*(Error|Exception|Interrupt|Exit|Warning|StopIteration|GeneratorExit)(:|$)/;

/**
 * Stderr-tekst (typisk en traceback). Kendte linjer males; alt andet er
 * almindelig fejlrød, så ukendt stderr aldrig ser ud som almindeligt output.
 */
export function ErrText({ text }: { text: string }) {
  const lines = text.split("\n");
  const rows: ReactNode[] = [];
  let inFrames = false;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const k = `e${i}`;
    let fm: RegExpMatchArray | null;
    if (ln.startsWith("Traceback (most recent call last)") || /^(During handling|The above exception)/.test(ln)) {
      inFrames = true;
      rows.push(<div key={k} className={C.dim}>{ln}</div>);
    } else if ((fm = ln.match(FILE_RE))) {
      inFrames = true;
      rows.push(
        <div key={k}>
          <span className={C.dim}>{fm[1]}</span><span className={C.loc}>{fm[2]}</span>
          <span className={C.dim}>{fm[3]}</span><span className={C.loc}>{fm[4]}</span>
          {fm[5] && <><span className={C.dim}>{fm[5]}</span><span className={C.fn}>{fm[6]}</span></>}
        </div>,
      );
      // Kildelinjen (og evt. markører) følger File-linjen.
      const src = lines[i + 1];
      if (src !== undefined && /^\s{4}/.test(src) && !CARET_RE.test(src) && !FILE_RE.test(src)) {
        const cls = pyClasses(src);
        const caret = lines[i + 2];
        const hasCaret = caret !== undefined && CARET_RE.test(caret);
        if (hasCaret) {
          for (let c = 0; c < caret.length && c < src.length; c++) {
            if (caret[c] === "^") cls[c] = C.markHard;
            else if (caret[c] === "~") cls[c] = C.markSoft;
          }
        }
        rows.push(<div key={k + "s"}>{paint(src, cls, k)}</div>);
        if (hasCaret) {
          rows.push(
            <div key={k + "c"}>
              {paint(caret, [...caret].map((ch) => (ch === "^" ? C.caretHard : ch === "~" ? C.caretSoft : C.txt)), k + "c")}
            </div>,
          );
          i += 2;
        } else i += 1;
      }
    } else if (CARET_RE.test(ln)) {
      rows.push(<div key={k} className={C.caretHard}>{ln}</div>);
    } else {
      const em = !/^\s/.test(ln) && (inFrames || NAMED_EXC_RE.test(ln)) ? ln.match(EXC_RE) : null;
      if (em) {
        inFrames = false;
        rows.push(<div key={k}><span className={C.errType}>{em[1]}</span>{em[2] && <span className={C.errMsg}>{em[2]}</span>}</div>);
      } else {
        rows.push(<div key={k} className={C.errMsg}>{ln || "\u00a0"}</div>);
      }
    }
  }
  return <>{rows}</>;
}
