"""Command-line interface.

    python3 -m abcheck.cli <input> [--html] [--json] [--out-dir DIR]

The input type is detected automatically, one of three:
  - `.json`  — synthetic corpus format ({"sequences": [{"id", "sequence"}, ...]})
  - `.fasta` / `.fa` / `.faa` — FASTA file
  - `.csv` / `.tsv` — table saved from Excel (id and sequence columns)
  - anything else — a raw amino acid sequence string (for pasting)
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import re
import sys
from pathlib import Path

from . import __version__, xlsx
from ._streams import configure_streams
from .properties import DEFAULT_PH
from .render import as_html, as_json, as_text
from .report import SequenceReport, build_many

JSON_SUFFIXES = {".json"}
FASTA_SUFFIXES = {".fasta", ".fa", ".faa", ".fas"}
TABLE_SUFFIXES = {".csv": ",", ".tsv": "\t"}
EXCEL_SUFFIXES = {".xlsx", ".xls"}
SEQUENCE_HEADERS = {"sequence", "seq", "aa", "aa_sequence", "amino_acid", "서열", "아미노산 서열"}
#: Column names that name each candidate, compared after lower-casing and dropping spaces,
#: '_' and '-' ("Clone ID" -> "cloneid"). A serial-number column (NUMBER_HEADERS) names the
#: candidates only when a table has no column of these: "No. | Clone ID | VH | VL" used to
#: name its candidates "1 VH", "2 VH" ...
ID_HEADERS = {"id", "name", "seqid", "sequenceid", "이름", "후보", "후보명", "clone", "cloneid",
              "clonename", "antibody", "antibodyid", "antibodyname", "abid", "abname",
              "candidate", "candidateid", "sample", "sampleid", "samplename", "클론", "클론명",
              "항체", "항체명", "샘플", "샘플명"}
NUMBER_HEADERS = {"번호", "순번", "no", "no.", "#"}
#: How far down a table its header row is looked for, in non-empty rows: vendor workbooks put
#: a title block (a title, a date line) of one to five rows above the table.
HEADER_SEARCH_ROWS = 10
#: Column names of a sheet with one antibody per row and its chains in two columns, compared
#: after lower-casing and dropping spaces, '_' and '-' ("Heavy chain" -> "heavychain").
VH_HEADERS = {"vh", "heavy", "heavychain", "heavysequence", "heavychainsequence", "vhsequence",
              "vhseq", "중쇄", "중쇄서열", "vh서열"}
VL_HEADERS = {"vl", "vk", "vκ", "vλ", "vkappa", "vlambda", "light", "lightchain", "lightsequence",
              "lightchainsequence", "vlsequence", "vlseq", "vksequence", "경쇄", "경쇄서열", "vl서열"}


# --------------------------------------------------------------------------
# Reading input
# --------------------------------------------------------------------------

def read_fasta(text: str) -> list[tuple[str, str]]:
    """Convert FASTA text into a list of (id, sequence)."""
    entries: list[tuple[str, str]] = []
    seq_id: str | None = None
    chunks: list[str] = []

    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        if line.startswith(">"):
            if seq_id is not None:
                entries.append((seq_id, "".join(chunks)))
            seq_id = line[1:].split()[0] if len(line) > 1 else f"seq{len(entries) + 1}"
            chunks = []
        else:
            chunks.append(line)
    if seq_id is not None:
        entries.append((seq_id, "".join(chunks)))
    return entries


def read_corpus_json(text: str) -> list[tuple[str, str]]:
    """Convert corpus JSON into a list of (id, sequence).

    Accepts {"sequences": [...]} or a top-level list. Each item must have a
    "sequence" key; items without an "id" are named by their position.
    """
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError(
            f"JSON 형식이 깨져 있다 ({exc.lineno}번째 줄 {exc.colno}번째 글자 근처). "
            "쉼표·따옴표·괄호가 빠지지 않았는지 확인하라."
        ) from None
    items = data.get("sequences", data) if isinstance(data, dict) else data
    if not isinstance(items, list):
        raise ValueError(
            "JSON 형식을 알 수 없다. {\"sequences\": [{\"id\": ..., \"sequence\": ...}]} "
            "또는 같은 모양의 리스트여야 한다."
        )

    entries: list[tuple[str, str]] = []
    for i, item in enumerate(items, start=1):
        if isinstance(item, str):
            entries.append((f"seq{i}", item))
            continue
        if not isinstance(item, dict) or "sequence" not in item:
            raise ValueError(f"{i}번째 항목에 'sequence' 키가 없다.")
        entries.append((str(item.get("id", f"seq{i}")), str(item["sequence"])))
    return entries


def read_table(text: str, delimiter: str) -> list[tuple[str, str]]:
    """Convert a CSV/TSV table (e.g. saved from Excel) into a list of (id, sequence).

    With a header row, the sequence column is found by name (sequence/seq/서열/...) and the
    id column likewise; without one, two columns are read as (id, sequence) and one column as
    sequences only. Two columns whose first row names one of them as the id column (ID_HEADERS,
    NUMBER_HEADERS) have a header all the same: the other column is the sequence, whatever it
    is called. Rows above the first row naming a sequence or VH / VL column (within
    HEADER_SEARCH_ROWS) are a title block, not candidates.

    A sheet with one antibody per row and VH / VL columns (VH_HEADERS / VL_HEADERS) gives two
    entries per row, "<name> VH" and "<name> VL"; an empty chain cell is a chain not given.
    Such a header is checked before the headerless two-column case: "VH,VL" used to be read as
    (name, sequence), turning the VH sequence into a name.
    """
    reader = csv.reader(io.StringIO(text), delimiter=delimiter)
    try:
        rows = [r for r in reader if any(c.strip() for c in r)]
    except csv.Error:
        # csv.Error is not a ValueError, so it used to escape as a traceback; and its English
        # text differs between Python versions. Say what to check, with the line.
        raise ValueError(
            f"표 파일의 {reader.line_num}번째 줄 근처에서 형식이 깨져 있다. "
            "따옴표(\")가 짝이 맞는지, 한 칸 안에 줄바꿈이 들어가지 않았는지 확인하라."
        ) from None
    return table_entries(rows)


def table_entries(rows: list[list[str]]) -> list[tuple[str, str]]:
    """read_table's reading of a table already split into cells (an Excel sheet's too)."""
    rows = [r for r in rows if any(c.strip() for c in r)]
    # A title block above the table (a title, a date line) used to be read as candidates of
    # its own, and the table's sequences not at all: the table starts at its header row.
    rows = rows[_header_row(rows) or 0:]
    if not rows:
        return []

    header = [c.strip().lower() for c in rows[0]]
    seq_col = next((i for i, h in enumerate(header) if h in SEQUENCE_HEADERS), None)
    folded = ["".join(ch for ch in h if ch not in " _-") for h in header]
    vh_col = next((i for i, h in enumerate(folded) if h in VH_HEADERS), None)
    vl_col = next((i for i, h in enumerate(folded) if h in VL_HEADERS), None)
    if seq_col is not None and (vh_col is not None or vl_col is not None):
        raise ValueError(
            "표에 서열 열('sequence' · '서열')과 VH · VL 열이 함께 있다. 어느 쪽을 읽을지 정할 수 "
            "없으니 한쪽만 남겨라 — 한 줄에 서열 하나면 'sequence', 항체 한 줄에 두 체인이면 'VH' 와 'VL'."
        )
    if vh_col is not None or vl_col is not None:
        return _read_paired_rows(rows, header, vh_col, vl_col)
    if seq_col is not None:
        id_col = _id_column(header)
        body = rows[1:]
    elif len(rows[0]) == 2:
        # A first row naming its id column ("name,sequense") is a header whose sequence column
        # has a name not in SEQUENCE_HEADERS; it used to become a candidate of its own, "name".
        named = [i for i, f in enumerate(folded) if f in ID_HEADERS or f in NUMBER_HEADERS]
        if len(named) == 1:
            id_col = named[0]
            seq_col, body = 1 - id_col, rows[1:]
        else:
            seq_col, id_col, body = 1, 0, rows
    elif len(rows[0]) == 1:
        seq_col, id_col, body = 0, None, rows
    else:
        raise ValueError(
            "표에서 서열 열을 찾지 못했다. 첫 줄에 열 이름을 넣어라 — 서열 열은 "
            "'sequence' 또는 '서열', 항체 한 줄에 VH · VL 이 따로 있으면 'VH' 와 'VL', "
            "이름 열은 'id' 또는 '이름'."
        )

    entries: list[tuple[str, str]] = []
    for n, row in enumerate(body, start=1):
        seq = row[seq_col].strip() if seq_col < len(row) else ""
        name = row[id_col].strip() if id_col is not None and id_col < len(row) else ""
        entries.append((name or f"seq{n}", seq))
    return entries


def _id_column(header: list[str]) -> int | None:
    """The column that names each candidate: the first named in ID_HEADERS, else the first
    serial-number column (NUMBER_HEADERS), else None. `header` is lower-cased and stripped."""
    folded = ["".join(ch for ch in h if ch not in " _-") for h in header]
    for names in (ID_HEADERS, NUMBER_HEADERS):
        col = next((i for i, f in enumerate(folded) if f in names), None)
        if col is not None:
            return col
    return None


def _header_row(rows: list[list[str]]) -> int | None:
    """Index of the first of the first HEADER_SEARCH_ROWS rows that names a sequence or VH / VL
    column, else None. `rows` are the table's non-empty rows."""
    return next((i for i, row in enumerate(rows[:HEADER_SEARCH_ROWS])
                 if _names_a_sequence_column(row)), None)


