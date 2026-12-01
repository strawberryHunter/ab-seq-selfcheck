"""Check that the browser engine (web/abcheck-engine.js) gives exactly Python's output.

    python3 scripts/js_parity.py                  # synthetic corpus + edge cases + helpers
    python3 scripts/js_parity.py extra.fasta ...  # ... plus every record of these FASTA files

Runs the Python package and the JavaScript engine (through `node`) on the same inputs and
compares the JSON text that `abcheck.render.as_json` writes, byte for byte, with only the
`generated` date ignored. When the text differs, both sides are parsed and the differing
values are printed with their JSON path; int and float count as different types (7 is not
7.0). Also compares `ABCHECK.readInput` with `abcheck.cli.load_input` and the Python
number helpers (round, float repr) on many values.

Exit status: 0 when there are no differences, 1 otherwise, 2 when node is missing.
Needs only the standard library and a `node` executable (any version from 12 on).
"""

from __future__ import annotations

import base64
import csv
import io
import json
import random
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
import zlib
from xml.sax.saxutils import escape, quoteattr
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from abcheck import cli, xlsx  # noqa: E402
from abcheck.annotate import annotate  # noqa: E402
from abcheck.render import as_json  # noqa: E402
from abcheck.report import build_many  # noqa: E402

ENGINE = ROOT / "web" / "abcheck-engine.js"
CORPUS = ROOT / "data" / "synthetic" / "sequences.json"

#: FASTA files are compared in chunks so a 1,000-record file does not become one 100 MB JSON.
CHUNK = 250
#: How many differences to print before stopping.
MAX_SHOWN = 20

# Driver run by node: reads requests from stdin, answers with one JSON document.
NODE_DRIVER = r"""
const A = require(process.argv[1]);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", () => {
  const out = JSON.parse(input).map((req) => {
    try {
      if (req.op === "analyze") return { ok: true, text: A.analyzeJSON(req.entries, req.ph) };
      if (req.op === "readInput") {
        const r = A.readInput(req.text, req.filename);
        return { ok: true, entries: r[0], source: r[1] };
      }
      if (req.op === "xlsx") {
        const r = A.readXlsx(new Uint8Array(Buffer.from(req.b64, "base64")), req.filename);
        return { ok: true, entries: r[0], source: r[1] };
      }
      if (req.op === "sheets") return { ok: true, sheets: A._xlsx.readSheets(new Uint8Array(Buffer.from(req.b64, "base64"))) };
      if (req.op === "inflate") {
        const out = A._xlsx.inflateRaw(new Uint8Array(Buffer.from(req.b64, "base64")), req.size);
        return { ok: true, b64: Buffer.from(out).toString("base64") };
      }
      if (req.op === "round") return { ok: true, values: req.values.map((v) => A._py.floatRepr(A._py.round(v[0], v[1]))) };
      if (req.op === "repr") return { ok: true, values: req.values.map((v) => A._py.floatRepr(v)) };
      if (req.op === "reprStr") return { ok: true, values: req.values.map((v) => A._py.reprStr(v)) };
      return { ok: false, error: "unknown op " + req.op };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  process.stdout.write(JSON.stringify(out));
});
"""


def node_executable() -> str | None:
    return shutil.which("node")


