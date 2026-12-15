import { UniClassDec } from 'unicoen.ts/dist/node/UniClassDec';
import { UniFunctionDec } from 'unicoen.ts/dist/node/UniFunctionDec';
import { UniMethodCall } from 'unicoen.ts/dist/node/UniMethodCall';
import { UniIdent } from 'unicoen.ts/dist/node/UniIdent';
import { UniNode } from 'unicoen.ts/dist/node/UniNode';
import { UniVariableDec } from 'unicoen.ts/dist/node/UniVariableDec';
import { UniParam } from 'unicoen.ts/dist/node/UniParam';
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
 * from the supplied source. What is deliberately not here is a call to a name
 * this source never declares: that is what a library function looks like from
 * the tree, and a rule that flagged `printf` because it cannot see `stdio.h`
 * would teach a reader to distrust the linter. The program rule
 * `implicit-function-declaration` (`TeachingLint.ts`) asks it knowing the
 * library.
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
}

/** A name defined at file scope, and where. */
interface Definition {
  name: string;
  line: number;
  range: LintRange;
  /** The same definition as a translation unit is counted by. */
  defined?: Defined;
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
  /** Every call through a plain name, with where it is written. */
  calls: { name: string; range: LintRange }[];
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
    calls: [],
    defined: [],
  };
  const modifiersOf = (node: any): string[] =>
    Array.isArray(node.modifiers) ? node.modifiers.map(String) : [];
  const visit = (node: any, depth: number): void => {
    if (node === null || typeof node !== 'object') {
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((child) => visit(child, depth));
      return;
    }
    if (typeof node.fields === 'undefined') {
      return;
    }
    const isFunction = node instanceof UniFunctionDec;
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
          found.definitions.push({ ...entry, defined });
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
        }
        if (initialized) {
          found.objects.push({ name, line: range.line, range, defined });
        }
      }
    }
    if (node instanceof UniMethodCall) {
      const name = calleeName(node);
      const range = rangeOf(node);
      if (name !== '' && range !== null) {
        found.calls.push({ name, range });
      }
    }
    // The members of a structure are declarations too, and no more at file
    // scope than a function's locals are: `int x;` in a body is no object.
    const inside = isFunction || node instanceof UniClassDec;
    for (const field of Array.from(node.fields.keys()) as string[]) {
      if (field !== 'comments' && field !== 'codeRange') {
        visit(node[field], inside ? depth + 1 : depth);
      }
    }
  };
  visit(root, 0);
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
    // The tree's lines are the combined source's, and a reader's are the
    // file's: after a header of ninety lines, line 2 of `main.c` is line 92.
    const there = units?.locate(earlier.line);
    const here = units?.locate(definition.line);
    const where =
      typeof there === 'undefined' || typeof here === 'undefined'
        ? `on line ${earlier.line}`
        : there.path === here.path
          ? `on line ${there.line}`
          : `on line ${there.line} of ${there.path}`;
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
 * What prevents one executable program from being formed. Every position comes from
 * the tree, so unlike `teachingDiagnostics` this needs no copy of the source:
 * nothing here offers a fix, because none of the three has one edit that is
 * certainly the right one.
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
  ];

  const defined = new Set(found.definitions.map((one) => one.name));
  // The interpreter needs a definition before it can execute a declared
  // function. Report the missing definition at the call that requires it.
  const said = new Set<string>();
  for (const call of found.calls) {
    if (
      defined.has(call.name) ||
      !found.prototypes.has(call.name) ||
      said.has(call.name)
    ) {
      continue;
    }
    said.add(call.name);
    const prototype = found.prototypes.get(call.name) as Definition;
    diagnostics.push({
      rule: 'undefinedReference',
      severity: 'error',
      message:
        `\`${call.name}\` is declared on line ${prototype.line} and called ` +
        'here, but the supplied source contains no definition. A function ' +
        'declaration specifies its type; a function definition supplies the body to execute.',
      ...call.range,
    });
  }

  // c-visualizer models a hosted C implementation, where program startup calls
  // `main`. Said only where the source defines something, so an empty editor is
  // not an error the moment it is opened.
  if (!defined.has('main')) {
    const first =
      found.prototypes.get('main') ||
      found.definitions[0] ||
      found.objects[0] ||
      found.prototypes.values().next().value;
    if (typeof first === 'undefined') {
      return diagnostics.sort(
        (left, right) => left.line - right.line || left.column - right.column
      );
    }
    diagnostics.push({
      rule: 'noEntryPoint',
      severity: 'error',
      message:
        'This program defines no `main`. In the hosted C environment modeled ' +
        'by c-visualizer, program startup calls `main`, so there is nothing to run.',
      ...first.range,
      endLine: first.range.line,
      endColumn: first.range.column + 1,
    });
  }

  return diagnostics.sort(
    (left, right) => left.line - right.line || left.column - right.column
  );
}
