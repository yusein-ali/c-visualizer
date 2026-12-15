import { isHeader } from '../core/executionSource';
import { readingsOf } from './preprocess';
import type { PreprocessorUnit, Reading } from './preprocess';
import {
  IDENT_CHAR,
  IDENT_START,
  identifierEnd,
  isWholeIdentifier,
  mask,
  matchBrace,
  skipSpace,
  splitTopLevel,
} from './scan';
import type { LintDiagnostic } from './TeachingLint';

/**
 * What each translation unit defines, counted the way a compiler counts it.
 *
 * The program that is checked and run is composed: every file once, headers
 * first, and each `#include "tour.h"` left out because the header is there
 * already. That is what lets one interpreter run several files, and it is
 * also why a definition could never be found twice by reading it. A compiler
 * reads a header wherever it is included and as often as it is included:
 *
 *   - `point.h` without an include guard, included twice by `main.c` - once
 *     itself and once through `shape.h` - gives `main.c` two definitions of
 *     `struct point`, and gcc refuses the second: redefinition of 'struct
 *     point'. The composed program has one, and nothing was said.
 *   - `util.h` with a guard, defining `int limit = 10;`, included by
 *     `main.c` and by `helper.c`, gives each of the two a definition of
 *     `limit`, and the linker refuses the second: multiple definition of
 *     'limit'. The composed program has one again.
 *
 * So each unit is read once more, by the preprocessor alone, for which
 * lines of which file it keeps and how often (`readingsOf`); the
 * definitions come from the composed program, where they have a line; and
 * a definition is in a unit once for every reading of its file that keeps
 * its line. Twice in one unit is the compiler's refusal, once in each of
 * two units is the linker's.
 *
 * All of it is rule `multipleDefinition`, as a function written twice in
 * one file is, and that rule refuses the run (`REFUSING_RULES` in
 * `server.ts`): the composed program would run, but it is not the program
 * a compiler is given, and that one makes no binary.
 */

/** Something file scope defines, where the composed program has it. */
export interface Defined {
  kind:
    | 'struct'
    | 'union'
    | 'enum'
    | 'typedef'
    | 'enumerator'
    | 'function'
    | 'object';
  /** The identifier: a tag for the first three kinds, a name for the rest. */
  name: string;
  /** Where the name is in the composed program: 1-based line, 0-based column. */
  line: number;
  column: number;
  /**
   * Whether one translation unit may hold it only once. All but a tentative
   * definition, `int count;`, which may be repeated (C11 6.9.2p2).
   */
  oncePerUnit: boolean;
  /**
   * Whether one program may hold it only once: a function or an object with
   * external linkage (6.9p5). A type, an enumerator and anything `static`
   * belong to the unit that declares them.
   */
  oncePerProgram: boolean;
}

/** As a compiler quotes it: 'struct point', 'limit'. */
const quoted = (defined: Defined): string =>
  defined.kind === 'struct' ||
  defined.kind === 'union' ||
  defined.kind === 'enum'
    ? `'${defined.kind} ${defined.name}'`
    : `'${defined.name}'`;

/** What gcc says when it meets the definition a second time in one unit. */
const refusal = (defined: Defined): string => {
  switch (defined.kind) {
    case 'enum':
      return `redeclaration of ${quoted(defined)}`;
    case 'enumerator':
      return `redeclaration of enumerator ${quoted(defined)}`;
    case 'typedef':
      // Each reading defines a structure without a tag, and each of those
      // is a type of its own, so the two typedefs name different types.
      return `conflicting types for ${quoted(defined)}`;
    default:
      return `redefinition of ${quoted(defined)}`;
  }
};

const isTag = (defined: Defined): boolean =>
  defined.kind === 'struct' ||
  defined.kind === 'union' ||
  defined.kind === 'enum';

