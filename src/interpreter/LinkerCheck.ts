import { UniBinOp } from 'unicoen.ts/dist/node/UniBinOp';
import { UniClassDec } from 'unicoen.ts/dist/node/UniClassDec';
import { UniFunctionDec } from 'unicoen.ts/dist/node/UniFunctionDec';
import { UniMethodCall } from 'unicoen.ts/dist/node/UniMethodCall';
import { UniIdent } from 'unicoen.ts/dist/node/UniIdent';
import { UniNode } from 'unicoen.ts/dist/node/UniNode';
import { UniVariableDec } from 'unicoen.ts/dist/node/UniVariableDec';
import { UniParam } from 'unicoen.ts/dist/node/UniParam';
import { UniUnaryOp } from 'unicoen.ts/dist/node/UniUnaryOp';
import { isHeader } from '../core/executionSource';
import { isStandardFunction } from './ImplicitDeclaration';
import { LintDiagnostic, LintRange } from './TeachingLint';
import type { PreprocessorUnit } from './preprocess';
import {
  Defined,
  typeDefinitions,
  unitDefinitions,
  UnitDefinitions,
} from './TranslationUnits';

/**
 * Linkage and program-structure checks over the visualizer's combined source.
 *
 * A native implementation diagnoses some of these while translating a
 * translation unit and others while linking object files. c-visualizer has
 * neither boundary: it combines its source files for one interpreter, so the
 * useful and accurate distinction here is between declarations and
 * definitions, not between compiler and linker phases.
 *
 * Three of them, and each is reported only where execution cannot be formed
 * from the supplied source. All three refuse the run (`REFUSING_RULES` in
 * `server.ts`): a linker makes no program of a name defined twice, of a name
 * used and never defined, or of files with no `main`. What is deliberately
 * not here is a call to a name this source never declares: that is what a
 * library function looks like from the tree, and a rule that flagged
 * `printf` because it cannot see `stdio.h` would teach a reader to distrust
 * the linter. The program rule `implicit-function-declaration`
 * (`TeachingLint.ts`) asks it knowing the library.
 *
 * The combined source holds every file once, so a definition that is only
 * multiple because a header is read more than once - twice by one file, or
 * once by each of two - is not two definitions here. Those are counted by
 * `TranslationUnits.ts`, from what this walk finds file scope to define.
 */

/**
 * What the walk cannot know from the tree: the text the tree was parsed
 * from, before and after preprocessing, and the files it is composed of.
 */
export interface LinkedSource {
  /** The program as written: every file, composed. */
  source: string;
  /** The same lines after the preprocessor has been over them. */
  preprocessed: string;
  /** The files it is made of, and every file the program has. */
  unit?: PreprocessorUnit;
  /** The functions the interpreter's own library defines, by name. */
  library?: ReadonlySet<string>;
}

/** A name defined at file scope, and where. */
interface Definition {
  name: string;
  line: number;
  range: LintRange;
  /** The same definition as a translation unit is counted by. */
  defined?: Defined;
  /** `static`: only the translation unit that holds it can name it. */
  internal?: boolean;
}

/** A place where a name is used: called, or read as a value. */
interface Use {
  name: string;
  range: LintRange;
  call: boolean;
}

const rangeOf = (node: any): LintRange | null => {
  const range = node === null ? null : node.codeRange;
  if (!range || !range.begin || !range.end) {
    return null;
  }
  return {
    line: range.begin.y,
    column: range.begin.x,
    endLine: range.end.y,
    endColumn: range.end.x,
  };
};

/** A function declaration with a body is a definition; a prototype is not. */
const hasBody = (node: any): boolean =>
  node.block !== null && typeof node.block !== 'undefined';

/** The declarator's stars belong to the name the parser reports: `*p`. */
const withoutStars = (name: string): string =>
  String(name ?? '').replace(/^\**/, '');

/** The name a call goes through, where it goes through a plain identifier. */
const calleeName = (call: any): string => {
  const named = call.methodName;
  if (named instanceof UniIdent && typeof named.name === 'string') {
    return named.name;
  }
  return '';
};

