/**
 * A small C preprocessor for PLIVET.
 *
 * unicoen.ts has no preprocessor. `CPP14Interpreter.preProcess` scans the text
 * for define directives, takes the second token as a key and the rest of the
 * line as a value, and runs `text.split(key).join(value)` over the whole
 * source. That has three consequences:
 *
 *   - a directive with fewer than three tokens - a valueless flag, or the word
 *     written in a comment with nothing after it - makes the scan loop forever
 *     and freezes the page;
 *   - substitution is a substring replace, so a macro name is replaced inside
 *     string literals and inside longer identifiers (`SIZEx` becomes `4x`,
 *     after which nothing in the file parses);
 *   - conditional directives are ignored, so both arms of an #ifdef/#else run.
 *
 * This module replaces that pass. It works line by line so that line numbers
 * are preserved exactly - the editor's highlight and breakpoints are matched by
 * line, so every directive and every excluded line has to leave a blank line
 * behind rather than disappear.
 *
 * Supported: object-like and function-like macros with argument substitution
 * and recursive expansion, #undef, #ifdef / #ifndef / #if / #elif / #else /
 * #endif with a constant-expression evaluator, defined(), backslash line
 * continuation, and __LINE__. Expansion skips string literals, character
 * literals and comments.
 *
 * Stringification (#x) and token pasting (a##b) follow the C rule that their
 * operands are the raw argument text, before expansion; every other parameter
 * is substituted with the expanded argument.
 *
 * Variadic macros are supported, including the GNU `, ##__VA_ARGS__` idiom
 * that removes the comma when no variable arguments were passed.
 *
 * A macro call may run over several lines, as `ADD(1,\n2)` does. Its expansion
 * is written where the call starts, the lines it took are left blank, and
 * what follows its `)` stays on its own line and in its own column.
 *
 * What a compiler refuses, this refuses, in gcc's words: an `#error`, a
 * conditional that is not closed or was never opened, a directive that does
 * not exist, a macro called with the wrong number of arguments, an `#if`
 * that is not a constant expression, a `#define` that is not a definition,
 * an `#include` of a file nobody has, a comment or a literal that never
 * ends. They come back as `errors`. What gcc only warns about - `#warning`,
 * a macro defined again as something else - comes back as `warnings`, and
 * the program is translated regardless.
 *
 * Out of scope: __VA_OPT__, which is C++20 and C23 - the grammar behind this is
 * unicoen.ts's CPP14 parser, and the GNU comma idiom above is what the C++14
 * era offers for the same trailing-comma problem. `preprocess()` drops
 * #include because the engine provides printf, malloc, sqrt and friends
 * regardless of which system headers are named. `preprocessFiles()` first
 * expands headers supplied in PLIVET's named source set.
 */

import { isHeader } from '../core/executionSource';
import { Expansion } from './Expansion';

/** One named source available to a local `#include`. */
export interface PreprocessorFile {
  path: string;
  text: string;
}

const normalizedPath = (path: string): string => {
  const segments: string[] = [];
  for (const segment of path.replace(/\\/g, '/').split('/')) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join('/');
};

/**
 * Where the text being preprocessed came from, when it is more than a
 * string: the files joined into it, and the files the program has.
 *
 * Both are what the text alone cannot say. A conditional or a comment ends
 * with the file it is in, so the pass has to know where one file stops and
 * the next begins; and what `#include "shelf.h"` names, if anything, depends
 * on which files there are. Without a unit the text is one file, and a
 * quoted `#include` is taken on trust.
 */
export interface PreprocessorUnit {
  /** The files the text is made of, in order, and the 1-based line each starts on. */
  segments: readonly { path: string; firstLine: number }[];
  /** Every source the program has. */
  files: readonly PreprocessorFile[];
}

/**
 * One reading of a file while a translation unit is preprocessed: the
 * unit's own file, or a file an `#include` brought into it.
 *
 * A compiler reads a header every time it is included, and what it keeps of
 * it each time is decided there and then - by the include guard, if the
 * header has one. The composed program cannot show that, because it holds
 * every file once; `readingsOf` reads a unit the way a compiler does and
 * says what was kept.
 */
export interface Reading {
  /** The file read, named as the program names it. */
  path: string;
  /**
   * The `#include`s that lead to it from the unit's own file, outermost
   * first, each with the line it is written on. Empty for the unit's file.
   */
  via: { path: string; line: number }[];
  /**
   * The lines of the file that reached the compiler in this reading - not
   * a directive, and in no group that was skipped - by 1-based line, each
   * with its place in the order the unit was read.
   */
  kept: Map<number, number>;
}

/**
 * How many readings one unit may have. A header without a guard that is
 * included twice by each of twenty others would be read a million times;
 * past this nothing more is followed, and what was found by then is enough
 * to say what is wrong.
 */
const READING_LIMIT = 500;

const includedFile = (
  files: readonly PreprocessorFile[],
  includingPath: string,
  name: string
): PreprocessorFile | undefined => {
  const directory = includingPath.replace(/[^/\\]*$/, '');
  const candidates = new Set([
    normalizedPath(name),
    normalizedPath(directory + name),
  ]);
  return files.find((file) => candidates.has(normalizedPath(file.path)));
};

/**
 * Replace local include directives with their named source before preprocessing.
 *
 * The interpreter has to compose its files into one synthetic source because
 * unicoen has no linker. The comparison dialog is different: its left side is
 * the entry file the reader wrote, and its right side should show the ordinary
 * textual meaning of `#include` at the place where the directive occurs.
 * Unknown includes (such as stdio.h) remain directives and the normal pass
 * drops them because their declarations are supplied by the interpreter.
 */
const expandIncludes = (
  code: string,
  path: string,
  files: PreprocessorFile[],
  stack: Set<string>
): string => {
  let inBlockComment = false;
  return code
    .split('\n')
    .map((line) => {
      const mayContainDirective = !inBlockComment;
      let inLiteral: string | null = null;
      let escaped = false;
      for (let i = 0; i < line.length; i += 1) {
        const char = line[i];
        const next = line[i + 1];
        if (inBlockComment) {
          if (char === '*' && next === '/') {
            inBlockComment = false;
            i += 1;
          }
          continue;
        }
        if (inLiteral !== null) {
          if (escaped) {
            escaped = false;
          } else if (char === '\\') {
            escaped = true;
          } else if (char === inLiteral) {
            inLiteral = null;
          }
          continue;
        }
        if (char === '"' || char === "'") {
          inLiteral = char;
        } else if (char === '/' && next === '*') {
          inBlockComment = true;
          i += 1;
        } else if (char === '/' && next === '/') {
          break;
        }
      }
      if (!mayContainDirective) {
        return line;
      }
      const include = /^\s*#\s*include\s*(?:"([^"]+)"|<([^>]+)>)/.exec(line);
      const name = include?.[1] ?? include?.[2];
      if (typeof name === 'undefined') {
        return line;
      }
      const found = includedFile(files, path, name);
      if (typeof found === 'undefined') {
        return line;
      }
      const normalized = normalizedPath(found.path);
      if (stack.has(normalized)) {
        // This local header is already being expanded, rather than omitted
        // as an external header. Leave its line blank in the comparison.
        return '';
      }
      const nested = new Set(stack);
      nested.add(normalized);
      return expandIncludes(found.text, found.path, files, nested).replace(
        /\r?\n$/,
        ''
      );
    })
    .join('\n');
};

/**
 * The replacement worth reporting on its own. A macro that expands to its own
 * body in one step has nothing to add: `A → 3 → 3` says the same thing twice.
 */
const stepBefore = (
  expanded: string,
  replacement?: string
): string | undefined =>
  typeof replacement === 'undefined' || replacement.trim() === expanded.trim()
    ? undefined
    : replacement.trim();

interface Macro {
  /** null for an object-like macro; the named parameters otherwise. */
  params: string[] | null;
  /** Declared with a trailing `...`, so extra arguments become __VA_ARGS__. */
  variadic: boolean;
  /** What the extra arguments are called when it is not `__VA_ARGS__`: gcc's `args...`. */
  variadicName?: string;
  body: string;
  /**
   * Line of the directive that defined it, for the editor's tooltip.
   * Undefined for a macro the implementation predefines, and for one from a
   * header that is read but is not part of the text.
   */
  definedAt?: number;
  /** Defined by the implementation, not by any directive of the program's. */
  predefined?: boolean;
}

/**
 * The macros a hosted implementation defines without being asked.
 *
 * `true` and `false` are `<stdbool.h>`'s macros for the `int` constants 1
 * and 0, and they have to be replaced before the parser sees them: unicoen's
 * C++14 grammar lexes both as keywords and then accepts neither as an
 * expression, so `int done = false;` failed to parse.
 *
 * `va_start`, `va_arg`, `va_copy` and `va_end` are `<stdarg.h>`'s, and
 * modify the list they are given, which a function cannot do with a value:
 * each becomes a call with the list's address, and `va_arg`'s type, like
 * `offsetof`'s operands, is spelled as a string.
 *
 * `offsetof(type, member)` is `<stddef.h>`'s, and its operands are a type
 * and a member name, which no expression can hold. It expands to a call of
 * the library's `offsetof` with both spelled as strings - the macro's own
 * name is not expanded again inside it - and the engine answers from the
 * layout it draws the structure with.
 *
 * All of them are always defined, as `bool` is always accepted, and a
 * program's own `#define` or `#undef` of one still takes precedence.
 */
const PREDEFINED: Record<string, { params: string[] | null; body: string }> = {
  true: { params: null, body: '1' },
  false: { params: null, body: '0' },
  offsetof: { params: ['type', 'member'], body: 'offsetof(#type, #member)' },
  // `<stdarg.h>`: the list a macro modifies goes by its address, and the
  // type and the parameter name as strings (see `library/stdarg.ts`).
  va_start: { params: ['ap', 'last'], body: 'va_start(&ap, #last)' },
  va_arg: { params: ['ap', 'type'], body: 'va_arg(&ap, #type)' },
  va_copy: { params: ['dest', 'src'], body: 'va_copy(&dest, src)' },
  va_end: { params: ['ap'], body: 'va_end(&ap)' },
};

/** The macros above by name, for the library table's registration test. */
export const PREDEFINED_MACRO_NAMES: readonly string[] =
  Object.keys(PREDEFINED);