def run_node(requests: list[dict]) -> list[dict]:
    """Send requests to the JS engine and return its answers (one per request)."""
    node = node_executable()
    if node is None:
        raise RuntimeError("node 가 PATH 에 없다")
    proc = subprocess.run(
        [node, "-e", NODE_DRIVER, str(ENGINE)],
        input=json.dumps(requests, ensure_ascii=True).encode("ascii"),
        capture_output=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError("node failed:\n" + proc.stderr.decode("utf-8", "replace"))
    return json.loads(proc.stdout.decode("utf-8"))


# --------------------------------------------------------------------------
# Inputs
# --------------------------------------------------------------------------

def corpus_entries() -> list[tuple[str, str]]:
    data = json.loads(CORPUS.read_text(encoding="utf-8"))
    return [(r["id"], r["sequence"]) for r in data["sequences"]]


def _rescue(seq: str, motif: str, replacement: str, tail: str) -> str:
    """Replace the last `motif` and everything after it with `replacement` + `tail`."""
    idx = seq.rfind(motif)
    assert idx > 0, motif
    return seq[:idx] + replacement + tail


def _anchor_cases(vh: str, vl: str) -> list[tuple[str, str]]:
    """Sequences cut or edited around the anchors Python finds, one per annotation branch."""
    h = annotate(vh).anchors
    l = annotate(vl).anchors
    hc2, hm = h["cys2"], h["terminal_motif"]
    lt, lc2, lm = l["trp"], l["cys2"], l["terminal_motif"]
    after_fr2 = vh[h["trp"] + 3:]
    return [
        # heavy
        ("H-trp-without-fr2", vh[:h["trp"]] + "E" + vh[h["trp"] + 1:]),
        ("H-no-trp", vh[:hm - 1].replace("W", "F") + vh[hm - 1:]),
        ("H-h2-off-end", "A" * 21 + "C" + "A" * 60 + "W" + "AAAA" + "WGQG" + "AA"),
        ("H-no-cys92", vh[:30] + vh[30:].replace("C", "S")),
        ("H-cys92-without-context", vh[:hc2 - 2] + "A" + vh[hc2 - 1:]),
        ("H-h3-empty", vh[:hc2] + vh[hm - 1:]),
        ("H-h3-short", vh[:hc2 + 4] + vh[hm - 1:]),
        ("H-h3-long", vh[:hc2 + 3] + "GSYAG" * 7 + vh[hm - 1:]),
        ("H-fr2-variant", vh[:h["trp"] + 3] + "K" + after_fr2[1:]),
        # light
        ("L-trp-without-fr2", vl[:lt + 1] + "E" + vl[lt + 2:]),
        ("L-l2-past-motif", vl[:lt + 5] + vl[lm - 1:] + "A" * 40),
        ("L-cys88-without-context", vl[:lc2 - 2] + "A" + vl[lc2 - 1:]),
        ("L-l3-empty", vl[:lc2] + vl[lm - 1:]),
        ("L-l3-short", vl[:lc2 + 2] + vl[lm - 1:]),
        ("L-l1-long", vl[:l["cys1"] + 3] + "SGSGS" * 3 + vl[l["cys1"] + 3:]),
    ]


def edge_cases() -> list[tuple[str, str]]:
    """Inputs that exercise the validation messages and the annotation fallbacks."""
    seqs = dict(corpus_entries())
    vh, vl = seqs["SYN-VH-001"], seqs["SYN-VL-001"]
    vh2 = seqs["SYN-VH-002"]
    cases = [
        ("empty", ""),
        ("blank", "  \n\t "),
        ("unicode-blank", "　\x1c\x85"),
        ("too-short", vh[:40]),
        ("too-long", vh + vh),
        ("dna", "ATGGCCGTGCAGCTGGTGGAGTCTGGGGGAGGCTTGGTACAGCCTGGGGGG"),
        ("rna-short", "ACGUACGUACGU"),
        ("poly-a", "A" * 80),
        ("ambiguous", vh[:50] + "XBZ" + vh[53:]),
        ("ambiguous-and-bad", vh[:50] + "J1#" + vh[53:]),
        ("fasta-header", ">SYN-VH-001 some description\n" + vh),
        ("fasta-header-long", "  >" + "H" * 60 + "\n" + vh),
        ("stop", vh[:60] + "*" + vh[60:]),
        ("stop-end", vh + "*"),
        ("digits", "1 " + vh + " 99"),
        ("bom", "﻿" + vh),
        ("nbsp", vh[:30] + "\xa0" + vh[30:]),
        ("quote", vh[:30] + "'" + vh[30:]),
        ("dquote-quote", vh[:30] + "'\"\\" + vh[30:]),
        ("emoji", vh[:30] + "\U0001F600" + vh[30:]),
        ("tag-char", vh[:30] + "\U000E0001" + vh[30:]),
        ("many-bad", "".join(c + "%" for c in vh[:12]) + vh),
        ("gaps-dots", vh[:26] + "...." + vh[26:60] + ".." + vh[60:]),
        ("gaps-dash", vh[:26] + "--" + vh[26:]),
        ("mostly-gaps", "." * 150 + vh[:20]),
        ("all-gaps", "-" * 30),
        ("lower-ws", "  " + "\n".join(vl[i:i + 10].lower() for i in range(0, len(vl), 10)) + "\r\n"),
        ("crlf-tabs", vh[:50] + "\r\n\t" + vh[50:] + "\x0b\x0c"),
        ("sharp-s", vh[:40] + "ß" + vh[40:]),
        ("vh-j-tail", _rescue(vh, "WGQG", "WAQG", "TLVTVSS")),
        ("vh-j-tail-wsqg", _rescue(vh2, "WGQG", "WSQG", "TLVTVSS")),
        ("vl-j-tail-lambda", _rescue(vl, "FGQG", "LGGG", "TKLTVL")),
        ("vl-j-tail-kappa", _rescue(vl, "FGQG", "FAQG", "TRLEIK")),
        ("no-motif", vh.replace("WGQG", "WAQA")),
        ("vh-no-cys22", vh[:21] + "S" + vh[22:]),
        ("vh-truncated-n", vh[30:]),
        ("vh-truncated-c", vh[:100]),
        ("vh-fr3-broken", vh.replace("RV", "GG", 1)),
        ("vh-extra-cys", vh[:60] + "C" + vh[61:]),
        ("vh-cdr-cys", vh[:100] + "C" + vh[101:]),
        ("vh-two-cys-window", vh[:17] + "C" + vh[18:]),
        ("vl-no-trp", vl.replace("W", "F")),
        ("vl-no-cys88", vl[:85] + vl[85:].replace("C", "S", 1)),
        ("vh-motif-early", vh[:20] + "WGQG" + vh[24:].replace("WGQG", "WAQA")),
        ("vh-and-vl", vh + vl[:40]),
        ("glyco", vh[:52] + "NAS" + vh[55:]),
        ("deamid", vh[:52] + "NGNS" + vh[56:]),
        ("isomer", vh[:52] + "DGDSDP" + vh[58:]),
    ]
    cases += _anchor_cases(vh, vl)
    cases += _anchor_cases(vh2, seqs["SYN-VL-002"])
    # Every corpus record with a single residue substitution near the middle and the ends,
    # so the anchor searches see shifted contexts.
    rng = random.Random(20240601)
    aa = "ACDEFGHIKLMNPQRSTVWY"
    for seq_id, seq in corpus_entries():
        for _ in range(3):
            pos = rng.randrange(len(seq))
            cases.append((f"{seq_id}-mut{pos}", seq[:pos] + rng.choice(aa) + seq[pos + 1:]))
    return cases


def fasta_entries(path: Path) -> list[tuple[str, str]]:
    return cli.read_fasta(cli._read_text(path))


# --------------------------------------------------------------------------
# Comparison
# --------------------------------------------------------------------------

_GENERATED = re.compile(r'^  "generated": "[^"]*",$', re.MULTILINE)


def _normalise(text: str) -> str:
    return _GENERATED.sub('  "generated": "",', text, count=1)


def _type_name(v) -> str:
    return type(v).__name__


def diff_values(a, b, path: str = "$") -> list[str]:
    """Differences between two parsed JSON values, int and float being distinct types."""
    if type(a) is not type(b):
        return [f"{path}: python={a!r} ({_type_name(a)}) js={b!r} ({_type_name(b)})"]
    if isinstance(a, dict):
        out = []
        if list(a) != list(b):
            out.append(f"{path}: key order/set python={list(a)} js={list(b)}")
        for k in a:
            if k in b:
                out.extend(diff_values(a[k], b[k], f"{path}[{json.dumps(k, ensure_ascii=False)}]"))
        return out
    if isinstance(a, list):
        out = []
        if len(a) != len(b):
            out.append(f"{path}: length python={len(a)} js={len(b)}")
        for i, (x, y) in enumerate(zip(a, b)):
            out.extend(diff_values(x, y, f"{path}[{i}]"))
        return out
    if a != b and not (a != a and b != b):  # NaN == NaN here
        return [f"{path}: python={a!r} js={b!r}"]
    return []


def compare_text(py_text: str, js_text: str, label: str) -> list[str]:
    py_n, js_n = _normalise(py_text), _normalise(js_text)
    if py_n == js_n:
        return []
    diffs = [f"[{label}] {d}" for d in diff_values(json.loads(py_n), json.loads(js_n))]
    if not diffs:  # same values, different text: show the first differing line
        for i, (x, y) in enumerate(zip(py_n.splitlines(), js_n.splitlines()), start=1):
            if x != y:
                diffs.append(f"[{label}] line {i}: python={x!r} js={y!r}")
                break
        else:
            diffs.append(f"[{label}] text length python={len(py_n)} js={len(js_n)}")
    return diffs


def analyze_cases(cases: list[tuple[str, list[tuple[str, str]], float]]) -> tuple[int, list[str]]:
    """Run (label, entries, ph) cases on both sides. Returns (#sequences, differences)."""
    answers = run_node([{"op": "analyze", "entries": e, "ph": ph} for _, e, ph in cases])
    diffs: list[str] = []
    n = 0
    for (label, entries, ph), ans in zip(cases, answers):
        n += len(entries)
        py_text = as_json(build_many(entries, ph))
        if not ans["ok"]:
            diffs.append(f"[{label}] JS raised: {ans['error']}")
            continue
        diffs.extend(compare_text(py_text, ans["text"], label))
    return n, diffs


# --------------------------------------------------------------------------
# readInput
# --------------------------------------------------------------------------

def py_read_input(text: str, filename: str | None = None) -> dict:
    """What abcheck.cli.load_input returns for this text (saved as `filename` if given)."""
    try:
        if filename:
            with tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / filename
                path.write_bytes(text.encode("utf-8"))
                entries, source = cli.load_input(str(path))
                source = source.replace(str(path), filename)
        else:
            # The pasted-text branch of load_input (its "is this a missing file?" guess
            # needs a file system and does not apply in a browser).
            if text.lstrip().startswith(">"):
                entries, source = cli.read_fasta(text), "붙여넣은 FASTA"
            else:
                entries, source = [("입력 서열", text)], "붙여넣은 서열"
        return {"ok": True, "entries": [list(e) for e in entries], "source": source}
    except (ValueError, csv.Error) as exc:
        return {"ok": False, "error": str(exc)}


def read_input_cases() -> list[tuple[str, str | None]]:
    vh, vl = dict(corpus_entries())["SYN-VH-001"], dict(corpus_entries())["SYN-VL-001"]
    fasta = f">SYN-VH-001 heavy\n{vh[:60]}\n{vh[60:]}\n\n>SYN-VL-001\r\n{vl}\r\n>\n{vl}\n"
    cases: list[tuple[str, str | None]] = [
        (fasta, "후보.fasta"),
        (fasta, "x.FA"),
        (fasta, None),
        ("  " + fasta, None),
        ("﻿" + fasta, "bom.fasta"),
        (fasta, "noext"),
        (" >a b " + vh + "\x85>b\x1c" + vl, "u.fas"),
        (vh, None),
        (vh, "seq.txt"),
        (vh, "plain"),
        (f"이름,서열\nA1,{vh}\nA2,{vl}\n", "표.csv"),
        (f"﻿후보,아미노산 서열,비고\r\n  B1 ,{vh},x\r\n,{vl},\r\n\r\n", "k.CSV"),
        (f"id\tsequence\nT1\t{vh}\n", "t.tsv"),
        (f"Sequence;ID\n{vh};X\n", "semi.csv"),
        (f"a1,{vh}\na2,{vl}\n", "two.csv"),
        (f"{vh}\n{vl}\n", "one.csv"),
        (f"a,b,c\n1,{vh},3\n", "three.csv"),
        # one antibody per row, VH / VL columns (round 45)
        (f"Antibody\tVH\tVL\nAb-01\t{vh}\t{vl}\nAb-02\t{vh}\t\n", "pairs.tsv"),
        (f"VL,target,id,VH\n{vl},HER2,mAb7,{vh}\n,x,mAb8,\n", "order.csv"),
        (f"항체,중쇄 서열,경쇄\nK1,{vh},{vl}\n", "kor.csv"),
        (f"VH,VL\n{vh},{vl}\n", "vhvl.csv"),
        (f"Heavy-Chain,Light_Chain\n{vh},{vl}\n", "fold.csv"),
        (f"id,sequence,Vκ\nx,{vh},{vl}\n", "mixed.csv"),
        # an Excel name with text in it is read as a workbook (a damaged one); .xls is refused
        (f"id,sequence\nx,{vh}\n", "book.xlsx"),
        ("", "old.xls"),
        # a header whose sequence column has an unknown name (round 49)
        (f"name,sequense\nA1,{vh}\nA2,{vl}\n", "typo.csv"),
        (f"Seqs\tID\n{vh}\tX\n", "typo2.tsv"),
        (f"﻿이름,아미노산\n가1,{vh}\n", "kor-typo.csv"),
        (f"id,name\n{vh},{vl}\n", "two-ids.csv"),
        (f"name,sequense\n", "header-only.csv"),
        # a title block above the table; clone names over serial numbers (round 52)
        (f"후보 목록 (Lot 2611)\n작성일: 2026-11-28,,,\n\nNo.,Clone ID,VH,VL,비고\n1,C-01,{vh},{vl},\n2,C-02,{vh},,x\n", "titled.csv"),
        (f"Project X\n\nid\tsequence\nA1\t{vh}\n", "titled.tsv"),
        ("".join(f"note {i}\n" for i in range(10)) + f"sequence\n{vh}\n", "deep-title.csv"),
        (f"번호,이름,서열\n7,가-1,{vh}\n", "numbered.csv"),
        (f"#\tSample name\tVH\tVL\n1\tS-1\t{vh}\t{vl}\n", "sample.tsv"),
        (f"No.,X,VH,VL\n1,a,{vh},{vl}\n", "serial-only.csv"),
        (f"No.,sequense\n1,{vh}\n", "serial-typo.csv"),
        (f'id,sequence\n"q,1","{vh}"\n"say ""hi""",{vl}\n"multi\nline",{vh}\n', "quoted.csv"),
        (f'id,sequence\nx,"{vh}"tail\n', "quote-tail.csv"),
        (f'id,sequence\nx,"{vh}', "unterminated.csv"),
        ("id,sequence\rx,AAAA\r", "cr.csv"),
        ("", "empty.csv"),
        ("\n \n", "blank.csv"),
        (json.dumps({"sequences": [{"id": "J1", "sequence": vh}, {"sequence": vl}]}), "c.json"),
        (json.dumps([vh, {"id": 7, "sequence": vl}, {"id": None, "sequence": 12}]), "list.json"),
        ('[{"id": 1.0, "sequence": "A"}, {"id": 1e-7, "sequence": true},'
         ' {"id": [1, "x", {"k": null}], "sequence": -0}]', "types.json"),
        ('{"sequences": [{"id": "a", "id": "b", "sequence": "Q"}]}', "dup.json"),
        ('{"other": 1}', "dict.json"),
        ('"just a string"', "str.json"),
        ('[{"id": "a"}]', "nokey.json"),
        ('[1, 2]', "ints.json"),
        ('{"sequences": [\n  {"id": "a", "sequence": "Q"},\n]}', "trailing.json"),
        ('{"sequences": [\n  {"id": "a" "sequence": "Q"}\n]}', "comma.json"),
        ('[{"id": "a\\x"}]', "escape.json"),
        ('[{"id": "\\ud83d\\ude00\\u00e9", "sequence": "Q"}]', "uescape.json"),
        ('[{"id": "a\tb", "sequence": "Q"}]', "control.json"),
        ("[NaN, Infinity]", "nan.json"),
        ("", "empty.json"),
        ("  \n  ", "ws.json"),
        ('[1] x', "extra.json"),
        ("{'a': 1}", "single.json"),
        ('[{"id": "a", "sequence": "Q"}', "open.json"),
        ("x", "book.xlsx"),
    ]
    return cases


def fuzz_read_input_cases(n: int = 400, seed: int = 11) -> list[tuple[str, str | None]]:
    """Valid JSON/CSV/FASTA texts with random characters deleted, inserted or replaced, to
    compare error messages (JSON line/column, csv errors) as well as successful parses."""
    rng = random.Random(seed)
    base = read_input_cases()[:30]
    noise = '",{}[]:\n\r\t \\>x1e-.'
    out = []
    for _ in range(n):
        text, filename = rng.choice(base)
        chars = list(text)
        for _ in range(rng.randint(1, 3)):
            pos = rng.randrange(len(chars) + 1)
            op = rng.random()
            if op < 0.4 and pos < len(chars):
                del chars[pos]
            elif op < 0.7:
                chars.insert(pos, rng.choice(noise))
            elif pos < len(chars):
                chars[pos] = rng.choice(noise)
        out.append(("".join(chars), filename))
    return out


_JSON_LOCATION = re.compile(r"\(\d+번째 줄 \d+번째 글자 근처\)")


def _without_json_location(result: dict) -> dict:
    if not result.get("ok") and "JSON 형식이 깨져" in result.get("error", ""):
        return {**result, "error": _JSON_LOCATION.sub("(위치)", result["error"])}
    return result


def read_input_diffs(cases: list[tuple[str, str | None]]) -> list[str]:
    answers = run_node([{"op": "readInput", "text": t, "filename": f} for t, f in cases])
    diffs = []
    for (text, filename), js in zip(cases, answers):
        py = py_read_input(text, filename)
        if sys.version_info < (3, 13):
            # Python 3.13's json module points at the offending comma for a trailing comma;
            # older versions point at the end of input. The engine follows 3.13. The
            # location is only a hint in the message, so compare without it there.
            py, js = _without_json_location(py), _without_json_location(js)
        if py != js:
            diffs.append(f"[readInput {filename!r} {text[:30]!r}] python={py!r} js={js!r}")
    return diffs


# --------------------------------------------------------------------------
# Excel workbooks (.xlsx): abcheck/xlsx.py + cli.read_workbook against ABCHECK.readXlsx
# --------------------------------------------------------------------------

_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
_RELS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_PKG = "http://schemas.openxmlformats.org/package/2006/relationships"


def xlsx_book(sheets: list[tuple[str, str]], shared: list[str] | None = None, *,
              compression: int = zipfile.ZIP_DEFLATED, level: int | None = None,
              absolute: bool = False, crlf: bool = False, prefix: str = "",
              extra: dict[str, str | bytes] | None = None, drop: tuple[str, ...] = ()) -> bytes:
    """A workbook written the way Excel lays one out. `sheets` are (name, <sheetData> body);
    `shared` the shared strings (raw <si> bodies); `prefix` writes every element as `x:name`."""
    px = f"{prefix}:" if prefix else ""
    ns = f'xmlns{":" + prefix if prefix else ""}="{_MAIN}" xmlns:r="{_RELS}"'
    head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    book = (head + f"<{px}workbook {ns}><{px}sheets>"
            + "".join(f"<{px}sheet name={quoteattr(n)} sheetId=\"{i + 1}\" r:id=\"rId{i + 1}\"/>"
                      for i, (n, _) in enumerate(sheets))
            + f"</{px}sheets></{px}workbook>")
    base = "/xl/" if absolute else ""
    rels = [f'<Relationship Id="rId{i + 1}" Type="{_RELS}/worksheet" Target="{base}worksheets/sheet{i + 1}.xml"/>'
            for i in range(len(sheets))]
    parts: dict[str, str | bytes] = {
        "[Content_Types].xml": head + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
        "xl/workbook.xml": book,
    }
    if shared is not None:
        rels.append(f'<Relationship Id="rIdS" Type="{_RELS}/sharedStrings" Target="{base}sharedStrings.xml"/>')
        parts["xl/sharedStrings.xml"] = (head + f'<{px}sst {ns} count="{len(shared)}">'
                                         + "".join(f"<{px}si>{s}</{px}si>" for s in shared) + f"</{px}sst>")
    parts["xl/_rels/workbook.xml.rels"] = head + f'<Relationships xmlns="{_PKG}">' + "".join(rels) + "</Relationships>"
    for i, (_, body) in enumerate(sheets):
        parts[f"xl/worksheets/sheet{i + 1}.xml"] = (head + f"<{px}worksheet {ns}><{px}sheetData>" + body
                                                   + f"</{px}sheetData></{px}worksheet>")
    parts.update(extra or {})
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=compression, compresslevel=level) as zf:
        for name, data in parts.items():
            if name in drop:
                continue
            if isinstance(data, str):
                data = data.replace("\n", "\r\n") if crlf else data
                data = data.encode("utf-8")
            zf.writestr(name, data)
    return buf.getvalue()