interface Scan {
  /** Functions with a body, by name, in the order they were defined. */
  definitions: Definition[];
  /** Functions declared without a body. */
  prototypes: Map<string, Definition>;
  /** Objects with an initializer at file scope, in order. */
  objects: Definition[];
  /** Every object file scope defines, the tentative `int count;` included. */
  storage: Definition[];
  /** Objects file scope declares `extern` and gives no value. */
  externs: Map<string, Definition>;
  /**
   * Every use of a plain name in the order it is written: a call through
   * it, or the name as a value (`f = helper`, `total + limit`). Not the
   * member in `r.run`, which is no name of file scope, and nothing under
   * `sizeof`, which reads a type and needs no definition.
   */
  uses: Use[];
  /**
   * The names a function body, a defined function's parameters or a
   * structure declares. Inside those a name is not the one file scope
   * declared, and this walk keeps no scopes to say where: `op(v)` through a
   * parameter `int (*op)(int)` is no call of a function `op`.
   */
  shadows: Set<string>;
  /** Whether the tree declares anything at all. */
  declares: boolean;
  /**
   * Every function and object file scope defines, tentative definitions
   * included, each at its name: what a translation unit is counted by.
   */
  defined: Defined[];
}

/**
 * Where `name` is written in a declaration that begins at `range`: the tree
 * gives a function the range of its whole definition, and an object's
 * begins at the stars of its declarator. The name is the first place it is
 * spelled from there on, within the lines the declaration takes.
 */
const nameIn = (
  lines: string[],
  range: LintRange,
  name: string
): { line: number; column: number } => {
  for (let line = range.line; line <= range.endLine; line += 1) {
    const text = lines[line - 1] ?? '';
    let at = text.indexOf(name, line === range.line ? range.column : 0);
    while (at !== -1) {
      const before = at === 0 ? '' : text[at - 1];
      const after = text[at + name.length] ?? '';
      if (!/\w/.test(before) && !/\w/.test(after)) {
        return { line, column: at };
      }
      at = text.indexOf(name, at + 1);
    }
  }
  return { line: range.line, column: range.column };
};

/**
 * One walk over the tree. A linker check is not a walk with scope like the
 * teaching rules are - it is a question about the file as a whole - so the
 * facts are gathered first and judged afterwards.
 */
function scan(root: UniNode, lines: string[]): Scan {
  const found: Scan = {
    definitions: [],
    prototypes: new Map(),
    objects: [],
    storage: [],
    externs: new Map(),
    uses: [],
    shadows: new Set(),
    declares: false,
    defined: [],
  };
  const modifiersOf = (node: any): string[] =>
    Array.isArray(node.modifiers) ? node.modifiers.map(String) : [];
  // `binds` is false under a prototype: the names of its parameters are
  // not in scope anywhere, so they stand in front of nothing.
  const visit = (node: any, depth: number, binds: boolean): void => {
    if (node === null || typeof node !== 'object') {
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((child) => visit(child, depth, binds));
      return;
    }
    if (typeof node.fields === 'undefined') {
      return;
    }
    const isFunction = node instanceof UniFunctionDec;
    if (isFunction || node instanceof UniVariableDec) {
      found.declares = true;
    }
    if (node instanceof UniVariableDec && depth > 0 && binds) {
      for (const variable of (node.variables ?? []) as any[]) {
        found.shadows.add(withoutStars(variable.name));
      }
    }
    if (isFunction && typeof node.name === 'string') {
      const range = rangeOf(node);
      if (range !== null) {
        const entry = { name: node.name, line: range.line, range };
        if (hasBody(node)) {
          const modifiers = modifiersOf(node);
          const defined: Defined = {
            kind: 'function',
            name: node.name,
            ...nameIn(lines, range, node.name),
            oncePerUnit: true,
            // An `inline` definition without `extern` is not an external
            // definition (C11 6.7.4p7), and a `static` one has no linkage
            // outside its unit: a header may hold either.
            oncePerProgram:
              !modifiers.includes('static') && !modifiers.includes('inline'),
          };
          found.definitions.push({
            ...entry,
            defined,
            internal: modifiers.includes('static'),
          });
          found.defined.push(defined);
        } else if (!found.prototypes.has(node.name)) {
          found.prototypes.set(node.name, entry);
        }
      }
    }
    // File scope is depth zero. Only an initializer makes a definition strong
    // enough to conflict here: `int count; int count;` is two compatible
    // tentative definitions in C, and `extern int count;` is only a
    // declaration. An `extern` with an initializer is a definition and is
    // deliberately included.
    if (
      node instanceof UniVariableDec &&
      !(node instanceof UniParam) &&
      depth === 0
    ) {
      const modifiers = modifiersOf(node);
      for (const variable of (node.variables ?? []) as any[]) {
        const range = rangeOf(variable) ?? rangeOf(node);
        const name = withoutStars(variable.name);
        const initialized =
          variable.value !== null && typeof variable.value !== 'undefined';
        if (range === null || name === '') {
          continue;
        }
        // What a unit is counted by also has the tentative definitions,
        // `int count;`, which one unit may repeat and two may not share. A
        // `typedef` declares no object, and `extern` without an initializer
        // only says that one exists.
        const defined: Defined | undefined =
          !modifiers.includes('typedef') &&
          (initialized || !modifiers.includes('extern'))
            ? {
                kind: 'object',
                name,
                ...nameIn(lines, range, name),
                oncePerUnit: initialized,
                oncePerProgram: !modifiers.includes('static'),
              }
            : undefined;
        if (typeof defined !== 'undefined') {
          found.defined.push(defined);
          found.storage.push({
            name,
            line: range.line,
            range,
            defined,
            internal: modifiers.includes('static'),
          });
        } else if (modifiers.includes('extern') && !found.externs.has(name)) {
          found.externs.set(name, { name, line: range.line, range });
        }
        if (initialized) {
          found.objects.push({ name, line: range.line, range, defined });
        }
      }
    }
    const called = node instanceof UniMethodCall ? calleeName(node) : '';
    if (called !== '') {
      const range = rangeOf(node);
      if (range !== null) {
        found.uses.push({ name: called, range, call: true });
      }
    }
    if (node instanceof UniIdent && typeof node.name === 'string') {
      const range = rangeOf(node);
      if (range !== null) {
        found.uses.push({ name: node.name, range, call: false });
      }
    }
    if (node instanceof UniUnaryOp && node.operator === 'sizeof') {
      return;
    }
    const member =
      node instanceof UniBinOp &&
      (node.operator === '.' || node.operator === '->');
    // The members of a structure are declarations too, and no more at file
    // scope than a function's locals are: `int x;` in a body is no object.
    const inside = isFunction || node instanceof UniClassDec;
    const inner = binds && !(isFunction && !hasBody(node));
    for (const field of Array.from(node.fields.keys()) as string[]) {
      if (
        field === 'comments' ||
        field === 'codeRange' ||
        (member && field === 'right') ||
        (called !== '' && field === 'methodName')
      ) {
        continue;
      }
      visit(node[field], inside ? depth + 1 : depth, inner);
    }
  };
  visit(root, 0, true);
  return found;
}

