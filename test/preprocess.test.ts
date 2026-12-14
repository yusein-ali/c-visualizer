import {
  preprocess,
  preprocessFiles,
  preprocessSource,
} from '../src/interpreter/preprocess';
import { originalRange } from '../src/interpreter/Expansion';
import { PlivetCPP14Interpreter } from '../src/interpreter/CPP14';
import { Response, Server } from '../src/core';
import { exec } from './library';

/**
 * The cases record what the stock unicoen.ts pass does. Everything asserted
 * here is something that pass got wrong, plus the behaviour that has to keep
 * working.
 */

const lines = (code: string) => preprocess(code).split('\n');

describe('object-like macros', () => {
  it('expands a macro in an expression', () => {
    expect(preprocess('#define N 7\nint x = N;')).toBe('\nint x = 7;');
  });

  it('expands a macro that refers to another macro', () => {
    const out = preprocess(
      '#define TWO 2\n#define FOUR (TWO*2)\nint x = FOUR;'
    );
    expect(out.trim()).toBe('int x = (2*2);');
  });

  it('accepts a valueless flag instead of hanging', () => {
    expect(preprocess('#define DEBUG\nint x = 1;').trim()).toBe('int x = 1;');
  });

  it('is not confused by the word appearing in a comment', () => {
    const out = preprocess('/* mentioning #define\n   in prose */\nint x = 1;');
    expect(out.trim().endsWith('int x = 1;')).toBe(true);
  });

  it('stops expanding after #undef', () => {
    expect(preprocess('#define N 7\n#undef N\nint N = 1;').trim()).toBe(
      'int N = 1;'
    );
  });
});

describe('textual substitution traps', () => {
  it('leaves macro names inside string literals alone', () => {
    expect(preprocess('#define N 7\nputs("N=%d");').trim()).toBe(
      'puts("N=%d");'
    );
  });

  it('leaves macro names inside longer identifiers alone', () => {
    expect(preprocess('#define N 7\nint Now = 1;').trim()).toBe('int Now = 1;');
  });

  it('leaves macro names inside comments alone', () => {
    expect(
      preprocess('#define N 7\n/* N is the size */ int x = N;').trim()
    ).toBe('/* N is the size */ int x = 7;');
  });

  it('leaves macro names inside character literals alone', () => {
    expect(preprocess("#define N 7\nchar c = 'N';").trim()).toBe(
      "char c = 'N';"
    );
  });
});

describe('function-like macros', () => {
  it('expands a call with an arbitrary argument', () => {
    expect(preprocess('#define SQ(x) ((x)*(x))\nint y = SQ(3);').trim()).toBe(
      'int y = ((3)*(3));'
    );
  });

  it('expands a call with several arguments', () => {
    expect(
      preprocess('#define ADD(a,b) ((a)+(b))\nint y = ADD(1,2);').trim()
    ).toBe('int y = ((1)+(2));');
  });

  it('keeps commas inside nested parentheses in one argument', () => {
    const out = preprocess('#define ID(x) (x)\nint y = ID(f(1,2));');
    expect(out.trim()).toBe('int y = (f(1,2));');
  });

  it('accepts a definition split over lines with a backslash', () => {
    const out = preprocess(
      '#define ADD(a,b) \\\n  ((a)+(b))\nint y = ADD(5,6);'
    );
    expect(out.split('\n').length).toBe(3); // line numbering preserved
    expect(out.trim()).toBe('int y = ((5)+(6));');
  });

  it('leaves the name alone when it is not called', () => {
    expect(preprocess('#define SQ(x) ((x)*(x))\nint SQ = 1;').trim()).toBe(
      'int SQ = 1;'
    );
  });

  it('does not recurse forever on a self-referential macro', () => {
    expect(preprocess('#define N (N+1)\nint x = N;').trim()).toBe(
      'int x = (N+1);'
    );
  });
});