def _s(*cells: tuple[str, int]) -> str:
    """Shared-string cells of one row: (column letter + row, shared index)."""
    return "".join(f'<c r="{ref}" t="s"><v>{i}</v></c>' for ref, i in cells)


def _inline(ref: str, text: str) -> str:
    return f'<c r="{ref}" t="inlineStr"><is><t>{escape(text)}</t></is></c>'


def _patch_size(data: bytes, name: str, size: int) -> bytes:
    """Set the unpacked size the central directory gives for `name` (a 'too big' part)."""
    b = bytearray(data)
    at = b.find(b"PK\x01\x02")
    while at >= 0:
        n = int.from_bytes(b[at + 28:at + 30], "little")
        if b[at + 46:at + 46 + n] == name.encode():
            b[at + 24:at + 28] = size.to_bytes(4, "little")
        at = b.find(b"PK\x01\x02", at + 46)
    return bytes(b)


def xlsx_cases() -> list[tuple[str, bytes]]:
    """Workbooks for the comparison: the shapes Excel and other tools write, and broken ones."""
    seqs = corpus_entries()[:40]
    vh = next(s for i, s in seqs if "VH" in i)
    vl = next(s for i, s in seqs if "VL" in i)
    plain_shared = [f"<t>{s}</t>" for s in ("id", "sequence", "A1", "A2", vh, vl)]
    plain = [("Sheet1", f'<row r="1">{_s(("A1", 0), ("B1", 1))}</row>'
                        f'<row r="2">{_s(("A2", 2), ("B2", 4))}</row><row r="3">{_s(("A3", 3), ("B3", 5))}</row>')]
    cases = [
        ("plain.xlsx", xlsx_book(plain, plain_shared)),
        ("stored.xlsx", xlsx_book(plain, plain_shared, compression=zipfile.ZIP_STORED)),
        ("fast.xlsx", xlsx_book(plain, plain_shared, level=1)),
        ("best.xlsx", xlsx_book(plain, plain_shared, level=9)),
        ("absolute.xlsx", xlsx_book(plain, plain_shared, absolute=True)),
        ("prefixed.xlsx", xlsx_book(plain, plain_shared, prefix="x")),
        ("crlf.xlsx", xlsx_book([("S", f'<row>{_inline("A1", "이름")}{_inline("B1", "서열")}</row>'
                                     f'<row>{_inline("A2", "줄" + chr(10) + "바꿈")}{_inline("B2", vh)}</row>')], crlf=True)),
        # a cover sheet in front; the table one antibody per row with VH / VL columns
        ("cover.xlsx", xlsx_book([
            ("표지", "<row>" + _inline("A1", "업체 A · 후보 목록") + "</row>"),
            ("후보", f'<row r="1">{_inline("A1", "Antibody")}{_inline("B1", "VH")}{_inline("C1", "VL")}{_inline("D1", "비고")}</row>'
                     f'<row r="2">{_inline("A2", "Ab-01")}{_inline("B2", vh)}{_inline("C2", vl)}<c r="D2"><v>3.5</v></c></row>'
                     f'<row r="4">{_inline("A4", "Ab-02")}{_inline("B4", vh)}<c r="C4" s="1"/><c r="D4" t="b"><v>1</v></c></row>'),
            ("메모", "<row>" + _inline("A1", "sequence") + "</row>")])),
        # a cover sheet, then the table under a title block (round 52)
        ("titled.xlsx", xlsx_book([
            ("안내", "<row>" + _inline("A1", "업체 A 후보 목록") + "</row>"),
            ("후보", f'<row r="1">{_inline("A1", "후보 항체 서열 목록")}</row><row r="2">{_inline("A2", "작성일: 2026-11-28")}</row>'
                     f'<row r="4">{_inline("A4", "No.")}{_inline("B4", "Clone ID")}{_inline("C4", "VH")}{_inline("D4", "VL")}</row>'
                     f'<row r="5"><c r="A5"><v>1</v></c>{_inline("B5", "C-01")}{_inline("C5", vh)}{_inline("D5", vl)}</row>')])),
        # no sheet names a sequence column: the first sheet with anything in it
        ("noheader.xlsx", xlsx_book([("빈", ""), ("A", f'<row>{_inline("A1", "Ab-1")}{_inline("B1", vh)}</row>'),
                                     ("B", f'<row>{_inline("A1", "x")}</row>')])),
        # typo'd header (round 49 rule), a number, formula text, an error value, cells with no r
        ("kinds.xlsx", xlsx_book([("S", f'<row>{_inline("A1", "name")}{_inline("B1", "sequense")}</row>'
                                        f'<row><c r="A2"><v>7</v></c><c r="B2" t="str"><f>C2</f><v>{vh}</v></c></row>'
                                        f'<row><c t="e"><v>#N/A</v></c><c t="inlineStr"><is><t>{vl}</t></is></c></row>')])),
        # an empty column between name and sequence; trailing styled cells are not columns
        ("gaps.xlsx", xlsx_book([("S", f'<row>{_inline("A1", "id")}{_inline("C1", "sequence")}<c r="F1" s="2"/></row>'
                                       f'<row>{_inline("A2", "G-1")}{_inline("C2", vh)}<c r="E2" s="2"><v></v></c></row>')])),
        # three columns with no header a reader knows: refused as for a CSV
        ("three.xlsx", xlsx_book([("S", f'<row>{_inline("A1", "a")}{_inline("B1", "b")}{_inline("C1", "c")}</row>')])),
        # rich text runs with a phonetic run, Excel's _xHHHH_, entities, character references, CDATA
        ("rich.xlsx", xlsx_book([("S", f'<row>{_s(("A1", 0), ("B1", 1))}</row><row>{_s(("A2", 2), ("B2", 3))}</row>')],
                                ["<t>id</t>", '<r><rPr><b/></rPr><t xml:space="preserve">seq</t></r><r><t>uence</t></r><rPh sb="0" eb="1"><t>ム</t></rPh>',
                                 "<t>a&amp;b &#x41;&#66; &lt;x&gt; _x000D_ _x005F_x0041_</t>",
                                 f"<t><![CDATA[{vh[:20]}]]>{vh[20:]}</t>"])),
        ("big.xlsx", xlsx_book([("후보", '<row r="1">' + _inline("A1", "이름") + _inline("B1", "서열") + "</row>"
                                 + "".join(f'<row r="{i + 2}">{_inline(f"A{i + 2}", sid)}{_inline(f"B{i + 2}", seq)}</row>'
                                           for i, (sid, seq) in enumerate(seqs)))])),
        ("empty.xlsx", xlsx_book([("Sheet1", "")])),
        ("onlyblank.xlsx", xlsx_book([("Sheet1", f'<row>{_inline("A1", "  ")}</row>')])),
        # damaged or refused
        ("notzip.xlsx", b"PK\x03\x04 not really a zip"),
        ("nobook.xlsx", xlsx_book(plain, plain_shared, drop=("xl/workbook.xml",))),
        ("nosheet.xlsx", xlsx_book(plain, plain_shared, drop=("xl/worksheets/sheet1.xml",))),
        ("doctype.xlsx", xlsx_book([("S", "")], extra={"xl/worksheets/sheet1.xml":
            '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><worksheet><sheetData/></worksheet>'})),
        ("badindex.xlsx", xlsx_book([("S", f'<row>{_s(("A1", 9))}</row>')], ["<t>x</t>"])),
        ("negindex.xlsx", xlsx_book([("S", '<row><c r="A1" t="s"><v>-1</v></c></row>')], ["<t>x</t>"])),
        ("entity.xlsx", xlsx_book([("S", '<row><c r="A1" t="inlineStr"><is><t>&nbsp;</t></is></c></row>')])),
        ("mismatch.xlsx", xlsx_book([("S", '<row><c r="A1"><v>1</v></row></c>')])),
        ("wide.xlsx", xlsx_book([("S", '<row><c r="XFE1"><v>1</v></c></row>')])),
        ("toobig.xlsx", _patch_size(xlsx_book(plain, plain_shared, compression=zipfile.ZIP_STORED),
                                    "xl/worksheets/sheet1.xml", 60_000_000)),
    ]
    stored = bytearray(xlsx_book(plain, plain_shared, compression=zipfile.ZIP_STORED))
    at = stored.find(b"<sheetData>")
    stored[at + 1] ^= 0x20                         # one letter changed: the CRC no longer matches
    cases.append(("crc.xlsx", bytes(stored)))
    return cases