def _read_paired_rows(rows: list[list[str]], header: list[str],
                      vh_col: int | None, vl_col: int | None) -> list[tuple[str, str]]:
    """One antibody per row: "<name> VH" then "<name> VL" (see read_table).

    The name is the id column (_id_column) or else the first column that is neither chain.
    A row with a name but no chain at all gives one empty entry, so validation reports it
    instead of the row disappearing.
    """
    chain_cols = [(c, mark) for c, mark in ((vh_col, "VH"), (vl_col, "VL")) if c is not None]
    used = {c for c, _ in chain_cols}
    id_col = _id_column(header)
    if id_col is None:
        id_col = next((i for i in range(len(header)) if i not in used), None)

    entries: list[tuple[str, str]] = []
    for n, row in enumerate(rows[1:], start=1):
        name = (row[id_col].strip() if id_col is not None and id_col < len(row) else "") or f"seq{n}"
        given = [(mark, row[c].strip()) for c, mark in chain_cols if c < len(row) and row[c].strip()]
        if not given:
            entries.append((name, ""))
        entries.extend((f"{name} {mark}", seq) for mark, seq in given)
    return entries


def _read_text(path: Path) -> str:
    """Read a text file the way researchers' tools save it.

    Windows Notepad and Excel write UTF-8 with a BOM, UTF-16, or the Korean ANSI code page
    (cp949). A BOM left in place once made the first FASTA record vanish silently, because
    the first line no longer started with '>'.
    """
    data = path.read_bytes()
    for bom, encoding in ((b"\xef\xbb\xbf", "utf-8-sig"), (b"\xff\xfe", "utf-16"),
                          (b"\xfe\xff", "utf-16")):
        if data.startswith(bom):
            return data.decode(encoding)
    for encoding in ("utf-8", "cp949"):
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            continue
    raise ValueError(
        f"파일의 글자 인코딩을 알 수 없다: {path}. "
        "메모장이나 엑셀에서 'UTF-8' 로 다시 저장한 뒤 넣어라."
    )