/**
 * The definitions of structures, unions and enumerations written at file
 * scope, and the names a `typedef` gives to one that has no tag.
 *
 * Read from the preprocessed text, as the record and enumeration tables
 * read theirs: a definition in a group the preprocessor skipped is not
 * there, and the parse tree keeps neither the keyword of a record nor an
 * enumeration at all. Lines are the composed program's - no pass moves one
 * - and a column is looked up again in `source`, the program as written,
 * because a macro expanded earlier on the line moves what follows it.
 *
 * Only file scope: a tag declared in a block belongs to the block, and one
 * declared in the body of another record is reported with that record.
 */
export function typeDefinitions(
  preprocessed: string,
  source: string
): Defined[] {
  const masked = mask(preprocessed);
  const written = source.split('\n');
  const found: Defined[] = [];
  /** The column `name` is written at on `line`, nearest to where it was read. */
  const columnOf = (name: string, line: number, read: number): number => {
    const text = written[line - 1] ?? '';
    let best = -1;
    for (
      let at = text.indexOf(name);
      at !== -1;
      at = text.indexOf(name, at + 1)
    ) {
      if (
        isWholeIdentifier(text, at, name.length) &&
        (best === -1 || Math.abs(at - read) < Math.abs(best - read))
      ) {
        best = at;
      }
    }
    return best === -1 ? read : best;
  };
  const add = (kind: Defined['kind'], name: string, at: number): void => {
    const before = masked.lastIndexOf('\n', at - 1);
    const line = masked.slice(0, at).split('\n').length;
    found.push({
      kind,
      name,
      line,
      column: columnOf(name, line, at - before - 1),
      oncePerUnit: true,
      oncePerProgram: false,
    });
  };
  let depth = 0;
  let i = 0;
  while (i < masked.length) {
    const char = masked[i];
    if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
    }
    if (depth !== 0 || !IDENT_START.test(char)) {
      i += 1;
      continue;
    }
    const end = identifierEnd(masked, i);
    const keyword = masked.slice(i, end);
    if (
      (i > 0 && IDENT_CHAR.test(masked[i - 1])) ||
      (keyword !== 'struct' && keyword !== 'union' && keyword !== 'enum')
    ) {
      i = end;
      continue;
    }
    let cursor = skipSpace(masked, end);
    let tag = '';
    let tagAt = cursor;
    if (cursor < masked.length && IDENT_START.test(masked[cursor])) {
      const tagEnd = identifierEnd(masked, cursor);
      tag = masked.slice(cursor, tagEnd);
      tagAt = cursor;
      cursor = skipSpace(masked, tagEnd);
    }
    const close = masked[cursor] === '{' ? matchBrace(masked, cursor) : -1;
    if (close === -1) {
      // `struct point p;` names a type, it does not define one.
      i = end;
      continue;
    }
    if (tag !== '') {
      add(keyword, tag, tagAt);
    } else if (keyword === 'enum') {
      // Without a tag there is nothing to redeclare but its constants, and
      // the first of them is where gcc starts.
      const first = skipSpace(masked, cursor + 1);
      if (first < close && IDENT_START.test(masked[first])) {
        add(
          'enumerator',
          masked.slice(first, identifierEnd(masked, first)),
          first
        );
      }
    } else if (typedefBefore(masked, i)) {
      // `typedef struct { ... } Point, *PointRef;`: the type has no name
      // but these, and each reading of it is a different type.
      const semicolon = masked.indexOf(';', close + 1);
      const stop = semicolon === -1 ? masked.length : semicolon;
      let partAt = close + 1;
      for (const part of splitTopLevel(masked.slice(partAt, stop), ',')) {
        const name = /([A-Za-z_]\w*)\s*(?:\[[^\]]*\]\s*)*$/.exec(part);
        if (name !== null) {
          add('typedef', name[1], partAt + name.index);
        }
        partAt += part.length + 1;
      }
    }
    i = close + 1;
  }
  return found;
}