def py_xlsx(data: bytes, filename: str) -> dict:
    """What abcheck.cli.load_input returns for these bytes saved as `filename`."""
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / filename
        path.write_bytes(data)
        try:
            entries, source = cli.load_input(str(path))
        except ValueError as exc:
            return {"ok": False, "error": str(exc)}
        return {"ok": True, "entries": [list(e) for e in entries], "source": source.replace(str(path), filename)}


def py_sheets(data: bytes) -> dict:
    try:
        return {"ok": True, "sheets": [[n, rows] for n, rows in xlsx.read_sheets(data)]}
    except ValueError as exc:
        return {"ok": False, "error": str(exc)}


def inflate_cases(n: int = 160, seed: int = 5) -> list[bytes]:
    """Raw deflate streams of every zlib strategy and level, over text-like and random data."""
    rng = random.Random(seed)
    strategies = [zlib.Z_DEFAULT_STRATEGY, zlib.Z_FILTERED, zlib.Z_HUFFMAN_ONLY, zlib.Z_RLE, zlib.Z_FIXED]
    alphabet = "ACDEFGHIKLMNPQRSTVWY<>/=\" \n"
    out = []
    for i in range(n):
        size = rng.choice([0, 1, 2, 17, 300, 5000, 70000])
        if i % 3 == 0:
            data = bytes(rng.getrandbits(8) for _ in range(size))
        else:
            data = "".join(rng.choice(alphabet) for _ in range(size)).encode()
        out.append(data)
    streams = []
    for i, data in enumerate(out):
        c = zlib.compressobj(rng.randint(0, 9), zlib.DEFLATED, -15, rng.randint(1, 9), strategies[i % len(strategies)])
        streams.append((data, c.compress(data) + c.flush()))
    return streams


