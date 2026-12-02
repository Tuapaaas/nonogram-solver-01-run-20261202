// Nonogram solver for make.fun nonogram-solver-01-run-20261202.
//
// Strategy: exact line solving (forward/backward dynamic programming over each
// line's placements, intersected to fix every forced cell) driven to a fixed
// point by a dirty-line propagation queue, then deterministic depth-first
// search that branches on whole placements of the most constrained line.
// The search budget is counted in line solves, never in wall-clock time, so
// two runs on the same input produce byte-identical output.
//
// Cell values: 0 = unknown, 1 = filled, 2 = empty.
// Input:  /input/<id>/puzzle.txt  (or $MAKEFUN_INPUT_DIR)
// Output: /output/<id>/solution.txt (or $MAKEFUN_OUTPUT_DIR), '#' / '.' rows.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// Per-puzzle line-solve budget (counted in line solves, deterministic).
// Sized so the whole 10-puzzle set stays well inside the 60s wall budget
// even on a slower grader sandbox.
const LINE_BUDGET = 100000;
// Cap on placements enumerated for one branching line; beyond it we branch
// on a single cell of that line instead.
const PLACEMENT_CAP = 256;

type Clue = number[];

interface Puzzle {
  width: number;
  height: number;
  rows: Clue[];
  cols: Clue[];
}

function parsePuzzle(text: string): Puzzle {
  const lines = text.trim().split('\n');
  const head = lines[0].trim().split(/\s+/);
  const width = Number(head[0]);
  const height = Number(head[1]);
  const clue = (l: string): Clue => {
    const t = l.trim();
    return t === '0' || t === '' ? [] : t.split(/\s+/).map(Number);
  };
  return {
    width,
    height,
    rows: lines.slice(1, 1 + height).map(clue),
    cols: lines.slice(1 + height, 1 + height + width).map(clue),
  };
}

/**
 * Analyse one line exactly. `cells` holds the current known values, `clue`
 * the block lengths. Writes the forced value of every cell into `out`
 * (UNKNOWN where the placements disagree) and returns false when no
 * placement is consistent with the known cells.
 *
 * Implementation: two boolean reachability tables. `pre[j][i]` says the first
 * j blocks fit inside cells [0, i); `suf[j][i]` says blocks j..end fit inside
 * cells [i, n). A cell can be filled iff some block covers it in a placement
 * whose prefix and suffix both fit; it can be empty iff some split point
 * puts j blocks before it and the rest after it.
 */