/**
 * The macros the language predefines (C11 6.10.8.1), which no header
 * declares and the library table therefore does not list. Without them
 * `#if __STDC_VERSION__ >= 199901L` compared zero and left its group out,
 * and what the program then lacked was reported as something else.
 */
const STANDARD_MACROS: Record<string, string> = {
  __STDC__: '1',
  __STDC_HOSTED__: '1',
  __STDC_VERSION__: '201112L',
};

/**
 * The names the pass replaces itself, or the engine does (`__FILE__`),
 * rather than from a definition - defined all the same, as `#ifdef` sees it.
 */
const BUILT_IN_NAMES: ReadonlySet<string> = new Set([
  '__LINE__',
  '__FILE__',
  '__DATE__',
  '__TIME__',
]);

/**
 * The headers of the C11 standard library (7.1.2). Nobody has to supply
 * one: the engine provides what it has of each whichever are named, so
 * naming one is all an `#include` of it does.
 */
const STANDARD_HEADERS: ReadonlySet<string> = new Set([
  'assert.h',
  'complex.h',
  'ctype.h',
  'errno.h',
  'fenv.h',
  'float.h',
  'inttypes.h',
  'iso646.h',
  'limits.h',
  'locale.h',
  'math.h',
  'setjmp.h',
  'signal.h',
  'stdalign.h',
  'stdarg.h',
  'stdatomic.h',
  'stdbool.h',
  'stddef.h',
  'stdint.h',
  'stdio.h',
  'stdlib.h',
  'stdnoreturn.h',
  'string.h',
  'tgmath.h',
  'threads.h',
  'time.h',
  'uchar.h',
  'wchar.h',
  'wctype.h',
]);

/**
 * The directives C11 has (6.10), which is also what a misspelled one is
 * compared against: `#defne` is answered with `did you mean #define?`.
 * `elif` is before `else` because the first of two equally near wins, and
 * `#elseif` is as near to both.
 */
const STANDARD_DIRECTIVES: readonly string[] = [
  'define',
  'include',
  'endif',
  'ifdef',
  'if',
  'elif',
  'else',
  'ifndef',
  'undef',
  'line',
  'error',
  'pragma',
  'warning',
];

/**
 * The directives that are dropped without a word: the two the standard has
 * that change nothing here, and gcc's own, which it accepts.
 */
const DROPPED_DIRECTIVES: ReadonlySet<string> = new Set([
  'pragma',
  'line',
  'include_next',
  'import',
  'ident',
  'sccs',
  'assert',
  'unassert',
]);

const IDENT_START = /[A-Za-z_]/;
const IDENT_CHAR = /[A-Za-z0-9_]/;

/**
 * Something in the preprocessing that makes the program ill-formed, which a
 * compiler refuses it for: an `#error` in a group that is kept (C11 6.10.5),
 * an `#if` nobody closes, a macro given the wrong number of arguments.
 * `line` is one-based and `column` zero-based - at the `#` of a directive,
 * at the name of a macro being called; `message` is what gcc says.
 */
export interface DirectiveError {
  line: number;
  column: number;
  message: string;
}

/**
 * What gcc says about a directive and translates the program anyway: a
 * `#warning`, a macro defined a second time as something else, text after
 * an `#endif`. The editor raises these as lint, so each names its rule and
 * how much of the line it is about.
 */
export interface DirectiveWarning extends DirectiveError {
  rule: string;
  /** Characters of the line from `column`. */
  length: number;
}

interface ConditionalFrame {
  active: boolean;
  taken: boolean;
  parentActive: boolean;
  /**
   * The directive the group is in now - `#if`, then `#elif` or `#else` as
   * each is read. Named in the editor's tooltip, and in what is said when
   * the file ends before an `#endif`.
   */
  directive: string;
  /** Where the conditional began, which is where gcc reports it unterminated. */
  line: number;
  column: number;
}

/** What an `#if` has wrong with it, in gcc's words. */
class ExpressionError extends Error {}

/** The macros a translation unit begins with, before its first line. */
const initialMacros = (): Map<string, Macro> =>
  new Map<string, Macro>([
    ...Object.entries(PREDEFINED).map(
      ([name, { params, body }]): [string, Macro] => [
        name,
        { params, variadic: false, body, predefined: true },
      ]
    ),
    ...Object.entries(STANDARD_MACROS).map(([name, body]): [string, Macro] => [
      name,
      { params: null, variadic: false, body, predefined: true },
    ]),
  ]);

/**
 * One file of the text being preprocessed: where its lines are, and what
 * became of them once it has been read.
 */
interface Part {
  path: string;
  /** The path as `#include` finds it. */
  key: string;
  /** Its lines are `lines[from]` up to `lines[to]`. */
  from: number;
  to: number;
  /** Its lines as written out, or null while nothing has read it yet. */
  out: string[] | null;
  /** What was replaced in it, when it was written. */
  expansions: Expansion[];
}

class Preprocessor {
  private macros = initialMacros();
  private conditionals: ConditionalFrame[] = [];
  private inBlockComment = false;
  /** Where the comment `inBlockComment` is about opened, to say it never closed. */
  private commentAt = { line: 0, column: 0 };
  /** The line above ended in a `\` inside a literal, which this line goes on with. */
  private literalContinues = false;
  /**
   * What was replaced where, for the editor. Only top-level spans: a macro
   * inside another macro's body has no position in the source the user typed.
   */
  private expansions: Expansion[] = [];
  private errors: DirectiveError[] = [];
  private warnings: DirectiveWarning[] = [];
  /** Every source the program has, or null when nobody said. */
  private files: readonly PreprocessorFile[] | null = null;
  /** The lines of the text itself. */
  private lines: string[] = [];
  /** The files the text itself is made of, in the order it holds them. */
  private parts: Part[] = [];
  /** The files of the text being written out, innermost last. */
  private writing = new Set<string>();
  /** The headers being read for their definitions, innermost last. */
  private reading = new Set<string>();
  /**
   * Above zero while the file being read is not part of the text, so a
   * line of it is not a line a macro can be said to be defined on.
   */
  private foreign = 0;
  /** How often a file of the text was read again for its definitions. */
  private rereadings = 0;
  /**
   * How many lines of the text come before the file being read, which is
   * what `__LINE__` leaves out: a line is counted from the top of its own
   * file, and `main.c` is not at the top of the composed program.
   */
  private linesBefore = 0;
  /** The file being read, which a quoted `#include` is looked for beside. */
  private path = '';
  /** The files that said `#pragma once`, which are read once however often named. */
  private once = new Set<string>();
  /**
   * Every reading of the unit being traced, or null when the pass is not a
   * trace: see `trace`.
   */
  private readings: Reading[] | null = null;
  /** The reading whose lines are being kept, in a trace. */
  private current: Reading | null = null;
  /** The `#include`s open above the file being read, outermost first. */
  private via: { path: string; line: number }[] = [];
  /** How many lines the trace has kept, which orders them. */
  private keptLines = 0;
  /**
   * Where a macro's own trouble is reported: at the use being expanded, or
   * at the directive whose operand it is in. A macro inside another's
   * replacement list has no position of its own in the source.
   */
  private at = { line: 0, column: 0 };
  /**
   * Above zero while nothing found is to be said: while a macro is expanded
   * only to describe it in a tooltip - `#define USE BAD(1)` uses nothing,
   * and what is wrong with `BAD(1)` belongs to the line that does - and
   * while a header is read for its definitions, whose own mistakes belong
   * to the check of that header.
   */
  private silent = 0;

  public run(
    code: string,
    unit?: PreprocessorUnit
  ): {
    code: string;
    expansions: Expansion[];
    errors: DirectiveError[];
    warnings: DirectiveWarning[];
  } {
    const lines = code.split('\n');
    this.lines = lines;
    this.files = unit?.files ?? null;
    const segments = unit?.segments ?? [];
    const files =
      segments.length === 0 ? [{ path: '', firstLine: 1 }] : segments;
    this.parts = files.map((file, index) => {
      const next = files[index + 1];
      return {
        path: file.path,
        key: normalizedPath(file.path),
        from: index === 0 ? 0 : Math.min(file.firstLine - 1, lines.length),
        to:
          typeof next === 'undefined'
            ? lines.length
            : Math.min(next.firstLine - 1, lines.length),
        out: null,
        expansions: [],
      };
    });
    // In the order a compiler reads them, which is not the order the text
    // holds them in. The composed program has its headers first, and a
    // header read there is read before anything is defined: `#ifdef DEBUG`
    // in `log.h` was false under a `main.c` that begins `#define DEBUG` and
    // then includes it. So the translation units are read, each from
    // nothing as a compiler starts each, and a header is read where the
    // first `#include` of it is met (`readHeader`), with what is defined by
    // then. Whatever nothing included is read on its own afterwards.
    for (const headers of [false, true]) {
      for (const part of this.parts) {
        if (part.out === null && (headers || !isHeader(part.path))) {
          this.macros = initialMacros();
          this.once = new Set();
          this.writePart(part);
        }
      }
    }
    // In the order a reader meets them: an `#if` nobody closed is only known
    // at the end of its file, and is about a line near the top of it.
    const inOrder = (a: DirectiveError, b: DirectiveError): number =>
      a.line - b.line || a.column - b.column;
    return {
      code: this.parts.flatMap((part) => part.out ?? []).join('\n'),
      expansions: this.parts.flatMap((part) => part.expansions),
      errors: this.errors.sort(inOrder),
      warnings: this.warnings.sort(inOrder),
    };
  }

  /**
   * Writes one file of the text out, where the text holds it, and keeps
   * what was replaced in it with it: the files are read in a compiler's
   * order and reported in the text's.
   *
   * Everything that is about the lines of the file that includes it is put
   * aside and put back, and so is the silence of a header being read for
   * its definitions: this is the one time the file's own lines are read
   * for what is wrong with them.
   */
  private writePart(part: Part) {
    const including = {
      path: this.path,
      conditionals: this.conditionals,
      inBlockComment: this.inBlockComment,
      commentAt: this.commentAt,
      literalContinues: this.literalContinues,
      expansions: this.expansions,
      at: this.at,
      silent: this.silent,
      linesBefore: this.linesBefore,
    };
    part.out = [];
    this.path = part.path;
    this.linesBefore = part.from;
    this.conditionals = [];
    this.inBlockComment = false;
    this.literalContinues = false;
    this.expansions = part.expansions;
    this.silent = 0;
    this.writing.add(part.key);
    this.runFile(this.lines, part.from, part.to, part.out);
    this.writing.delete(part.key);
    ({
      path: this.path,
      conditionals: this.conditionals,
      inBlockComment: this.inBlockComment,
      commentAt: this.commentAt,
      literalContinues: this.literalContinues,
      expansions: this.expansions,
      at: this.at,
      silent: this.silent,
      linesBefore: this.linesBefore,
    } = including);
  }