def xlsx_diffs() -> tuple[int, int, list[str]]:
    cases = xlsx_cases()
    streams = inflate_cases()
    reqs = []
    for name, data in cases:
        b64 = base64.b64encode(data).decode("ascii")
        reqs += [{"op": "xlsx", "b64": b64, "filename": name}, {"op": "sheets", "b64": b64}]
    reqs += [{"op": "inflate", "b64": base64.b64encode(z).decode("ascii"), "size": len(d)} for d, z in streams]
    answers = run_node(reqs)
    diffs = []
    for i, (name, data) in enumerate(cases):
        for py, js, what in ((py_xlsx(data, name), answers[2 * i], "readXlsx"), (py_sheets(data), answers[2 * i + 1], "readSheets")):
            if py != js:
                diffs.append(f"[{what} {name}] python={str(py)[:300]} js={str(js)[:300]}")
    for (data, _), js in zip(streams, answers[2 * len(cases):]):
        if not js.get("ok") or base64.b64decode(js["b64"]) != data:
            diffs.append(f"[inflate {len(data)} bytes] js={str(js)[:200]}")
    return len(cases), len(streams), diffs


# --------------------------------------------------------------------------
# Number helpers
# --------------------------------------------------------------------------

def helper_values(rng: random.Random) -> tuple[list, list, list]:
    """Values for round(), repr(float) and sum(): random, exact ties and awkward ones."""
    floats = [rng.uniform(-20, 20) for _ in range(20000)]
    floats += [rng.uniform(-1, 1) * 10 ** rng.randint(-30, 30) for _ in range(5000)]
    floats += [k / 8 for k in range(-200, 200)] + [k / 1000 + 0.0005 for k in range(-3000, 3000)]
    floats += [k / 200 for k in range(-3000, 3000)] + [0.0, -0.0, 1e16, 1e15, 1e-4, 1e-5,
                                                      2.675, 1.005, 0.125, 0.375, 2.5, 3.5]
    rounds = [[x, n] for x in floats for n in (2, 3)] + [[x, 0] for x in floats[:2000]]
    sums = [[rng.choice([1.8, -4.5, -3.5, 2.5, -0.4, -3.2, 4.5, 3.8, -3.9, 1.9, 2.8,
                         -1.6, -0.8, -0.7, -0.9, -1.3, 4.2]) for _ in range(rng.randint(1, 130))]
            for _ in range(3000)]
    return rounds, floats, sums