XLS_ERROR = ("옛 엑셀 형식(.xls)은 읽지 않는다. 엑셀에서 '파일 → 다른 이름으로 저장' 으로 "
             ".xlsx 나 'CSV UTF-8' 로 저장한 뒤 넣어라.")


def _names_a_sequence_column(row: list[str]) -> bool:
    header = [c.strip().lower() for c in row]
    folded = ["".join(ch for ch in h if ch not in " _-") for h in header]
    return (any(h in SEQUENCE_HEADERS for h in header)
            or any(f in VH_HEADERS or f in VL_HEADERS for f in folded))


def read_workbook(data: bytes) -> tuple[list[tuple[str, str]], str | None]:
    """The sequences of an .xlsx workbook, and the sheet's name when the book has several.

    The sheet read is the first, in tab order, with a row naming a sequence or VH / VL column
    (a header row under a title block counts: _header_row), so a cover or notes sheet in front
    of the table is passed over; without such a sheet, the first one with anything in it. Its
    rows are read like a CSV (table_entries).
    """
    filled = []
    for name, rows in xlsx.read_sheets(data):
        rows = [r for r in rows if any(c.strip() for c in r)]
        if rows:
            filled.append((name, rows))
    if not filled:
        return [], None
    name, rows = next(((n, r) for n, r in filled if _header_row(r) is not None), filled[0])
    return table_entries(rows), (name if len(filled) > 1 else None)


