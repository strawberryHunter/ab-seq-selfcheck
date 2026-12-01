"""Excel workbooks (.xlsx) read as they are, with the standard library only (round 51).

Before, an .xlsx was refused with "save it as CSV UTF-8 first": open Excel, Save As, pick the
format, save, come back and open the .csv. The workbooks here are written with zipfile the way
Excel lays one out; scripts/js_parity.py compares the browser engine on more shapes.
"""

from __future__ import annotations

import io
import subprocess
import sys
import zipfile
from xml.sax.saxutils import escape, quoteattr

import pytest

from abcheck import xlsx
from abcheck.cli import load_input, read_workbook

from .conftest import CORPUS_PATH

REPO_ROOT = CORPUS_PATH.resolve().parents[2]
MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
RELS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"


def _cell(ref: str, value: str) -> str:
    return f'<c r="{ref}" t="inlineStr"><is><t>{escape(value)}</t></is></c>'


def _book(sheets: list[tuple[str, list[list[str]]]], shared: list[str] | None = None,
          raw_rows: dict[int, str] | None = None) -> bytes:
    """A workbook of inline-string cells; `raw_rows` replaces a sheet's <sheetData> body."""
    ns = f'xmlns="{MAIN}" xmlns:r="{RELS}"'
    rels = [f'<Relationship Id="rId{i}" Type="{RELS}/worksheet" Target="worksheets/sheet{i}.xml"/>'
            for i in range(1, len(sheets) + 1)]
    parts = {"xl/workbook.xml": f"<workbook {ns}><sheets>" + "".join(
        f'<sheet name={quoteattr(n)} sheetId="{i}" r:id="rId{i}"/>' for i, (n, _) in enumerate(sheets, 1))
        + "</sheets></workbook>"}
    if shared is not None:
        rels.append(f'<Relationship Id="rS" Type="{RELS}/sharedStrings" Target="sharedStrings.xml"/>')
        parts["xl/sharedStrings.xml"] = f"<sst {ns}>" + "".join(f"<si>{s}</si>" for s in shared) + "</sst>"
    parts["xl/_rels/workbook.xml.rels"] = (
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + "".join(rels) + "</Relationships>")
    for i, (_, rows) in enumerate(sheets, 1):
        body = (raw_rows or {}).get(i) or "".join(
            "<row>" + "".join(_cell(f"{chr(65 + c)}{r}", v) for c, v in enumerate(row) if v) + "</row>"
            for r, row in enumerate(rows, 1))
        parts[f"xl/worksheets/sheet{i}.xml"] = f"<worksheet {ns}><sheetData>{body}</sheetData></worksheet>"
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, text in parts.items():
            zf.writestr(name, text)
    return buf.getvalue()


@pytest.fixture
def vh_vl(records) -> tuple[str, str]:
    return records[0]["sequence"], records[2]["sequence"]


def test_workbook_is_read_from_the_sheet_that_names_a_sequence_column(tmp_path, vh_vl):
    vh, vl = vh_vl
    path = tmp_path / "업체A 후보.xlsx"
    path.write_bytes(_book([("표지", [["업체 A 후보 목록"]]),
                            ("후보", [["Antibody", "VH", "VL", "비고"], ["Ab-01", vh, vl, "x"], ["Ab-02", vh, "", ""]]),
                            ("메모", [["sequence"]])]))
    entries, source = load_input(str(path))
    assert entries == [("Ab-01 VH", vh), ("Ab-01 VL", vl), ("Ab-02 VH", vh)]
    assert source == f"엑셀 파일 ({path} · 시트 후보)"      # the sheet is named when the book has several


def test_one_sheet_workbook_reads_like_its_csv(tmp_path, vh_vl):
    vh, vl = vh_vl
    path = tmp_path / "t.xlsx"
    path.write_bytes(_book([("Sheet1", [["이름", "서열"], ["A1", vh], ["A2", vl]])]))
    csv = tmp_path / "t.csv"
    csv.write_text(f"이름,서열\nA1,{vh}\nA2,{vl}\n", encoding="utf-8")
    assert load_input(str(path)) == (load_input(str(csv))[0], f"엑셀 파일 ({path})")


def test_without_a_named_sequence_column_the_first_sheet_with_content_is_read(vh_vl):
    vh, _ = vh_vl
    data = _book([("빈", []), ("A", [["Ab-1", vh]]), ("B", [["x", "y", "z"]])])
    assert read_workbook(data) == ([("Ab-1", vh)], "A")
    assert read_workbook(_book([("Sheet1", [])])) == ([], None)