def helper_diffs() -> tuple[int, list[str]]:
    rounds, floats, sums = helper_values(random.Random(7))
    strs = ["*", "'", '"', "'\"", "\\", "﻿", "\xa0", "\x7f", "\x00", "​", "é",
            "\U0001F600", "\U000E0001", "　", "한", "\ud800", " ", " ", "\x85"]
    answers = run_node([
        {"op": "round", "values": rounds},
        {"op": "repr", "values": floats},
        {"op": "reprStr", "values": strs},
    ])
    expected = [
        [repr(round(x, n)) for x, n in rounds],
        [repr(x) for x in floats],
        [repr(s) for s in strs],
    ]
    names = ["round", "float repr", "str repr"]
    inputs = [rounds, floats, strs]
    diffs = []
    for name, inp, exp, ans in zip(names, inputs, expected, answers):
        for i, (e, got) in enumerate(zip(exp, ans["values"])):
            if e != got:
                diffs.append(f"[{name}] input={inp[i]!r} python={e} js={got}")
    return sum(len(x) for x in inputs), diffs


# --------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------

def standard_cases() -> list[tuple[str, list[tuple[str, str]], float]]:
    corpus, edges = corpus_entries(), edge_cases()
    cases = [("corpus pH 7.4", corpus, 7.4), ("edge cases pH 7.4", edges, 7.4)]
    for ph in (5.0, 9.0):
        cases.append((f"corpus pH {ph}", corpus, ph))
        cases.append((f"edge cases pH {ph}", edges, ph))
    # each corpus record alone too, so a summary of one sequence is covered
    cases += [(f"single {sid}", [(sid, seq)], 7.4) for sid, seq in corpus]
    return cases


