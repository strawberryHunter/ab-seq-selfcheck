"""The worksheets of an .xlsx workbook as rows of text, with the standard library only.

An .xlsx file is a zip of XML parts: xl/workbook.xml lists the sheets in tab order,
xl/_rels/workbook.xml.rels says which part holds each, and the shared-strings part holds the
text that cells refer to by number. A cell is read as the file stores it: the cached result of
a formula, a number as written ("7.4"), TRUE / FALSE. Styles, hidden rows and merged cells are
not looked at, and trailing empty cells are not columns.

web/abcheck-engine.js reads workbooks the same way (`readXlsx`); scripts/js_parity.py compares
the two on the same files.
"""

from __future__ import annotations

import io
import re
import xml.etree.ElementTree as ET
import zipfile
import zlib

#: Largest part read after unpacking; a bigger sheet is refused rather than filling memory.
MAX_PART_BYTES = 50_000_000
#: Columns A..XFD, Excel's own limit.
MAX_COLUMNS = 16384

OPEN_ERROR = ("엑셀 파일을 열 수 없다. 암호가 걸려 있거나 파일이 손상됐을 수 있다 — 엑셀에서 암호를 풀고 "
              "다시 저장하거나, '파일 → 다른 이름으로 저장 → CSV UTF-8' 로 저장한 .csv 를 넣어라.")
SIZE_ERROR = ("엑셀 시트가 너무 크다 (압축을 풀면 50 MB 초과). 이름과 서열 열만 남겨 "
              "'CSV UTF-8' 로 저장한 .csv 를 넣어라.")

_ESCAPE = re.compile(r"_x([0-9A-Fa-f]{4})_")


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].rsplit(":", 1)[-1]


def _attr(el: ET.Element, name: str) -> str | None:
    for key, value in el.attrib.items():
        if _local(key) == name:
            return value
    return None


def _children(el: ET.Element, name: str) -> list[ET.Element]:
    return [c for c in el if _local(c.tag) == name]


def _strings(el: ET.Element) -> str:
    """The text of a shared or inline string: every <t>, not the phonetic <rPh> runs."""
    out: list[str] = []

    def walk(e: ET.Element) -> None:
        for child in e:
            name = _local(child.tag)
            if name == "t":
                out.append(child.text or "")
            elif name != "rPh":
                walk(child)

    walk(el)
    # Excel writes characters XML cannot hold as _xHHHH_ (a CR is _x000D_)
    return _ESCAPE.sub(lambda m: chr(int(m.group(1), 16)), "".join(out))


def _column(ref: str | None) -> int | None:
    """'C7' -> 2; None when the reference has no column letters."""
    n = 0
    for ch in ref or "":
        if "A" <= ch <= "Z":
            n = n * 26 + ord(ch) - 64
        else:
            break
    return n - 1 if n else None


def _part(zf: zipfile.ZipFile, name: str) -> ET.Element:
    info = zf.getinfo(name)
    if info.file_size > MAX_PART_BYTES:
        raise ValueError(SIZE_ERROR)
    data = zf.read(info)
    # A document type can define entities that expand without end; a workbook has none
    if re.search(rb"<!DOCTYPE", data, re.IGNORECASE):
        raise ValueError(OPEN_ERROR)
    return ET.fromstring(data)


def _target(target: str) -> str:
    return target[1:] if target.startswith("/") else "xl/" + target


def _rows(sheet: ET.Element, shared: list[str]) -> list[list[str]]:
    rows: list[list[str]] = []
    for row in sheet.iter():
        if _local(row.tag) != "row":
            continue
        cells: dict[int, str] = {}
        col = -1
        for c in _children(row, "c"):
            named = _column(_attr(c, "r"))
            col = named if named is not None else col + 1
            if col >= MAX_COLUMNS:
                raise ValueError(OPEN_ERROR)
            kind = _attr(c, "t")
            v = next(iter(_children(c, "v")), None)
            raw = (v.text or "") if v is not None else ""
            if kind == "s":
                index = raw.strip()
                if not (index.isascii() and index.isdigit()) or int(index) >= len(shared):
                    raise ValueError(OPEN_ERROR)
                value = shared[int(index)]
            elif kind == "inlineStr":
                value = "".join(_strings(i) for i in _children(c, "is"))
            elif kind == "b":
                value = "TRUE" if raw.strip() == "1" else "FALSE"
            else:
                value = raw
            cells[col] = value
        width = max((k + 1 for k, v in cells.items() if v != ""), default=0)
        rows.append([cells.get(k, "") for k in range(width)])
    return rows


def read_sheets(data: bytes) -> list[tuple[str, list[list[str]]]]:
    """Every worksheet of the workbook, in tab order, as (sheet name, rows of cell text).

    Raises ValueError with a message for the user when the file is not a readable workbook.
    """
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            names = set(zf.namelist())
            book = _part(zf, "xl/workbook.xml")
            rels = {}
            shared_part = None
            if "xl/_rels/workbook.xml.rels" in names:
                for rel in _part(zf, "xl/_rels/workbook.xml.rels"):
                    rid, target = _attr(rel, "Id"), _attr(rel, "Target")
                    if rid is None or target is None:
                        continue
                    rels[rid] = _target(target)
                    if (_attr(rel, "Type") or "").endswith("/sharedStrings"):
                        shared_part = _target(target)
            shared = ([_strings(si) for si in _part(zf, shared_part) if _local(si.tag) == "si"]
                      if shared_part in names else [])
            sheets = []
            for holder in _children(book, "sheets"):
                for sheet in _children(holder, "sheet"):
                    part = rels.get(_attr(sheet, "id") or "")
                    if part is None:
                        raise ValueError(OPEN_ERROR)
                    sheets.append((_attr(sheet, "name") or "", _rows(_part(zf, part), shared)))
            return sheets
    except (zipfile.BadZipFile, zlib.error, KeyError, ET.ParseError, UnicodeDecodeError,
            NotImplementedError, RuntimeError, EOFError, OSError) as exc:
        # RuntimeError: an encrypted entry; NotImplementedError: a compression zip does not know
        raise ValueError(OPEN_ERROR) from exc