  /**
   * Reads one translation unit as a compiler does, and says what it read:
   * the unit's own file, and every file of the program an `#include` names,
   * where it is named and as often as it is named. Each is read with the
   * macros defined by then, so a header's include guard keeps its second
   * reading out and a header without one is kept twice.
   *
   * Nothing is reported and no text is produced. The composed program is
   * what is checked and run; this is only what it cannot say about itself.
   */
  public trace(files: readonly PreprocessorFile[], unit: string): Reading[] {
    const own = files.find(
      (file) => normalizedPath(file.path) === normalizedPath(unit)
    );
    if (typeof own === 'undefined') {
      return [];
    }
    this.files = files;
    this.parts = [];
    this.path = own.path;
    this.current = { path: own.path, via: [], kept: new Map() };
    this.readings = [this.current];
    // A unit that includes itself is not read again inside itself.
    this.reading.add(normalizedPath(own.path));
    this.silent += 1;
    const lines = own.text.split('\n');
    this.runFile(lines, 0, lines.length, []);
    this.silent -= 1;
    return this.readings;
  }

  /**
   * One file of the unit, `lines[from]` up to `lines[to]`. Macros outlive
   * it - a header's are what the files after it are written with - and
   * nothing else does: a conditional and a comment end with their file
   * (6.10p4 has a group begin and end in one), so neither can swallow the
   * file after it, and neither can be closed from there.
   */
  private runFile(lines: string[], from: number, to: number, out: string[]) {
    for (let i = from; i < to; i += 1) {
      const line = lines[i];
      if (!this.inBlockComment && this.isDirective(line)) {
        // Captured before the continuation loop: a `\` at the end of a
        // directive swallows following lines, and everything recorded about
        // this directive still belongs to the line it started on.
        const startLine = i + 1;
        let directive = line;
        // Each swallowed line still has to leave a blank line behind.
        while (/\\\s*$/.test(directive) && i + 1 < to) {
          directive = directive.replace(/\\\s*$/, ' ') + lines[i + 1];
          i += 1;
          out.push('');
        }
        // A comment is one space before any directive is read (5.1.1.2), so
        // one this directive opens and a later line closes is part of it,
        // and so is what follows the comment on that line.
        let open = unclosedComment(directive);
        const column =
          open !== -1 && open < line.length
            ? open
            : Math.max(line.indexOf('#'), 0);
        while (open !== -1 && i + 1 < to) {
          const close = lines[i + 1].indexOf('*/');
          directive =
            directive.slice(0, open) +
            (close === -1 ? '/*' : ' ' + lines[i + 1].slice(close + 2));
          i += 1;
          out.push('');
          open = unclosedComment(directive);
        }
        if (open !== -1) {
          this.fail(startLine, column, 'unterminated comment');
          directive = directive.slice(0, open);
        }
        this.handleDirective(directive, startLine, line);
        out.push('');
        continue;
      }
      if (!this.isActive()) {
        if (line.trim() !== '') {
          this.expansions.push({
            kind: 'excluded',
            line: i + 1,
            column: 0,
            length: line.length,
            name: this.excludedBy(),
            text: '',
          });
        }
        out.push('');
        continue;
      }
      const first = i;
      i = this.expandLines(lines, i, to, out);
      if (this.current !== null) {
        for (let kept = first; kept <= i; kept += 1) {
          this.current.kept.set(kept - from + 1, this.keptLines);
          this.keptLines += 1;
        }
      }
    }
    // Said where the conditional began, as gcc says it, and named for the
    // group the file ended in: `unterminated #else`.
    for (const frame of this.conditionals) {
      this.fail(frame.line, frame.column, `unterminated ${frame.directive}`);
    }
    this.conditionals = [];
    if (this.inBlockComment) {
      this.fail(
        this.commentAt.line,
        this.commentAt.column,
        'unterminated comment'
      );
      this.inBlockComment = false;
    }
    this.literalContinues = false;
  }

  /** Refuses the program. Said once, however often the same thing is found. */
  private fail(line: number, column: number, message: string) {
    if (
      this.silent > 0 ||
      this.errors.some(
        (error) =>
          error.line === line &&
          error.column === column &&
          error.message === message
      )
    ) {
      return;
    }
    this.errors.push({ line, column, message });
  }

  private warn(
    rule: string,
    line: number,
    column: number,
    length: number,
    message: string
  ) {
    if (this.silent === 0) {
      this.warnings.push({ rule, line, column, length, message });
    }
  }

  /** The directive whose branch is not being taken, for the tooltip. */
  private excludedBy(): string {
    for (const frame of this.conditionals) {
      if (!frame.active) {
        return frame.directive;
      }
    }
    return '#if';
  }

  private isDirective(line: string): boolean {
    return /^\s*#/.test(line);
  }

  private isActive(): boolean {
    for (const frame of this.conditionals) {
      if (!frame.active) {
        return false;
      }
    }
    return true;
  }

  /** Whether `#ifdef` and `defined` find the name defined. */
  private isDefined(name: string): boolean {
    return this.macros.has(name) || BUILT_IN_NAMES.has(name);
  }