function analyseLine(
  cells: Int8Array,
  clue: Clue,
  out: Int8Array,
  scratch: { pre: Uint8Array; suf: Uint8Array; fillPref: Int32Array; emptyPref: Int32Array; fillDiff: Int32Array },
): boolean {
  const n = cells.length;
  const m = clue.length;
  const W = n + 1;
  const pre = scratch.pre;
  const suf = scratch.suf;
  const fillPref = scratch.fillPref;
  const emptyPref = scratch.emptyPref;

  let f = 0;
  let e = 0;
  fillPref[0] = 0;
  emptyPref[0] = 0;
  for (let i = 0; i < n; i++) {
    if (cells[i] === FILLED) f++;
    if (cells[i] === EMPTY) e++;
    fillPref[i + 1] = f;
    emptyPref[i + 1] = e;
  }
  const hasFilled = (a: number, b: number): boolean => fillPref[b] - fillPref[a] > 0;
  const hasEmpty = (a: number, b: number): boolean => emptyPref[b] - emptyPref[a] > 0;

  // Boundary cells the table loops never write: no block fits in an empty
  // prefix (j > 0) or suffix (j < m). Set them explicitly — the scratch
  // tables are reused across lines, so stale values from an earlier line
  // with a different block count would otherwise leak in here.
  for (let j = 0; j <= m; j++) {
    pre[j * W] = j === 0 ? 1 : 0;
    suf[j * W + n] = j === m ? 1 : 0;
  }

  // pre[0][i]: no filled cell in [0, i).
  for (let i = 0; i <= n; i++) pre[i] = hasFilled(0, i) ? 0 : 1;
  for (let j = 1; j <= m; j++) {
    const len = clue[j - 1];
    const row = j * W;
    const prev = (j - 1) * W;
    for (let i = 1; i <= n; i++) {
      let ok = 0;
      // Cell i-1 stays empty: first j blocks fit in [0, i-1).
      if (cells[i - 1] !== FILLED && pre[row + i - 1] === 1) ok = 1;
      // Block j-1 ends exactly at i, occupying [i-len, i).
      if (ok === 0) {
        const s = i - len;
        if (s >= 0 && !hasEmpty(s, i)) {
          if (j === 1) {
            if (pre[s] === 1) ok = 1;
          } else if (s >= 1 && cells[s - 1] !== FILLED && pre[prev + s - 1] === 1) {
            ok = 1;
          }
        }
      }
      pre[row + i] = ok;
    }
  }
  if (pre[m * W + n] === 0) return false;

  // suf[m][i]: no filled cell in [i, n).
  for (let i = 0; i <= n; i++) suf[m * W + i] = hasFilled(i, n) ? 0 : 1;
  for (let j = m - 1; j >= 0; j--) {
    const len = clue[j];
    const row = j * W;
    const next = (j + 1) * W;
    for (let i = n - 1; i >= 0; i--) {
      let ok = 0;
      // Cell i stays empty: blocks j..end fit in [i+1, n).
      if (cells[i] !== FILLED && suf[row + i + 1] === 1) ok = 1;
      // Block j starts exactly at i, occupying [i, i+len).
      if (ok === 0) {
        const end = i + len;
        if (end <= n && !hasEmpty(i, end)) {
          if (j === m - 1) {
            if (suf[m * W + end] === 1) ok = 1;
          } else if (end < n && cells[end] !== FILLED && suf[next + end + 1] === 1) {
            ok = 1;
          }
        }
      }
      suf[row + i] = ok;
    }
  }

  // A cell can be filled iff some block covers it in a placement whose
  // prefix and suffix both fit. Sweep every feasible block start once and
  // mark its span in a difference array (one pass per block, not per cell).
  const fillDiff = scratch.fillDiff;
  for (let i = 0; i <= n; i++) fillDiff[i] = 0;
  for (let j = 0; j < m; j++) {
    const len = clue[j];
    for (let s = 0; s + len <= n; s++) {
      if (hasEmpty(s, s + len)) continue;
      const leftOk =
        j === 0 ? pre[s] === 1 : s >= 1 && cells[s - 1] !== FILLED && pre[j * W + s - 1] === 1;
      if (!leftOk) continue;
      const end = s + len;
      const rightOk =
        j === m - 1
          ? suf[m * W + end] === 1
          : end < n && cells[end] !== FILLED && suf[(j + 1) * W + end + 1] === 1;
      if (!rightOk) continue;
      fillDiff[s]++;
      fillDiff[end]--;
    }
  }
  let cover = 0;
  for (let i = 0; i < n; i++) {
    cover += fillDiff[i];
    const canFill = cells[i] === EMPTY ? 0 : cover > 0 ? 1 : 0;
    let canEmpty = 0;
    if (cells[i] !== FILLED) {
      // Some split: j blocks before i, the rest after i.
      for (let j = 0; j <= m; j++) {
        if (pre[j * W + i] === 1 && suf[j * W + i + 1] === 1) {
          canEmpty = 1;
          break;
        }
      }
    }
    if (canFill === 0 && canEmpty === 0) return false;
    out[i] = canFill === 1 && canEmpty === 1 ? UNKNOWN : canFill === 1 ? FILLED : EMPTY;
  }
  return true;
}

