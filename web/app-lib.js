/*
 * app-lib.js -- pure helpers behind the AbCheck browser app (no DOM, no dependencies).
 *
 * The app (web/app.html) renders what these functions return; tests/test_web_app.py runs
 * them under Node against the real engine output. Defines the global ABUI, and
 * module.exports under Node.
 *
 * Triage rule sets live here, not in the engine: the engine always applies its default
 * rules (abcheck/triage.py DEFAULT_RULES), and applyRules() re-applies a researcher's rule
 * set to the engine's liability hits. With DEFAULT_RULESET it reproduces the engine's
 * triage exactly (a test checks this on the whole synthetic corpus).
 */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.ABUI = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var RISKS = ["높음", "중간", "낮음"];
  var RISK_RANK = { "낮음": 0, "중간": 1, "높음": 2 };
  var CDR_REGIONS = ["CDR1", "CDR2", "CDR3"];
  var STATUS = { REVIEW: "검토 필요", CLEAR: "기준 해당 없음", UNKNOWN: "판정 불가" };

  /* The liability motifs exactly as abcheck/liabilities.py MOTIF_SPECS defines them, in the
     same order (pattern, label, base risk, top-of-kind). A test keeps this equal to Python. */
  var MOTIFS = [
    { pattern: "N[^P][ST]", label: "N-결합 당화 서열", short: "N-결합 당화", base: "높음", top: true },
    { pattern: "NG", label: "deamidation (NG)", short: "NG", base: "높음", top: true },
    { pattern: "N[STNH]", label: "deamidation (NS/NT/NN/NH)", short: "NS/NT/NN/NH", base: "중간", top: false },
    { pattern: "DG", label: "isomerization (DG)", short: "DG", base: "높음", top: true },
    { pattern: "D[STD]", label: "isomerization (DS/DT/DD)", short: "DS/DT/DD", base: "중간", top: false },
    { pattern: "DP", label: "fragmentation (DP)", short: "DP", base: "중간", top: true },
    { pattern: "M", label: "산화 (Met)", short: "Met 산화", base: "낮음", top: false },
    { pattern: "W", label: "산화 (Trp)", short: "Trp 산화", base: "낮음", top: false }
  ];
  var MOTIF_BY_LABEL = {};
  MOTIFS.forEach(function (m) { MOTIF_BY_LABEL[m.label] = m; });

  /* The engine's default rules (abcheck/triage.py DEFAULT_RULES) as a rule set. */
  var DEFAULT_RULESET = {
    id: "default", name: "기본",
    motifs: ["N[^P][ST]", "NG", "DG", "DP"], where: "cdr", minRisk: "높음", cys: "cdr"
  };
  var WHERE = { cdr: "CDR 안", cdr3: "CDR3 안", all: "전체 구간" };
  var CYS = { cdr: "CDR 안 Cys", any: "항상", off: "끔" };

  /* Headline validation figures (README.md / VALIDATION.md). A test checks every one of
     these strings still appears in those documents. */
  var VALIDATION = {
    sequences: "7,000",
    datasets: "7",
    passedInput: "6,984",
    chainCorrect: "6,980",
    chainWrong: "0",
    annotation: "98.7%",
    confident: "96.0%",
    boundary: "0.35%",
    boundaryOf: "58/16,498",
    fr3Gap: "3,429 / 3,443",
    rows: [
      ["Jaffe 2022", "사람 · naive B", "100%", "99.9%", "1000/1000", "0.00%"],
      ["Alsoiussi 2020", "마우스 · plasmablast", "100%", "99.2%", "1000/1000", "0.00%"],
      ["King 2020", "사람 · memory B", "99.7%", "95.3%", "1000/1000", "0.46%"],
      ["Ota 2024", "사람 · memory B", "99.9%", "95.8%", "1000/1000", "0.63%"],
      ["Phad 2022", "사람 · plasma B", "99.9%", "93.9%", "999/1000", "0.84%"],
      ["Setliff 2019", "사람 · unsorted B (HIV)", "100%", "97.8%", "1000/1000", "0.25%"],
      ["Sokal 2021", "사람 · memory B (잘린 read 포함)", "91.6%", "89.8%", "981/984", "0.28%"]
    ]
  };

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function zero() { return { "높음": 0, "중간": 0, "낮음": 0 }; }

  function addCounts(into, c) {
    RISKS.forEach(function (k) { into[k] += c[k] || 0; });
    return into;
  }

  /** "높음 1 · 낮음 2", or "-" when nothing was found. */
  function countText(c) {
    var parts = RISKS.filter(function (k) { return c[k]; }).map(function (k) { return k + " " + c[k]; });
    return parts.length ? parts.join(" · ") : "-";
  }

  /* ------------------------------------------------------------------ rule sets */

  /** Validate a stored rule set; throws Error naming the bad field (never guesses). */
  function normalizeRuleSet(raw) {
    if (!raw || typeof raw !== "object") throw new Error("rule set is not an object");
    var patterns = MOTIFS.map(function (m) { return m.pattern; });
    if (!Array.isArray(raw.motifs) || raw.motifs.some(function (p) { return patterns.indexOf(p) < 0; })) {
      throw new Error("rule set '" + raw.name + "': motifs must be a list of " + patterns.join(", "));
    }
    if (!WHERE[raw.where]) throw new Error("rule set '" + raw.name + "': where must be cdr, cdr3 or all");
    if (!(raw.minRisk in RISK_RANK)) throw new Error("rule set '" + raw.name + "': minRisk must be 높음, 중간 or 낮음");
    if (!CYS[raw.cys]) throw new Error("rule set '" + raw.name + "': cys must be cdr, any or off");
    var name = String(raw.name || "").trim();
    if (!name) throw new Error("rule set without a name");
    return {
      id: String(raw.id || name), name: name,
      // keep MOTIFS order so two equal sets compare equal
      motifs: patterns.filter(function (p) { return raw.motifs.indexOf(p) >= 0; }),
      where: raw.where, minRisk: raw.minRisk, cys: raw.cys
    };
  }

  /** Short labels for a rule set: [motif line, Cys line]. */
  function describeRuleSet(rs) {
    var motifs = MOTIFS.filter(function (m) { return rs.motifs.indexOf(m.pattern) >= 0; })
      .map(function (m) { return m.short; });
    var risk = rs.minRisk === "높음" ? "위험도 높음" : "위험도 " + rs.minRisk + " 이상";
    return [
      motifs.length ? WHERE[rs.where] + " · " + motifs.join(" · ") + " · " + risk : "모티프 규칙 없음",
      "비결합 Cys · " + CYS[rs.cys]
    ];
  }

  function hitLabel(h) {
    return h.label.indexOf("(" + h.match + ")") >= 0 ? h.label : h.label + " (" + h.match + ")";
  }

  /**
   * Re-apply a rule set to one engine report (an element of payload.sequences).
   * Mirrors abcheck/triage.py evaluate(): input error or no CDRs -> 판정 불가 (not evaluable);
   * any rule hit -> 검토 필요; otherwise an unconfident annotation -> 판정 불가; else
   * 기준 해당 없음. Reason strings use the engine's wording.
   */
  function applyRules(s, rs) {
    if (!s.input_ok) return { status: STATUS.UNKNOWN, reasons: [], evaluable: false, note: s.triage.note };
    var a = s.annotation;
    if (!a || !Object.keys(a.cdrs).length) {
      return { status: STATUS.UNKNOWN, reasons: [], evaluable: false, note: s.triage.note };
    }
    var reasons = [];
    s.liabilities.hits.forEach(function (h) {
      var m = MOTIF_BY_LABEL[h.label];
      if (!m) throw new Error("unknown liability label from the engine: " + h.label);
      if (rs.motifs.indexOf(m.pattern) < 0) return;
      if (rs.where === "cdr" && !h.in_cdr) return;
      if (rs.where === "cdr3" && !(h.in_cdr && /3$/.test(h.region))) return;
      if (RISK_RANK[h.risk] < RISK_RANK[rs.minRisk]) return;
      reasons.push(h.region + " " + h.start + "번에 " + hitLabel(h) + " — 위험도 " + h.risk);
    });
    s.liabilities.domain_flags.forEach(function (f) {
      if (rs.cys === "off" || (rs.cys === "cdr" && f.risk !== "높음")) return;
      reasons.push(f.label + " — 위험도 " + f.risk + " (Cys " + f.cysteine_count + "개, 홀수)");
    });
    if (reasons.length) return { status: STATUS.REVIEW, reasons: reasons, evaluable: true, note: "" };
    if (!a.confident) {
      return {
        status: STATUS.UNKNOWN, reasons: [], evaluable: true,
        note: s.triage.status === STATUS.UNKNOWN ? s.triage.note : "주석 신뢰 불가 · CDR 경계를 ANARCI/IMGT 로 확인할 것."
      };
    }
    return { status: STATUS.CLEAR, reasons: [], evaluable: true, note: "" };
  }

  /* ------------------------------------------------------------------ rows */

  /** Which lists a row belongs to; keys double as the app's view names. */
  function categories(row) {
    if (!row.inputOk) return ["errors"];
    if (row.status === STATUS.REVIEW) return ["review"];
    if (row.status === STATUS.UNKNOWN) return ["unknown"];
    return ["clear"];
  }

  /** One flat record per input sequence: the engine's report and summary row (same index),
      with triage re-applied under the given rule set. */
  function buildRows(payload, ruleSet) {
    var rs = ruleSet || DEFAULT_RULESET;
    var srows = payload.summary.rows;
    if (srows.length !== payload.sequences.length) {
      throw new Error("summary rows (" + srows.length + ") and sequences (" +
        payload.sequences.length + ") differ in length");
    }
    return payload.sequences.map(function (s, i) {
      var r = srows[i];
      if (r.id !== s.id) throw new Error("summary row " + i + " is '" + r.id + "', sequence is '" + s.id + "'");
      var a = s.annotation || null;
      var cdrs = a ? Object.keys(a.cdrs).map(function (k) {
        var c = a.cdrs[k];
        return { name: k, start: c.start, end: c.end, length: c.length, seq: c.seq };
      }) : [];
      var whole = s.properties ? s.properties["도메인 전체"] : null;
      var cdrCounts = zero();
      if (r.input_ok && !r.regions_unassigned) {
        CDR_REGIONS.forEach(function (reg) { addCounts(cdrCounts, r.regions[reg]); });
      }
      var t = applyRules(s, rs);
      var row = {
        index: i,
        id: s.id,
        inputOk: s.input_ok,
        chain: a ? a.chain : null,
        confident: !!(a && a.confident),
        annotated: !!r.annotated,
        regionsUnassigned: !!r.regions_unassigned,
        status: t.status,
        reasons: t.reasons,
        note: t.note,
        cdrs: cdrs,
        cdr3: cdrs.filter(function (c) { return /3$/.test(c.name); })[0] || null,
        cdrCounts: cdrCounts,
        fwCounts: r.input_ok ? addCounts(zero(), r.regions.framework) : zero(),
        flags: r.domain_flags || [],
        hits: s.liabilities ? s.liabilities.hits : [],
        length: s.input_ok ? s.length : null,
        pI: whole ? whole.pI : null,
        gravy: whole ? whole.GRAVY : null,
        charge: whole ? whole.net_charge : null,
        pH: whole ? whole.pH : null,
        errors: s.errors || [],
        sequence: s.sequence || ""
      };
      row.cats = categories(row);
      return row;
    });
  }

  /** Counts for the sidebar, the stat line and the hero. */
  function tally(rows, picked) {
    var t = { all: rows.length, review: 0, unknown: 0, clear: 0, errors: 0, picked: 0, H: 0, L: 0, low: 0 };
    rows.forEach(function (r) {
      t[r.cats[0]] += 1;
      if (r.chain === "H") t.H += 1;
      if (r.chain === "L") t.L += 1;
      if (r.inputOk && !r.confident) t.low += 1;
      if (picked && picked.has(r.index)) t.picked += 1;
    });
    return t;
  }

  /** view: all|review|unknown|clear|errors|picked · chain: all|H|L · conf: all|yes|no ·
      query: a name, a motif name, residues in a CDR (2+ letters) or in the sequence (3+). */
  function filterRows(rows, opts) {
    var view = opts.view || "all", chain = opts.chain || "all", conf = opts.conf || "all";
    var picked = opts.picked, motif = opts.motif || null;
    var q = String(opts.query || "").trim();
    var qName = q.toLowerCase();
    var letters = /^[A-Za-z]+$/.test(q) ? q.toUpperCase() : null;
    return rows.filter(function (r) {
      if (view === "picked") { if (!picked || !picked.has(r.index)) return false; }
      else if (view !== "all" && r.cats.indexOf(view) < 0) return false;
      if (chain !== "all" && r.chain !== chain) return false;
      if (conf === "yes" && !(r.inputOk && r.confident)) return false;
      if (conf === "no" && !(r.inputOk && !r.confident)) return false;
      if (motif) {
        if (motif.flag) { if (!r.flags.some(function (f) { return f.label === motif.label; })) return false; }
        else if (!r.hits.some(function (h) { return h.label === motif.label && (!motif.region || h.region === motif.region); })) return false;
      }
      if (!q) return true;
      if (r.id.toLowerCase().indexOf(qName) >= 0) return true;
      if (r.hits.some(function (h) { return h.label.toLowerCase().indexOf(qName) >= 0; })) return true;
      if (letters && letters.length >= 2 && r.cdrs.some(function (c) { return c.seq.indexOf(letters) >= 0; })) return true;
      return !!(letters && letters.length >= 3 && r.sequence.indexOf(letters) >= 0);
    });
  }

  /** input (default) · name · pi-desc · pi-asc. Never by liabilities: no verdicts.
      Rows without a pI go last. */
  function sortRows(rows, key) {
    var out = rows.slice();
    var byIndex = function (a, b) { return a.index - b.index; };
    if (key === "name") {
      out.sort(function (a, b) { return a.id.localeCompare(b.id, "ko", { numeric: true }) || byIndex(a, b); });
    } else if (key === "pi-desc" || key === "pi-asc") {
      var dir = key === "pi-desc" ? -1 : 1;
      out.sort(function (a, b) {
        if (a.pI === null && b.pI === null) return byIndex(a, b);
        if (a.pI === null) return 1;
        if (b.pI === null) return -1;
        return (a.pI - b.pI) * dir || byIndex(a, b);
      });
    } else {
      out.sort(byIndex);
    }
    return out;
  }

  /**
   * One CDR written against a reference CDR: "·" where the residue is the same, the residue
   * itself where it differs ("··Q·············"). Two CDRs of different length cannot be laid
   * over each other without an alignment, and this tool makes none: then comparable is false
   * and text is the sequence as it is. Returns {comparable, text, count}.
   */
  function diffCdr(ref, other) {
    if (!other) return { comparable: false, text: "", count: null };
    if (!ref || ref.seq.length !== other.seq.length) return { comparable: false, text: other.seq, count: null };
    var text = "", count = 0;
    for (var i = 0; i < other.seq.length; i++) {
      if (other.seq[i] === ref.seq[i]) text += "·"; else { text += other.seq[i]; count += 1; }
    }
    return { comparable: true, text: text, count: count };
  }

  /**
   * The list without one entry. Picks and comparison references are kept by place in the list, so
   * they are renumbered to stay on the same candidates; those of the removed entry are dropped.
   * Notes move with their candidates the same way. Returns {entries, picked, ref, notes}.
   */
  function withoutEntry(entries, index, picked, ref, notes) {
    if (!(Number.isInteger(index) && index >= 0 && index < entries.length)) {
      throw new Error("withoutEntry: no entry " + index + " in a list of " + entries.length);
    }
    var shift = function (i) { return i > index ? i - 1 : i; };
    var newRef = {};
    Object.keys(ref || {}).forEach(function (k) {
      var v = ref[k];
      newRef[k] = v === null || v === undefined || v === index ? null : shift(v);
    });
    return {
      entries: entries.slice(0, index).concat(entries.slice(index + 1)),
      picked: (picked || []).filter(function (i) { return i !== index; }).map(shift),
      ref: newRef,
      notes: Object.keys(notes || {}).reduce(function (out, k) {
        if (Number(k) !== index) out[shift(Number(k))] = notes[k];
        return out;
      }, {})
    };
  }

  /* ---------- motifs over the panel ---------- */
  var REGION_ORDER = ["CDR-H1", "CDR-H2", "CDR-H3", "CDR-L1", "CDR-L2", "CDR-L3", "framework", "구간 미확정"];

  /**
   * How the detected motifs spread over the panel. For each motif (the engine's table order, every
   * motif listed even when nothing was found) the number of candidates with at least one such hit
   * in each region, and in any region. It counts candidates, not hits: two NG in one CDR-H2 count
   * once. Nobody is ranked by it. Regions are the engine's own names; only those that occur are
   * columns. Returns {evaluated, regions, rows: [{label, cells: {region: n}, total}],
   * flags: [{label, total}]} -- flags are the whole-domain ones (unpaired Cys).
   */
  function motifTable(rows) {
    var ok = rows.filter(function (r) { return r.inputOk; });
    var order = MOTIFS.map(function (m) { return m.label; });
    var by = {}, regionSeen = {}, flagCount = {}, flagOrder = [];
    order.forEach(function (label) { by[label] = { label: label, cells: {}, total: 0 }; });
    ok.forEach(function (r) {
      var mine = {};
      r.hits.forEach(function (h) { (mine[h.label] = mine[h.label] || {})[h.region] = true; });
      Object.keys(mine).forEach(function (label) {
        if (!by[label]) { by[label] = { label: label, cells: {}, total: 0 }; order.push(label); }
        by[label].total += 1;
        Object.keys(mine[label]).forEach(function (region) {
          by[label].cells[region] = (by[label].cells[region] || 0) + 1;
          regionSeen[region] = true;
        });
      });
      var flagged = {};
      r.flags.forEach(function (f) { flagged[f.label] = true; });
      Object.keys(flagged).forEach(function (label) {
        if (!(label in flagCount)) { flagCount[label] = 0; flagOrder.push(label); }
        flagCount[label] += 1;
      });
    });
    return {
      evaluated: ok.length,
      regions: REGION_ORDER.filter(function (x) { return regionSeen[x]; })
        .concat(Object.keys(regionSeen).filter(function (x) { return REGION_ORDER.indexOf(x) < 0; })),
      rows: order.map(function (label) { return by[label]; }),
      flags: flagOrder.map(function (label) { return { label: label, total: flagCount[label] }; })
    };
  }

  /* ---------- substitution trial ---------- */
  var AA20 = "ACDEFGHIKLMNPQRSTVWY";

  /**
   * Substitutions written the way people write them ("N56Q"; several separated by spaces, commas,
   * "/" or "+"), checked against the sequence. The number is the 1-based place in the sequence as
   * entered, the same numbers as the CDR table (not a Kabat number). The original residue is
   * required and must be the one found there: a typo or an off-by-one is refused, never corrected.
   * Returns {subs: [{pos, from, to}] sorted by place, errors: [one line each]}.
   */
  function parseSubstitutions(text, sequence) {
    var subs = [], errors = [], seen = {};
    String(text || "").split(/[\s,;\/+]+/).filter(Boolean).forEach(function (raw) {
      var tok = raw.toUpperCase();
      var m = /^([A-Z])([0-9]+)([A-Z])$/.exec(tok);
      if (!m) {
        errors.push(/^[A-Z][0-9]+$/.test(tok) ? tok + " 뒤에 바꿀 잔기 한 글자 필요" : tok + ": 치환 표기 아님 (예 N56Q)");
        return;
      }
      var from = m[1], pos = Number(m[2]), to = m[3];
      if (pos < 1 || pos > sequence.length) { errors.push(tok + ": 서열은 1–" + sequence.length + "번"); return; }
      if (sequence[pos - 1] !== from) { errors.push(tok + ": " + pos + "번은 " + sequence[pos - 1]); return; }
      if (AA20.indexOf(to) < 0) { errors.push(tok + ": " + to + " 는 표준 아미노산 아님"); return; }
      if (to === from) { errors.push(tok + ": 같은 잔기"); return; }
      if (seen[pos]) { errors.push(tok + ": " + pos + "번을 두 번 적음"); return; }
      seen[pos] = true;
      subs.push({ pos: pos, from: from, to: to });
    });
    subs.sort(function (a, b) { return a.pos - b.pos; });
    return { subs: subs, errors: errors };
  }

  /** The sequence with the substitutions made. Refuses one whose original residue is not there. */
  function applySubstitutions(sequence, subs) {
    var chars = String(sequence).split("");
    subs.forEach(function (s) {
      if (chars[s.pos - 1] !== s.from) {
        throw new Error("applySubstitutions: place " + s.pos + " holds " + chars[s.pos - 1] + ", not " + s.from);
      }
      chars[s.pos - 1] = s.to;
    });
    return chars.join("");
  }

  var subText = function (s) { return s.from + s.pos + s.to; };
  /** Name of a variant: the parent's name and its substitutions ("mAb03_VH_N56Q_K100G"). */
  function variantName(id, subs) { return id + "_" + subs.map(subText).join("_"); }

  /** Where a place lies in a row's own annotation, in the engine's words. */
  function regionAt(row, pos) {
    if (!row.cdrs.length) return "구간 미확정";
    for (var i = 0; i < row.cdrs.length; i++) {
      if (row.cdrs[i].start <= pos && pos <= row.cdrs[i].end) return row.cdrs[i].name;
    }
    return "framework";
  }

  var FR_NAMES = ["FR1", "FR2", "FR3", "FR4"];

  /**
   * A sequence cut at its three CDRs: FR1, CDR1, FR2, CDR2, FR3, CDR3, FR4 as [{name, start, end,
   * seq}] (1-based, inclusive; an empty piece has end = start - 1). null when the row has no
   * three CDRs or its annotation is not confident: then the borders are not known well enough to
   * lay two sequences over each other piece by piece.
   */
  function regionsOf(row) {
    if (!row || !row.inputOk || !row.confident || row.cdrs.length !== 3) return null;
    var cdrs = row.cdrs.slice().sort(function (a, b) { return a.start - b.start; });
    var out = [], at = 1, seq = row.sequence;
    var piece = function (name, start, end) { out.push({ name: name, start: start, end: end, seq: seq.slice(start - 1, end) }); };
    for (var i = 0; i < 3; i++) {
      if (cdrs[i].start < at) throw new Error("regionsOf: the CDRs of " + row.id + " overlap at " + cdrs[i].start);
      piece(FR_NAMES[i], at, cdrs[i].start - 1);
      piece(cdrs[i].name, cdrs[i].start, cdrs[i].end);
      at = cdrs[i].end + 1;
    }
    piece(FR_NAMES[3], at, seq.length);
    return out;
  }

  /**
   * Every residue in which `row` differs from the reference `ref`. No alignment is made.
   * - mode "regions": both are cut at their CDRs and laid piece over piece. A piece of another
   *   length is not compared (comparable false); the other pieces still are.
   * - mode "whole": one side has no usable CDR borders but both have the same length, so they
   *   are compared place by place.
   * - mode "none": neither is possible.
   * Returns {mode, regions: [{name, comparable, refLength, length, count}], subs: [{pos, from,
   * to, region}], count, samePlaces}. pos is the place in `row` (1-based), from the reference's
   * residue, to the row's; count is the number of subs (null in mode "none"). samePlaces says
   * that every place in `row` is the same place in `ref` (no piece differs in length), which is
   * what comparing hits by place needs.
   */
  function diffRegions(ref, row) {
    var out = { mode: "none", regions: [], subs: [], count: null, samePlaces: false };
    if (!ref || !row || !ref.inputOk || !row.inputOk) return out;
    var a = regionsOf(ref), b = regionsOf(row), pairs;
    if (a && b) {
      out.mode = "regions";
      pairs = a.map(function (x, i) { return [x, b[i]]; });
    } else if (ref.sequence.length === row.sequence.length) {
      out.mode = "whole";
      pairs = [[{ name: "전체 서열", start: 1, seq: ref.sequence }, { name: "전체 서열", start: 1, seq: row.sequence }]];
    } else {
      return out;
    }
    out.count = 0;
    out.samePlaces = true;
    pairs.forEach(function (p) {
      var x = p[0], y = p[1];
      var reg = { name: y.name, comparable: x.seq.length === y.seq.length, refLength: x.seq.length, length: y.seq.length, count: null };
      if (reg.comparable) {
        reg.count = 0;
        for (var i = 0; i < y.seq.length; i++) {
          if (x.seq[i] === y.seq[i]) continue;
          var pos = y.start + i;
          out.subs.push({ pos: pos, from: x.seq[i], to: y.seq[i], region: out.mode === "regions" ? y.name : regionAt(row, pos) });
          reg.count += 1;
        }
        out.count += reg.count;
      } else {
        out.samePlaces = false;
      }
      out.regions.push(reg);
    });
    return out;
  }

  /**
   * The comparison references of a list as they are used: {H: place | null, L: place | null}.
   * A place is kept only when the row there is of that chain and has CDRs to compare with;
   * anything else becomes null, so a value kept for another list cannot point at the wrong
   * candidate. `value` is such an object (from storage) or a list of places (from a JSON
   * result: each goes to the chain of its own row, the first of a chain wins).
   */
  function refOfRows(rows, value) {
    var out = { H: null, L: null };
    var take = function (chain, i) {
      var r = Number.isInteger(i) ? rows[i] : null;
      if (r && r.chain === chain && r.cdrs.length && out[chain] === null) out[chain] = i;
    };
    if (Array.isArray(value)) {
      value.forEach(function (i) {
        var r = Number.isInteger(i) ? rows[i] : null;
        if (r && (r.chain === "H" || r.chain === "L")) take(r.chain, i);
      });
    } else if (value && typeof value === "object") {
      take("H", value.H);
      take("L", value.L);
    }
    return out;
  }

  /**
   * One line that says how a row differs from the reference: "F10Y N56Q"; pieces of another
   * length are named after it ("F10Y · CDR-H3 길이 다름"); "차이 없음" when nothing differs;
   * "길이 다름 · 견주지 않음" when the two cannot be laid over each other. Up to `limit`
   * substitutions (30 unless given) are written out. More than that is two different antibodies
   * rather than a variant of the reference, and a list cut off somewhere would say nothing: then
   * only their number is given ("다른 잔기 41").
   */
  function refLine(ref, row, limit) {
    if (limit === undefined) limit = 30;
    if (!(Number.isInteger(limit) && limit >= 1)) throw new Error("refLine: limit must be a whole number of substitutions, got " + limit);
    var d = diffRegions(ref, row);
    if (d.mode === "none") return "길이 다름 · 견주지 않음";
    var parts = [];
    if (d.subs.length) {
      parts.push(d.subs.length > limit ? "다른 잔기 " + d.subs.length : d.subs.map(subText).join(" "));
    }
    d.regions.forEach(function (g) { if (!g.comparable) parts.push(g.name + " 길이 다름"); });
    return parts.length ? parts.join(" · ") : "차이 없음";
  }

  /**
   * The line of refLine() for every row that has a reference: {place in the list: {id, text}}.
   * rows: the whole list; ref: {H: place | null, L: place | null}. A row is written against the
   * reference of its own chain; the reference itself, rows without a chain and input errors
   * have no line.
   */
  function refNotes(rows, ref) {
    var out = {};
    rows.forEach(function (r) {
      if (!r.inputOk || !r.chain || !ref) return;
      var base = rows[ref[r.chain]];
      if (!base || base.index === r.index || !base.inputOk || base.chain !== r.chain) return;
      out[r.index] = { id: base.id, text: refLine(base, r) };
    });
    return out;
  }

  /**
   * The hits of a variant against the hits of its parent. A hit is the same hit when it has the
   * same label at the same place (substitutions keep every place where it was).
   * - removed: in the parent only; added: in the variant only;
   * - moved: in both, but its region or risk differs (the substitution changed the annotation);
   * - kept: how many are in both, unchanged.
   */
  function diffHits(before, after) {
    var key = function (h) { return h.label + "|" + h.start + "|" + h.end; };
    var b = {}, a = {};
    before.forEach(function (h) { b[key(h)] = h; });
    after.forEach(function (h) { a[key(h)] = h; });
    var moved = [];
    after.forEach(function (h) {
      var was = b[key(h)];
      if (was && (was.region !== h.region || was.risk !== h.risk)) moved.push({ before: was, after: h });
    });
    return {
      removed: before.filter(function (h) { return !a[key(h)]; }),
      added: after.filter(function (h) { return !b[key(h)]; }),
      moved: moved,
      kept: after.filter(function (h) { return b[key(h)]; }).length - moved.length
    };
  }

  /**
   * Candidates whose CDR3 are alike: same chain, same CDR3 length, and at most maxDiff residues
   * different from at least one other member of the group. No alignment is made, so CDR3 of
   * different lengths are never put together. Linking is by the nearest member (single linkage):
   * two members of one group can differ by more than maxDiff when a third lies between them, which
   * is why every member carries its own count against the first one.
   * Returns [{name, length, members: [{row, diff}]}]: members in list order, groups in the order
   * of their first member, groups of one left out.
   */
  function similarCdr3(rows, maxDiff) {
    if (!(Number.isInteger(maxDiff) && maxDiff >= 0)) throw new Error("similarCdr3: maxDiff must be a whole number of residues, got " + maxDiff);
    var buckets = {}, order = [];
    rows.forEach(function (r) {
      if (!r.cdr3 || !r.chain) return;
      var key = r.chain + "|" + r.cdr3.seq.length;
      if (!buckets[key]) { buckets[key] = []; order.push(key); }
      buckets[key].push(r);
    });
    var within = function (a, b) {
      var n = 0;
      for (var i = 0; i < a.length; i++) if (a[i] !== b[i] && ++n > maxDiff) return false;
      return true;
    };
    var groups = [];
    order.forEach(function (key) {
      var list = buckets[key], parent = list.map(function (_, i) { return i; });
      var find = function (i) { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
      for (var i = 0; i < list.length; i++) {
        for (var j = i + 1; j < list.length; j++) {
          if (find(i) !== find(j) && within(list[i].cdr3.seq, list[j].cdr3.seq)) parent[find(j)] = find(i);
        }
      }
      var byRoot = {}, roots = [];
      list.forEach(function (r, i) {
        var root = find(i);
        if (!byRoot[root]) { byRoot[root] = []; roots.push(root); }
        byRoot[root].push(r);
      });
      roots.forEach(function (root) {
        var members = byRoot[root];
        if (members.length < 2) return;
        var first = members[0].cdr3;
        groups.push({
          name: first.name, length: first.seq.length,
          members: members.map(function (r) { return { row: r, diff: diffCdr(first, r.cdr3).count }; })
        });
      });
    });
    groups.sort(function (a, b) { return a.members[0].row.index - b.members[0].row.index; });
    return groups;
  }

  /** Identical CDR sequences shared by two or more candidates: [{name, seq, ids}]. */
  function sharedCdrs(rows) {
    var groups = {}, order = [];
    rows.forEach(function (r) {
      r.cdrs.forEach(function (c) {
        var key = c.name + "|" + c.seq;
        if (!groups[key]) { groups[key] = { name: c.name, seq: c.seq, ids: [] }; order.push(key); }
        if (groups[key].ids.indexOf(r.id) < 0) groups[key].ids.push(r.id);
      });
    });
    return order.map(function (k) { return groups[k]; }).filter(function (g) { return g.ids.length > 1; });
  }

  /** Round axis ticks covering [min, max]: {lo, hi, step, ticks}. */
  function niceTicks(min, max, count) {
    count = count || 5;
    if (!(isFinite(min) && isFinite(max))) throw new Error("niceTicks needs finite bounds, got " + min + ", " + max);
    if (min === max) { min -= 0.5; max += 0.5; }
    if (min > max) { var t = min; min = max; max = t; }
    var raw = (max - min) / Math.max(1, count - 1);
    var mag = Math.pow(10, Math.floor(Math.log10(raw)));
    var f = raw / mag;
    var step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
    var lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
    var ticks = [], decimals = Math.max(0, -Math.floor(Math.log10(step)) + (step / mag === 2.5 ? 1 : 0));
    for (var v = lo; v <= hi + step / 2; v += step) ticks.push(Number(v.toFixed(decimals)));
    return { lo: lo, hi: hi, step: step, ticks: ticks };
  }

  /** Merge several parsed inputs (one per file: {name, entries, source}) into one analysis
      input. The source names the first file so a past analysis can be recognised later. */
  function combineEntries(parts) {
    if (!parts.length) throw new Error("combineEntries needs at least one input");
    var entries = [];
    parts.forEach(function (p) { entries = entries.concat(p.entries); });
    var source = parts.length === 1 ? parts[0].source
      : (parts[0].name || "파일") + " 외 " + (parts.length - 1) + "개";
    return { entries: entries, source: source };
  }

  /** The input's file name, short, for the names of saved files: "FASTA (vendor_A.fasta)" ->
      "vendor_A", "vendor_A.fasta 외 2개" -> "vendor_A-외2"; "" for a paste (round 42: sheets of
      two panels were saved under one name and printed with one title). */
  function sourceTag(source) {
    var s = String(source || "").replace(/ \+ 변이체$/, "");
    var many = / 외 (\d+)개$/.exec(s), one = /^[^(]*\((.+)\)$/.exec(s);
    var file = (many ? s.slice(0, many.index) : one ? one[1] : "").replace(/ · 시트 .*$/, "");   // 엑셀 파일 (x.xlsx · 시트 후보)
    var stem = file.replace(/^.*[\\/]/, "").replace(/\.[^.]*$/, "").replace(/\s*\(\d+\)$/, "")   // a browser's " (1)"
      .replace(/^abcheck(-onepage)?(-|$)/, "").replace(/(^|-)\d{8}-\d{4}$/, "")                  // a file saved here
      .replace(/[\\/:*?"<>|\s]+/g, "_").replace(/^[_.-]+|[_.-]+$/g, "").slice(0, 40);
    return stem ? stem + (many ? "-외" + many[1] : "") : "";
  }

  // Marks for the heavy or the light chain in a name. A mark is a whole token, so the "L" in
  // "CTRL" is not one. Numbered marks ("VH1") and gene names ("IGHV3") are left alone: they say
  // more than which chain it is, and two names differing in them need not be one antibody.
  var CHAIN_TOKEN = /^(vh|vl|vk|vκ|vλ|vkappa|vlambda|hc|lc|h|l|κ|λ|heavy|light|kappa|lambda|igh|igk|igl|중쇄|경쇄)$/i;
  var NAME_SEP = /([-_. |\/:;,()\[\]]+)/;      // separators are kept by split(), at the odd positions

  /**
   * A name cut into tokens and separators, with the positions of its chain marks:
   * {parts, drop: [even indexes]} or null when there is no mark. The word "chain" (or "사슬")
   * right after a mark belongs to it ("H_chain", "heavy chain"). Names written without a
   * separator are read too: upper-case VH / VL / VK / HC / LC at the end ("mAb01VH"), or a single
   * H / L right after a digit ("mAb01H", but not "CTRL").
   */
  function chainMarks(id) {
    id = String(id);
    var parts = id.split(NAME_SEP), drop = [];
    for (var i = 0; i < parts.length; i += 2) {
      if (CHAIN_TOKEN.test(parts[i])) {
        drop.push(i);
        if (i + 2 < parts.length && /^(chain|사슬)$/i.test(parts[i + 2])) { drop.push(i + 2); i += 2; }
      }
    }
    if (drop.length) return { parts: parts, drop: drop };
    var m = /^(.*[0-9a-z])(VH|VL|VK|HC|LC)$/.exec(id) || /^(.*[0-9])(H|L)$/.exec(id);
    return m ? { parts: [m[1], "", m[2]], drop: [2] } : null;
  }

  /** A candidate's name without its chain marks, lower-cased: "mAb01_VH" -> "mab01",
      "SYN-VL-003" -> "syn-003", "Ab7 heavy" -> "ab7", "mAb01|VH" -> "mab01", "1A2H" -> "1a2".
      null when the name has no chain mark, or nothing besides it. */
  function pairKey(id) {
    var f = chainMarks(id);
    if (!f) return null;
    var rest = f.parts.filter(function (t, i) { return i % 2 === 0 && t && f.drop.indexOf(i) < 0; });
    return rest.length ? rest.join("-").toLowerCase() : null;
  }

  /**
   * The point nearest to (x, y), as an index into points, or -1 when none lies within maxDist.
   * Used for hover and click on the scatter: with one hit area per point, the area drawn last
   * covered its neighbours and a click on one mark opened another candidate.
   */
  function nearestPoint(points, x, y, maxDist) {
    var best = -1, bestD = maxDist * maxDist;
    points.forEach(function (p, i) {
      var d = (p.x - x) * (p.x - x) + (p.y - y) * (p.y - y);
      if (d <= bestD && (best < 0 || d < bestD)) { best = i; bestD = d; }
    });
    return best;
  }

  /**
   * Which points of a scatter plot get their name written next to them. A name goes to the
   * right of its point, else to the left, else above, else below, and only when its box stays
   * inside the plot and overlaps no other point and no name placed before it. Points far
   * from the middle are tried first, so outliers keep their names; the others are named on
   * hover and in the table. Points on the same spot (the same chain under several names) share
   * one name, the first one's: four names around a single mark would read as four marks.
   *   points: [{x, y, text}] in pixels
   *   opts: {charW, h, gap, r, left, right, top, bottom} -- text metrics, mark radius, plot box
   * Returns [{i, side: "right" | "left" | "above" | "below", x0, x1, y0, y1}] in point order.
   */
  function placeLabels(points, opts) {
    var n = points.length;
    if (!n) return [];
    var cx = 0, cy = 0;
    points.forEach(function (p) { cx += p.x / n; cy += p.y / n; });
    var order = points.map(function (_, i) { return i; }).sort(function (a, b) {
      var da = Math.pow(points[a].x - cx, 2) + Math.pow(points[a].y - cy, 2);
      var db = Math.pow(points[b].x - cx, 2) + Math.pow(points[b].y - cy, 2);
      return db - da || a - b;
    });
    var hits = function (a, b) { return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1; };
    var marks = points.map(function (p) { return { x0: p.x - opts.r, x1: p.x + opts.r, y0: p.y - opts.r, y1: p.y + opts.r }; });
    var placed = [];
    order.forEach(function (i) {
      var p = points[i], w = String(p.text).length * opts.charW;
      if (points.some(function (q, j) { return j < i && Math.abs(q.x - p.x) < 1 && Math.abs(q.y - p.y) < 1; })) return;
      ["right", "left", "above", "below"].some(function (side) {
        var beside = side === "right" || side === "left";
        var x0 = side === "right" ? p.x + opts.gap : side === "left" ? p.x - opts.gap - w : p.x - w / 2;
        var yc = beside ? p.y : side === "above" ? p.y - opts.gap - opts.h / 2 : p.y + opts.gap + opts.h / 2;
        var box = { i: i, side: side, x0: x0, x1: x0 + w, y0: yc - opts.h / 2, y1: yc + opts.h / 2 };
        if (box.x0 < opts.left || box.x1 > opts.right || box.y0 < opts.top || box.y1 > opts.bottom) return false;
        if (marks.some(function (m, j) { return j !== i && hits(box, m); })) return false;
        if (placed.some(function (q) { return hits(box, q); })) return false;
        placed.push(box);
        return true;
      });
    });
    return placed.sort(function (a, b) { return a.i - b.i; });
  }

  /**
   * The object to save as JSON. With the default rule set it is the engine's payload itself,
   * so the file equals the Python CLI's --json output. With another rule set the engine keys
   * stay as they are and two are added: "rule_set" (which rules) at the top and "rule_result"
   * (that set's status and reasons) next to each sequence's own "triage". The payload is not
   * modified.
   */
  function withRuleResults(payload, ruleSet) {
    var rs = normalizeRuleSet(ruleSet);
    if (rs.id === DEFAULT_RULESET.id) return payload;
    var out = {};
    Object.keys(payload).forEach(function (k) {
      if (k === "sequences") {
        out.rule_set = { name: rs.name, motifs: rs.motifs.slice(), where: rs.where, min_risk: rs.minRisk, cys: rs.cys,
                         description: describeRuleSet(rs) };
        out.sequences = payload.sequences.map(function (s) {
          var copy = {};
          Object.keys(s).forEach(function (key) {
            copy[key] = s[key];
            if (key === "triage") copy.rule_result = applyRules(s, rs);
          });
          return copy;
        });
      } else {
        out[k] = payload[k];
      }
    });
    return out;
  }

  /**
   * The object to save as JSON, with the user's marks. A sequence that is picked or has a note
   * gets a last key "review": {"picked": true | false, "note": "..."}; every other sequence is
   * the same object as before. A comparison reference gets "reference": true in it as well.
   * An input that was rejected has no "sequence" in a result, so the file could not be opened
   * again (the engine's reader wants one in every item): with `entries` given, such a sequence
   * gets "input": the text as it was entered, in its "review".
   * Without any mark and any rejected input the object itself comes back, so the file stays
   * what withRuleResults() gives (with the default rule set: the Python CLI's --json output).
   * picked: a Set or a list of places in the list; notes: {place: text}; ref: {H, L} places;
   * entries: [[name, text]] in list order.
   */
  function withReview(obj, picked, notes, ref, entries) {
    var set = picked instanceof Set ? picked : new Set(picked || []);
    notes = notes || {};
    var refs = ref ? [ref.H, ref.L].filter(function (i) { return Number.isInteger(i); }) : [];
    if (entries && entries.length !== obj.sequences.length) {
      throw new Error("withReview: " + entries.length + " entries for " + obj.sequences.length + " sequences");
    }
    var rejected = function (i) { return !!entries && obj.sequences[i].input_ok === false; };
    var marked = function (i) { return set.has(i) || !!notes[i] || refs.indexOf(i) >= 0 || rejected(i); };
    if (!obj.sequences.some(function (_, i) { return marked(i); })) return obj;
    var out = {};
    Object.keys(obj).forEach(function (k) {
      out[k] = k !== "sequences" ? obj[k] : obj.sequences.map(function (s, i) {
        if (!marked(i)) return s;
        var copy = {};
        Object.keys(s).forEach(function (key) { copy[key] = s[key]; });
        copy.review = { picked: set.has(i), note: notes[i] || "" };
        if (refs.indexOf(i) >= 0) copy.review.reference = true;
        if (rejected(i)) copy.review.input = String(entries[i][1]);
        return copy;
      });
    });
    return out;
  }

  /**
   * What a JSON result says beyond its sequences: the marks withReview() wrote, the pH the
   * analysis was run at and the rule set in use. `count` is how many entries the engine read
   * from the same text. Returns {picked: [place], notes: {place: text}, refs: [place], ph:
   * number | null, ruleSet: {name, motifs, where, minRisk, cys} | null, ruleProblem, unread}, or null when the
   * text is a bare list of sequences. Marks of an unexpected shape are left out, not repaired.
   * A rule set that cannot be used is described in ruleProblem; text the engine read but a
   * browser's JSON reader refuses (NaN, Infinity) is described in unread. Both are "" otherwise.
   */
  function reviewFromJson(text, count) {
    var out = { picked: [], notes: {}, refs: [], ph: null, ruleSet: null, ruleProblem: "", unread: "" };
    var value;
    try { value = JSON.parse(String(text).replace(/^﻿/, "")); }
    catch (e) { out.unread = e.message; return out; }
    if (!value || typeof value !== "object" || Array.isArray(value) || !Array.isArray(value.sequences)) return null;
    if (value.sequences.length !== count) {
      throw new Error("reviewFromJson: " + value.sequences.length + " sequences in the text, " + count + " entries read from it");
    }
    value.sequences.forEach(function (s, i) {
      if (!s || typeof s !== "object") return;
      var rv = s.review;
      if (rv && typeof rv === "object" && !Array.isArray(rv)) {
        if (rv.picked === true) out.picked.push(i);
        if (rv.reference === true) out.refs.push(i);
        if (typeof rv.note === "string" && cleanNote(rv.note)) out.notes[i] = cleanNote(rv.note);
      }
      if (out.ph === null && s.properties && typeof s.properties === "object") {
        Object.keys(s.properties).some(function (k) {
          var p = s.properties[k];
          if (!p || typeof p.pH !== "number" || !(p.pH >= 0 && p.pH <= 14)) return false;
          out.ph = p.pH;
          return true;
        });
      }
    });
    if (value.rule_set !== undefined) {
      try { out.ruleSet = ruleSetFromText(JSON.stringify({ rule_set: value.rule_set })); }
      catch (e) { out.ruleProblem = e.message; }
    }
    return out;
  }

  /**
   * The entries of a JSON result of this tool, for results the engine's reader refuses: it wants
   * a "sequence" in every item, and a result has none for an input that was rejected. Such an
   * item comes back with the text withReview() kept for it ("review.input"). A result saved
   * without that text gives an empty sequence for it, counted in `lost`: the entry keeps its
   * place in the list (as an input error), so the marks of the others stay where they belong.
   * Returns {entries, lost}, or null when the text is not such a result.
   */
  function entriesFromResult(text) {
    var value;
    try { value = JSON.parse(String(text).replace(/^﻿/, "")); }
    catch (e) { return null; }
    if (!value || typeof value !== "object" || !Array.isArray(value.sequences) || !value.sequences.length) return null;
    var items = value.sequences;
    if (!items.every(function (s) { return s && typeof s === "object" && !Array.isArray(s) && typeof s.input_ok === "boolean"; })) return null;
    var lost = 0;
    var entries = items.map(function (s, i) {
      var id = s.id === undefined || s.id === null ? "seq" + (i + 1) : String(s.id);
      if (typeof s.sequence === "string") return [id, s.sequence];
      var kept = s.review && typeof s.review === "object" && typeof s.review.input === "string" ? s.review.input : null;
      if (kept === null) lost += 1;
      return [id, kept === null ? "" : kept];
    });
    return { entries: entries, lost: lost };
  }

  /**
   * The marks of files opened together, renumbered for the joined list. parts: [{count, review}]
   * in list order, review as reviewFromJson() gave it (null for a file without results). The pH
   * and the rule set are taken over only when a single file was opened: several files need not
   * agree on them. Returns null when no part has a review.
   */
  function joinReviews(parts) {
    var out = { picked: [], notes: {}, refs: [], ph: null, ruleSet: null, ruleProblem: "", unread: "" };
    var offset = 0, files = 0;
    parts.forEach(function (p) {
      var rv = p.review;
      if (rv) {
        files += 1;
        rv.picked.forEach(function (i) { out.picked.push(offset + i); });
        (rv.refs || []).forEach(function (i) { out.refs.push(offset + i); });
        Object.keys(rv.notes).forEach(function (k) { out.notes[offset + Number(k)] = rv.notes[k]; });
        if (rv.unread && !out.unread) out.unread = rv.unread;
        if (parts.length === 1) { out.ph = rv.ph; out.ruleSet = rv.ruleSet; out.ruleProblem = rv.ruleProblem; }
      }
      offset += p.count;
    });
    return files ? out : null;
  }

  /**
   * Position numbers and a closing stop mark that come along when a sequence is copied from a
   * database page or a PDF ("   61 gkglewvsai ..." or a final "*"). Returns {text, digits, stops}:
   * the text without digits on sequence lines and without a "*" that ends a record, and how
   * many of each were removed. Header lines (">name") stay as they are. A "*" inside a sequence
   * stays too: that is a stop in the middle, and the engine should say so. Pasted tables and
   * JSON are returned unchanged -- their names may hold digits.
   */
  function stripNumbering(text) {
    text = String(text);
    if (pastedKind(text)) return { text: text, digits: 0, stops: 0 };
    var lines = text.split("\n"), digits = 0, stops = 0, last = -1;
    var closeRecord = function () {
      if (last < 0) return;
      var m = /^(.*)\*(\s*)$/.exec(lines[last]);
      if (m) { lines[last] = m[1] + m[2]; stops++; }
      last = -1;
    };
    for (var i = 0; i < lines.length; i++) {
      if (/^\s*>/.test(lines[i])) { closeRecord(); continue; }
      var cleaned = lines[i].replace(/[0-9]/g, "");
      digits += lines[i].length - cleaned.length;
      lines[i] = cleaned;
      if (cleaned.trim()) last = i;
    }
    closeRecord();
    return { text: lines.join("\n"), digits: digits, stops: stops };
  }

  /** An antibody's display name from one chain's name: the name without its chain marks
      ("mAb02_VH" -> "mAb02", "SYN-VL-003" -> "SYN-003", "mAb01 (VH)" -> "mAb01"). null when
      there is no chain mark. */
  function pairName(id) {
    var f = chainMarks(id);
    if (!f) return null;
    var keep = f.parts.slice();
    f.drop.forEach(function (i) {            // each mark goes with one separator next to it
      keep[i] = null;
      if (i > 0 && keep[i - 1] !== null) keep[i - 1] = null;
      else if (i + 1 < keep.length) keep[i + 1] = null;
    });
    var name = keep.filter(function (x) { return x !== null; }).join("")
      .replace(/^[-_. |\/:;,)\]]+|[-_. |\/:;,(\[]+$/g, "");
    var opened = (name.match(/[(\[]/g) || []).length, closed = (name.match(/[)\]]/g) || []).length;
    if (opened !== closed) name = name.replace(/[()\[\]]/g, "").trim();     // a bracket left without its partner
    return name || null;
  }

  // ---- a rule set as text, to hand to a colleague -------------------------------------

  /** One line of JSON that ruleSetFromText() reads back. The id stays behind: it belongs to this browser. */
  function ruleSetToText(ruleSet) {
    var rs = normalizeRuleSet(ruleSet);
    return JSON.stringify({ abcheck: "rule-set", name: rs.name, motifs: rs.motifs, where: rs.where, minRisk: rs.minRisk, cys: rs.cys });
  }

  /**
   * The rule set in a pasted text: the line ruleSetToText() wrote, or a JSON result saved from
   * this page (its "rule_set" block is used). Returns {name, motifs, where, minRisk, cys} checked
   * by normalizeRuleSet; throws an Error that says what is wrong. Text around the JSON (a mail
   * quote, a chat prefix) is ignored.
   */
  function ruleSetFromText(text) {
    text = String(text);
    var from = text.indexOf("{"), to = text.lastIndexOf("}");
    if (from < 0 || to <= from) throw new Error("no rule set in the text");
    var value;
    try { value = JSON.parse(text.slice(from, to + 1)); }
    catch (e) { throw new Error("the text is not complete JSON: " + e.message); }
    if (value && typeof value === "object" && value.rule_set && typeof value.rule_set === "object") value = value.rule_set;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("no rule set in the text");
    var rs = normalizeRuleSet({
      id: "imported", name: value.name, motifs: value.motifs, where: value.where,
      minRisk: value.minRisk !== undefined ? value.minRisk : value.min_risk, cys: value.cys
    });
    return { name: rs.name, motifs: rs.motifs, where: rs.where, minRisk: rs.minRisk, cys: rs.cys };
  }

  /** True when two rule sets select the same sequences: same motifs, place, risk floor and Cys rule. Names may differ. */
  function sameRules(a, b) {
    var x = normalizeRuleSet(a), y = normalizeRuleSet(b);
    return x.motifs.join("|") === y.motifs.join("|") && x.where === y.where && x.minRisk === y.minRisk && x.cys === y.cys;
  }

  // ---- values read back from browser storage ------------------------------------------
  // They were written by this page, possibly by an older version of it, possibly cut short.
  // Each reader keeps what has the expected shape and counts what it had to leave out, so
  // the caller can tell the user. Nothing is repaired by guessing: an analysis without a
  // usable pH or time is left out rather than restored with a made-up one.

  /** Stored analyses -> {list, dropped}. */
  /** A note as it is kept: one line, no surrounding blanks, at most 200 characters. */
  function cleanNote(text) {
    return String(text === null || text === undefined ? "" : text).replace(/\s+/g, " ").trim().slice(0, 200);
  }
  /** Notes read back from storage: {place in the list: text}; anything else is left out. */
  function cleanNotes(value, count) {
    var out = {};
    if (!value || typeof value !== "object" || Array.isArray(value)) return out;
    Object.keys(value).forEach(function (k) {
      var i = Number(k);
      if (!/^[0-9]+$/.test(k) || i >= count || typeof value[k] !== "string") return;
      var note = cleanNote(value[k]);
      if (note) out[i] = note;
    });
    return out;
  }

  /** References read back from storage: {H, L}, each a place in the list or null. Which rows they may be is checked after the analysis (refOfRows). */
  function cleanRef(value, count) {
    var place = function (i) { return Number.isInteger(i) && i >= 0 && i < count ? i : null; };
    var v = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    return { H: place(v.H), L: place(v.L) };
  }

  function cleanRecent(value) {
    if (value === null || value === undefined) return { list: [], dropped: 0 };
    if (!Array.isArray(value)) return { list: [], dropped: 1 };
    var list = [], dropped = 0;
    value.forEach(function (r) {
      var ok = r && typeof r === "object" && Array.isArray(r.entries) && r.entries.length > 0 &&
        r.entries.every(function (e) { return Array.isArray(e) && e.length === 2 && typeof e[0] === "string" && typeof e[1] === "string"; }) &&
        typeof r.ph === "number" && r.ph >= 0 && r.ph <= 14 && typeof r.at === "number" && isFinite(r.at);
      if (!ok) { dropped += 1; return; }
      var n = r.entries.length;
      list.push({
        id: typeof r.id === "string" && r.id ? r.id : "r" + r.at,
        entries: r.entries, ph: r.ph, at: r.at, count: n,
        source: typeof r.source === "string" && r.source ? r.source : "저장된 분석",
        text: typeof r.text === "string" ? r.text : "",
        picked: Array.isArray(r.picked) ? r.picked.filter(function (i) { return Number.isInteger(i) && i >= 0 && i < n; }) : [],
        notes: cleanNotes(r.notes, n),
        ref: cleanRef(r.ref, n)
      });
    });
    return { list: list, dropped: dropped };
  }

  /** Stored list settings -> the same fields with allowed values only (views: the screen names). */
  function cleanUi(value, views) {
    var v = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    var pick = function (x, allowed, fallback) { return allowed.indexOf(x) >= 0 ? x : fallback; };
    return {
      chain: pick(v.chain, ["all", "H", "L"], "all"),
      conf: pick(v.conf, ["all", "yes", "no"], "all"),
      sort: pick(v.sort, ["input", "name", "pi-desc", "pi-asc"], "input"),
      view: pick(v.view, views, "all"),
      // the unit the user picked, if any. Up to v15 "seq" was stored without a click, "ab" only after one.
      unitChoice: pick(v.unitChoice, ["seq", "ab"], v.unit === "ab" ? "ab" : null)
    };
  }

  /**
   * Stored rule sets -> {active, sets, dropped, errors}. A set that fails normalizeRuleSet, or
   * that carries the built-in set's id or an id already seen, is left out: under the id
   * "default" it would replace the built-in rules while still being shown as 기본.
   */
  function cleanRules(value) {
    var out = { active: DEFAULT_RULESET.id, sets: [], dropped: 0, errors: [] };
    if (!value || typeof value !== "object" || Array.isArray(value) || value.sets === undefined) return out;
    if (!Array.isArray(value.sets)) { out.dropped = 1; out.errors.push("sets is not a list"); return out; }
    var seen = {};
    seen[DEFAULT_RULESET.id] = true;
    value.sets.forEach(function (s) {
      var rs;
      try { rs = normalizeRuleSet(s); }
      catch (e) { out.dropped += 1; out.errors.push(e.message); return; }
      if (seen[rs.id]) { out.dropped += 1; out.errors.push("rule set id used twice: " + rs.id); return; }
      seen[rs.id] = true;
      out.sets.push(rs);
    });
    if (typeof value.active === "string" && seen[value.active]) out.active = value.active;
    return out;
  }

  /**
   * The list unit to start with while the user has not picked one: "ab" (one card per antibody)
   * when more than half of the chains the engine identified have a partner, else "seq".
   */
  function preferredUnit(rows, pairs) {
    var chains = rows.filter(function (r) { return r.chain === "H" || r.chain === "L"; }).length;
    return chains > 0 && Object.keys(pairs).length * 2 > chains ? "ab" : "seq";
  }

  /** Partner chains by name: {index: partnerIndex} for names that differ only in the chain
      token and whose chains the engine called H and L. Ambiguous groups are left unpaired. */
  function pairMap(rows) {
    var groups = {};
    rows.forEach(function (r) {
      if (!r.inputOk || !r.chain) return;
      // A name without a chain mark still joins a row of exactly the same name: a FASTA
      // header ">Ab-01 VH" reaches the page as "Ab-01" (the engine keeps the first word),
      // so both chains of that antibody arrive under one name.
      var k = pairKey(r.id);
      if (k === null) k = "\u0000" + r.id;
      (groups[k] = groups[k] || []).push(r);
    });
    var out = {};
    Object.keys(groups).forEach(function (k) {
      var g = groups[k];
      if (g.length === 2 && g[0].chain !== g[1].chain) { out[g[0].index] = g[1].index; out[g[1].index] = g[0].index; }
    });
    return out;
  }

  /** Rows in input order, but with each row's partner (when it is in the list too) right
      after it -- so a sheet reads antibody by antibody. */
  function withPartnersAdjacent(rows, pairs) {
    var byIndex = {}, done = {}, out = [];
    rows.forEach(function (r) { byIndex[r.index] = r; });
    rows.forEach(function (r) {
      if (done[r.index]) return;
      var partner = byIndex[pairs[r.index]];
      var first = partner && !done[partner.index] && partner.chain === "H" ? partner : r;
      [first, first === r ? partner : r].forEach(function (x) { if (x && !done[x.index]) { done[x.index] = true; out.push(x); } });
    });
    return out;
  }

  /**
   * Cards for the antibody view. A listed row that has a partner becomes one unit
   * {name, h, l} -- the partner is attached even when the current filter left it out, so an
   * antibody always shows both chains. Other rows stay single: {row}. Order of first
   * appearance. The two chains keep their own triage results; nothing is merged.
   */
  function antibodyUnits(shown, all, pairs) {
    var done = {}, out = [];
    shown.forEach(function (r) {
      if (done[r.index]) return;
      var p = pairs[r.index];
      done[r.index] = true;
      if (p === undefined) { out.push({ row: r }); return; }
      done[p] = true;
      var partner = all[p];
      var h = r.chain === "H" ? r : partner, l = r.chain === "H" ? partner : r;
      out.push({ name: pairName(h.id) || h.id, h: h, l: l });
    });
    return out;
  }

  /**
   * What pasted text is, when it is not FASTA or a single sequence: ".tsv" (rows copied from
   * Excel: name<TAB>sequence, or one sequence per line), ".csv", ".json", or "" (let the
   * engine treat it as FASTA / one raw sequence). The app then asks the engine to read it
   * as a file of that kind, so the engine's own table and JSON readers do the work.
   */
  function pastedKind(text) {
    var t = String(text).trim();
    if (!t || t.charAt(0) === ">") return "";
    if (t.charAt(0) === "{" || t.charAt(0) === "[") return ".json";
    var lines = t.split(/\r?\n/).filter(function (l) { return l.trim(); });
    if (lines.every(function (l) { return l.indexOf("\t") >= 0; })) return ".tsv";
    if (lines.every(function (l) { return l.indexOf(",") >= 0; })) return ".csv";
    if (pastedTable(t)) return ".tsv";
    // One domain per line (a single column copied from Excel). A wrapped single sequence
    // has short lines (60-80 residues with a shorter last line), so require every line to
    // be a whole domain by itself.
    if (lines.length >= 2 && lines.every(function (l) { var n = l.replace(/\s+/g, "").length; return n >= 70 && n <= 200; })) return ".tsv";
    return "";
  }

  /**
   * A table pasted with the text around it -- copied out of an e-mail with the sentence above it
   * and the greeting below, cells joined by tabs. That paste used to be read as one sequence
   * ('분석 가능한 서열 없음'). Returns {text, dropped}: the lines from the first to the last line
   * holding a tab, and how many non-empty lines outside them were left out; or null when fewer
   * than two lines hold a tab or a non-empty line between them holds none (not one table).
   */
  function pastedTable(text) {
    var lines = String(text).split(/\r?\n/), tabbed = [], i;
    for (i = 0; i < lines.length; i++) if (lines[i].indexOf("\t") >= 0) tabbed.push(i);
    if (tabbed.length < 2) return null;
    var first = tabbed[0], last = tabbed[tabbed.length - 1];
    for (i = first; i <= last; i++) if (lines[i].trim() && lines[i].indexOf("\t") < 0) return null;
    var dropped = lines.filter(function (l, k) { return (k < first || k > last) && l.trim(); }).length;
    return { text: lines.slice(first, last + 1).join("\n"), dropped: dropped };
  }

  /* ------------------------------------------------------------------ exports */

  var TABLE_HEAD = ["순번", "서열 이름", "체인", "분류", "주석", "CDR1", "CDR2", "CDR3",
    "CDR 플래그", "framework 플래그", "도메인 플래그", "길이", "pI", "GRAVY", "net charge", "pH",
    "규칙 해당", "규칙 세트", "입력 오류"];

  function chainName(r) { return r.chain === "H" ? "VH" : r.chain === "L" ? "VL" : ""; }

  /** The chain a name says it is ("Ab-21 VH", "mAb01_LC", "1A2H" -> "H" / "L"), or null when the
      name has no chain mark or its marks disagree. */
  function markedChain(id) {
    var f = chainMarks(id);
    if (!f) return null;
    var said = null, mixed = false;
    f.drop.forEach(function (i) {
      var t = f.parts[i];
      if (!CHAIN_TOKEN.test(t)) return;                  // "chain" after a mark
      var c = /^(vh|hc|h|heavy|igh|중쇄)$/i.test(t) ? "H" : "L";
      if (said && said !== c) mixed = true;
      said = c;
    });
    return mixed ? null : said;
  }

  /** " (VH)" after a name in the mail text -- left out when the name already says that chain
      ("Ab-21 VH (VH)" read twice); kept when the name says the other chain or none. */
  function chainAfterName(r) {
    if (!r.chain) return "";
    return markedChain(r.id) === r.chain ? "" : " (" + chainName(r) + ")";
  }

  /** What a file button says and does. canSave false = the page cannot write a file (the artifact
      viewer gives a visitor who is not signed in no downloads): the button copies the content
      instead and says so, rather than saying save and copying. */
  var FILE_KINDS = { csv: ["CSV", "CSV"], json: ["JSON", "JSON"], html: ["HTML 저장", "HTML"] };
  function fileButton(kind, canSave) {
    var k = FILE_KINDS[kind];
    if (!k) throw new Error("fileButton: unknown kind " + kind);
    return canSave ? { label: k[0], icon: "download", done: null }
      : { label: k[1] + " 복사", icon: "copy", done: k[1] + " 내용 복사" };
  }

  function tableRecords(rows, ruleName) {
    return rows.map(function (r) {
      var cdr = function (n) { return r.cdrs[n] ? r.cdrs[n].seq : ""; };
      return [
        r.index + 1, r.id, chainName(r),
        r.inputOk ? r.status : "입력 오류", r.inputOk ? (r.confident ? "신뢰 가능" : "신뢰 불가") : "",
        cdr(0), cdr(1), cdr(2),
        r.inputOk && !r.regionsUnassigned ? countText(r.cdrCounts) : (r.inputOk ? "주석 실패" : ""),
        r.inputOk ? countText(r.fwCounts) : "",
        r.flags.map(function (f) { return f.label + " (" + f.risk + ")"; }).join(", "),
        r.length === null ? "" : r.length,
        r.pI === null ? "" : r.pI, r.gravy === null ? "" : r.gravy,
        r.charge === null ? "" : r.charge, r.pH === null ? "" : r.pH,
        r.reasons.join(" / "), ruleName || "", r.errors.join(" / ")
      ];
    });
  }

  /**
   * Head and records of the table exports. Two columns are added at the end only when a listed
   * row has something to put there: 기준 대비 (refs, as refNotes() gives them: "reference: N56Q")
   * and 메모 (notes). Without either, the table is what it always was.
   */
  function tableWithNotes(rows, ruleName, notes, refs) {
    var recs = tableRecords(rows, ruleName), head = TABLE_HEAD;
    if (refs && rows.some(function (r) { return refs[r.index]; })) {
      head = head.concat(["기준 대비"]);
      recs = recs.map(function (rec, i) { var x = refs[rows[i].index]; return rec.concat([x ? x.id + ": " + x.text : ""]); });
    }
    if (notes && rows.some(function (r) { return notes[r.index]; })) {
      head = head.concat(["메모"]);
      recs = recs.map(function (rec, i) { return rec.concat([notes[rows[i].index] || ""]); });
    }
    return [head].concat(recs);
  }

  /** CSV for Excel: UTF-8 with BOM (so Korean opens correctly), CRLF, RFC 4180 quoting. */
  function toCsv(rows, ruleName, notes, refs) {
    var q = function (v) {
      var s = String(v);
      return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    var lines = tableWithNotes(rows, ruleName, notes, refs).map(function (rec) { return rec.map(q).join(","); });
    return "﻿" + lines.join("\r\n") + "\r\n";
  }

  /** Tab-separated text for pasting into Excel or Sheets. */
  function toTsv(rows, ruleName, notes, refs) {
    var clean = function (v) { return String(v).replace(/[\t\r\n]+/g, " "); };
    return tableWithNotes(rows, ruleName, notes, refs).map(function (rec) { return rec.map(clean).join("\t"); }).join("\n");
  }

  /**
   * What the sidebar menu hides below its visible part, as "기준 · 최근 분석 4건" ("" when nothing):
   * groups in page order as {label, count?, bottom}, with bottom on the same axis as visibleBottom.
   * Round 46: at 789 px the four 최근 분석 rows were all out of view with no sign the menu scrolls.
   */
  function belowFold(groups, visibleBottom) {
    return groups.filter(function (g) { return g.bottom > visibleBottom + 1; })
      .map(function (g) { return g.count ? g.label + " " + g.count + "건" : g.label; }).join(" · ");
  }

  /**
   * How a stored analysis is named in the recent lists: {title, kind}. A paste has no file name,
   * so its title is the range of its candidates' names (first – last), or the start of the
   * sequence for one unnamed sequence, and its kind (붙여넣은 표 / FASTA / 서열) goes beside it.
   * Other sources (a file name, 예시 데이터) are their own title. Round 47: four pasted analyses
   * were told apart only by their counts.
   */
  function recentLabel(r) {
    var source = String(r.source || "");
    if (source.indexOf("붙여넣은") !== 0 || !r.entries || !r.entries.length) return { title: source, kind: "" };
    var first = r.entries[0], last = r.entries[r.entries.length - 1];
    if (r.entries.length === 1 && first[0] === "입력 서열") {
      var seq = String(first[1]);
      return { title: seq.length > 12 ? seq.slice(0, 12) + "…" : seq, kind: source };
    }
    return { title: first[0] === last[0] ? first[0] : first[0] + " – " + last[0], kind: source };
  }

  /** The input as outputs name it (sheet header and title, mail's first line, hero card): a paste
      gets its candidates after its kind ("붙여넣은 표 · Ab-01 VH – Ab-06 VL"); others are unchanged. */
  function inputLabel(source, entries) {
    var lab = recentLabel({ source: source, entries: entries });
    return lab.kind ? lab.kind + " · " + lab.title : lab.title;
  }

  /** The input's part of a saved file's name: sourceTag for files; for a paste the first and last
      candidate names ("Ab-01_VH~Ab-06_VL"), nothing for one unnamed sequence. Round 48. */
  function inputTag(source, entries) {
    var tag = sourceTag(source);
    if (tag || String(source || "").indexOf("붙여넣은") !== 0 || !entries || !entries.length) return tag;
    var clean = function (s) { return String(s).replace(/[\\/:*?"<>|\s]+/g, "_").replace(/^[_.-]+|[_.-]+$/g, "").slice(0, 30); };
    var first = entries[0][0], last = entries[entries.length - 1][0];
    if (entries.length === 1 && first === "입력 서열") return "";
    return clean(first) + (last !== first ? "~" + clean(last) : "");
  }

  /* ---------- deleting recent analyses ---------- */
  /**
   * Puts back analyses deleted one after another, each {at, r} with `at` its place in the list
   * as it was when that one went: the last one goes back first, so every earlier place is right
   * again (round 50: a double tap on 삭제 took two rows, and undo brought back only the second).
   */
  function restoreRecents(list, batch, max) {
    var out = list.slice();
    for (var i = batch.length - 1; i >= 0; i--) out.splice(Math.min(batch[i].at, out.length), 0, batch[i].r);
    return out.slice(0, max);
  }
  /** "K-1 VH – K-3 VL 삭제", or "K-1 VH – K-3 VL 외 1건 삭제" for several, named in the order they went. */
  function forgetLabel(titles) {
    return titles[0] + (titles.length > 1 ? " 외 " + (titles.length - 1) + "건" : "") + " 삭제";
  }

  /* ---------- CDR 비교 ---------- */
  var CDR_NAMES = { H: ["CDR-H1", "CDR-H2", "CDR-H3"], L: ["CDR-L1", "CDR-L2", "CDR-L3"] };
  function cdrOf(r, name) { return r.cdrs.filter(function (c) { return c.name === name; })[0]; }

  /** Residues of the three CDRs that differ from the reference, as text: "길이 다름" when a CDR has
      another length or is missing (no alignment is made). */
  function cdrDelta(ref, r) {
    var ds = (CDR_NAMES[r.chain] || []).map(function (n) { return diffCdr(cdrOf(ref, n), cdrOf(r, n)); });
    return ds.some(function (d) { return !d.comparable; }) ? "길이 다름"
      : String(ds.reduce(function (n, d) { return n + d.count; }, 0));
  }

  /** The same over the frameworks: only where both annotations give the pieces ("-" otherwise)
      and every piece has the reference's length. */
  function frDelta(ref, r) {
    var d = diffRegions(ref, r);
    if (d.mode !== "regions") return "-";
    var fr = d.regions.filter(function (g) { return /^FR/.test(g.name); });
    return fr.some(function (g) { return !g.comparable; }) ? "길이 다름"
      : String(fr.reduce(function (n, g) { return n + g.count; }, 0));
  }

  /**
   * CDR 비교 as a spreadsheet, rows as the screen shows them (round 44: the dotted table could only
   * be read off the screen): VH then VL, the chain's reference first, its CDRs written out and the
   * others' against it ("·" = same residue; a CDR of another length as it is). The two 차이 columns
   * are there when a chain has a reference; refs = {H: row, L: row}.
   */
  function compareTable(rows, refs) {
    refs = refs || {};
    var withRef = !!(refs.H || refs.L), name = nameWriter(rows), out = [];
    out.push(["체인", "서열 이름", "분류"].concat(withRef ? ["CDR 차이", "FR 차이"] : [], ["CDR1", "CDR2", "CDR3"]));
    ["H", "L"].forEach(function (chain) {
      var ref = refs[chain] || null;
      var group = rows.filter(function (r) { return r.chain === chain && r.cdrs.length; });
      if (!group.length) return;   // as on the screen: no table for a chain the list has none of
      if (ref) group = [ref].concat(group.filter(function (r) { return r.index !== ref.index; }));
      group.forEach(function (r) {
        var other = ref && r.index !== ref.index;
        var rec = [chainName(r), name(r), r.status];
        if (withRef) rec.push(other ? cdrDelta(ref, r) : ref ? "기준" : "", other ? frDelta(ref, r) : "");
        CDR_NAMES[chain].forEach(function (n) {
          var c = cdrOf(r, n), d = c && other ? diffCdr(cdrOf(ref, n), c) : null;
          rec.push(!c ? "-" : d && d.comparable ? d.text : c.seq);
        });
        out.push(rec);
      });
    });
    return out;
  }
  function toCompareTsv(rows, refs) {
    return compareTable(rows, refs).map(function (rec) { return rec.map(function (v) { return String(v).replace(/[\t\r\n]+/g, " "); }).join("\t"); }).join("\n");
  }

  var HITS_HEAD = ["서열 이름", "체인", "분류", "항목", "모티프", "시작", "끝", "구간", "위험도", "기본 위험도"];

  /**
   * One record per detected motif, for a spreadsheet: the head, then for every row in list
   * order its hits as the engine lists them (name, residues, place, region, the risk after the
   * region adjustment and the one before it), then its domain flags with the region
   * "도메인 전체" and no place. A row with an input error or without any hit has no record.
   */
  function hitsTable(rows) {
    var out = [HITS_HEAD];
    rows.forEach(function (r) {
      if (!r.inputOk) return;
      var lead = [r.id, chainName(r), r.status];
      r.hits.forEach(function (x) { out.push(lead.concat([x.label, x.match, x.start, x.end, x.region, x.risk, x.base_risk])); });
      r.flags.forEach(function (f) { out.push(lead.concat([f.label, "", "", "", "도메인 전체", f.risk, ""])); });
    });
    return out;
  }

  /** hitsTable() as tab-separated text for pasting into Excel or Sheets. */
  function toHitsTsv(rows) {
    var clean = function (v) { return String(v).replace(/[\t\r\n]+/g, " "); };
    return hitsTable(rows).map(function (rec) { return rec.map(clean).join("\t"); }).join("\n");
  }

  /** Sequences as FASTA text (valid inputs only), 60 residues per line. */
  function toFasta(rows) {
    return rows.filter(function (r) { return r.inputOk; }).map(function (r) {
      return ">" + r.id + "\n" + r.sequence.replace(/(.{60})/g, "$1\n").replace(/\n$/, "") + "\n";
    }).join("");
  }

  function firstSentence(s) {
    var i = s.indexOf(". ");
    return i > 0 ? s.slice(0, i + 1) : s;
  }

  /**
   * How to write each row's name where names stand alone (mail text, one-page sheet): the name,
   * and for a name that more than one row of `rows` has, its place in the list after it
   * ("Ab-2 HC #7", the 순번 of the table). Returns a function row -> text.
   */
  function nameWriter(rows) {
    // a name is ambiguous only among rows of the same chain: the mail text and the sheet write
    // the chain next to every name, so the VH and VL of "Ab-01" need no place number
    var key = function (r) { return r.id + "\u0000" + (r.chain || ""); }, seen = {};
    rows.forEach(function (r) { seen[key(r)] = (seen[key(r)] || 0) + 1; });
    return function (r) { return seen[key(r)] > 1 ? r.id + " #" + (r.index + 1) : r.id; };
  }

  /** Plain text for an e-mail: counts, then each listed candidate with its rule hits.
      Facts only -- rule hits, not judgements. */
  function toMailText(rows, meta) {
    var t = tally(rows), name = nameWriter(rows);
    var out = [
      "AbCheck · 후보 " + t.all + "건 · " + (meta.source ? meta.source + " · " : "") + "규칙 " + meta.ruleName + " · " + meta.when,
      "검토 필요 " + t.review + " · 판정 불가 " + t.unknown + " · 기준 해당 없음 " + t.clear + " · 입력 오류 " + t.errors
    ];
    var section = function (title, list, line) {
      if (!list.length) return;
      if (meta.pairs) list = withPartnersAdjacent(list, meta.pairs);   // an antibody's two chains on adjacent lines
      out.push("", title);
      list.forEach(function (r) { out.push("- " + name(r) + chainAfterName(r) + ": " + line(r)); });
    };
    section("검토 필요", rows.filter(function (r) { return r.cats[0] === "review"; }), function (r) { return r.reasons.join("; "); });
    section("판정 불가", rows.filter(function (r) { return r.cats[0] === "unknown"; }), function (r) {
      return r.cdrs.length ? "주석 신뢰 불가" : "CDR 주석 실패";
    });
    section("입력 오류", rows.filter(function (r) { return r.cats[0] === "errors"; }), function (r) { return firstSentence(r.errors[0] || ""); });
    // what the user marked: the picks (with their notes), then notes on candidates that were not picked
    var notes = meta.notes || {}, picked = meta.picked || { has: function () { return false; } }, refs = meta.refs || {};
    var marks = function (title, list) {
      if (!list.length) return;
      if (meta.pairs) list = withPartnersAdjacent(list, meta.pairs);
      out.push("", title + " " + list.length);
      list.forEach(function (r) {
        out.push("- " + name(r) + chainAfterName(r) + (notes[r.index] ? ": " + notes[r.index] : ""));
        if (refs[r.index]) out.push("  기준 " + refs[r.index].id + " 대비: " + refs[r.index].text);
      });
    };
    marks("고른 후보", rows.filter(function (r) { return picked.has(r.index); }));
    marks("메모", rows.filter(function (r) { return notes[r.index] && !picked.has(r.index); }));
    out.push("", "Kabat 근사 · ANARCI/IMGT 아님 · 종합 판정 없음");
    return out.join("\n");
  }

  /** CDR residues with liability positions underlined (positions are 1-based in the domain). */
  function markedCdr(cdr, hits, display) {
    var shown = display === undefined ? cdr.seq : String(display);
    if (shown.length !== cdr.seq.length) throw new Error("markedCdr: display text must be as long as the CDR (" + cdr.name + ")");
    var marks = new Array(cdr.seq.length).fill(null);
    (hits || []).forEach(function (x) {
      for (var p = Math.max(x.start, cdr.start); p <= Math.min(x.end, cdr.end); p++) {
        var k = p - cdr.start;
        marks[k] = (marks[k] ? marks[k] + " / " : "") + x.label + " · " + x.risk;
      }
    });
    var out = "", buf = "", cur = null;
    var flush = function () {
      if (!buf) return;
      out += cur ? '<u title="' + esc(cur) + '">' + esc(buf) + "</u>" : esc(buf);
      buf = "";
    };
    for (var k = 0; k < cdr.seq.length; k++) {
      if (marks[k] !== cur) { flush(); cur = marks[k]; }
      buf += shown[k];
    }
    flush();
    return out;
  }

  /** The one-page sheet for picked candidates: an HTML fragment (no verdict wording). */
  var SHEET_COLS = 9;      // 서열 · 체인 · CDR1 · CDR2 · CDR3 · 규칙 해당 · 주석 · pI · GRAVY

  function onePageFragment(rows, meta) {
    var head = '<header class="op-head"><b>AbCheck · 후보 ' + rows.length + "건</b><span>" + (meta.source ? esc(meta.source) + " · " : "") +
      "규칙 " + esc(meta.ruleName) + " · " + esc(meta.when) + "</span></header>";
    var name = nameWriter(meta.all || rows);
    var body = rows.map(function (r) {
      // one line per chain (round 39: ten antibodies took two A4 pages at two lines a chain). The column
      // says CDR1 and the chain has its own column, so a cell holds the residues only
      var cdrCells = [0, 1, 2].map(function (n) {
        var c = r.cdrs[n];
        return "<td class=\"op-seq\"" + (c ? " title=\"" + esc(c.name) + "\"" : "") + ">" + (c ? markedCdr(c, r.hits) : "-") + "</td>";
      }).join("");
      var hits = r.reasons.length ? r.reasons.map(esc).join("<br>") : "-";
      var anno = !r.inputOk ? "입력 오류" : !r.cdrs.length ? "CDR 주석 실패" : r.confident ? "신뢰 가능" : "신뢰 불가";
      var note = meta.notes && meta.notes[r.index], rf = meta.refs && meta.refs[r.index];
      return "<tr" + (note || rf ? " class=\"op-noted\"" : "") + "><td class=\"op-id\"><b>" + esc(name(r)) + "</b></td><td class=\"op-chain\">" +
        esc(chainName(r) || "-") + " · " + (r.length || "-") + " aa</td>" + cdrCells + "<td>" + hits + "</td><td class=\"op-anno\">" + anno + "</td><td class=\"op-num\">" +
        (r.pI === null ? "-" : r.pI.toFixed(2)) + "</td><td class=\"op-num\">" + (r.gravy === null ? "-" : r.gravy.toFixed(3)) + "</td></tr>" +
        (rf ? "<tr class=\"op-note" + (note ? " op-noted" : "") + "\"><td colspan=\"" + SHEET_COLS + "\"><small>기준 " + esc(rf.id) + " 대비</small> " +
          // substitutions in the sequence font, words in the text font
          rf.text.split(" · ").map(function (part) { return /^[A-Z][0-9]+[A-Z]/.test(part) ? "<span class=\"op-subs\">" + esc(part) + "</span>" : esc(part); }).join(" · ") +
          "</td></tr>" : "") +
        (note ? "<tr class=\"op-note\"><td colspan=\"" + SHEET_COLS + "\"><small>메모</small> " + esc(note) + "</td></tr>" : "");
    }).join("");
    return head + "<table class=\"op-table\"><thead><tr><th>서열</th><th>체인</th><th>CDR1</th><th>CDR2</th><th>CDR3</th><th>규칙 해당</th>" +
      "<th>주석</th><th class=\"op-num\">pI</th><th class=\"op-num\">GRAVY</th></tr></thead><tbody>" + body + "</tbody></table>" +
      "<footer class=\"op-foot\">밑줄 = liability 모티프 · Kabat 근사 · ANARCI/IMGT 아님 · 종합 판정 없음 · 로컬 처리</footer>";
  }

  var ONE_PAGE_CSS =
    "@page{size:A4 landscape;margin:12mm}" +
    // a fixed line height: the screen inherits the app's 1.6, the saved file the browser's default,
    // and the page count on screen is measured with this CSS (round 39 counted 2 pages for 1)
    ".op{font-family:Pretendard,'Apple SD Gothic Neo','Malgun Gothic',system-ui,sans-serif;color:#1A1F1C;font-size:13px;line-height:18px}" +
    ".op-head{display:flex;justify-content:space-between;align-items:baseline;gap:16px;border-bottom:2px solid #1A1F1C;padding-bottom:6px;margin-bottom:8px}" +
    ".op-head b{font-size:17px}.op-head b{white-space:nowrap}.op-head span{color:#5A6469;text-align:right}" +
    ".op-table{width:100%;border-collapse:collapse}" +
    ".op-table th{text-align:left;font-size:13px;color:#5A6469;border-bottom:1px solid #1A1F1C;padding:6px}" +
    ".op-table td{border-bottom:1px solid #E3E8E6;padding:4px 6px;vertical-align:top}" +
    ".op-id b,.op-chain,.op-anno{white-space:nowrap}.op-chain{color:#5A6469}" +
    ".op-table tr.op-noted td{border-bottom:none}.op-table tr.op-note td{padding-top:0}.op-note small{color:#5A6469;font-size:13px;margin-right:6px}" +
    ".op-id small,.op-seq small{display:block;color:#5A6469;font-size:13px;font-family:inherit}" +
    ".op-seq{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:nowrap}" +      // a CDR cut in two reads as two
    ".op-seq u{text-decoration:underline 2px;text-underline-offset:3px}" +
    ".op-subs{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}" +
    ".op-num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}" +
    ".op-foot{margin-top:10px;color:#5A6469}" +
    "tr{break-inside:avoid}";

  /** The same sheet as a standalone HTML document to open and print. */
  /** A4 landscape inside the 12 mm margins of ONE_PAGE_CSS, in CSS pixels (96 per inch): 273 x 186 mm. */
  var SHEET_PAGE = { width: Math.round(273 * 96 / 25.4), height: Math.floor(186 * 96 / 25.4) };

  /**
   * Printed pages of a sheet laid out at SHEET_PAGE.width: rows are stacked page by page as the
   * browser prints them -- a row is never split (tr{break-inside:avoid}) and the table head repeats
   * on every page. parts = {top: title + table head on page 1, head: table head, rows: [heights],
   * foot: line under the table}, all in CSS pixels. Round 39 divided the whole height by the page
   * height with a few pixels of slack and showed 1 page for a sheet that printed on 2.
   */
  function sheetPages(parts) {
    var H = SHEET_PAGE.height, pages = 1, used = parts.top || 0;
    (parts.rows || []).forEach(function (h) {
      if (used + h > H && used > (pages === 1 ? parts.top || 0 : parts.head || 0)) { pages++; used = (parts.head || 0) + h; }
      else used += h;
    });
    if (used + (parts.foot || 0) > H) pages++;
    return pages;
  }

  function onePageDoc(rows, meta) {
    // on screen the file keeps a 12 mm white border; in print the @page margin is the border
    // (both used to apply, which left room for eleven chains on a page)
    return "<!doctype html><html lang=\"ko\"><head><meta charset=\"utf-8\"><title>AbCheck 후보 " + rows.length +
      "건" + (meta.source ? " · " + esc(meta.source) + " · " + esc(meta.when) : "") + "</title><style>body{margin:0;padding:12mm;background:#fff}@media print{body{padding:0}}" + ONE_PAGE_CSS + "</style></head><body><div class=\"op\">" +
      onePageFragment(rows, meta) + "</div></body></html>";
  }

  return {
    RISKS: RISKS, STATUS: STATUS, MOTIFS: MOTIFS, DEFAULT_RULESET: DEFAULT_RULESET, WHERE: WHERE, CYS: CYS,
    VALIDATION: VALIDATION, TABLE_HEAD: TABLE_HEAD, ONE_PAGE_CSS: ONE_PAGE_CSS,
    esc: esc, countText: countText, normalizeRuleSet: normalizeRuleSet, describeRuleSet: describeRuleSet,
    applyRules: applyRules, withRuleResults: withRuleResults, categories: categories, buildRows: buildRows, tally: tally,
    filterRows: filterRows, sortRows: sortRows, sharedCdrs: sharedCdrs, similarCdr3: similarCdr3, diffCdr: diffCdr, parseSubstitutions: parseSubstitutions, applySubstitutions: applySubstitutions,
    variantName: variantName, regionAt: regionAt, regionsOf: regionsOf, diffRegions: diffRegions, refLine: refLine, refNotes: refNotes, refOfRows: refOfRows, diffHits: diffHits, motifTable: motifTable, withoutEntry: withoutEntry, niceTicks: niceTicks, placeLabels: placeLabels, nearestPoint: nearestPoint,
    combineEntries: combineEntries, pastedKind: pastedKind, pastedTable: pastedTable, stripNumbering: stripNumbering, pairKey: pairKey, pairName: pairName, pairMap: pairMap, antibodyUnits: antibodyUnits, preferredUnit: preferredUnit,
    cleanNote: cleanNote, withReview: withReview, reviewFromJson: reviewFromJson, entriesFromResult: entriesFromResult, joinReviews: joinReviews, sameRules: sameRules, cleanRecent: cleanRecent, cleanUi: cleanUi, cleanRules: cleanRules, ruleSetToText: ruleSetToText, ruleSetFromText: ruleSetFromText,
    withPartnersAdjacent: withPartnersAdjacent, toCsv: toCsv, toTsv: toTsv, hitsTable: hitsTable, toHitsTsv: toHitsTsv, toFasta: toFasta, toMailText: toMailText, nameWriter: nameWriter,
    markedCdr: markedCdr, onePageFragment: onePageFragment, onePageDoc: onePageDoc, SHEET_PAGE: SHEET_PAGE, sheetPages: sheetPages, markedChain: markedChain, chainAfterName: chainAfterName,
    fileButton: fileButton, sourceTag: sourceTag, cdrDelta: cdrDelta, frDelta: frDelta, compareTable: compareTable, toCompareTsv: toCompareTsv, belowFold: belowFold, recentLabel: recentLabel, inputLabel: inputLabel, inputTag: inputTag,
    restoreRecents: restoreRecents, forgetLabel: forgetLabel, firstSentence: firstSentence
  };
});