  private handleDirective(line: string, lineNumber: number, raw: string) {
    const activeBefore = this.isActive();
    const column = Math.max(raw.indexOf('#'), 0);
    this.at = { line: lineNumber, column };
    // Without its comments, as a compiler reads it: `#endif // DEBUG` ends a
    // conditional and says nothing after it, and `#if LEVEL > 1 /* loud */`
    // compares two numbers.
    const text = stripComments(line.replace(/^\s*#\s*/, '')).trim();
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*([\s\S]*)$/.exec(text);
    const keyword = match === null ? '' : match[1];
    const rest = match === null ? '' : match[2];
    // The editor marks the directive itself, so every branch below records what
    // this line did: the value a macro was given, or whether a branch is taken.
    const record = (detail: string, taken?: boolean, active = activeBefore) => {
      this.expansions.push({
        kind: 'directive',
        line: lineNumber,
        column,
        length: raw.trim().length,
        name: `#${keyword}`,
        text: detail,
        active,
        taken,
      });
    };
    const fail = (message: string) => this.fail(lineNumber, column, message);
    const warn = (rule: string, message: string) =>
      this.warn(rule, lineNumber, column, raw.trim().length, message);
    // What follows a directive that takes nothing more: `#endif DEBUG` was
    // how a conditional was labelled before C89, and is a warning since.
    const nothingAfter = (extra: string) => {
      if (extra.trim() !== '') {
        warn('extra-tokens', `extra tokens at end of #${keyword} directive`);
      }
    };
    const topFrame = () => this.conditionals[this.conditionals.length - 1];

    switch (keyword) {
      case 'define': {
        if (!activeBefore) {
          record(rest);
          return;
        }
        const name = this.defineMacro(
          rest,
          lineNumber,
          column,
          raw.trim().length
        );
        this.recordReferences(raw, lineNumber, name === null ? [] : [name]);
        const macro = name === null ? undefined : this.macros.get(name);
        record(
          typeof macro === 'undefined' || name === null
            ? rest
            : `${name}${
                macro.params === null
                  ? ''
                  : `(${macro.params
                      .concat(
                        macro.variadic ? [`${macro.variadicName ?? ''}...`] : []
                      )
                      .join(', ')})`
              } = ${macro.body === '' ? '(empty)' : macro.body}`
        );
        return;
      }
      case 'undef': {
        if (activeBefore) {
          const name = this.macroName(rest, keyword, lineNumber, column);
          if (name !== null) {
            this.macros.delete(name);
            nothingAfter(rest.slice(name.length));
          }
        }
        record(rest.split(/\s/)[0]);
        return;
      }
      case 'ifdef':
      case 'ifndef': {
        // Read only where the group it is in is kept, which is as far as a
        // compiler reads a skipped one: its name is not looked at there.
        const name = activeBefore
          ? this.macroName(rest, keyword, lineNumber, column)
          : null;
        // One that names nothing is skipped, whichever of the two it is.
        this.pushConditional(
          name !== null && this.isDefined(name) === (keyword === 'ifdef'),
          `#${keyword}`,
          lineNumber,
          column
        );
        if (name !== null) {
          nothingAfter(rest.slice(name.length));
        }
        record(rest, this.isActive(), activeBefore);
        return;
      }
      case 'if':
        this.pushConditional(
          activeBefore &&
            this.evaluate(rest, keyword, lineNumber, column) !== 0,
          '#if',
          lineNumber,
          column
        );
        record(rest, this.isActive(), activeBefore);
        this.recordReferences(raw, lineNumber, []);
        return;
      case 'elif': {
        const frame = topFrame();
        if (typeof frame === 'undefined') {
          fail('#elif without #if');
          record(rest);
          return;
        }
        if (frame.directive === '#else') {
          fail('#elif after #else');
        }
        // Evaluated only where it can still decide something: after a group
        // that was taken, or inside one that is skipped, it is not read.
        const value =
          !frame.taken &&
          frame.parentActive &&
          this.evaluate(rest, keyword, lineNumber, column) !== 0;
        frame.directive = '#elif';
        frame.active = frame.parentActive && value;
        frame.taken = frame.taken || value;
        record(rest, this.isActive(), frame.parentActive);
        this.recordReferences(raw, lineNumber, []);
        return;
      }
      case 'else': {
        const frame = topFrame();
        if (typeof frame === 'undefined') {
          fail('#else without #if');
          record('');
          return;
        }
        if (frame.directive === '#else') {
          fail('#else after #else');
        } else if (frame.parentActive) {
          nothingAfter(rest);
        }
        frame.directive = '#else';
        frame.active = frame.parentActive && !frame.taken;
        frame.taken = true;
        record('', this.isActive(), frame.parentActive);
        return;
      }
      case 'endif': {
        const frame = this.conditionals.pop();
        if (typeof frame === 'undefined') {
          fail('#endif without #if');
        } else if (frame.parentActive) {
          nothingAfter(rest);
        }
        record('', undefined, frame?.parentActive ?? activeBefore);
        return;
      }
      case 'error':
        // gcc refuses the program with the directive's message - only where
        // the group is kept, which is what `#if` around one is for.
        if (activeBefore) {
          fail(`#error${rest === '' ? '' : ` ${rest.trim()}`}`);
        }
        record(rest);
        return;
      case 'warning':
        // Said, and the program is translated all the same.
        if (activeBefore) {
          warn(
            'warning-directive',
            `#warning${rest === '' ? '' : ` ${rest.trim()}`}`
          );
        }
        record(rest);
        return;
      case 'include':
        if (activeBefore) {
          this.include(rest, lineNumber, column, nothingAfter);
        }
        // Dropped like every other directive: the engine provides the
        // library whichever headers are named. The blank line keeps the
        // numbering.
        record(rest);
        return;
      default:
        // #pragma, #line: dropped. The blank line keeps the numbering. A
        // `#` alone is the null directive (6.10.7), and `# 12 "main.c"` is
        // how a preprocessor's own output marks a line; anything else is
        // not a directive, and gcc says so only in a group that is kept.
        if (activeBefore && keyword === 'pragma' && /^once\b/.test(rest)) {
          this.once.add(normalizedPath(this.path));
        }
        if (
          activeBefore &&
          text !== '' &&
          !/^[0-9]/.test(text) &&
          !DROPPED_DIRECTIVES.has(keyword)
        ) {
          const written = keyword === '' ? text.split(/\s/)[0] : keyword;
          const meant = closestDirective(written);
          fail(
            `invalid preprocessing directive #${written}` +
              (meant === null ? '' : `; did you mean #${meant}?`)
          );
        }
        record(rest);
        return;
    }
  }

  /**
   * The macro a `#define`, `#undef`, `#ifdef` or `#ifndef` is about, or
   * null and what gcc says about the name it was given instead.
   */
  private macroName(
    rest: string,
    directive: string,
    line: number,
    column: number
  ): string | null {
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest)?.[0];
    if (rest === '') {
      this.fail(line, column, `no macro name given in #${directive} directive`);
    } else if (typeof name === 'undefined') {
      this.fail(line, column, 'macro names must be identifiers');
    } else if (name === 'defined') {
      this.fail(line, column, '"defined" cannot be used as a macro name');
    } else {
      return name;
    }
    return null;
  }

  /**
   * `#include`, which has to name something that exists even though nothing
   * is read from it. `<name>` is looked for where the implementation keeps
   * its headers, and the standard library's are all it has; `"name"` is
   * looked for beside the file first, among the program's own sources, and
   * then there. A file nobody has was dropped like one somebody does, and
   * what the program then lacked was reported one name at a time, as an
   * undeclared function here and an undeclared macro there.
   */
  private include(
    rest: string,
    lineNumber: number,
    column: number,
    nothingAfter: (extra: string) => void
  ) {
    // A computed include (6.10.2p4): what is neither form as written is
    // expanded, and has to be one of them then.
    const operand = /^["<]/.test(rest)
      ? rest
      : this.expandFragment(rest, lineNumber, new Set<string>()).trim();
    const form = /^(?:"([^"]*)"|<([^>]*)>)/.exec(operand);
    if (form === null) {
      this.fail(
        lineNumber,
        column,
        '#include expects "FILENAME" or <FILENAME>'
      );
      return;
    }
    const quoted = typeof form[1] !== 'undefined';
    const name = quoted ? form[1] : form[2];
    if (name === '') {
      this.fail(lineNumber, column, 'empty filename in #include');
      return;
    }
    nothingAfter(operand.slice(form[0].length));
    const own =
      quoted && this.files !== null
        ? includedFile(this.files, this.path, name)
        : undefined;
    if (typeof own !== 'undefined') {
      this.readHeader(own, lineNumber);
      return;
    }
    if (name.trim() === 'assert.h') {
      this.includeAssert(lineNumber);
    }
    // Where nobody said which files there are, a quoted name is taken on
    // trust.
    if (!STANDARD_HEADERS.has(name) && !(quoted && this.files === null)) {
      this.fail(lineNumber, column, `${name}: No such file or directory`);
    }
  }

  /**
   * A file of the program's, read where it is included.
   *
   * The composed program has every file in it once. The first `#include`
   * of one that nothing has read yet is where it is written out
   * (`writePart`): with the macros defined by then, as a compiler reads it,
   * although the text holds it further up.
   *
   * Every other reading takes only the definitions - of a file the text
   * holds that is written out already, by this unit or by one before it,
   * and of a file the text does not hold: a file checked on its own has
   * only itself, and used to be read as if its headers defined nothing.
   * `#ifndef LIMIT` then kept an `#error` that the header's `#define LIMIT`
   * is there to prevent, and the tab said so. Nothing the header contains
   * is written out, marked or reported in such a reading: it has a tab and
   * a check of its own, and in the composed program it is there already.
   * An include guard keeps the second reading in one unit out, and a unit
   * that starts from nothing gets the header's macros as it would define
   * them: `LOG` does nothing in a `shelf.c` that does not define `DEBUG`,
   * whatever `main.c` made of it.
   *
   * In a trace (`trace`) no file is part of the text, so every `#include`
   * of one of the program's comes here, and each is a reading of its own:
   * which of its lines were kept is what the trace is for.
   */
  private readHeader(file: PreprocessorFile, lineNumber: number) {
    const path = normalizedPath(file.path);
    if (
      this.writing.has(path) ||
      this.reading.has(path) ||
      this.once.has(path) ||
      (this.readings !== null && this.readings.length >= READING_LIMIT)
    ) {
      return;
    }
    const part = this.parts.find((candidate) => candidate.key === path);
    if (typeof part !== 'undefined') {
      if (part.out === null) {
        this.writePart(part);
        return;
      }
      // A header without a guard that every other includes twice would be
      // read without end; what is defined by then is what there is.
      if (this.rereadings >= READING_LIMIT) {
        return;
      }
      this.rereadings += 1;
    }
    // Everything that is about the including file's own lines is put aside
    // and put back; the macros are what the header is read for.
    const including = {
      path: this.path,
      conditionals: this.conditionals,
      inBlockComment: this.inBlockComment,
      commentAt: this.commentAt,
      literalContinues: this.literalContinues,
      expansions: this.expansions,
      at: this.at,
      current: this.current,
      linesBefore: this.linesBefore,
    };
    if (this.readings !== null) {
      this.via.push({ path: this.path, line: lineNumber });
      this.current = {
        path: file.path,
        via: this.via.slice(),
        kept: new Map(),
      };
      this.readings.push(this.current);
    }
    this.path = file.path;
    this.conditionals = [];
    this.inBlockComment = false;
    this.literalContinues = false;
    this.expansions = [];
    this.reading.add(path);
    this.silent += 1;
    this.linesBefore = part?.from ?? 0;
    if (typeof part === 'undefined') {
      this.foreign += 1;
      const lines = file.text.split('\n');
      this.runFile(lines, 0, lines.length, []);
      this.foreign -= 1;
    } else {
      // Its own lines of the text, so a macro it defines is defined on a
      // line the editor can show.
      this.runFile(this.lines, part.from, part.to, []);
    }
    this.silent -= 1;
    this.reading.delete(path);
    ({
      path: this.path,
      conditionals: this.conditionals,
      inBlockComment: this.inBlockComment,
      commentAt: this.commentAt,
      literalContinues: this.literalContinues,
      expansions: this.expansions,
      at: this.at,
      current: this.current,
      linesBefore: this.linesBefore,
    } = including);
    if (this.readings !== null) {
      this.via.pop();
    }
  }

  /**
   * `#include <assert.h>`, which defines `assert` anew every time it is
   * included, by whether `NDEBUG` is defined there (C11 7.2p1): with it,
   * `assert(x)` is `((void)0)` and its argument is never evaluated -
   * `assert(++n)` leaves `n` alone; without it, `assert` is the library's,
   * which checks. A second inclusion after `#define NDEBUG` turns the
   * assertions below it off, and one after `#undef NDEBUG` turns them back
   * on. The engine's `assert` was called whatever `NDEBUG` said, so a
   * program built with assertions off stopped on a false one.
   */
  private includeAssert(lineNumber: number): void {
    if (this.macros.has('NDEBUG')) {
      this.macros.set('assert', {
        params: ['ignore'],
        variadic: false,
        definedAt: this.foreign > 0 ? undefined : lineNumber,
        body: '((void)0)',
      });
    } else {
      this.macros.delete('assert');
    }
  }

  /**
   * Records the macros named *inside* a directive - the operands of an #if, the
   * names used in a #define body - so the editor can explain each one where it
   * is written, not just the directive as a whole. These are references rather
   * than replacements: the text is what the name means at this point.
   *
   * `skip` holds names that are not references here, such as the macro a
   * #define is defining. `defined(X)` is skipped too: X is being tested, not
   * substituted.
   */
  private recordReferences(raw: string, lineNumber: number, skip: string[]) {
    const ignore = new Set(skip);
    let i = raw.indexOf('#');
    let seenKeyword = false;
    let afterDefined = false;
    while (i < raw.length && i >= 0) {
      const char = raw[i];
      if (char === '"' || char === "'") {
        i = skipLiteral(raw, i);
        continue;
      }
      if (raw.substr(i, 2) === '/*' || raw.substr(i, 2) === '//') {
        return;
      }
      if (!IDENT_START.test(char)) {
        i += 1;
        continue;
      }
      let end = i + 1;
      while (end < raw.length && IDENT_CHAR.test(raw[end])) {
        end += 1;
      }
      const name = raw.slice(i, end);
      if (!seenKeyword) {
        seenKeyword = true; // the directive keyword itself
      } else if (name === 'defined') {
        afterDefined = true;
      } else if (afterDefined) {
        afterDefined = false; // the macro `defined` is testing
      } else if (!ignore.has(name) && this.macros.has(name)) {
        const macro = this.macros.get(name) as Macro;
        this.silent += 1;
        const described = this.expandFragment(
          name,
          lineNumber,
          new Set<string>()
        );
        this.silent -= 1;
        this.expansions.push({
          kind: 'macro',
          line: lineNumber,
          column: i,
          length: name.length,
          name,
          text: described,
          replacement: stepBefore(described, macro.body),
          definedAt: macro.definedAt,
        });
      }
      i = end;
    }
  }

  private pushConditional(
    value: boolean,
    directive: string,
    line: number,
    column: number
  ) {
    const parentActive = this.isActive();
    this.conditionals.push({
      parentActive,
      directive,
      line,
      column,
      active: parentActive && value,
      taken: value,
    });
  }

  /**
   * Defines the macro a `#define` describes, and returns its name - or null,
   * having said why, when it describes none: gcc defines nothing from a
   * directive it refuses, and what was there before stays.
   */
  private defineMacro(
    rest: string,
    lineNumber: number,
    column: number,
    length: number
  ): string | null {
    const name = this.macroName(rest, 'define', lineNumber, column);
    if (name === null) {
      return null;
    }
    let params: string[] | null = null;
    let variadic = false;
    let variadicName: string | undefined;
    let bodyFrom = name.length;
    // Function-like only when the parenthesis touches the name, as in C.
    if (rest[bodyFrom] === '(') {
      const list = parseParameters(rest.slice(bodyFrom + 1));
      if (typeof list === 'string') {
        this.fail(lineNumber, column, list);
        return null;
      }
      ({ params, variadic, variadicName } = list);
      bodyFrom += 1 + list.end;
    }
    const body = stripComments(rest.slice(bodyFrom)).trim();
    const tokens = ppTokens(body);
    const problem = replacementProblem(
      tokens,
      params === null
        ? null
        : params.concat(variadic ? [variadicName ?? '__VA_ARGS__'] : [])
    );
    if (problem !== null) {
      this.fail(lineNumber, column, problem);
      return null;
    }
    if (
      tokens.includes('__VA_ARGS__') &&
      !(variadic && typeof variadicName === 'undefined')
    ) {
      this.warn(
        'va-args',
        lineNumber,
        column,
        length,
        '__VA_ARGS__ can only appear in the expansion of a C99 variadic macro'
      );
    }
    const macro: Macro = {
      params,
      variadic,
      // A line of a header the text does not hold is not a line of it.
      definedAt: this.foreign > 0 ? undefined : lineNumber,
      body,
      ...(typeof variadicName === 'undefined' ? {} : { variadicName }),
    };
    const before = this.macros.get(name);
    // One the implementation predefines is the program's to define, as
    // `true` is where no header was asked for it.
    if (
      typeof before !== 'undefined' &&
      before.predefined !== true &&
      !sameDefinition(before, macro)
    ) {
      this.warn(
        'macro-redefined',
        lineNumber,
        column,
        length,
        `"${name}" redefined: it already has a different definition, ` +
          `which this one replaces from here on`
      );
    }
    this.macros.set(name, macro);
    return name;
  }

  /**
   * Copies a line through, expanding macros outside literals and comments,
   * and returns the index of the last line it read. That is `first` unless
   * a macro call ran on below it: the expansion is written where the call
   * starts, each line the arguments took is left blank, and what follows the
   * `)` is copied to its own line at its own column - so every statement
   * after the call is still found where the reader wrote it.
   */
  private expandLines(
    lines: string[],
    first: number,
    limit: number,
    out: string[]
  ): number {
    let index = first;
    let line = lines[index];
    let text = '';
    let i = 0;
    const continued = this.literalContinues;
    this.literalContinues = false;
    while (i < line.length) {
      if (this.inBlockComment) {
        const end = line.indexOf('*/', i);
        if (end === -1) {
          text += line.slice(i);
          i = line.length;
        } else {
          text += line.slice(i, end + 2);
          i = end + 2;
          this.inBlockComment = false;
        }
        continue;
      }
      const pair = line.substr(i, 2);
      if (pair === '/*') {
        this.inBlockComment = true;
        this.commentAt = { line: index + 1, column: i };
        text += pair;
        i += 2;
        continue;
      }
      if (pair === '//') {
        text += line.slice(i);
        break;
      }
      const char = line[i];
      if (char === '"' || char === "'") {
        const end = skipLiteral(line, i);
        if (!closesLiteral(line, i)) {
          // A `\` at the end of the line carries the literal on to the next
          // (5.1.1.2), whose first quote then closes it and opens nothing.
          if (/\\\s*$/.test(line)) {
            this.literalContinues = true;
          } else if (!continued) {
            this.fail(index + 1, i, `missing terminating ${char} character`);
          }
        }
        text += line.slice(i, end);
        i = end;
        continue;
      }
      if (IDENT_START.test(char)) {
        let end = i + 1;
        while (end < line.length && IDENT_CHAR.test(line[end])) {
          end += 1;
        }
        const name = line.slice(i, end);
        this.at = { line: index + 1, column: i };
        const macro = this.macros.get(name);
        const definedAt =
          typeof macro === 'undefined' ? undefined : macro.definedAt;
        const expansion = this.expandIdentifier(
          name,
          line,
          end,
          index + 1,
          new Set<string>()
        );
        if (expansion === null) {
          text += name;
          i = end;
          continue;
        }
        if (expansion !== 'unclosed') {
          this.expansions.push({
            kind: 'macro',
            line: index + 1,
            column: i,
            length: expansion.next - i,
            name,
            text: expansion.text,
            replacement: stepBefore(expansion.text, expansion.replacement),
            definedAt,
          });
          text += expansion.text;
          i = expansion.next;
          continue;
        }
        const call = this.callAcrossLines(name, lines, index, end, limit);
        if (call === null) {
          text += name;
          i = end;
          continue;
        }
        this.expansions.push({
          kind: 'macro',
          line: index + 1,
          column: i,
          // As much of the call as this line holds: a span is one line's.
          length: (call.line > index ? line.length : call.next) - i,
          name,
          text: call.text,
          replacement: stepBefore(call.text, call.replacement),
          definedAt,
        });
        text += call.text;
        if (call.line > index) {
          out.push(text);
          for (let blank = index + 1; blank < call.line; blank += 1) {
            out.push('');
          }
          index = call.line;
          line = lines[index];
          text = ' '.repeat(call.next);
        }
        i = call.next;
        continue;
      }
      text += char;
      i += 1;
    }
    out.push(text);
    return index;
  }

  /**
   * The call of a function-like macro that does not end on the line its
   * name is on: `after` is just past the name on line `index`, and `limit`
   * is where the file stops. Null when it is not a call after all, or is one
   * that cannot be expanded, which has been said.
   */
  private callAcrossLines(
    name: string,
    lines: string[],
    index: number,
    after: number,
    limit: number
  ): { text: string; replacement: string; line: number; next: number } | null {
    const macro = this.macros.get(name);
    if (typeof macro === 'undefined' || macro.params === null) {
      return null;
    }
    // The `(` may itself be on a line below, with only white space between.
    let first = index;
    let open = after;
    for (;;) {
      const line = lines[first];
      while (open < line.length && /\s/.test(line[open])) {
        open += 1;
      }
      if (open < line.length) {
        break;
      }
      if (first + 1 >= limit || this.isDirective(lines[first + 1])) {
        return null;
      }
      first += 1;
      open = 0;
    }
    if (lines[first][open] !== '(') {
      return null;
    }
    const call = readCall(lines, first, open, limit, (line) =>
      this.isDirective(line)
    );
    if (call === 'directive') {
      // A directive among the arguments is undefined (6.10.3p11); the call
      // is left as it is written and the parser says what it makes of it.
      return null;
    }
    if (call === null) {
      this.fail(
        this.at.line,
        this.at.column,
        `unterminated argument list invoking macro "${name}"`
      );
      return null;
    }
    const args = readArguments(call.text, 0);
    if (args === null) {
      return null;
    }
    const invoked = this.invoke(
      name,
      macro.params,
      macro,
      args.values,
      index + 1,
      new Set<string>()
    );
    return invoked === null
      ? null
      : { ...invoked, line: call.line, next: call.next };
  }

  /**
   * Expands one identifier. `active` carries the macros already being expanded
   * so that a macro naming itself stops instead of recursing forever.
   *
   * `'unclosed'` is a function-like macro whose `(`, or the `)` that ends
   * its arguments, is not in `line`: no call as far as this text goes, and
   * possibly one for a caller that has the lines below it.
   */
  private expandIdentifier(
    name: string,
    line: string,
    after: number,
    lineNumber: number,
    active: Set<string>
  ): { text: string; next: number; replacement?: string } | 'unclosed' | null {
    if (name === '__LINE__') {
      return { text: String(lineNumber - this.linesBefore), next: after };
    }
    if (name === '__DATE__' || name === '__TIME__') {
      return { text: buildTimeLiteral(name, new Date()), next: after };
    }
    const macro = this.macros.get(name);
    if (typeof macro === 'undefined' || active.has(name)) {
      return null;
    }
    if (macro.params === null) {
      const nested = new Set(active);
      nested.add(name);
      return {
        text: this.expandFragment(macro.body, lineNumber, nested),
        replacement: macro.body,
        next: after,
      };
    }
    let open = after;
    while (open < line.length && /\s/.test(line[open])) {
      open += 1;
    }
    if (open >= line.length) {
      return 'unclosed';
    }
    if (line[open] !== '(') {
      // A function-like macro without a call is just an identifier.
      return null;
    }
    const args = readArguments(line, open);
    if (args === null) {
      return 'unclosed';
    }
    const invoked = this.invoke(
      name,
      macro.params,
      macro,
      args.values,
      lineNumber,
      active
    );
    return invoked === null ? null : { ...invoked, next: args.next };
  }

  /**
   * Replaces a function-like macro's call by its replacement list, with the
   * arguments it was `given` in place of its parameters. Null when it was
   * given the wrong number of them, which is said in gcc's words and at the
   * use: the call was left as written, and what was reported was a function
   * of that name that nothing declares.
   */
  private invoke(
    name: string,
    named: string[],
    macro: Macro,
    given: string[],
    lineNumber: number,
    active: Set<string>
  ): { text: string; replacement: string } | null {
    const required = named.length;
    // `F()` gives a macro that takes a parameter one argument, an empty one.
    const values = given.length === 0 && required > 0 ? [''] : given;
    if (
      macro.variadic ? values.length < required : values.length !== required
    ) {
      // gcc counts the `...` among the parameters it says a macro takes.
      const takes = required + (macro.variadic ? 1 : 0);
      this.fail(
        this.at.line,
        this.at.column,
        values.length < required
          ? `macro "${name}" requires ${takes} arguments, but only ${values.length} given`
          : `macro "${name}" passed ${values.length} arguments, but takes just ${takes}`
      );
      return null;
    }
    const nested = new Set(active);
    nested.add(name);
    const expandedArgs = values.map((value) =>
      this.expandFragment(value, lineNumber, active)
    );
    // The variable part is one more parameter, named __VA_ARGS__, holding the
    // remaining arguments with their commas - which is exactly how it behaves:
    // expanded in a normal position, raw as the operand of # or ##.
    const params = macro.variadic
      ? named.concat([macro.variadicName ?? '__VA_ARGS__'])
      : named;
    const rawValues = macro.variadic
      ? values.slice(0, required).concat([values.slice(required).join(', ')])
      : values;
    const expandedValues = macro.variadic
      ? expandedArgs
          .slice(0, required)
          .concat([expandedArgs.slice(required).join(', ')])
      : expandedArgs;
    const substituted = substituteParams(
      macro.body,
      params,
      rawValues,
      expandedValues,
      (left, right) =>
        this.fail(
          this.at.line,
          this.at.column,
          `pasting "${left}" and "${right}" does not give a valid preprocessing token`
        )
    );
    return {
      text: this.expandFragment(substituted, lineNumber, nested),
      replacement: substituted,
    };
  }

  /** Expansion of a macro body or argument, with the comment state preserved. */
  private expandFragment(
    text: string,
    lineNumber: number,
    active: Set<string>
  ): string {
    let out = '';
    let i = 0;
    while (i < text.length) {
      const char = text[i];
      if (char === '"' || char === "'") {
        const end = skipLiteral(text, i);
        out += text.slice(i, end);
        i = end;
        continue;
      }
      if (IDENT_START.test(char)) {
        let end = i + 1;
        while (end < text.length && IDENT_CHAR.test(text[end])) {
          end += 1;
        }
        const name = text.slice(i, end);
        const expansion = this.expandIdentifier(
          name,
          text,
          end,
          lineNumber,
          active
        );
        if (expansion === null || expansion === 'unclosed') {
          out += name;
          i = end;
        } else {
          out += expansion.text;
          i = expansion.next;
        }
        continue;
      }
      out += char;
      i += 1;
    }
    return out;
  }

  /**
   * Evaluates an #if / #elif expression. Unknown identifiers are 0, as in C.
   * One that is not a constant expression is refused in gcc's words, and its
   * group is skipped: it used to count as zero in silence, so `#if 1 / 0`
   * quietly chose its `#else`.
   */
  private evaluate(
    expression: string,
    directive: 'if' | 'elif',
    line: number,
    column: number
  ): number {
    try {
      const resolved = expression.replace(
        /\bdefined\b\s*(\(?)\s*([A-Za-z_][A-Za-z0-9_]*)?\s*(\)?)/g,
        (_all, open: string, name: string | undefined, close: string) => {
          if (typeof name === 'undefined') {
            throw new ExpressionError(
              'operator "defined" requires an identifier'
            );
          }
          if (open !== '' && close === '') {
            throw new ExpressionError('missing \')\' after "defined"');
          }
          // A `)` that `defined X` did not open closes something else.
          return (
            (this.isDefined(name) ? '1' : '0') + (open === '' ? close : '')
          );
        }
      );
      return evaluateExpression(
        this.expandFragment(resolved, line, new Set<string>()),
        directive
      );
    } catch (error) {
      if (error instanceof ExpressionError) {
        this.fail(line, column, error.message);
      }
      return 0;
    }
  }
}

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/**
 * `__DATE__` and `__TIME__` as the string literals a compiler gives them
 * (6.10.8.1): the date of translation as `"Nov 20 2026"`, the day padded
 * with a space when it is one digit, and the time as `"14:05:09"`. A run
 * here is translated when it starts, so that is the moment they name.
 */
export function buildTimeLiteral(
  name: '__DATE__' | '__TIME__',
  now: Date
): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  if (name === '__DATE__') {
    const day = String(now.getDate()).padStart(2, ' ');
    return `"${MONTHS[now.getMonth()]} ${day} ${now.getFullYear()}"`;
  }
  return `"${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}"`;
}