def load_input(raw: str) -> tuple[list[tuple[str, str]], str]:
    """Convert the input into a list of (id, sequence) plus a description of the input type."""
    path = Path(raw)
    looks_like_path = len(raw) < 4096 and ("/" in raw or "\\" in raw or "." in raw or path.exists())

    if looks_like_path and path.is_dir():
        raise ValueError(f"폴더가 아니라 파일을 넣어야 한다: {raw}")

    if looks_like_path and path.exists():
        suffix = path.suffix.lower()
        if suffix == ".xls":
            raise ValueError(XLS_ERROR)
        if suffix == ".xlsx":
            entries, sheet = read_workbook(path.read_bytes())
            return entries, f"엑셀 파일 ({path}{' · 시트 ' + sheet if sheet else ''})"
        text = _read_text(path)
        if suffix in TABLE_SUFFIXES:
            return read_table(text, TABLE_SUFFIXES[suffix]), f"표 파일 ({path})"
        if suffix in JSON_SUFFIXES:
            return read_corpus_json(text), f"코퍼스 JSON ({path})"
        if suffix in FASTA_SUFFIXES or text.lstrip().startswith(">"):
            return read_fasta(text), f"FASTA ({path})"
        # Unknown extension: treat it as a sequence file
        return [(path.stem, text)], f"서열 파일 ({path})"

    # Only report a missing file when it really looks like one: a known extension or a folder
    # separator. A pasted sequence with alignment gaps ("QVQL....VTVSS") also contains '.',
    # and used to be reported as a missing file.
    known_suffix = path.suffix.lower() in (
        JSON_SUFFIXES | FASTA_SUFFIXES | set(TABLE_SUFFIXES) | EXCEL_SUFFIXES | {".txt"}
    )
    filename_shaped = (
        raw.count(".") == 1 and len(raw) < 100 and 1 <= len(path.suffix) - 1 <= 5
        and path.suffix[1:].isalnum()
    )
    if looks_like_path and not path.exists() and (
        known_suffix or filename_shaped or "/" in raw or "\\" in raw
    ):
        raise FileNotFoundError(f"파일을 찾을 수 없다: {raw}")

    if raw.lstrip().startswith(">"):
        return read_fasta(raw), "붙여넣은 FASTA"
    return [("입력 서열", raw)], "붙여넣은 서열"


# --------------------------------------------------------------------------
# Running
# --------------------------------------------------------------------------

class _KoreanArgumentParser(argparse.ArgumentParser):
    """argparse with Korean error messages -- the users are researchers, not programmers.

    argparse's own messages are English and name internals ("arguments are required: input").
    Translate the common ones and always end with a runnable example.
    """

    _MESSAGES = [
        ("the following arguments are required: input",
         "검사할 서열이나 파일을 넣지 않았다."),
        ("unrecognized arguments:", "알 수 없는 옵션이 있다:"),
        ("invalid float value:", "숫자가 아닌 값이 들어왔다:"),
        ("expected one argument", "옵션 뒤에 값이 빠졌다."),
    ]

    def error(self, message: str):  # noqa: D401 -- argparse API
        message = re.sub(r"^argument (\S+): ", r"\1 옵션: ", message)
        for english, korean in self._MESSAGES:
            if english in message:
                message = message.replace(english, korean)
                break
        self.exit(2, (
            f"오류: {message}\n\n"
            "사용 예:\n"
            '  python3 -m abcheck.cli "서열"                 서열 하나를 터미널에서 보기\n'
            "  python3 -m abcheck.cli 후보.fasta --html      여러 서열을 HTML 리포트로\n"
            "전체 도움말: python3 -m abcheck.cli --help\n"
        ))