describe('stringification and token pasting', () => {
  it('turns #param into a string literal of the raw argument', () => {
    expect(preprocess('#define STR(x) #x\nputs(STR(abc));').trim()).toBe(
      'puts("abc");'
    );
  });

  it('squeezes whitespace in the stringified argument', () => {
    expect(preprocess('#define STR(x) #x\nputs(STR( a   b ));').trim()).toBe(
      'puts("a b");'
    );
  });

  it('stringifies the argument unexpanded, as C does', () => {
    const out = preprocess('#define N 7\n#define STR(x) #x\nputs(STR(N));');
    expect(out.trim()).toBe('puts("N");');
  });

  it('escapes quotes and backslashes', () => {
    const out = preprocess('#define STR(x) #x\nputs(STR("a\\n"));');
    expect(out.trim()).toBe('puts("\\"a\\\\n\\"");');
  });

  it('pastes two operands into one token', () => {
    expect(preprocess('#define CAT(a,b) a##b\nint y = CAT(x,z);').trim()).toBe(
      'int y = xz;'
    );
  });

  it('pastes without expanding either operand first', () => {
    const out = preprocess(
      '#define N 7\n#define CAT(a,b) a##b\nint y = CAT(N,N);'
    );
    expect(out.trim()).toBe('int y = NN;');
  });

  it('expands the result of a paste when it names a macro', () => {
    const out = preprocess(
      '#define xy 4\n#define CAT(a,b) a##b\nint y = CAT(x,y);'
    );
    expect(out.trim()).toBe('int y = 4;');
  });

  it('defines nothing from a # that is not followed by a parameter', () => {
    // gcc refuses the definition, so the call is left as it was written.
    const processed = preprocessSource('#define HASH(x) # y\nint a = HASH(1);');
    expect(processed.code.trim()).toBe('int a = HASH(1);');
    expect(processed.errors).toEqual([
      {
        line: 1,
        column: 0,
        message: "'#' is not followed by a macro parameter",
      },
    ]);
  });

  it('keeps a # in an object-like macro, where it is only a token', () => {
    const processed = preprocessSource('#define HASH # y\nHASH');
    expect(processed.code.trim()).toBe('# y');
    expect(processed.errors).toEqual([]);
  });
});

describe('variadic macros', () => {
  it('passes every argument through __VA_ARGS__', () => {
    const out = preprocess(
      '#define LOG(...) printf(__VA_ARGS__)\nLOG("%d", 3);'
    );
    expect(out.trim()).toBe('printf("%d", 3);');
  });

  it('combines named parameters with the variable part', () => {
    const out = preprocess(
      '#define LOG(fmt, ...) printf(fmt, __VA_ARGS__)\nLOG("%d %d", 1, 2);'
    );
    expect(out.trim()).toBe('printf("%d %d", 1, 2);');
  });

  it('expands macros inside the variable arguments', () => {
    const out = preprocess(
      '#define N 7\n#define LOG(...) printf(__VA_ARGS__)\nLOG("%d", N);'
    );
    expect(out.trim()).toBe('printf("%d", 7);');
  });

  it('drops the comma of `, ##__VA_ARGS__` when nothing was passed', () => {
    const out = preprocess(
      '#define LOG(fmt, ...) printf(fmt, ##__VA_ARGS__)\nLOG("hi");'
    );
    expect(out.trim()).toBe('printf("hi");');
  });

  it('keeps the comma when variable arguments are present', () => {
    const out = preprocess(
      '#define LOG(fmt, ...) printf(fmt, ##__VA_ARGS__)\nLOG("%d", 3);'
    );
    expect(out.trim()).toBe('printf("%d", 3);');
  });

  it('stringifies the whole variable part', () => {
    const out = preprocess('#define SHOW(...) puts(#__VA_ARGS__)\nSHOW(a, b);');
    expect(out.trim()).toBe('puts("a, b");');
  });

  it('accepts a call with no variable arguments at all', () => {
    const out = preprocess('#define F(...) g(__VA_ARGS__)\nF();');
    expect(out.trim()).toBe('g();');
  });

  it('reads empty parentheses as one empty argument', () => {
    // 6.10.3p4 counts an argument of no tokens, so `LOG()` names `fmt`.
    const processed = preprocessSource(
      '#define LOG(fmt, ...) printf(fmt)\nLOG();'
    );
    expect(processed.code.trim()).toBe('printf();');
    expect(processed.errors).toEqual([]);
  });

  it('rejects too few arguments for the named parameters', () => {
    const processed = preprocessSource(
      '#define LOG(tag, fmt, ...) printf(tag fmt)\nLOG("a");'
    );
    expect(processed.code.trim()).toBe('LOG("a");');
    expect(processed.errors).toEqual([
      {
        line: 2,
        column: 0,
        message: 'macro "LOG" requires 3 arguments, but only 1 given',
      },
    ]);
  });

  it("names the variable part the way gcc's `args...` does", () => {
    const out = preprocess(
      '#define LOG(fmt, args...) printf(fmt, args)\nLOG("%d %d", 1, 2);'
    );
    expect(out.trim()).toBe('printf("%d %d", 1, 2);');
  });
});