/**
 * Drops comments from a macro body. A real preprocessor removes them before it
 * ever sees a directive, so `#define N 7 /* seven *\/` defines `7`, not
 * `7 /* seven *\/` - which would otherwise be pasted into every use and shown
 * in the editor's tooltip.
 */
function stripComments(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const pair = text.substr(i, 2);
    if (pair === '/*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
      out += ' ';
      continue;
    }
    if (pair === '//') {
      break;
    }
    const char = text[i];
    if (char === '"' || char === "'") {
      const end = skipLiteral(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    out += char;
    i += 1;
  }
  return out;
}

/** Index just past the string or character literal starting at `start`. */
function skipLiteral(text: string, start: number): number {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] === quote) {
      return i + 1;
    }
    i += 1;
  }
  return text.length;
}

/** Whether the literal opening at `start` closes before the text ends. */
function closesLiteral(text: string, start: number): boolean {
  for (let i = start + 1; i < text.length; i += 1) {
    if (text[i] === '\\') {
      i += 1;
    } else if (text[i] === text[start]) {
      return true;
    }
  }
  return false;
}

/** Where `text` opens a block comment it does not close, or -1. */
function unclosedComment(text: string): number {
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) {
        return i;
      }
      i = end + 2;
    } else if (text.startsWith('//', i)) {
      return -1;
    } else if (text[i] === '"' || text[i] === "'") {
      i = skipLiteral(text, i);
    } else {
      i += 1;
    }
  }
  return -1;
}