/**
 * Whether a compiler and a linker never find two definitions of one name
 * in the same place, though the combined source has both.
 *
 * They meet when one translation unit keeps both, which the compiler
 * refuses, or when two units each keep one and both have external linkage,
 * which the linker refuses. Otherwise C has no quarrel with them: a
 * `static` helper named the same in two `.c` files is two functions, and a
 * definition in a header nothing includes is in no program at all.
 */
const neverMeet = (
  earlier: Definition,
  later: Definition,
  units: UnitDefinitions
): boolean => {
  if (
    typeof earlier.defined === 'undefined' ||
    typeof later.defined === 'undefined'
  ) {
    return false;
  }
  const first = units.unitsOf(earlier.defined);
  const second = units.unitsOf(later.defined);
  if (first.some((unit) => second.includes(unit))) {
    return false;
  }
  return !(
    earlier.defined.oncePerProgram &&
    later.defined.oncePerProgram &&
    first.length > 0 &&
    second.length > 0
  );
};

/**
 * Where a line of the combined source is, said to a reader at `from`: the
 * tree's lines are the combined source's, and a reader's are the file's.
 * After a header of ninety lines, line 2 of `main.c` is line 92.
 */
const placeOf = (
  line: number,
  from: number,
  units?: UnitDefinitions
): string => {
  const there = units?.locate(line);
  const here = units?.locate(from);
  return typeof there === 'undefined' || typeof here === 'undefined'
    ? `on line ${line}`
    : there.path === here.path
      ? `on line ${there.line}`
      : `on line ${there.line} of ${there.path}`;
};

/**
 * The second and every later definition of one name.
 *
 * Two that a compiler would refuse are rule `multipleDefinition`. Two it
 * would keep apart are `mergedDefinition`: the program is C and a compiler
 * would build it, and what is wrong is here - the combined source has one
 * name where C has two, so every use reaches the same definition and the
 * run would not be the program's. Both refuse the run, and the second says
 * that the limit is c-visualizer's and not the program's.
 */