describe('conditional directives', () => {
  it('keeps the taken branch and drops the other one', () => {
    const out = lines(
      '#define F 1\n#ifdef F\nint a = 1;\n#else\nint b = 2;\n#endif'
    );
    expect(out[2].trim()).toBe('int a = 1;');
    expect(out[4].trim()).toBe('');
  });

  it('honours #ifndef', () => {
    const out = lines('#define F 1\n#ifndef F\nint a = 1;\n#endif\nint b = 2;');
    expect(out[2].trim()).toBe('');
    expect(out[4].trim()).toBe('int b = 2;');
  });

  it('drops text that would not even parse under #if 0', () => {
    const out = lines('#if 0\nthis is not C ;;;\n#endif\nint x = 1;');
    expect(out[1].trim()).toBe('');
    expect(out[3].trim()).toBe('int x = 1;');
  });

  it('evaluates arithmetic and defined() in #if', () => {
    const out = lines(
      '#define N 3\n#if N > 2 && defined(N)\nint a = 1;\n#endif'
    );
    expect(out[2].trim()).toBe('int a = 1;');
  });

  it('takes the #elif branch when the first test fails', () => {
    const out = lines(
      '#if 0\nint a = 1;\n#elif 1\nint b = 2;\n#else\nint c = 3;\n#endif'
    );
    expect(out[1].trim()).toBe('');
    expect(out[3].trim()).toBe('int b = 2;');
    expect(out[5].trim()).toBe('');
  });

  it('keeps nested conditionals inside an excluded block excluded', () => {
    const out = lines('#if 0\n#if 1\nint a = 1;\n#endif\n#endif\nint b = 2;');
    expect(out[2].trim()).toBe('');
    expect(out[5].trim()).toBe('int b = 2;');
  });
});

/**
 * `#error` makes the program ill-formed (C11 6.10.5): gcc refuses it with the
 * directive's message. The pass dropped it like any other unknown directive,
 * and the program ran.
 */
describe('#error', () => {
  const shelf = `#include <stdio.h>
#define SHELF_SIZE 0
#if SHELF_SIZE < 1
#error "The shelf must hold at least one book"
#endif
int main(void) { printf("ran\\n"); return 0; }`;

  it('is reported where it is, with its message, in a group that is kept', () => {
    expect(preprocessSource(shelf).errors).toEqual([
      {
        line: 4,
        column: 0,
        message: '#error "The shelf must hold at least one book"',
      },
    ]);
    expect(
      preprocessSource('#if 0\n  #  error  never\n#endif\n  # error  now  ')
        .errors
    ).toEqual([{ line: 4, column: 2, message: '#error now' }]);
  });

  it('is not reported in a group that is skipped', () => {
    expect(
      preprocessSource(shelf.replace('SHELF_SIZE 0', 'SHELF_SIZE 3')).errors
    ).toEqual([]);
    expect(
      preprocessSource(
        '#ifdef MISSING\n#error a\n#elif 1\n#else\n#error b\n#endif'
      ).errors
    ).toEqual([]);
  });

  it('refuses the run as a compile error does', async () => {
    const errors = new PlivetCPP14Interpreter().checkSyntaxError(shelf);
    expect(
      errors.map(({ line, charPositionInLine, msg }) => [
        line,
        charPositionInLine,
        msg,
      ])
    ).toEqual([[4, 0, '#error "The shelf must hold at least one book"']]);
    const run = await exec(shelf);
    expect(run.output).toBe('');
    expect(run.response.debugState).toBe('Stop');
    expect(run.response.errors).toHaveLength(1);
    const kept = await exec(shelf.replace('SHELF_SIZE 0', 'SHELF_SIZE 3'));
    expect(kept.output).toBe('ran\n');
  });

  it('names the header it is in', async () => {
    const files = [
      {
        path: 'main.c',
        text: '#include "config.h"\nint main(void) {\n  return 0;\n}\n',
      },
      {
        path: 'config.h',
        text: '#ifndef LIMIT\n#error "define LIMIT"\n#endif\n',
      },
    ];
    const logged = console.log;
    console.log = () => undefined;
    let response: Response;
    try {
      response = await new Server().send({
        controlEvent: 'Exec',
        sourcecode: files[0].text,
        files,
        entry: 'main.c',
      });
    } finally {
      console.log = logged;
    }
    expect(response.debugState).toBe('Stop');
    expect(response.fileErrors).toEqual([
      {
        path: 'config.h',
        errors: [
          {
            line: 2,
            charPositionInLine: 0,
            msg: 'line 2:0 #error "define LIMIT"',
          },
        ],
      },
    ]);
  });
});