/**
 * A macro call's parenthesised arguments, read from the `(` at `open` on
 * line `first` through the lines below it until that parenthesis closes.
 * The text is the call as one line would have written it: each comment and
 * each line end is a space, as it is to a compiler. `line` and `next` are
 * where the `)` was, and what follows it starts.
 *
 * `'directive'` when a directive comes before the `)`, and null when the
 * file ends, at `limit`, before it.
 */
function readCall(
  lines: string[],
  first: number,
  open: number,
  limit: number,
  isDirective: (line: string) => boolean
): { text: string; line: number; next: number } | 'directive' | null {
  let text = '';
  let depth = 0;
  let inComment = false;
  for (let index = first; index < limit; index += 1) {
    const line = lines[index];
    let i = index === first ? open : 0;
    if (index > first) {
      if (!inComment && isDirective(line)) {
        return 'directive';
      }
      text += ' ';
    }
    while (i < line.length) {
      if (inComment) {
        const end = line.indexOf('*/', i);
        if (end === -1) {
          break;
        }
        inComment = false;
        text += ' ';
        i = end + 2;
        continue;
      }
      if (line.startsWith('/*', i)) {
        inComment = true;
        i += 2;
        continue;
      }
      if (line.startsWith('//', i)) {
        break;
      }
      const char = line[i];
      if (char === '"' || char === "'") {
        const end = skipLiteral(line, i);
        text += line.slice(i, end);
        i = end;
        continue;
      }
      if (char === '(') {
        depth += 1;
      } else if (char === ')') {
        depth -= 1;
        if (depth === 0) {
          return { text: text + char, line: index, next: i + 1 };
        }
      }
      text += char;
      i += 1;
    }
  }
  return null;
}

/**
 * A function-like macro's parameter list, read from just after its `(`:
 * the names, whether it ends in `...`, and where its `)` is - or, as a
 * string, what gcc says about a list that is not one. `args...` is gcc's
 * way of naming the variable part, which it reads without comment.
 */
function parseParameters(
  text: string
):
  | { params: string[]; variadic: boolean; variadicName?: string; end: number }
  | string {
  const params: string[] = [];
  let variadic = false;
  let variadicName: string | undefined;
  /** A name was just read, so a `,` or the `)` is what comes next. */
  let named = false;
  let i = 0;
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) {
      i += 1;
    }
    if (variadic && text[i] !== ')') {
      return 'expected \')\' after "..."';
    }
    if (i >= text.length) {
      return named
        ? "expected ')' before end of line"
        : 'expected parameter name before end of line';
    }
    const char = text[i];
    if (char === ')') {
      if (named || variadic || params.length === 0) {
        return { params, variadic, variadicName, end: i + 1 };
      }
      return 'expected parameter name, found ")"';
    }
    if (char === ',') {
      if (!named) {
        return 'expected parameter name, found ","';
      }
      named = false;
      i += 1;
    } else if (text.startsWith('...', i)) {
      variadic = true;
      if (named) {
        variadicName = params.pop();
      }
      i += 3;
    } else if (IDENT_START.test(char)) {
      let end = i + 1;
      while (end < text.length && IDENT_CHAR.test(text[end])) {
        end += 1;
      }
      const name = text.slice(i, end);
      if (named) {
        return `expected ',' or ')', found "${name}"`;
      }
      if (name === '__VA_ARGS__') {
        return '__VA_ARGS__ can only appear in the expansion of a C99 variadic macro';
      }
      if (params.includes(name)) {
        return `duplicate macro parameter "${name}"`;
      }
      params.push(name);
      named = true;
      i = end;
    } else {
      const found = ppTokens(text.slice(i))[0];
      return named
        ? `expected ',' or ')', found "${found}"`
        : `expected parameter name, found "${found}"`;
    }
  }
}

/** The punctuators of C11 6.4.6 longer than one character, longest first. */
const PUNCTUATORS = [
  '%:%:',
  '...',
  '<<=',
  '>>=',
  '->',
  '++',
  '--',
  '<<',
  '>>',
  '<=',
  '>=',
  '==',
  '!=',
  '&&',
  '||',
  '*=',
  '/=',
  '%=',
  '+=',
  '-=',
  '&=',
  '^=',
  '|=',
  '##',
  '<:',
  ':>',
  '<%',
  '%>',
  '%:',
];

/**
 * The preprocessing tokens of a replacement list (6.4): identifiers,
 * numbers, literals with their prefix, punctuators, and any other character
 * on its own. What `##` may join and what `#` has to be followed by are
 * both questions about tokens, not about characters.
 */