def test_a_title_block_above_the_table_does_not_hide_the_sheet(vh_vl):
    """Round 52: most sheets in real workbooks start their table under a title block; such a
    sheet was passed over for the cover sheet in front of it."""
    vh, vl = vh_vl
    data = _book([("안내", [["업체 A 후보 목록"]]),
                  ("후보", [["후보 항체 서열 목록 (Lot 2611)"], ["작성일: 2026-11-28"], [],
                           ["No.", "Clone ID", "VH", "VL"], ["1", "C-01", vh, vl]])])
    assert read_workbook(data) == ([("C-01 VH", vh), ("C-01 VL", vl)], "후보")


def test_cells_are_read_as_the_file_stores_them():
    """Shared strings with rich-text runs (the phonetic run left out), Excel's _xHHHH_ escape,
    numbers, TRUE / FALSE, a cached formula result, an error value; gaps keep their column and
    trailing empty cells are not columns."""
    shared = ['<r><t>se</t></r><r><t>quence</t></r><rPh sb="0" eb="1"><t>ム</t></rPh>', "<t>a&amp;b_x000D_</t>"]
    body = ('<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v> 1 </v></c><c r="F1" s="3"/></row>'
            '<row r="2"><c r="A2"><v>7.4</v></c><c r="B2" t="b"><v>1</v></c><c r="C2" t="b"><v>0</v></c></row>'
            '<row r="3"><c r="A3" t="str"><f>B1&amp;"x"</f><v>QVQL</v></c><c t="e"><v>#N/A</v></c></row>')
    sheets = xlsx.read_sheets(_book([("S", [])], shared=shared, raw_rows={1: body}))
    assert sheets == [("S", [["sequence", "", "a&b\r"], ["7.4", "TRUE", "FALSE"], ["QVQL", "#N/A"]])]


@pytest.mark.parametrize("data", [
    b"PK\x03\x04 not a zip",
    b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\0" * 512,          # what a password-protected workbook is
])
def test_unreadable_workbook_says_what_to_do(tmp_path, data):
    path = tmp_path / "후보.xlsx"
    path.write_bytes(data)
    result = subprocess.run([sys.executable, "-m", "abcheck.cli", str(path)], cwd=REPO_ROOT,
                            capture_output=True, text=True, encoding="utf-8")
    assert result.returncode == 2
    assert "엑셀 파일을 열 수 없다" in result.stderr and "CSV UTF-8" in result.stderr
    assert "Traceback" not in result.stderr


@pytest.mark.parametrize("body", [
    '<row><c r="A1" t="s"><v>5</v></c></row>',                    # no such shared string
    '<row><c r="A1" t="s"><v>-1</v></c></row>',                   # would be the last one in Python
    '<row><c r="XFE1"><v>1</v></c></row>',                         # past Excel's last column
    '<row><c r="A1"><v>1</v></row></c>',                           # not well formed
])
def test_damaged_sheet_is_refused_not_half_read(body):
    with pytest.raises(ValueError, match="엑셀 파일을 열 수 없다"):
        xlsx.read_sheets(_book([("S", [])], shared=["<t>x</t>"], raw_rows={1: body}))


def test_entity_definitions_are_refused():
    """A document type can define entities that expand without end; a workbook never has one."""
    body = '<row><c r="A1" t="inlineStr"><is><t>x</t></is></c></row>'
    data = bytearray(_book([("S", [])], raw_rows={1: body}))
    buf = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(bytes(data))) as src, zipfile.ZipFile(buf, "w") as dst:
        for info in src.infolist():
            text = src.read(info)
            if info.filename.endswith("sheet1.xml"):
                text = b'<!DOCTYPE w [<!ENTITY a "aaaaaaaa">]>' + text
            dst.writestr(info.filename, text)
    with pytest.raises(ValueError, match="엑셀 파일을 열 수 없다"):
        xlsx.read_sheets(buf.getvalue())


def test_a_part_too_big_to_unpack_is_refused(monkeypatch):
    monkeypatch.setattr(xlsx, "MAX_PART_BYTES", 100)
    with pytest.raises(ValueError, match="너무 크다"):
        xlsx.read_sheets(_book([("S", [["id", "sequence"], ["a", "Q" * 200]])]))


def test_old_xls_is_refused_with_what_to_do(tmp_path):
    path = tmp_path / "old.xls"
    path.write_bytes(b"\xd0\xcf\x11\xe0")
    with pytest.raises(ValueError, match=r"\.xls\)은 읽지 않는다.*\.xlsx"):
        load_input(str(path))