describe('line numbering', () => {
  it('keeps one output line per input line', () => {
    const code =
      '#include<stdio.h>\n#define N 3\n\nint main(){\n  return N;\n}';
    expect(preprocess(code).split('\n').length).toBe(code.split('\n').length);
  });

  it('puts the directive lines back as blanks', () => {
    const out = lines('#include<stdio.h>\nint x = 1;');
    expect(out[0]).toBe('');
    expect(out[1]).toBe('int x = 1;');
  });

  it('expands __LINE__ to the line it appears on', () => {
    expect(lines('int a = 1;\nint b = __LINE__;')[1]).toBe('int b = 2;');
  });
});

describe('local includes', () => {
  it('replaces an include with its header at the directive location', () => {
    const files = [
      {
        path: 'src/main.c',
        text: '#include "../include/values.h"\nint value = VALUE;',
      },
      {
        path: 'include/values.h',
        text: '#define VALUE 7\nint header_declaration;',
      },
      { path: 'unused.c', text: 'int unrelated;' },
    ];

    const output = preprocessFiles(files, 'src/main.c');

    expect(output).toContain('int header_declaration;\nint value = 7;');
    expect(output).not.toContain('#include');
    expect(output).not.toContain('int unrelated;');
  });

  it('expands nested headers and leaves cyclic includes finite', () => {
    const files = [
      { path: 'main.c', text: '#include "a.h"\nint value = VALUE;' },
      { path: 'a.h', text: '#include "b.h"' },
      { path: 'b.h', text: '#include "a.h"\n#define VALUE 9' },
    ];

    expect(preprocessFiles(files, 'main.c').trim()).toBe('int value = 9;');
  });
});