/** Enumerate every placement of a line (as filled-cell intervals) up to `cap`. */
function enumeratePlacements(
  cells: Int8Array,
  clue: Clue,
  scratch: { pre: Uint8Array; suf: Uint8Array; fillPref: Int32Array; emptyPref: Int32Array },
  cap: number,
): number[][] | null {
  const n = cells.length;
  const m = clue.length;
  const W = n + 1;
  const pre = scratch.pre;
  const suf = scratch.suf;
  const fillPref = scratch.fillPref;
  const emptyPref = scratch.emptyPref;
  let f = 0;
  let e = 0;
  fillPref[0] = 0;
  emptyPref[0] = 0;
  for (let i = 0; i < n; i++) {
    if (cells[i] === FILLED) f++;
    if (cells[i] === EMPTY) e++;
    fillPref[i + 1] = f;
    emptyPref[i + 1] = e;
  }
  const hasFilled = (a: number, b: number): boolean => fillPref[b] - fillPref[a] > 0;
  const hasEmpty = (a: number, b: number): boolean => emptyPref[b] - emptyPref[a] > 0;

  // Boundary cells the table loops never write (see analyseLine).
  for (let j = 0; j <= m; j++) {
    pre[j * W] = j === 0 ? 1 : 0;
    suf[j * W + n] = j === m ? 1 : 0;
  }

  for (let i = 0; i <= n; i++) pre[i] = hasFilled(0, i) ? 0 : 1;
  for (let j = 1; j <= m; j++) {
    const len = clue[j - 1];
    const row = j * W;
    const prev = (j - 1) * W;
    for (let i = 1; i <= n; i++) {
      let ok = 0;
      if (cells[i - 1] !== FILLED && pre[row + i - 1] === 1) ok = 1;
      if (ok === 0) {
        const s = i - len;
        if (s >= 0 && !hasEmpty(s, i)) {
          if (j === 1) {
            if (pre[s] === 1) ok = 1;
          } else if (s >= 1 && cells[s - 1] !== FILLED && pre[prev + s - 1] === 1) {
            ok = 1;
          }
        }
      }
      pre[row + i] = ok;
    }
  }
  if (pre[m * W + n] === 0) return [];
  for (let i = 0; i <= n; i++) suf[m * W + i] = hasFilled(i, n) ? 0 : 1;
  for (let j = m - 1; j >= 0; j--) {
    const len = clue[j];
    const row = j * W;
    const next = (j + 1) * W;
    for (let i = n - 1; i >= 0; i--) {
      let ok = 0;
      if (cells[i] !== FILLED && suf[row + i + 1] === 1) ok = 1;
      if (ok === 0) {
        const end = i + len;
        if (end <= n && !hasEmpty(i, end)) {
          if (j === m - 1) {
            if (suf[m * W + end] === 1) ok = 1;
          } else if (end < n && cells[end] !== FILLED && suf[next + end + 1] === 1) {
            ok = 1;
          }
        }
      }
      suf[row + i] = ok;
    }
  }

  // A placement is feasible from (block j, position i) when the prefix fits
  // before i and the suffix fits from i on.
  const out: number[][] = [];
  const starts: number[] = [];
  const place = (j: number, pos: number): boolean => {
    if (out.length > cap) return false;
    if (j === m) {
      if (!hasFilled(pos, n)) {
        out.push(starts.slice());
        return out.length <= cap;
      }
      return true;
    }
    const len = clue[j];
    for (let s = pos; s + len <= n; s++) {
      // The gap before this block must hold no filled cell.
      if (hasFilled(pos, s)) break;
      if (hasEmpty(s, s + len)) continue;
      const leftOk =
        j === 0 ? pre[s] === 1 : s >= 1 && cells[s - 1] !== FILLED && pre[j * W + s - 1] === 1;
      if (!leftOk) continue;
      const end = s + len;
      const rightOk =
        j === m - 1
          ? suf[m * W + end] === 1
          : end < n && cells[end] !== FILLED && suf[(j + 1) * W + end + 1] === 1;
      if (!rightOk) continue;
      starts.push(s);
      const keep = place(j + 1, end + 1);
      starts.pop();
      if (!keep) return false;
    }
    return true;
  };
  place(0, 0);
  return out.length > cap ? null : out;
}

interface SolverState {
  puzzle: Puzzle;
  grid: Int8Array;
  // Shared (by reference) across forks so the budget bounds the whole tree.
  work: { value: number };
  budget: number;
  rowDirty: Uint8Array;
  colDirty: Uint8Array;
  lineBuf: Int8Array;
  lineOut: Int8Array;
  colBuf: Int8Array;
  colOut: Int8Array;
  scratch: { pre: Uint8Array; suf: Uint8Array; fillPref: Int32Array; emptyPref: Int32Array; fillDiff: Int32Array };
}