def fasta_cases(paths: list[Path]) -> list[tuple[str, list[tuple[str, str]], float]]:
    cases = []
    for path in paths:
        entries = fasta_entries(path)
        for i in range(0, len(entries), CHUNK):
            cases.append((f"{path.name}[{i}:{i + CHUNK}]", entries[i:i + CHUNK], 7.4))
    return cases


def main(argv: list[str]) -> int:
    if node_executable() is None:
        print("node 가 PATH 에 없다. Node.js 를 설치한 뒤 다시 실행하라.", file=sys.stderr)
        return 2

    total_diffs: list[str] = []

    n_helpers, diffs = helper_diffs()
    print(f"helpers (round/repr/sum): {n_helpers} values, {len(diffs)} differences")
    total_diffs += diffs

    ri_cases = read_input_cases() + fuzz_read_input_cases()
    diffs = read_input_diffs(ri_cases)
    print(f"readInput: {len(ri_cases)} inputs, {len(diffs)} differences")
    total_diffs += diffs

    n_books, n_streams, diffs = xlsx_diffs()
    print(f"xlsx: {n_books} workbooks, {n_streams} deflate streams, {len(diffs)} differences")
    total_diffs += diffs

    n, diffs = analyze_cases(standard_cases())
    print(f"synthetic corpus + edge cases (pH 7.4/5.0/9.0): {n} sequences, {len(diffs)} differences")
    total_diffs += diffs

    paths = [Path(a) for a in argv]
    if paths:
        cases = fasta_cases(paths)
        n_fasta, diffs = 0, []
        for i in range(0, len(cases), 8):  # a few chunks per node run keeps memory small
            k, d = analyze_cases(cases[i:i + 8])
            n_fasta += k
            diffs += d
        print(f"FASTA files ({len(paths)}): {n_fasta} sequences, {len(diffs)} differences")
        total_diffs += diffs

    for line in total_diffs[:MAX_SHOWN]:
        print("  " + line)
    if len(total_diffs) > MAX_SHOWN:
        print(f"  ... and {len(total_diffs) - MAX_SHOWN} more")
    print(f"total: {len(total_diffs)} differences")
    return 1 if total_diffs else 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