describe('expansion records for the editor', () => {
  const macros = (code: string) =>
    preprocessSource(code).expansions.filter((e) => e.kind === 'macro');
  const directives = (code: string) =>
    preprocessSource(code).expansions.filter((e) => e.kind === 'directive');

  it('locates a macro use in the source the user typed', () => {
    expect(macros('#define N 7\nint x = N;')).toEqual([
      {
        kind: 'macro',
        line: 2,
        column: 8,
        length: 1,
        name: 'N',
        text: '7',
        definedAt: 1,
      },
    ]);
  });

  it('covers the whole call of a function-like macro', () => {
    const found = macros('#define SQ(x) ((x)*(x))\nint y = SQ(3);');
    expect(found[0].column).toBe(8);
    expect(found[0].length).toBe('SQ(3)'.length);
    expect(found[0].text).toBe('((3)*(3))');
  });

  it('reports the fully expanded text of a nested macro', () => {
    const code = '#define A 2\n#define B (A*3)\nint x = B;';
    const uses = macros(code).filter((e) => e.line === 3);
    expect(uses.map((e) => [e.name, e.text])).toEqual([['B', '(2*3)']]);
  });

  it('records one entry per use, not per definition', () => {
    expect(
      macros('#define N 7\nint a = N, b = N;').map((e) => e.column)
    ).toEqual([8, 15]);
  });

  it('records the directive lines themselves, with what they did', () => {
    const found = directives('#define N 7\n#undef N\n#include<stdio.h>');
    expect(found.map((e) => [e.name, e.text])).toEqual([
      ['#define', 'N = 7'],
      ['#undef', 'N'],
      ['#include', '<stdio.h>'],
    ]);
  });

  it('describes a function-like definition with its parameters', () => {
    expect(directives('#define SQ(x) ((x)*(x))')[0].text).toBe(
      'SQ(x) = ((x)*(x))'
    );
    expect(directives('#define LOG(fmt, ...) printf(fmt)')[0].text).toBe(
      'LOG(fmt, ...) = printf(fmt)'
    );
  });

  it('says whether a conditional branch is compiled', () => {
    const code = '#define F 1\n#ifdef F\nint a = 1;\n#else\nint b = 2;\n#endif';
    expect(
      directives(code)
        .filter((e) => typeof e.taken !== 'undefined')
        .map((e) => [e.name, e.taken])
    ).toEqual([
      ['#ifdef', true],
      ['#else', false],
    ]);
  });

  it('marks directives inside skipped branches as inactive', () => {
    const code = [
      '#define TOUR_LEVEL 2',
      '#define ENABLE_CALLBACKS',
      '#undef ENABLE_CALLBACKS',
      '#ifdef ENABLE_CALLBACKS',
      '#define CALLBACKS_AVAILABLE 1',
      '#endif',
      '#if TOUR_LEVEL > 1 && defined(ENABLE_CALLBACKS)',
      '#define SELECTED_BONUS 5',
      '#elif TOUR_LEVEL == 1',
      '#define SELECTED_BONUS 2',
      '#else',
      '#define SELECTED_BONUS 0',
      '#endif',
    ].join('\n');

    expect(
      directives(code).map((directive) => [
        directive.line,
        directive.name,
        directive.active,
        directive.taken,
      ])
    ).toEqual([
      [1, '#define', true, undefined],
      [2, '#define', true, undefined],
      [3, '#undef', true, undefined],
      [4, '#ifdef', true, false],
      [5, '#define', false, undefined],
      [6, '#endif', true, undefined],
      [7, '#if', true, false],
      [8, '#define', false, undefined],
      [9, '#elif', true, false],
      [10, '#define', false, undefined],
      [11, '#else', true, true],
      [12, '#define', true, undefined],
      [13, '#endif', true, undefined],
    ]);
  });

  it('explains the macros named inside a #define body', () => {
    const code = '#define A 2\n#define B (A*3)';
    const inside = macros(code).filter((e) => e.line === 2);
    expect(inside.map((e) => [e.name, e.text, e.column])).toEqual([
      ['A', '2', 11],
    ]);
  });

  it('explains the macros named inside an #if expression', () => {
    const code = '#define LEVEL 2\n#if LEVEL > 1\nint a = 1;\n#endif';
    const inside = macros(code).filter((e) => e.line === 2);
    expect(inside.map((e) => [e.name, e.text])).toEqual([['LEVEL', '2']]);
  });

  it('does not treat the operand of defined() as a substitution', () => {
    const code = '#define N 7\n#if defined(N)\nint a = 1;\n#endif';
    expect(macros(code).filter((e) => e.line === 2)).toEqual([]);
  });

  it('keeps a macro defined over two lines anchored to its first line', () => {
    const code = '#define ADD(a,b) \\\n  ((a)+(b))\nint y = ADD(1,2);';
    expect(directives(code)[0].line).toBe(1);
    expect(macros(code).filter((e) => e.kind === 'macro')[0].definedAt).toBe(1);
  });

  it('reports lines a conditional excluded, with the directive that did it', () => {
    const code = '#define F 1\n#ifdef F\nint a = 1;\n#else\nint b = 2;\n#endif';
    const excluded = preprocessSource(code).expansions.filter(
      (e) => e.kind === 'excluded'
    );
    expect(excluded).toEqual([
      {
        kind: 'excluded',
        line: 5,
        column: 0,
        length: 'int b = 2;'.length,
        name: '#else',
        text: '',
      },
    ]);
  });

  it('does not report blank lines inside an excluded block', () => {
    const code = '#if 0\n\nint a = 1;\n#endif';
    const excluded = preprocessSource(code).expansions.filter(
      (e) => e.kind === 'excluded'
    );
    expect(excluded.map((e) => e.line)).toEqual([3]);
  });

  it('leaves the preprocessed text identical to preprocess()', () => {
    const code = '#define N 7\nint x = N;';
    expect(preprocessSource(code).code).toBe(preprocess(code));
  });
});