const duplicates = (
  definitions: Definition[],
  kind: 'function' | 'object',
  units?: UnitDefinitions
): LintDiagnostic[] => {
  const first = new Map<string, Definition>();
  const said: LintDiagnostic[] = [];
  for (const definition of definitions) {
    const earlier = first.get(definition.name);
    if (typeof earlier === 'undefined') {
      first.set(definition.name, definition);
      continue;
    }
    const where = placeOf(earlier.line, definition.line, units);
    const name = `\`${definition.name}\``;
    said.push(
      typeof units !== 'undefined' && neverMeet(earlier, definition, units)
        ? {
            rule: 'mergedDefinition',
            severity: 'error',
            message:
              'c-visualizer limitation, not an error in the program: a C ' +
              'compiler would build this and it would run, because this ' +
              `${name} and the one ${where} are two ${kind}s that never ` +
              'meet. c-visualizer runs all the files as one program and ' +
              `has a single ${name}, so it cannot run them apart. Rename ` +
              'one of them to run it here.',
            ...definition.range,
          }
        : {
            rule: 'multipleDefinition',
            severity: 'error',
            message:
              `The ${kind} ${name} is defined more than once; the first ` +
              `definition is ${where}. Only one definition with that ` +
              'identifier is permitted here.',
            ...definition.range,
          }
    );
  }
  return said;
};

/**
 * Objects the C library and POSIX define, which a program may declare by
 * hand: `extern char **environ;` is the only way to reach that one.
 */
const LIBRARY_OBJECTS: ReadonlySet<string> = new Set([
  'errno',
  'stdin',
  'stdout',
  'stderr',
  'environ',
  'optarg',
  'optind',
  'opterr',
  'optopt',
  'tzname',
  'timezone',
  'daylight',
  'signgam',
]);

/** Why no definition answers a use, and the definition that came nearest. */
type Missing =
  | { why: 'none' }
  | { why: 'internal'; nearest: Definition }
  | { why: 'unread'; nearest: Definition };

/**
 * Whether a linker finds a definition for a name used at `line`, and if not
 * why not.
 *
 * The combined source has every file, so a definition anywhere in it
 * answered every use. A linker is narrower. A `static` definition answers
 * only the translation unit that holds it, and one in a header that nothing
 * includes is in no unit at all, so each unit that reads the use has to
 * find a definition it can reach.
 */
const missingFor = (
  line: number,
  candidates: Definition[],
  units?: UnitDefinitions
): Missing | null => {
  if (typeof units === 'undefined') {
    return candidates.length === 0 ? { why: 'none' } : null;
  }
  const users = units.unitsAt(line);
  // A use in a header that nothing includes: no compiler is shown it.
  if (users.length === 0) {
    return null;
  }
  if (candidates.length === 0) {
    return { why: 'none' };
  }
  const held = candidates.map((one) => ({
    one,
    holders:
      typeof one.defined === 'undefined' ? null : units.unitsOf(one.defined),
  }));
  const reaches = (unit: string): boolean =>
    held.some(
      ({ one, holders }) =>
        holders === null ||
        (holders.length !== 0 &&
          (one.internal !== true || holders.includes(unit)))
    );
  if (users.every(reaches)) {
    return null;
  }
  const read = held.find(
    ({ holders }) => holders !== null && holders.length !== 0
  );
  return typeof read === 'undefined'
    ? { why: 'unread', nearest: held[0].one }
    : { why: 'internal', nearest: read.one };
};

/**
 * A name that is declared and used, and that no definition answers: ld's
 * `undefined reference to 'calculate'`.
 *
 * Said once for each name, at its first use. Not said of a function the C
 * library or the interpreter's own defines - a program may declare `abs` by
 * hand instead of including `stdlib.h`, and it links - nor of a name that
 * something nearer than file scope declares as well, where the use may not
 * be of the function at all.
 */