def _build_parser() -> argparse.ArgumentParser:
    parser = _KoreanArgumentParser(
        prog="python3 -m abcheck.cli",
        description=(
            "항체 가변도메인(VH/VL) 서열의 CDR 위치와 developability 플래그를 점검한다. "
            "스크리닝 휴리스틱이며 numbering 엔진이 아니다."
        ),
        epilog=(
            "예시:\n"
            '  python3 -m abcheck.cli "QVQL...SS"\n'
            "  python3 -m abcheck.cli data/synthetic/sequences.json --html\n"
            "  python3 -m abcheck.cli my_seqs.fasta --json > result.json\n"
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument(
        "input",
        help="아미노산 서열, FASTA 파일, 또는 코퍼스 JSON 파일",
    )
    parser.add_argument("--html", action="store_true", help="HTML 리포트를 파일로 만든다")
    parser.add_argument("--json", action="store_true", help="JSON 을 표준출력으로 낸다")
    parser.add_argument(
        "--out-dir", default="sample_output", type=Path,
        help="HTML 리포트를 쓸 디렉터리 (기본: sample_output)",
    )
    parser.add_argument(
        "--out-name", default="report.html",
        help="HTML 파일 이름 (기본: report.html)",
    )
    parser.add_argument(
        "--ph", default=DEFAULT_PH, type=float,
        help=f"net charge 를 계산할 pH (기본: {DEFAULT_PH})",
    )
    parser.add_argument("--version", action="version", version=f"abcheck {__version__}")
    return parser


def main(argv: list[str] | None = None) -> int:
    configure_streams()
    args = _build_parser().parse_args(argv)

    try:
        entries, source = load_input(args.input)
    except (FileNotFoundError, ValueError, json.JSONDecodeError, PermissionError) as exc:
        print(f"입력을 읽을 수 없다: {exc}", file=sys.stderr)
        return 2

    if not entries:
        print("처리할 서열이 없다.", file=sys.stderr)
        return 2

    reports: list[SequenceReport] = build_many(entries, args.ph)
    rejected = [r for r in reports if not r.ok]

    # Nothing passed validation: there is no result to read, only something to fix. Show just
    # that, instead of burying a 3-line fix under the full report's notices and empty tables.
    if len(rejected) == len(reports) and not (args.json or args.html):
        _print_rejections(rejected, sys.stdout)
        print("\n고친 뒤 같은 명령을 다시 실행하면 된다. 결과 리포트는 만들지 않았다.")
        return 1

    if args.json:
        sys.stdout.write(as_json(reports))
    elif not args.html:
        print(as_text(reports))

    if args.html:
        out_dir: Path = args.out_dir
        out_path = out_dir / args.out_name
        try:
            out_dir.mkdir(parents=True, exist_ok=True)
            out_path.write_text(as_html(reports), encoding="utf-8")
        except OSError as exc:
            print(
                f"HTML 리포트를 저장하지 못했다: {out_path} ({exc.strerror or exc}). "
                "--out-dir 로 쓰기 가능한 다른 폴더를 지정하라.",
                file=sys.stderr,
            )
            return 2
        print(f"HTML 리포트를 썼다: {out_path.resolve()}", file=sys.stderr)
        print(f"  브라우저로 열기: {out_path.resolve().as_uri()}", file=sys.stderr)

    if rejected:
        print("", file=sys.stderr)
        _print_rejections(rejected, sys.stderr)

    # Keep going after rejections: in a mixed batch the recheck list matters just as much.
    not_confident = [r for r in reports if r.ok and not r.confident]
    if not_confident:
        print("", file=sys.stderr)
        print(
            f"주석을 신뢰할 수 없는 서열 {len(not_confident)}건 "
            f"(ANARCI/IMGT 재확인 필요): "
            + ", ".join(r.seq_id for r in not_confident),
            file=sys.stderr,
        )

    done = len(reports) - len(rejected)
    print(
        f"처리 완료: {source} — 서열 {len(reports)}건 중 {done}건 분석"
        + (f", {len(rejected)}건은 입력 오류로 제외" if rejected else ""),
        file=sys.stderr,
    )
    return 1 if rejected else 0


def _print_rejections(rejected: list[SequenceReport], stream) -> None:
    print(f"입력 검증에서 걸러진 서열 {len(rejected)}건:", file=stream)
    for report in rejected:
        print(f"  [{report.seq_id}]", file=stream)
        for err in report.errors:
            print(f"    - {err}", file=stream)


if __name__ == "__main__":
    raise SystemExit(main())