function ppTokens(text: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (/\s/.test(text[i])) {
      i += 1;
      continue;
    }
    const rest = text.slice(i);
    const prefix = /^(?:u8|[uUL])?(?=["'])/.exec(rest);
    if (prefix !== null) {
      const end = skipLiteral(text, i + prefix[0].length);
      tokens.push(text.slice(i, end));
      i = end;
      continue;
    }
    const word =
      /^(?:[A-Za-z_][A-Za-z0-9_]*|\.?[0-9](?:[eEpP][+-]|[A-Za-z0-9_.])*)/.exec(
        rest
      );
    const token =
      word !== null
        ? word[0]
        : (PUNCTUATORS.find((punctuator) => rest.startsWith(punctuator)) ??
          text[i]);
    tokens.push(token);
    i += token.length;
  }
  return tokens;
}

/**
 * What a replacement list has wrong with it, in gcc's words, or null.
 * `params` is null for an object-like macro, where `#` is only a token.
 *
 * `##` joins the tokens on either side of it, so it needs one on each
 * (6.10.3.3p1); `#` makes a string of an argument, so in a function-like
 * macro a parameter has to follow it (6.10.3.2p1). And a quote that is
 * never closed is not a token at all: pasted into a use, it took the rest
 * of that line with it, and the file was reported to end early.
 */
function replacementProblem(
  tokens: string[],
  params: string[] | null
): string | null {
  if (tokens[0] === '##' || tokens[tokens.length - 1] === '##') {
    return "'##' cannot appear at either end of a macro expansion";
  }
  for (const [index, token] of tokens.entries()) {
    if (
      params !== null &&
      token === '#' &&
      !params.includes(tokens[index + 1])
    ) {
      return "'#' is not followed by a macro parameter";
    }
    const quote = /^(?:u8|[uUL])?(["'])/.exec(token);
    if (quote !== null && !closesLiteral(token, quote[0].length - 1)) {
      return `missing terminating ${quote[1]} character`;
    }
  }
  return null;
}

/** Whether two definitions of one macro are the same definition (6.10.3p2). */
function sameDefinition(first: Macro, second: Macro): boolean {
  const spaced = (body: string): string => body.replace(/\s+/g, ' ');
  return (
    first.variadic === second.variadic &&
    first.variadicName === second.variadicName &&
    (first.params ?? []).join(',') === (second.params ?? []).join(',') &&
    (first.params === null) === (second.params === null) &&
    spaced(first.body) === spaced(second.body)
  );
}

/**
 * How many single-character edits turn `from` into `to`, two neighbours
 * changing places counted as one.
 */
function editDistance(from: string, to: string): number {
  const rows: number[][] = [Array.from({ length: to.length + 1 }, (_, j) => j)];
  for (let i = 1; i <= from.length; i += 1) {
    rows.push([i]);
    for (let j = 1; j <= to.length; j += 1) {
      let distance = Math.min(
        rows[i - 1][j] + 1,
        rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + (from[i - 1] === to[j - 1] ? 0 : 1)
      );
      if (
        i > 1 &&
        j > 1 &&
        from[i - 1] === to[j - 2] &&
        from[i - 2] === to[j - 1]
      ) {
        distance = Math.min(distance, rows[i - 2][j - 2] + 1);
      }
      rows[i].push(distance);
    }
  }
  return rows[from.length][to.length];
}

/**
 * The directive `written` was probably meant to be, or null when it is not
 * near any. Near is gcc's measure: within a third of the longer word's
 * length, so `#defne` is `#define` and `#foo` is nothing.
 */
function closestDirective(written: string): string | null {
  const lower = written.toLowerCase();
  let closest: string | null = null;
  let least = Infinity;
  for (const directive of STANDARD_DIRECTIVES) {
    const longer = Math.max(lower.length, directive.length);
    const shorter = Math.min(lower.length, directive.length);
    const allowed =
      longer - shorter <= 1
        ? Math.max(Math.floor(longer / 3), 1)
        : Math.floor((longer + 2) / 3);
    const distance = editDistance(lower, directive);
    if (distance <= allowed && distance < least) {
      closest = directive;
      least = distance;
    }
  }
  return closest;
}

/** Reads a macro call's arguments, `open` pointing at the opening parenthesis. */
function readArguments(
  text: string,
  open: number
): { values: string[]; next: number } | null {
  const values: string[] = [];
  let depth = 0;
  let current = '';
  let i = open;
  while (i < text.length) {
    const char = text[i];
    if (char === '"' || char === "'") {
      const end = skipLiteral(text, i);
      current += text.slice(i, end);
      i = end;
      continue;
    }
    if (char === '(') {
      depth += 1;
      if (depth === 1) {
        i += 1;
        continue;
      }
    } else if (char === ')') {
      depth -= 1;
      if (depth === 0) {
        if (current.trim() !== '' || values.length > 0) {
          values.push(current.trim());
        }
        return { values, next: i + 1 };
      }
    } else if (char === ',' && depth === 1) {
      values.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    current += char;
    i += 1;
  }
  return null;
}

/**
 * Replaces parameter names in a macro body, and applies the two operators that
 * exist only inside one: `#x` becomes the argument as a string literal, and
 * `a##b` pastes its operands together. Both take the raw argument text, as C
 * requires; every other parameter takes the expanded one.
 */
function substituteParams(
  body: string,
  params: string[],
  rawArgs: string[],
  expandedArgs: string[],
  badPaste: (left: string, right: string) => void = () => undefined
): string {
  const argument = (name: string, raw: boolean): string | null => {
    const index = params.indexOf(name);
    if (index === -1) {
      return null;
    }
    return raw ? rawArgs[index] : expandedArgs[index];
  };
  const readIdentifier = (text: string, start: number): number => {
    let end = start + 1;
    while (end < text.length && IDENT_CHAR.test(text[end])) {
      end += 1;
    }
    return end;
  };
  /** True when the next thing after `pos`, ignoring spaces, is a paste. */
  const pasteFollows = (pos: number): boolean => {
    let i = pos;
    while (i < body.length && /\s/.test(body[i])) {
      i += 1;
    }
    return body.substr(i, 2) === '##';
  };

  let out = '';
  let i = 0;
  while (i < body.length) {
    const char = body[i];
    if (char === '"' || char === "'") {
      const end = skipLiteral(body, i);
      out += body.slice(i, end);
      i = end;
      continue;
    }
    if (char === '#' && body[i + 1] === '#') {
      // `, ##__VA_ARGS__` is the GNU idiom, not a token paste: the comma is
      // there to be removed when no variable arguments were passed, and the
      // spacing around it is left alone otherwise. A real paste glues its
      // operands, so it eats the whitespace between them.
      const commaIdiom = /,\s*$/.test(out);
      if (!commaIdiom) {
        out = out.replace(/\s+$/, '');
      }
      // The token on the left of the `##`, as the call gave it: an argument's
      // last when it is a parameter. Read from the body, not from `out`,
      // which cannot say whether an empty argument was put there.
      const before = ppTokens(body.slice(0, i)).pop();
      const left =
        typeof before === 'undefined'
          ? undefined
          : ppTokens(argument(before, true) ?? before).pop();
      // What the two make has to be one token (6.10.3.3p3), which `1` and
      // `+` do not: the result was two tokens, and the parser's complaint
      // was about a line that shows neither. An empty argument pastes with
      // anything.
      const pasted = (text: string) => {
        const right = ppTokens(text)[0];
        if (
          !commaIdiom &&
          typeof left !== 'undefined' &&
          typeof right !== 'undefined' &&
          ppTokens(left + right).length !== 1
        ) {
          badPaste(left, right);
        }
      };
      i += 2;
      while (i < body.length && /\s/.test(body[i])) {
        i += 1;
      }
      if (i < body.length && IDENT_START.test(body[i])) {
        const end = readIdentifier(body, i);
        const name = body.slice(i, end);
        const raw = argument(name, true);
        pasted(raw === null ? name : raw);
        if (commaIdiom && raw === '') {
          out = out.replace(/,\s*$/, '');
        } else {
          out += raw === null ? name : raw;
        }
        i = end;
      } else {
        pasted(body.slice(i));
      }
      continue;
    }
    if (char === '#') {
      let start = i + 1;
      while (start < body.length && /\s/.test(body[start])) {
        start += 1;
      }
      if (start < body.length && IDENT_START.test(body[start])) {
        const end = readIdentifier(body, start);
        const raw = argument(body.slice(start, end), true);
        if (raw !== null) {
          out += stringify(raw);
          i = end;
          continue;
        }
      }
      out += char;
      i += 1;
      continue;
    }
    if (IDENT_START.test(char)) {
      const end = readIdentifier(body, i);
      const name = body.slice(i, end);
      // The left operand of a paste is not expanded either.
      const value = argument(name, pasteFollows(end));
      out += value === null ? name : value;
      i = end;
      continue;
    }
    out += char;
    i += 1;
  }
  return out;
}

/** An argument as a C string literal: whitespace squeezed, quotes escaped. */
function stringify(text: string): string {
  const squeezed = text.replace(/\s+/g, ' ').trim();
  const escaped = squeezed.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return '"' + escaped + '"';
}

type Token = string;

/** What a character constant's backslash stands for, by the letter after it. */
const SIMPLE_ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  f: 12,
  n: 10,
  r: 13,
  t: 9,
  v: 11,
};

/** The value of a character constant, given what is between its quotes. */
function characterValue(body: string): number {
  const octal = /^\\([0-7]{1,3})$/.exec(body);
  if (octal !== null) {
    return parseInt(octal[1], 8);
  }
  const hex = /^\\x([0-9a-fA-F]+)$/.exec(body);
  if (hex !== null) {
    return parseInt(hex[1], 16);
  }
  return body[0] === '\\'
    ? (SIMPLE_ESCAPES[body[1]] ?? body.charCodeAt(1))
    : body.charCodeAt(0);
}

/**
 * Tokenises and evaluates a C constant expression (integers only).
 *
 * Forgiving, for the enumerator values that share it (`EnumTable.ts`): what
 * it cannot read counts as zero, and what follows a complete expression is
 * left alone. `#if` reads the same grammar and forgives nothing.
 */
export function evaluateConstantExpression(expression: string): number {
  return evaluateExpression(expression, null);
}

/**
 * The evaluator behind both. `directive` is the `#if` or `#elif` whose
 * operand this is, and then an expression that is not one is refused, with
 * gcc's sentence for it thrown as an `ExpressionError`; null forgives.
 */
function evaluateExpression(
  expression: string,
  directive: 'if' | 'elif' | null
): number {
  const strict = directive !== null;
  const refuse = (message: string): void => {
    if (strict) {
      throw new ExpressionError(message);
    }
  };
  const tokens: Token[] = [];
  /** Each token as it was written, for a message to quote. */
  const written: string[] = [];
  const push = (token: Token, spelling: string = token) => {
    tokens.push(token);
    written.push(spelling);
  };
  let i = 0;
  while (i < expression.length) {
    const char = expression[i];
    if (/\s/.test(char)) {
      i += 1;
      continue;
    }
    // A number as the preprocessor reads one, which is more than an integer
    // when it is not one: `1.5`, `1e3`, `7up`.
    const number = /^\.?[0-9](?:[eEpP][+-]|[0-9A-Za-z_.])*/.exec(
      expression.slice(i)
    );
    if (/[0-9]/.test(char) || (strict && number !== null)) {
      const match = /^(0[xX][0-9a-fA-F]+|0[bB][01]+|[0-9]+)[uUlL]*/.exec(
        expression.slice(i)
      );
      const whole = number === null ? '' : number[0];
      if (match === null || whole.length > match[0].length) {
        const floating = /^0[xX]/.test(whole)
          ? /[.pP]/.test(whole)
          : /[.eE]/.test(whole);
        refuse(
          floating
            ? 'floating constant in preprocessor expression'
            : `invalid suffix "${whole.slice(
                match === null ? 0 : match[1].length
              )}" on integer constant`
        );
      }
      const literal = match === null ? char : match[1];
      push(String(Number(literal)), literal);
      i += match === null ? 1 : match[0].length;
      continue;
    }
    if (char === "'" && closesLiteral(expression, i)) {
      const end = skipLiteral(expression, i);
      const value = characterValue(expression.slice(i + 1, end - 1));
      if (isNaN(value)) {
        refuse('empty character constant');
      }
      push(String(isNaN(value) ? 0 : value), expression.slice(i, end));
      i = end;
      continue;
    }
    if (strict && (char === '"' || char === "'")) {
      refuse(
        closesLiteral(expression, i)
          ? `token "${expression.slice(
              i,
              skipLiteral(expression, i)
            )}" is not valid in preprocessor expressions`
          : `missing terminating ${char} character`
      );
    }
    if (IDENT_START.test(char)) {
      let end = i + 1;
      while (end < expression.length && IDENT_CHAR.test(expression[end])) {
        end += 1;
      }
      // an identifier that survived expansion is 0 in C
      push('0', expression.slice(i, end));
      i = end;
      continue;
    }
    const three = expression.substr(i, 2);
    if (
      ['==', '!=', '<=', '>=', '&&', '||', '<<', '>>'].indexOf(three) !== -1
    ) {
      push(three);
      i += 2;
      continue;
    }
    if ('()!~+-*/%<>&^|?:,'.indexOf(char) === -1) {
      refuse(`token "${char}" is not valid in preprocessor expressions`);
    }
    push(char);
    i += 1;
  }
  if (tokens.length === 0) {
    refuse(`#${directive} with no expression`);
  }

  let pos = 0;
  /** Above zero inside an operand whose value is not used: `0 && 1 / 0`. */
  let unused = 0;
  const peek = () => tokens[pos];
  const eat = (token: string) => {
    if (tokens[pos] === token) {
      pos += 1;
      return true;
    }
    return false;
  };
  /** What gcc says of the token here, where an operator or the end belongs. */
  const refuseToken = () => {
    if (peek() === ')') {
      refuse("missing '(' in expression");
    } else if (peek() === ':') {
      refuse("':' without preceding '?'");
    } else {
      refuse(`missing binary operator before token "${written[pos]}"`);
    }
  };
  /** An operand; `after` is the operator waiting for it, or `(`, or nothing. */
  const parseUnary = (after: string): number => {
    if (eat('!')) {
      return parseUnary('!') === 0 ? 1 : 0;
    }
    if (eat('-')) {
      return -parseUnary('-');
    }
    if (eat('+')) {
      return parseUnary('+');
    }
    if (eat('~')) {
      return ~parseUnary('~');
    }
    if (eat('(')) {
      if (peek() === ')') {
        refuse("missing expression between '(' and ')'");
      }
      const value = parseComma('(');
      if (!eat(')')) {
        if (typeof peek() === 'undefined') {
          refuse("missing ')' in expression");
        } else {
          refuseToken();
        }
      }
      return value;
    }
    const token = peek();
    if (typeof token === 'undefined' || token === ')') {
      if (after === '(') {
        refuse("missing ')' in expression");
      } else if (after === '') {
        refuse("missing '(' in expression");
      } else {
        refuse(`operator '${after}' has no right operand`);
      }
    } else if (token === ':') {
      refuse("':' without preceding '?'");
    } else if (!/^[0-9]/.test(token)) {
      refuse(`operator '${token}' has no left operand`);
    }
    pos += 1;
    const value = Number(token);
    return isNaN(value) ? 0 : value;
  };
  const binary =
    (
      next: (after: string) => number,
      operators: string[]
    ): ((after: string) => number) =>
    (after) => {
      let left = next(after);
      while (operators.indexOf(peek()) !== -1) {
        const operator = peek();
        pos += 1;
        // The right of `&&` and `||` is not evaluated where the left has
        // decided, so `defined(N) && 10 / N` divides by nothing.
        const decided =
          (operator === '&&' && left === 0) ||
          (operator === '||' && left !== 0);
        unused += decided ? 1 : 0;
        const right = next(operator);
        unused -= decided ? 1 : 0;
        switch (operator) {
          case '*':
            left = left * right;
            break;
          case '/':
          case '%':
            if (right === 0 && unused === 0) {
              refuse('division by zero in #if');
            }
            left =
              right === 0
                ? 0
                : operator === '/'
                  ? Math.trunc(left / right)
                  : left % right;
            break;
          case '+':
            left = left + right;
            break;
          case '-':
            left = left - right;
            break;
          case '<<':
            left = left << right;
            break;
          case '>>':
            left = left >> right;
            break;
          case '<':
            left = left < right ? 1 : 0;
            break;
          case '>':
            left = left > right ? 1 : 0;
            break;
          case '<=':
            left = left <= right ? 1 : 0;
            break;
          case '>=':
            left = left >= right ? 1 : 0;
            break;
          case '==':
            left = left === right ? 1 : 0;
            break;
          case '!=':
            left = left !== right ? 1 : 0;
            break;
          case '&':
            left = left & right;
            break;
          case '^':
            left = left ^ right;
            break;
          case '|':
            left = left | right;
            break;
          case '&&':
            left = left !== 0 && right !== 0 ? 1 : 0;
            break;
          case '||':
            left = left !== 0 || right !== 0 ? 1 : 0;
            break;
          default:
            break;
        }
      }
      return left;
    };
  const parseMul = binary(parseUnary, ['*', '/', '%']);
  const parseAdd = binary(parseMul, ['+', '-']);
  const parseShift = binary(parseAdd, ['<<', '>>']);
  const parseCompare = binary(parseShift, ['<', '>', '<=', '>=']);
  const parseEquality = binary(parseCompare, ['==', '!=']);
  const parseBitAnd = binary(parseEquality, ['&']);
  const parseBitXor = binary(parseBitAnd, ['^']);
  const parseBitOr = binary(parseBitXor, ['|']);
  const parseAnd = binary(parseBitOr, ['&&']);
  const parseOr = binary(parseAnd, ['||']);
  const parseConditional = (after: string): number => {
    const condition = parseOr(after);
    if (!eat('?')) {
      return condition;
    }
    unused += condition === 0 ? 1 : 0;
    const whenTrue = parseComma('?');
    unused -= condition === 0 ? 1 : 0;
    if (!eat(':')) {
      refuse("'?' without following ':'");
    }
    unused += condition === 0 ? 0 : 1;
    const whenFalse = parseConditional(':');
    unused -= condition === 0 ? 0 : 1;
    return condition === 0 ? whenFalse : whenTrue;
  };
  const parseComma = (after: string): number => {
    let value = parseConditional(after);
    while (eat(',')) {
      value = parseConditional(',');
    }
    return value;
  };
  const value = parseComma('');
  if (pos < tokens.length) {
    refuseToken();
  }
  return value;
}

/** The preprocessed source, plus what was replaced where in the original. */
export function preprocessSource(
  code: string,
  unit?: PreprocessorUnit
): {
  code: string;
  expansions: Expansion[];
  errors: DirectiveError[];
  warnings: DirectiveWarning[];
} {
  return new Preprocessor().run(code, unit);
}

export function preprocess(code: string): string {
  return preprocessSource(code).code;
}

/**
 * Every reading of a file while the translation unit `unit` is
 * preprocessed, in the order they begin: the unit's own file first. See
 * `Reading`.
 */
export function readingsOf(
  files: readonly PreprocessorFile[],
  unit: string
): Reading[] {
  return new Preprocessor().trace(files, unit);
}

/**
 * Preprocess one named entry file, expanding the local headers it includes.
 * The comparison view can label each omitted header at its include location;
 * these display comments are added after preprocessing so they cannot affect
 * macro expansion or conditional inclusion.
 */
export function preprocessFiles(
  files: PreprocessorFile[],
  entry: string,
  fallback = '',
  omittedHeaderComment?: (header: string) => string
): string {
  const source =
    files.find((file) => normalizedPath(file.path) === normalizedPath(entry))
      ?.text ?? fallback;
  const root = normalizedPath(entry);
  const result = preprocessSource(
    expandIncludes(source, entry, files, new Set([root]))
  );
  if (typeof omittedHeaderComment === 'undefined') {
    return result.code;
  }
  const lines = result.code.split('\n');
  for (const expansion of result.expansions) {
    if (
      expansion.kind !== 'directive' ||
      expansion.name !== '#include' ||
      expansion.active !== true
    ) {
      continue;
    }
    const header = /^(?:<[^>]+>|"[^"]+")/.exec(expansion.text)?.[0];
    if (typeof header !== 'undefined') {
      lines[expansion.line - 1] =
        '// ' + omittedHeaderComment(header).replace(/[\r\n]+/g, ' ');
    }
  }
  return lines.join('\n');
}