function makeSolver(puzzle: Puzzle, budget: number): SolverState {
  const maxLen = Math.max(puzzle.width, puzzle.height);
  const maxBlocks = Math.max(
    ...puzzle.rows.map((c) => c.length),
    ...puzzle.cols.map((c) => c.length),
  );
  const tableSize = (maxBlocks + 1) * (maxLen + 1);
  return {
    puzzle,
    grid: new Int8Array(puzzle.width * puzzle.height),
    work: { value: 0 },
    budget,
    rowDirty: new Uint8Array(puzzle.height),
    colDirty: new Uint8Array(puzzle.width),
    lineBuf: new Int8Array(maxLen),
    lineOut: new Int8Array(maxLen),
    colBuf: new Int8Array(maxLen),
    colOut: new Int8Array(maxLen),
    scratch: {
      pre: new Uint8Array(tableSize),
      suf: new Uint8Array(tableSize),
      fillPref: new Int32Array(maxLen + 1),
      emptyPref: new Int32Array(maxLen + 1),
      fillDiff: new Int32Array(maxLen + 1),
    },
  };
}

/** Whether one full line's filled runs equal its clue exactly. */
function lineMatches(cells: Int8Array, clue: Clue): boolean {
  let run = 0;
  let j = 0;
  for (let i = 0; i < cells.length; i++) {
    if (cells[i] === FILLED) {
      run++;
    } else if (run > 0) {
      if (j >= clue.length || clue[j] !== run) return false;
      j++;
      run = 0;
    }
  }
  if (run > 0) {
    if (j >= clue.length || clue[j] !== run) return false;
    j++;
  }
  return j === clue.length;
}

/** Whether a full grid satisfies every clue. */
function verifyGrid(s: SolverState): boolean {
  const { puzzle, grid } = s;
  const W = puzzle.width;
  const H = puzzle.height;
  const buf = new Int8Array(Math.max(W, H));
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) buf[x] = grid[y * W + x];
    if (!lineMatches(buf.subarray(0, W), puzzle.rows[y])) return false;
  }
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) buf[y] = grid[y * W + x];
    if (!lineMatches(buf.subarray(0, H), puzzle.cols[x])) return false;
  }
  return true;
}