const undefinedReferences = (
  found: Scan,
  library: ReadonlySet<string>,
  units?: UnitDefinitions
): LintDiagnostic[] => {
  const said = new Set<string>();
  const diagnostics: LintDiagnostic[] = [];
  for (const use of found.uses) {
    const name = use.name;
    if (said.has(name) || found.shadows.has(name)) {
      continue;
    }
    const prototype = found.prototypes.get(name);
    const declared = prototype ?? found.externs.get(name);
    if (typeof declared === 'undefined') {
      continue;
    }
    const kind = typeof prototype === 'undefined' ? 'object' : 'function';
    if (
      kind === 'function'
        ? library.has(name) || isStandardFunction(name)
        : LIBRARY_OBJECTS.has(name)
    ) {
      continue;
    }
    const missing = missingFor(
      use.range.line,
      (kind === 'function' ? found.definitions : found.storage).filter(
        (one) => one.name === name
      ),
      units
    );
    if (missing === null) {
      continue;
    }
    said.add(name);
    const at = (line: number): string => placeOf(line, use.range.line, units);
    const reason = (): string => {
      if (missing.why === 'none') {
        return (
          'but no file of the program defines it. ' +
          (kind === 'function'
            ? 'A declaration gives a function its type; the definition ' +
              'is the body that runs. Write the definition, or add the ' +
              'file that has it.'
            : 'extern says only that the object exists somewhere: one .c ' +
              'file has to define it, without extern.')
        );
      }
      const where = at(missing.nearest.line);
      if (missing.why === 'internal') {
        return (
          `but its definition ${where} is static: a static ${kind} ` +
          'belongs to the file that defines it, and no other file can ' +
          `${kind === 'function' ? 'call' : 'use'} it. Remove static from ` +
          'the definition to share it.'
        );
      }
      const file = units?.locate(missing.nearest.line).path ?? '';
      return (
        `but its definition ${where} is in a file that nothing includes, ` +
        `so no compiler reads it. Move the definition into a .c file` +
        `${file === '' ? '' : `, or include ${file}`}.`
      );
    };
    diagnostics.push({
      rule: 'undefinedReference',
      severity: 'error',
      message:
        `undefined reference to '${name}': ${name} is declared ` +
        `${at(declared.line)} and ${use.call ? 'called' : 'used'} here, ` +
        reason(),
      ...use.range,
    });
  }
  return diagnostics;
};

/**
 * That there is no `main`, and where to say it: at its prototype if it has
 * one, otherwise in the file the program starts in - the first that is not
 * a header - at the first thing that file declares, or on its first line.
 *
 * c-visualizer models a hosted C implementation, where program startup
 * calls `main`, and a linker's word for this is the same as for any other
 * name nothing defines.
 */
const noEntryPoint = (
  declared: Definition[],
  prototype?: Definition,
  unit?: PreprocessorUnit
): LintDiagnostic => {
  const segments = unit?.segments ?? [];
  const index = Math.max(
    segments.findIndex((segment) => !isHeader(segment.path)),
    0
  );
  const first = segments[index]?.firstLine ?? 1;
  const end = segments[index + 1]?.firstLine ?? Infinity;
  const mark =
    prototype?.range ??
    declared
      .filter((one) => first <= one.line && one.line < end)
      .sort((left, right) => left.line - right.line)[0]?.range;
  const line = mark?.line ?? first;
  const column = mark?.column ?? 0;
  return {
    rule: 'noEntryPoint',
    severity: 'error',
    message:
      "undefined reference to 'main': this program defines no `main`. " +
      'Program startup calls `main`, so there is nothing to run. Define ' +
      '`int main(void)` in one .c file.',
    line,
    column,
    endLine: line,
    endColumn: column + 1,
  };
};

/** The same, of a program that declares nothing a tree is made of. */
export const missingEntryPoint = (unit?: PreprocessorUnit): LintDiagnostic =>
  noEntryPoint([], undefined, unit);

/**
 * What prevents one executable program from being formed. Every position
 * comes from the tree, and nothing here offers a fix, because none of the
 * three has one edit that is certainly the right one.
 */
export function linkerDiagnostics(
  root: UniNode,
  linked?: LinkedSource
): LintDiagnostic[] {
  const found = scan(root, (linked?.source ?? '').split('\n'));
  const units =
    typeof linked === 'undefined'
      ? undefined
      : unitDefinitions(
          found.defined.concat(
            typeDefinitions(linked.preprocessed, linked.source)
          ),
          linked.source,
          linked.unit
        );
  const diagnostics: LintDiagnostic[] = [
    ...duplicates(found.definitions, 'function', units),
    ...duplicates(found.objects, 'object', units),
    // What is defined once here and more than once to a compiler, which
    // reads a header as often as it is included.
    ...(units?.diagnostics ?? []),
    ...undefinedReferences(found, linked?.library ?? new Set(), units),
  ];

  // A `main` in a header that nothing includes is in no program. Not said
  // of a source that declares nothing, so an empty editor is not an error
  // the moment it is opened; a file with only a type in it has no `main`
  // either, and starting one threw "No entry point".
  const hasMain = found.definitions.some(
    (one) =>
      one.name === 'main' &&
      (typeof units === 'undefined' ||
        typeof one.defined === 'undefined' ||
        units.unitsOf(one.defined).length !== 0)
  );
  if (!hasMain && found.declares) {
    diagnostics.push(
      noEntryPoint(
        [
          ...found.definitions,
          ...found.storage,
          ...found.prototypes.values(),
          ...found.externs.values(),
        ],
        found.prototypes.get('main'),
        linked?.unit
      )
    );
  }

  return diagnostics.sort(
    (left, right) => left.line - right.line || left.column - right.column
  );
}