/** Whether the declaration the keyword at `at` is in begins with `typedef`. */
function typedefBefore(masked: string, at: number): boolean {
  let i = at - 1;
  for (;;) {
    while (i >= 0 && /\s/.test(masked[i])) {
      i -= 1;
    }
    const end = i + 1;
    while (i >= 0 && IDENT_CHAR.test(masked[i])) {
      i -= 1;
    }
    const word = masked.slice(i + 1, end);
    if (!/^(?:const|volatile|restrict|_Atomic)$/.test(word)) {
      return word === 'typedef';
    }
  }
}

/** One time a unit meets a definition. */
interface Occurrence {
  defined: Defined;
  reading: Reading;
  /** Where in the order the unit is read. */
  order: number;
}

/**
 * `shape.h:3 (included from main.c:2)`: the `#include` that reads the file,
 * and the ones that lead to it, innermost first as gcc lists them.
 */
const route = (via: Reading['via']): string => {
  const [inner, ...outer] = via
    .slice()
    .reverse()
    .map((include) => `${include.path}:${include.line}`);
  return outer.length === 0
    ? inner
    : `${inner} (included from ${outer.join(', included from ')})`;
};

/** `POINT_H` for `include/point.h`: what an include guard is usually called. */
const guardName = (path: string): string =>
  (path.split(/[\\/]/).pop() ?? path)
    .replace(/[^A-Za-z0-9]/g, '_')
    .toUpperCase();

/** `a, b and c`; past `limit` names, `a, b and 3 more`. */
const listed = (names: string[], limit = names.length): string => {
  const shown =
    names.length > limit
      ? names.slice(0, limit - 1).concat(`${names.length - limit + 1} more`)
      : names;
  return shown.length <= 1
    ? shown.join('')
    : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
};

const TIMES = ['', 'once', 'twice', 'three times', 'four times', 'five times'];

const times = (count: number): string => TIMES[count] ?? `${count} times`;

/**
 * The composed program as its files: which file a line of it is in, and
 * what each translation unit reads of each file.
 */
class Program {
  private readonly segments: readonly { path: string; firstLine: number }[];
  /** The files compiled on their own, in the order the program has them. */
  readonly units: string[];
  private readonly lines: string[];
  /** Every source the program has, when it has more than the one text. */
  private readonly files: PreprocessorUnit['files'] | null;

  constructor(source: string, unit?: PreprocessorUnit) {
    this.lines = source.split('\n');
    this.segments =
      typeof unit === 'undefined' || unit.segments.length === 0
        ? [{ path: '', firstLine: 1 }]
        : unit.segments;
    // One file includes none of the program's others, so it is read once
    // from top to bottom and there is nothing to trace.
    this.files =
      typeof unit === 'undefined' || unit.files.length < 2 ? null : unit.files;
    const composed = new Set(this.segments.map((segment) => segment.path));
    this.units =
      this.files === null
        ? [this.segments[0].path]
        : this.files
            .map((file) => file.path)
            .filter((path) => composed.has(path) && !isHeader(path));
  }

  /** The file a line of the composed program is in, and its line there. */
  locate(line: number): { path: string; line: number } {
    let found = this.segments[0];
    for (const segment of this.segments) {
      if (segment.firstLine <= line) {
        found = segment;
      }
    }
    return { path: found.path, line: line - found.firstLine + 1 };
  }

  /** Where a line of one file is in the composed program, or null. */
  composed(path: string, line: number): number | null {
    const segment = this.segments.find((one) => one.path === path);
    return typeof segment === 'undefined' ? null : segment.firstLine + line - 1;
  }

  /** The text of a line of the composed program. */
  text(line: number): string {
    return this.lines[line - 1] ?? '';
  }

  /** Every reading of a file while one unit is preprocessed. */
  readings(unit: string): Reading[] {
    if (this.files === null) {
      return [
        {
          path: unit,
          via: [],
          kept: new Map(this.lines.map((_line, index) => [index + 1, index])),
        },
      ];
    }
    return readingsOf(this.files, unit);
  }
}