/** Propagate exact line solving to a fixed point. Returns 'solved' | 'stuck' | 'contradiction' | 'budget'. */
function propagate(s: SolverState): string {
  const { puzzle, grid } = s;
  const W = puzzle.width;
  const H = puzzle.height;
  for (;;) {
    let changed = false;
    for (let y = 0; y < H; y++) {
      if (s.rowDirty[y] === 0) continue;
      s.rowDirty[y] = 0;
      let unknown = 0;
      for (let x = 0; x < W; x++) {
        s.lineBuf[x] = grid[y * W + x];
        if (s.lineBuf[x] === UNKNOWN) unknown++;
      }
      // A full line must still be checked: it may have become full through
      // a crossing line's placement, which can break its own clue.
      if (unknown === 0) {
        if (!lineMatches(s.lineBuf.subarray(0, W), puzzle.rows[y])) return 'contradiction';
        continue;
      }
      if (++s.work.value > s.budget) return 'budget';
      const line = s.lineBuf.subarray(0, W);
      const out = s.lineOut.subarray(0, W);
      if (!analyseLine(line, puzzle.rows[y], out, s.scratch)) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (out[x] !== UNKNOWN && out[x] !== line[x]) {
          grid[y * W + x] = out[x];
          s.colDirty[x] = 1;
          changed = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (s.colDirty[x] === 0) continue;
      s.colDirty[x] = 0;
      let unknown = 0;
      for (let y = 0; y < H; y++) {
        s.colBuf[y] = grid[y * W + x];
        if (s.colBuf[y] === UNKNOWN) unknown++;
      }
      if (unknown === 0) {
        if (!lineMatches(s.colBuf.subarray(0, H), puzzle.cols[x])) return 'contradiction';
        continue;
      }
      if (++s.work.value > s.budget) return 'budget';
      const line = s.colBuf.subarray(0, H);
      const out = s.colOut.subarray(0, H);
      if (!analyseLine(line, puzzle.cols[x], out, s.scratch)) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (out[y] !== UNKNOWN && out[y] !== line[y]) {
          grid[y * W + x] = out[y];
          s.rowDirty[y] = 1;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
  return verifyGrid(s) ? 'solved' : 'contradiction';
}

/** Pick the unsolved line (row or column) with the fewest unknown cells. */
function pickLine(s: SolverState): { isRow: boolean; index: number; unknown: number } {
  const { puzzle, grid } = s;
  const W = puzzle.width;
  const H = puzzle.height;
  let bestIsRow = true;
  let bestIndex = -1;
  let bestUnknown = Infinity;
  for (let y = 0; y < H; y++) {
    let n = 0;
    for (let x = 0; x < W; x++) if (grid[y * W + x] === UNKNOWN) n++;
    if (n > 0 && n < bestUnknown) {
      bestUnknown = n;
      bestIndex = y;
      bestIsRow = true;
    }
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    for (let y = 0; y < H; y++) if (grid[y * W + x] === UNKNOWN) n++;
    if (n > 0 && n < bestUnknown) {
      bestUnknown = n;
      bestIndex = x;
      bestIsRow = false;
    }
  }
  return { isRow: bestIsRow, index: bestIndex, unknown: bestUnknown };
}

/** Propagate a copy of `s` with one cell set to `value`. The copy and its status. */
function trial(s: SolverState, cell: number, value: number): { grid: Int8Array; status: string } {
  const child = fork(s);
  child.grid[cell] = value;
  child.rowDirty[(cell / s.puzzle.width) | 0] = 1;
  child.colDirty[cell % s.puzzle.width] = 1;
  const status = propagate(child);
  return { grid: child.grid, status };
}

/**
 * Probing on `s`, which must already be at a propagation fixed point. Each
 * unknown cell is tried filled and empty: a value that contradicts is ruled
 * out (the other trial's grid is adopted), and cells both trials agree on
 * are forced. Passes repeat until one fixes nothing. Returns 'solved' |
 * 'stuck' | 'contradiction' | 'budget'. Aborts early when the trials are
 * clearly unproductive, so a nearly blank grid does not burn the budget.
 */
function probe(s: SolverState, maxWork: number): string {
  const { grid } = s;
  const W = s.puzzle.width;
  const startWork = s.work.value;
  let fixed = 0;
  let trials = 0;
  // Passes over the unknown cells; a pass that fixes anything earns another
  // pass. Unlike a restart-after-every-change loop, the pass runs to the end
  // once started, so each cell is tried once per pass.
  for (let moved = true; moved; ) {
    moved = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (grid[cell] !== UNKNOWN) continue;
      if (s.work.value - startWork > maxWork) return 'budget';
      if (
        trials > 0 &&
        trials % 64 === 0 &&
        s.work.value - startWork > 60000 &&
        fixed < 100
      ) {
        return 'budget';
      }
      trials++;
      const a = trial(s, cell, FILLED);
      if (a.status === 'budget') return 'budget';
      if (a.status === 'solved') {
        s.grid.set(a.grid);
        return 'solved';
      }
      const b = trial(s, cell, EMPTY);
      if (b.status === 'budget') return 'budget';
      if (b.status === 'solved') {
        s.grid.set(b.grid);
        return 'solved';
      }
      if (a.status === 'contradiction' && b.status === 'contradiction') return 'contradiction';
      let changed = false;
      if (a.status === 'contradiction' || b.status === 'contradiction') {
        // One value is impossible: adopt the surviving trial's whole grid.
        const keep = a.status === 'contradiction' ? b.grid : a.grid;
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && keep[i] !== UNKNOWN) fixed++;
        }
        s.grid.set(keep);
        changed = true;
      } else {
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && a.grid[i] !== UNKNOWN && a.grid[i] === b.grid[i]) {
            grid[i] = a.grid[i];
            s.rowDirty[(i / W) | 0] = 1;
            s.colDirty[i % W] = 1;
            fixed++;
            changed = true;
          }
        }
        if (changed) {
          const r = propagate(s);
          if (r !== 'stuck') return r;
        }
      }
      if (changed) moved = true;
    }
  }
  return 'stuck';
}

/**
 * Depth-first search on a copy of the solver state. On success `s.grid` holds
 * a complete solution. Returns true when solved within budget.
 */