describe('preprocessed range mapping', () => {
  it('restores a short replacement to the complete macro name', () => {
    const code =
      '#define ITEM_COUNT 3\nfor (int i = 0; i < ITEM_COUNT; i += 1) {}';
    const processed = preprocessSource(code);
    const line = processed.code.split('\n')[1];
    const begin = line.indexOf('i <');
    const end = line.indexOf('3');

    expect(
      originalRange(
        {
          begin: { x: begin, y: 2 },
          end: { x: end, y: 2 },
        },
        processed.expansions
      )
    ).toEqual({
      begin: { x: begin, y: 2 },
      end: {
        x: code.split('\n')[1].indexOf('ITEM_COUNT') + 'ITEM_COUNT'.length - 1,
        y: 2,
      },
    });
  });

  it('undoes the accumulated drift after several replacements', () => {
    const code =
      '#define FIRST 1\n#define SECOND 2\nint n = FIRST + SECOND + n;';
    const processed = preprocessSource(code);
    const written = code.split('\n')[2];
    const replaced = processed.code.split('\n')[2];

    expect(
      originalRange(
        {
          begin: { x: replaced.indexOf('2'), y: 3 },
          end: { x: replaced.lastIndexOf('n'), y: 3 },
        },
        processed.expansions
      )
    ).toEqual({
      begin: { x: written.indexOf('SECOND'), y: 3 },
      end: { x: written.lastIndexOf('n'), y: 3 },
    });
  });
});

describe('edge cases and malformed input', () => {
  it('ignores a directive written inside a block comment', () => {
    const out = preprocess('/* #define N 7 */\nint x = N;');
    expect(out).toBe('/* #define N 7 */\nint x = N;');
  });

  it('drops comments from a macro body instead of pasting them at every use', () => {
    expect(preprocess('#define N 7 /* seven */\nint x = N;').trim()).toBe(
      'int x = 7;'
    );
  });

  it('keeps comment characters that are inside a string in the body', () => {
    expect(preprocess('#define S "a/*b*/c"\nputs(S);').trim()).toBe(
      'puts("a/*b*/c");'
    );
  });

  it('handles CRLF line endings', () => {
    expect(preprocess('#define N 7\r\nint x = N;\r\n')).toBe(
      '\nint x = 7;\r\n'
    );
  });

  it('expands a macro call that is split across lines', () => {
    // Where the call starts, with what follows its `)` left on its own line
    // and in its own column, so every later position is still the source's.
    const out = preprocess('#define ADD(a,b) ((a)+(b))\nint y = ADD(1,\n2);');
    expect(out).toBe('\nint y = ((1)+(2))\n  ;');
  });

  it('survives #endif without a matching #if', () => {
    expect(preprocess('#endif\nint x = 1;').trim()).toBe('int x = 1;');
  });

  it('survives #undef of a macro that was never defined', () => {
    expect(preprocess('#undef NOPE\nint x = 1;').trim()).toBe('int x = 1;');
  });

  it('treats an unparsable #if expression as false rather than throwing', () => {
    const out = preprocess('#if ?!\nint a = 1;\n#endif\nint b = 2;');
    expect(out.trim()).toBe('int b = 2;');
  });

  it('nests conditionals correctly', () => {
    const out = preprocess(
      '#if 1\n#if 0\nint a = 1;\n#endif\nint b = 2;\n#endif'
    );
    expect(out.trim()).toBe('int b = 2;');
  });

  it('leaves source with no directives untouched', () => {
    const code = 'int main() {\n  return 0;\n}';
    expect(preprocess(code)).toBe(code);
  });
});
