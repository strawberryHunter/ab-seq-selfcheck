# ab-seq-selfcheck

**Try it in the browser: [AbCheck](https://claude.ai/artifact/McxRAXBRBDdWuWX3RpRYXX)** — nothing to install; the analysis runs in
the page and sequences are not sent anywhere. The same page is
[`web/abcheck.html`](web/abcheck.html) in this repository.

A screening tool that annotates **CDR positions** and flags **developability
liabilities** in antibody variable domain (VH/VL) sequences. Built for the
candidate-triage step: a 30-second read on whether a sequence is worth carrying
forward.

No dependencies — Python 3.9+ standard library only. It makes no network calls,
so proprietary sequences never leave the machine.

**English** · [한국어](README.ko.md)

![46-second demo with Korean captions: paste a FASTA panel, analyse, review list, one candidate, panel views, copy for Excel](docs/demo.gif)

The same clip at 1920×1080: [docs/demo.mp4](docs/demo.mp4). It was recorded from the real page in headless Chrome with the synthetic sequences of this repository.

![AbCheck in the browser: eight antibodies pasted as FASTA, listed as VH+VL pairs with the triage result of each chain](docs/img/app-list.png)

```bash
python3 -m abcheck.cli candidates.fasta --html
```

> The tool's own output (reports, error messages) is in Korean — it was built for
> Korean research teams. Step-by-step usage docs are in Korean too:
> [user manual PDF](docs/manual/abcheck_manual.pdf) (22 pages, real outputs and
> screenshots) and [TUTORIAL.md](TUTORIAL.md).

## Validation

Measured on **7,000 sequences** from the Observed Antibody Space (OAS) public
repertoire database, across 7 datasets spanning naive B, memory B, plasma B, plasmablast and
unsorted B cells in human and mouse. The numbers are reproducible →
[`scripts/validate_on_oas.py`](scripts/validate_on_oas.py)

| Metric | Result |
|---|---|
| Chain (H/L) assignment | **0 incorrect** / 6,984 |
| CDR annotation success | 98.7% |
| **CDR boundaries** vs ANARCI ground truth, germline family and IMGT length fixed (7 datasets, 16,498 comparisons) | **0.35% deviation** |
| FR3 motif → conserved Cys distance = 29 (measured before the cross-check existed) | 3,429 / 3,443 — all 14 exceptions were motifs matched in the wrong place |

OAS ships ANARCI annotations (IMGT numbering) alongside each sequence, which makes
CDR boundaries checkable against ground truth. Because this tool approximates
**Kabat** boundaries, string equality is the wrong metric — the comparison asks
whether the *offset* between the two schemes is consistent. Within a germline family
and IMGT CDR length it is constant →
[`scripts/compare_with_anarci.py`](scripts/compare_with_anarci.py)

**Running on real data surfaced seven bugs** that the synthetic test corpus could not
have caught, because the synthetic data was built from the same assumptions as the
code. One fix was **rejected once and reversed after comparing with ground truth** —
a frequency distribution tells you what is common, not what is correct. The full
account is in [VALIDATION.md](VALIDATION.md).

## Design principles

- **Never guess.** When an anchor residue is missing, the tool reports
  *not confident* with a reason instead of inventing a position. This is why chain
  assignment has zero incorrect calls across the 6,984 sequences that passed input
  validation.
- **No overall verdict.** The tool does not produce a developability score.
  Weighting one `NG` in a CDR against two `DG` in framework has no agreed answer, and
  once a number exists, people read the number instead of the evidence.
- **Always show the evidence.** Every flag carries an explanation of why it matters.
- **It is a screening heuristic, not a numbering engine.** It does not replace
  ANARCI/IMGT, and every output says so.

### Limitations

- CDR boundaries are approximate. Insertions and deletions can shift them.
- Liability flags look at sequence motifs only. Without structure (solvent
  accessibility), a buried residue that poses no real problem is still flagged.
- pI, GRAVY and net charge are sequence-based estimates and can differ from
  measured values.

### Re-check with ANARCI/IMGT when

1. a sequence comes back `confident=False`;
2. a CDR length falls outside the typical range;
3. the sequence may be a non-standard scaffold (nanobody/VHH, scFv, bispecific linker);
4. **you are about to drop a candidate based on this output.**

## Quick start

Run from the repository root (on Windows, use `py` instead of `python3`). To use it from
any folder, run `python3 -m pip install .` once and then call `abcheck`.

Input can be a pasted sequence, FASTA, an Excel workbook (`.xlsx`, read as it is: the first
sheet whose header names a sequence or `VH`/`VL` column) or a CSV/TSV saved from Excel
(`id`/`sequence` columns, or one antibody per row with `VH`/`VL` columns; a title block above
the header row is skipped, and names come from an `id` / `Clone` / `Antibody` / `Sample`
column before a `No.` one), or JSON; UTF-8, UTF-8 with BOM, UTF-16 and cp949 files are all read.

**1. One sequence, printed as a table**

```bash
python3 -m abcheck.cli "YITTIETSSFHYGRVRHEIEQCALLKGGLSRAHSIWVRQALKLPYITVTKDNREFVYFQEVGQYDKATLSHQSVSESLQHSLQSSLPVVRVVYYCKLAPSGSYFGRVWGQGLGSSGGF"
```

**2. Many sequences, single-file HTML report** (`sample_output/report.html`)

```bash
python3 -m abcheck.cli data/synthetic/sequences.json --html
```

FASTA files work the same way:

```bash
python3 -m abcheck.cli my_sequences.fasta --html --out-dir results
```

**3. JSON for scripts or spreadsheets**

```bash
python3 -m abcheck.cli data/synthetic/sequences.json --json > result.json
```

| Option | Meaning | Default |
|---|---|---|
| `--html` | write an HTML report | off (terminal table) |
| `--json` | print JSON to stdout | off |
| `--out-dir` / `--out-name` | where to write the HTML report | `sample_output` / `report.html` |
| `--ph` | pH for net charge | 7.4 |

Exit codes: `0` processed (sequences flagged *not confident* still count as
processed), `1` some input failed validation, `2` input could not be read.

## Browser app

[`web/abcheck.html`](web/abcheck.html) ([live copy](https://claude.ai/artifact/McxRAXBRBDdWuWX3RpRYXX)) is the same analysis as one
self-contained page: open it, paste sequences or drop files. The page makes no network call
(a test checks this), so sequences stay on the machine. Screens and messages are in Korean.

### What a review takes

| Task | By hand | In the page |
|---|---|---|
| Enter a panel | one sequence at a time | paste FASTA or spreadsheet rows, or drop several FASTA · CSV · TSV · Excel · JSON files at once: 3 actions |
| Find liability motifs with their CDR / framework place | read every sequence | automatic, underlined in the CDRs and listed per chain |
| Filter by the team's criteria | check each candidate | a rule set made once (7 actions), kept in the browser and applied to every analysis; handed to a colleague as one line of text |
| Results into a spreadsheet or a mail | retype | 1 click: Excel table, mail text, FASTA, CSV, JSON |
| Compare a parent with its variants | read two sequences side by side | 3 actions: every substitution against the reference, piece by piece over the whole domain |
| Meeting sheet | build a table | 1 click per antibody + 2; ten antibodies fit one A4 page, and the page count shows before saving |

Steps were counted by doing each task with real input; [CHANGELOG.md](CHANGELOG.md) has the
count before and after each version of the page.

![CDR 비교 with P1 as the reference: a dot where a variant has the reference's residue, CDR and framework differences counted](docs/img/app-compare.png)

![The candidate drawer of P1-v4: what it changes against P1 (I5A in FR1, Y103A in CDR-H3) and the two side by side](docs/img/app-drawer.png)

![한 장: the picked antibodies on one A4 sheet with their substitutions against P1 and a note](docs/img/app-sheet.png)

<img src="docs/img/app-phone.png" width="260" alt="The list on a phone, dark theme">

### How it is built

- **Same engine.** [`web/abcheck-engine.js`](web/abcheck-engine.js) is a JavaScript port of
  `abcheck/`. [`scripts/js_parity.py`](scripts/js_parity.py) runs both engines and compares
  every output field: `tests/test_js_parity.py` does it on the synthetic corpus and edge cases
  (it needs `node`), and on the 7,000 OAS sequences of the validation it found 0 differences
  ([VALIDATION.md](VALIDATION.md#browser-engine)).
- **Around the engine.** [`web/app-lib.js`](web/app-lib.js) holds the page's own logic as pure
  functions, tested through `node` in `tests/test_web_app.py`: reading pasted and dropped
  input, rule sets (the default set reproduces the engine's triage on every parity
  analysis), VH/VL partners found by name (exactly two chains, one VH and one VL by the
  engine), comparison against a reference (no alignment: pieces of another length are named
  and left out), groups of candidates whose CDR3 differ in a few residues, the motif
  table, substitution trials (`N56Q` applied and run through the same engine and rules),
  notes, and every export. A JSON result carries the review (picks, notes, references) and
  gives it back when it is opened; without marks it equals the CLI's `--json` output.
- **What it does not do.** No overall score and no ranking by liability count; risk is
  written as text, not colour; a candidate whose CDR borders are not confident is
  "판정 불가", never "기준 해당 없음".
- **Shell.** The layout values are shared with two sibling tools and measured by one script
  kept outside this repository; the only addresses in the page are links to those tools
  and to `VALIDATION.md`, followed only when pressed.
- **Build.** `python3 web/build.py` inlines `web/app.html`, `web/app-lib.js`, the engine and
  the bundled fonts into `web/abcheck.html`; `--check` fails when the committed page is
  stale, and the test suite runs the same check.

## What it reports

### CDR annotation

Conserved-residue anchors approximate Kabat boundaries. Chain type is inferred from
the terminal motif (`WGxG` → heavy, `FGxG` → light). Coordinates are 1-based and
inclusive.

| Chain | Search order |
|---|---|
| VH | `Cys22` → **CDR-H1** (from Cys22+9) → `Trp36` (followed by `[VIA][RKQ]Q`) → **CDR-H2** (from Trp36+14) → FR3 motif `[RKQ].[TSAV][IMLFV][STAN]` → `Cys92` (preceded by `Y/F`) → **CDR-H3** (from Cys92+3) → `WGxG` |
| VL | `Cys23` → **CDR-L1** (from Cys23+1) → `Trp35` (followed by `[YF][QL]Q`) → **CDR-L2** (from Trp35+15, 7 residues) → `Cys88` (preceded by `Y/F`) → **CDR-L3** (from Cys88+1) → `FGxG` |

If the FR3 motif is missing (typically broken by somatic hypermutation), the
boundary is back-calculated 29 residues from the conserved Cys, and the result is
marked *not confident*. The same distance cross-checks every motif match: in real VH
it was 29 in 3,429 of 3,443 cases, and all 14 exceptions were motifs matched in the
wrong place, which the annotator now re-anchors.

A CDR length outside the typical range keeps its position but drops confidence.
The range answers "can this annotation be trusted?", not "is this antibody unusual?".

| CDR | Typical length |
|---|---|
| CDR-H1 | 5-7 |
| CDR-H2 | 16-20 |
| CDR-H3 | 3-30 |
| CDR-L1 | 7-17 |
| CDR-L2 | 7 |
| CDR-L3 | 5-15 |

### Liability motifs

Risk depends on **where** a motif sits: inside a CDR it is escalated one level, in
framework it is de-escalated — the same `DG` is *high* in CDR-H3 and *medium* in
framework.

| Liability | Motif | Base risk |
|---|---|---|
| N-glycosylation | `N[^P][ST]` | high |
| Deamidation | `NG` | high |
| Deamidation | `NS` `NT` `NN` `NH` | medium |
| Isomerization | `DG` | high |
| Isomerization | `DS` `DT` `DD` | medium |
| Fragmentation | `DP` | medium |
| Oxidation | `M` `W` | low |
| Unpaired Cys | odd Cys count in the domain | domain-level flag |

### Physicochemical properties

pI (EMBOSS pKa, bisection), GRAVY (Kyte-Doolittle) and net charge at pH 7.4, for the
whole domain and per CDR. Per-CDR pI treats the fragment as a free peptide — use it
for relative comparison between regions only.

### Triage

User-defined rules mark sequences as *needs review*. Defaults: a high-risk,
top-of-class motif (`N[^P][ST]`, `NG`, `DG`, `DP`) inside a CDR, or a high-risk
unpaired Cys. Results are *needs review* / *no rule matched* / *cannot evaluate*
(input or annotation failed, or no rule matched but the CDR boundaries are not confident —
never silently treated as clean). Rules live in
`abcheck/triage.py` (`DEFAULT_RULES`).

### Input validation

Rejected with a reason: non-amino-acid characters, ambiguous codes (`X B Z J U O`),
embedded FASTA headers, lengths outside 70-200 residues (split scFv/Fab into VH and
VL), and DNA/RNA pasted by mistake. Whitespace and lowercase are normalized.

## Synthetic data

All sequence data in this repository is **synthetic** — no therapeutic antibody or
germline database records. The framework is weighted random residues with the
conserved anchors fixed in place; CDRs are inserted at known positions, so every
sequence carries ground-truth CDR coordinates. See
[data/synthetic/README.md](data/synthetic/README.md).

```bash
python3 scripts/make_synthetic_sequences.py
```

## Tests and CI

```bash
python3 -m pytest -q
```

`.github/workflows/ci.yml` runs on pull requests into `main` and pushes to `main`:

| Job | Checks |
|---|---|
| `pytest (Python 3.9–3.13)` | the full test suite, including that the committed sample report and user manual match current output |
| `Works on windows-latest` / `macos-latest` | the full test suite on real Windows and macOS, then `pip install .` and `abcheck` from another folder |
| `No runtime dependencies` | `pyproject.toml` still declares no runtime dependencies |
| `Synthetic corpus is reproducible` | the committed corpus equals the generator output |
| `CLI smoke test` | the single-sequence, HTML and JSON examples run on the synthetic corpus; invalid input exits with exactly 1 |

To make failing checks block merges, enable branch protection on `main` and require
the ten checks above (`pytest (Python 3.9)` … `pytest (Python 3.13)`,
`Works on windows-latest`, `Works on macos-latest`, `No runtime dependencies`,
`Synthetic corpus is reproducible`, `CLI smoke test`).
The exact `gh api` command is in [README.ko.md](README.ko.md#ci-와-차단).

A local pre-push hook runs the tests and the corpus check before every push:

```bash
git config core.hooksPath .githooks
```

## Repository layout

```
abcheck/          validate · annotate · liabilities · properties · triage · report · render · cli
scripts/          synthetic corpus generator · OAS → FASTA converter · two validation scripts
data/synthetic/   24 synthetic sequences with ground-truth CDR coordinates
sample_output/    example HTML report
docs/manual/      user manual PDF (Korean) and the script that builds it from live output
docs/img/         screenshots of the browser app (synthetic sequences)
tests/            test suite
web/              browser app: app.html + app-lib.js + abcheck-engine.js → build.py → abcheck.html
CHANGELOG.md      browser app versions: what changed, why, steps before → after
VALIDATION.md     measurement method, results, known limitations
DECISIONS.md      design decisions and their rationale
README.ko.md      Korean README
TUTORIAL.md       step-by-step guide (Korean)
```

## Out of scope

Structure prediction, docking, affinity prediction. No external database or API calls.

## License

MIT — see [LICENSE](LICENSE).