function search(s: SolverState, depth: number): boolean {
  let status = propagate(s);
  if (status === 'solved') return true;
  if (status === 'contradiction' || status === 'budget') return false;
  if (depth <= 1) {
    status = probe(s, depth === 0 ? 150000 : 8000);
    if (status === 'solved') return true;
    if (status === 'contradiction') return false;
    // A probe 'budget' is usually the probe's own local limit (or its
    // unproductivity abort), not the global budget: only stop the search
    // when the global work budget is actually exhausted, otherwise fall
    // through to branching below.
    if (status === 'budget' && s.work.value >= s.budget) return false;
  }

  const { puzzle, grid } = s;
  const W = puzzle.width;
  const pick = pickLine(s);
  const len = pick.isRow ? W : puzzle.height;
  const clue = pick.isRow ? puzzle.rows[pick.index] : puzzle.cols[pick.index];
  const buf = new Int8Array(len);
  if (pick.isRow) {
    for (let x = 0; x < W; x++) buf[x] = grid[pick.index * W + x];
  } else {
    for (let y = 0; y < puzzle.height; y++) buf[y] = grid[y * W + pick.index];
  }

  const placements = enumeratePlacements(buf, clue, s.scratch, PLACEMENT_CAP);
  if (placements !== null && placements.length > 0) {
    // Branch on whole placements of the most constrained line, in the fixed
    // order they were enumerated (leftmost block positions first).
    for (const starts of placements) {
      if (s.work.value > s.budget) return false;
      const child = fork(s);
      applyPlacement(child, pick, starts, clue);
      if (search(child, depth + 1)) {
        s.grid.set(child.grid);
        return true;
      }
    }
    return false;
  }

  // Too many placements (or none, which propagation would have caught):
  // branch on the first unknown cell of the chosen line instead.
  let cell = -1;
  if (pick.isRow) {
    for (let x = 0; x < W; x++) {
      if (grid[pick.index * W + x] === UNKNOWN) {
        cell = pick.index * W + x;
        break;
      }
    }
  } else {
    for (let y = 0; y < puzzle.height; y++) {
      if (grid[y * W + pick.index] === UNKNOWN) {
        cell = y * W + pick.index;
        break;
      }
    }
  }
  if (cell < 0) return false;
  for (const value of [FILLED, EMPTY]) {
    if (s.work.value > s.budget) return false;
    const child = fork(s);
    child.grid[cell] = value;
    child.rowDirty[(cell / W) | 0] = 1;
    child.colDirty[cell % W] = 1;
    if (search(child, depth + 1)) {
      s.grid.set(child.grid);
      return true;
    }
  }
  return false;
}

/** A fresh solver state sharing the puzzle but with its own grid copy. Dirty flags start clean; callers mark what changed. */
function fork(s: SolverState): SolverState {
  const child = makeSolver(s.puzzle, s.budget);
  child.grid.set(s.grid);
  child.work = s.work;
  return child;
}

/** Write one placement into a child grid and mark its lines dirty. */
function applyPlacement(
  s: SolverState,
  pick: { isRow: boolean; index: number },
  starts: number[],
  clue: Clue,
): void {
  const { puzzle, grid } = s;
  const W = puzzle.width;
  const len = pick.isRow ? W : puzzle.height;
  const filled = new Uint8Array(len);
  for (let j = 0; j < clue.length; j++) {
    const start = starts[j];
    for (let t = 0; t < clue[j]; t++) filled[start + t] = 1;
  }
  if (pick.isRow) {
    const y = pick.index;
    for (let x = 0; x < W; x++) {
      grid[y * W + x] = filled[x] === 1 ? FILLED : EMPTY;
      s.colDirty[x] = 1;
    }
    s.rowDirty[y] = 1;
  } else {
    const x = pick.index;
    for (let y = 0; y < puzzle.height; y++) {
      grid[y * W + x] = filled[y] === 1 ? FILLED : EMPTY;
      s.rowDirty[y] = 1;
    }
    s.colDirty[x] = 1;
  }
}

function solvePuzzle(puzzle: Puzzle): Int8Array {
  const s = makeSolver(puzzle, LINE_BUDGET);
  // A fresh grid needs every line solved once.
  s.rowDirty.fill(1);
  s.colDirty.fill(1);
  search(s, 0);
  return s.grid;
}

function gridText(puzzle: Puzzle, grid: Int8Array): string {
  const out: string[] = [];
  for (let y = 0; y < puzzle.height; y++) {
    let row = '';
    for (let x = 0; x < puzzle.width; x++) {
      row += grid[y * puzzle.width + x] === FILLED ? '#' : '.';
    }
    out.push(row);
  }
  return out.join('\n') + '\n';
}

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const puzzle = parsePuzzle(readFileSync(join(INPUT_DIR, id, 'puzzle.txt'), 'utf8'));
  const grid = solvePuzzle(puzzle);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), gridText(puzzle, grid));
}