/** What reading every translation unit found. */
export interface UnitDefinitions {
  /**
   * The definitions a unit holds more often than it may, and the ones more
   * than one unit holds that a program may hold once.
   */
  diagnostics: LintDiagnostic[];
  /**
   * The units that keep a definition, each named once. None for one in a
   * header that nothing includes: no compiler is ever shown it.
   */
  unitsOf(defined: Defined): string[];
  /**
   * The units that are given a line of the composed program, each named
   * once. None for a line of a header that nothing includes.
   */
  unitsAt(line: number): string[];
  /** The file a line of the composed program is in, and its line there. */
  locate(line: number): { path: string; line: number };
}

/**
 * Reads every translation unit for what it defines.
 *
 * `defined` is what file scope defines in the composed program and `source`
 * that program as written. Without a `unit` the text is one file: nothing
 * is included, and only a type written twice is found.
 *
 * A function or an object written in two places is not reported here.
 * `LinkerCheck` finds those in the composed program, where both are, and
 * asks `unitsOf` whether a compiler would find them in one program too.
 */
export function unitDefinitions(
  defined: Defined[],
  source: string,
  unit?: PreprocessorUnit
): UnitDefinitions {
  const program = new Program(source, unit);
  const byFile = new Map<string, { defined: Defined; line: number }[]>();
  for (const one of defined) {
    const at = program.locate(one.line);
    const inFile = byFile.get(at.path) ?? [];
    inFile.push({ defined: one, line: at.line });
    byFile.set(at.path, inFile);
  }
  const diagnostics: LintDiagnostic[] = [];
  const error = (
    line: number,
    column: number,
    length: number,
    message: string
  ) => {
    diagnostics.push({
      rule: 'multipleDefinition',
      severity: 'error',
      message,
      line,
      column,
      endLine: line,
      endColumn: column + Math.max(length, 1),
    });
  };
  /** A definition is reported once, in the first unit that has it twice. */
  const reported = new Set<Defined>();
  /** The units that keep each definition. */
  const holders = new Map<Defined, string[]>();
  /** What each unit read, for a line that is asked about afterwards. */
  const read = new Map<string, Reading[]>();

  for (const unitPath of program.units) {
    const occurrences: Occurrence[] = [];
    const readings = program.readings(unitPath);
    read.set(unitPath, readings);
    for (const reading of readings) {
      for (const { defined: one, line } of byFile.get(reading.path) ?? []) {
        const order = reading.kept.get(line);
        if (typeof order !== 'undefined') {
          occurrences.push({ defined: one, reading, order });
        }
      }
    }
    occurrences.sort((left, right) => left.order - right.order);

    // The same definition, read again: an `#include` repeated it.
    const met = new Map<Defined, Occurrence[]>();
    for (const occurrence of occurrences) {
      const earlier = met.get(occurrence.defined) ?? [];
      earlier.push(occurrence);
      met.set(occurrence.defined, earlier);
    }
    /** What each reading after the first defines again, by the reading. */
    const again = new Map<Reading, { first: Reading; names: string[] }>();
    for (const [one, all] of met) {
      const units = holders.get(one) ?? [];
      units.push(unitPath);
      holders.set(one, units);
      if (!one.oncePerUnit || all.length < 2) {
        continue;
      }
      for (const later of all.slice(1)) {
        const repeated = again.get(later.reading) ?? {
          first: all[0].reading,
          names: [],
        };
        repeated.names.push(quoted(one));
        again.set(later.reading, repeated);
      }
      if (reported.has(one)) {
        continue;
      }
      reported.add(one);
      const file = all[0].reading.path;
      const guard = guardName(file);
      error(
        one.line,
        one.column,
        one.name.length,
        `${refusal(one)}: ${unitPath} reads ${file} ${times(all.length)}, ` +
          `at ${listed(all.map((each) => route(each.reading.via)))}, and ` +
          `nothing in ${file} keeps ` +
          `${all.length === 2 ? 'the second reading' : 'the later readings'} ` +
          `out. Give it an include guard: #ifndef ${guard} and #define ` +
          `${guard} at its top, #endif at its end.`
      );
    }
    // Said at the `#include` as well: it is the line of this unit that
    // does it, and the tab a reader of the unit has open.
    for (const [reading, { first, names }] of again) {
      const include = reading.via[0];
      const line =
        typeof include === 'undefined'
          ? null
          : program.composed(include.path, include.line);
      if (line === null) {
        continue;
      }
      const text = program.text(line);
      const column = Math.max(text.indexOf('#'), 0);
      const through =
        reading.via.length > 1
          ? `, through ${route(reading.via.slice(1))}`
          : '';
      error(
        line,
        column,
        text.trimEnd().length - column,
        `this reads ${reading.path} into ${unitPath} again${through}: it ` +
          `was already read at ${route(first.via)}, and nothing in ` +
          `${reading.path} keeps a second reading out, so ` +
          `${listed(names, 4)} ${names.length === 1 ? 'is' : 'are'} ` +
          `defined again. Give ${reading.path} an include guard.`
      );
    }

    // A type written twice: two definitions of one tag, both of which the
    // unit keeps. Tags are one name space, whichever keyword declares them.
    const tags = new Map<string, Occurrence>();
    for (const occurrence of occurrences) {
      const one = occurrence.defined;
      if (!isTag(one)) {
        continue;
      }
      const first = tags.get(one.name);
      if (typeof first === 'undefined') {
        tags.set(one.name, occurrence);
        continue;
      }
      if (first.defined === one || reported.has(one)) {
        continue;
      }
      reported.add(one);
      const earlier = program.locate(first.defined.line);
      const here = program.locate(one.line);
      const where =
        earlier.path === here.path
          ? `on line ${earlier.line}`
          : `at ${earlier.path}:${earlier.line}, which ${unitPath} reads too`;
      error(
        one.line,
        one.column,
        one.name.length,
        (first.defined.kind === one.kind
          ? refusal(one)
          : `'${one.name}' defined as wrong kind of tag`) +
          `: ${quoted(first.defined)} is already defined ${where}. A tag ` +
          `names one type in a scope, and a translation unit defines that ` +
          `type once.`
      );
    }
  }

  // Once in each of several units: every one of them defines it, and the
  // linker has one name for all of them.
  for (const [one, units] of holders) {
    if (!one.oncePerProgram || units.length < 2 || reported.has(one)) {
      continue;
    }
    const file = program.locate(one.line).path;
    const others = units.filter((path) => path !== file);
    const what = one.kind === 'function' ? 'a function' : 'an object';
    const included = others.length !== units.length;
    const how = included
      ? `${file} is compiled as a file of its own and ${listed(others)} ` +
        `${others.length === 1 ? 'reads' : 'read'} it with #include as ` +
        `well, so each of them defines ${one.name}`
      : `${listed(units)} each read this definition from ${file}, so each ` +
        `of them defines ${one.name}`;
    const remedy = included
      ? `Include a header that declares ${one.name} instead of the file ` +
        `that defines it.`
      : one.kind === 'function'
        ? `Keep its prototype in ${file} and move the body to one .c file.`
        : `Declare it in ${file} with extern and define it in one .c file.`;
    error(
      one.line,
      one.column,
      one.name.length,
      `multiple definition of ${quoted(one)}: ${how}, and a program may ` +
        `define ${what} with external linkage only once. ${remedy}`
    );
  }

  return {
    diagnostics: diagnostics.sort(
      (left, right) => left.line - right.line || left.column - right.column
    ),
    unitsOf: (one) => holders.get(one) ?? [],
    unitsAt: (line) => {
      const at = program.locate(line);
      return program.units.filter((unitPath) =>
        (read.get(unitPath) ?? []).some(
          (reading) => reading.path === at.path && reading.kept.has(at.line)
        )
      );
    },
    locate: (line) => program.locate(line),
  };
}
