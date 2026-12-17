import { preprocess, preprocessSource } from '../src/interpreter/preprocess';
import { PlivetCPP14Interpreter } from '../src/interpreter/CPP14';
import { Response, Server } from '../src/core';
import { exec } from './library';

/**
 * What the preprocessor says about a program it cannot translate, and about
 * one it can but should not have to. All of it used to be silence: the pass
 * reported an `#error` and nothing else, so an `#if` nobody closed took the
 * rest of the file with it, `#defne` defined nothing, and a macro called
 * with one argument too few was a function nobody had declared.
 *
 * The sentences are gcc's.
 */

const MAIN = 'int main(void) { printf("ran\\n"); return 0; }';

const errors = (code: string): [number, number, string][] =>
  preprocessSource(code).errors.map(({ line, column, message }) => [
    line,
    column,
    message,
  ]);

const messages = (code: string): string[] =>
  preprocessSource(code).errors.map((error) => error.message);

const warnings = (code: string): [string, number, string][] =>
  preprocessSource(code).warnings.map(({ rule, line, message }) => [
    rule,
    line,
    message,
  ]);

const quiet = async <T>(work: () => Promise<T>): Promise<T> => {
  const logged = console.log;
  const errored = console.error;
  console.log = () => undefined;
  console.error = () => undefined;
  try {
    return await work();
  } finally {
    console.log = logged;
    console.error = errored;
  }
};

interface File {
  path: string;
  text: string;
}

/** What the editor is told about one tab of a program. */
const check = (files: File[], active = 'main.c'): Promise<Response> =>
  quiet(() =>
    new Server().send({
      controlEvent: 'SyntaxCheck',
      sourcecode: files.find((file) => file.path === active)?.text ?? '',
      files,
      entry: 'main.c',
      active,
    })
  );

/** What a refused start says, file by file. */
const refusal = async (files: File[]): Promise<string[]> => {
  const response = await quiet(() =>
    new Server().send({
      controlEvent: 'Exec',
      sourcecode: files[0].text,
      files,
      entry: 'main.c',
    })
  );
  expect(response.debugState).toBe('Stop');
  return (response.fileErrors ?? []).flatMap((file) =>
    file.errors.map(
      (error) =>
        `${file.path}:${error.line} ${error.msg.replace(/^line \d+:\d+ /, '')}`
    )
  );
};

describe('conditionals that are not closed', () => {
  it('reports an #if the file ends inside, where it began', () => {
    expect(errors(`#include <stdio.h>\n  #if 1\n${MAIN}`)).toEqual([
      [2, 2, 'unterminated #if'],
    ]);
    expect(messages(`#ifdef DEBUG\n${MAIN}`)).toEqual(['unterminated #ifdef']);
    expect(messages(`#ifndef GUARD_H\n#define GUARD_H\n${MAIN}`)).toEqual([
      'unterminated #ifndef',
    ]);
  });

  it('names the group the file ended in', () => {
    expect(errors('#if 0\nint a;\n#else\nint b;')).toEqual([
      [1, 0, 'unterminated #else'],
    ]);
    expect(errors('#if 0\n#elif 1\nint b;')).toEqual([
      [1, 0, 'unterminated #elif'],
    ]);
  });

  it('reports every one that is open, outermost first', () => {
    expect(errors('#if 1\n#ifdef X\n#if 2\n#endif')).toEqual([
      [1, 0, 'unterminated #if'],
      [2, 0, 'unterminated #ifdef'],
    ]);
  });

  it('refuses the run instead of losing main to the group', async () => {
    // The `#ifdef` is false and nothing closes it, so `main` was excluded
    // with the rest of the file and the start failed on a missing entry.
    const run = await exec(`#include <stdio.h>\nint g;\n#ifdef NOPE\n${MAIN}`);
    expect(run.response.debugState).toBe('Stop');
    expect(run.response.errors.map((error) => error.msg)).toEqual([
      'line 3:0 unterminated #ifdef',
    ]);
  });

  it('ends a conditional with the file that opened it', async () => {
    // One composed unit, read file by file: the header's `#if` does not
    // reach into `main.c`, and `main.c` cannot close it.
    expect(
      await refusal([
        { path: 'main.c', text: `#include "a.h"\n${MAIN}\n#endif\n` },
        { path: 'a.h', text: '#include <stdio.h>\n#if 0\nint hidden;\n' },
      ])
    ).toEqual(['a.h:2 unterminated #if', 'main.c:3 #endif without #if']);
  });
});

describe('conditionals that were never opened', () => {
  it('reports #else, #elif and #endif without an #if', () => {
    expect(errors(`#endif\n${MAIN}`)).toEqual([[1, 0, '#endif without #if']]);
    expect(errors(`#else\n${MAIN}`)).toEqual([[1, 0, '#else without #if']]);
    expect(errors(`#elif 1\n${MAIN}`)).toEqual([[1, 0, '#elif without #if']]);
  });

  it('reports a second #else, and an #elif after one', () => {
    expect(errors('#if 0\n#else\n#else\n#endif')).toEqual([
      [3, 0, '#else after #else'],
    ]);
    expect(errors('#if 0\n#else\n#elif 1\n#endif')).toEqual([
      [3, 0, '#elif after #else'],
    ]);
  });

  it('keeps what follows the stray directive', () => {
    expect(preprocess('#endif\nint x = 1;').trim()).toBe('int x = 1;');
    // A group after a second `#else` is skipped, as gcc skips it.
    expect(
      preprocess('#if 1\nint a;\n#else\nint b;\n#else\nint c;\n#endif').trim()
    ).toBe('int a;');
  });
});

describe('directives that do not exist', () => {
  it('reports one, with the directive it was probably meant to be', () => {
    expect(errors(`#defne N 3\n${MAIN}`)).toEqual([
      [1, 0, 'invalid preprocessing directive #defne; did you mean #define?'],
    ]);
    expect(messages('#inclde <stdio.h>')).toEqual([
      'invalid preprocessing directive #inclde; did you mean #include?',
    ]);
    expect(messages('#if 1\n#elseif 0\n#endif')).toEqual([
      'invalid preprocessing directive #elseif; did you mean #elif?',
    ]);
    expect(messages('#DEFINE N 3')).toEqual([
      'invalid preprocessing directive #DEFINE; did you mean #define?',
    ]);
  });

  it('suggests nothing for a word that is near no directive', () => {
    expect(messages('#foo bar')).toEqual([
      'invalid preprocessing directive #foo',
    ]);
    expect(messages('#!x')).toEqual(['invalid preprocessing directive #!x']);
  });

  it('says nothing in a group that is skipped', () => {
    expect(messages('#if 0\n#defne N 3\n#endif')).toEqual([]);
  });

  it('accepts the null directive, a line marker and the ones it drops', () => {
    expect(
      messages('#\n# 12 "main.c"\n#pragma once\n#line 40\n#ident "v1"')
    ).toEqual([]);
  });

  it('refuses the run that used to fail on the name it never defined', async () => {
    const run = await exec(
      '#include <stdio.h>\n#defne N 3\nint main(void) { printf("%d\\n", N); return 0; }'
    );
    expect(run.response.debugState).toBe('Stop');
    expect(run.runtime).toEqual([]);
    expect(run.response.errors.map((error) => error.msg)).toEqual([
      'line 2:0 invalid preprocessing directive #defne; did you mean #define?',
    ]);
  });
});

describe('macro calls with the wrong arguments', () => {
  const add = '#define ADD(a, b) ((a) + (b))\n';

  it('reports too few and too many, at the call', () => {
    expect(errors(`${add}int x = ADD(1);`)).toEqual([
      [2, 8, 'macro "ADD" requires 2 arguments, but only 1 given'],
    ]);
    expect(errors(`${add}int x = ADD(1, 2, 3);`)).toEqual([
      [2, 8, 'macro "ADD" passed 3 arguments, but takes just 2'],
    ]);
    expect(messages(`${add}int x = ADD();`)).toEqual([
      'macro "ADD" requires 2 arguments, but only 1 given',
    ]);
    expect(messages('#define NOW() 1\nint x = NOW(2);')).toEqual([
      'macro "NOW" passed 1 arguments, but takes just 0',
    ]);
  });

  it('leaves the call as it was written', () => {
    expect(preprocess(`${add}int x = ADD(1);`).trim()).toBe('int x = ADD(1);');
  });

  it('accepts what the parameters allow', () => {
    expect(
      messages(
        `${add}#define ONE(x) x\n#define NOW() 1\n` +
          'int x = ADD(1, 2) + ONE() + NOW() + ADD((1, 2), 3);'
      )
    ).toEqual([]);
  });

  it('reports a call inside another macro at the use that reaches it', () => {
    expect(errors(`${add}#define BAD ADD(1)\nint y;\nint x = BAD;`)).toEqual([
      [4, 8, 'macro "ADD" requires 2 arguments, but only 1 given'],
    ]);
    // Defined and never used is nothing to report, in gcc either.
    expect(errors(`${add}#define BAD ADD(1)\n#define USE BAD\n`)).toEqual([]);
  });

  it('reports a call the file ends inside', () => {
    expect(errors(`${add}int x = ADD(1, 2;\nint y;`)).toEqual([
      [2, 8, 'unterminated argument list invoking macro "ADD"'],
    ]);
  });

  it('refuses the run that used to report an undeclared function', async () => {
    const run = await exec(
      `#include <stdio.h>\n${add}int main(void) { return ADD(1); }`
    );
    expect(run.response.debugState).toBe('Stop');
    expect(run.response.errors.map((error) => error.msg)).toEqual([
      'line 3:24 macro "ADD" requires 2 arguments, but only 1 given',
    ]);
  });

  it('reports a macro from a header in the file that calls it', async () => {
    expect(
      await refusal([
        {
          path: 'main.c',
          text: '#include "a.h"\nint main(void) { return ADD(1); }\n',
        },
        { path: 'a.h', text: add },
      ])
    ).toEqual(['main.c:2 macro "ADD" requires 2 arguments, but only 1 given']);
  });
});

describe('macro calls over several lines', () => {
  const add = '#define ADD(a, b) ((a) + (b))\n';

  it('expands the call where it starts and keeps every line', () => {
    const processed = preprocessSource(
      `${add}int x = ADD(1, // one\n            2); int y = ADD(3, 4);\nint z;`
    );
    expect(processed.errors).toEqual([]);
    expect(processed.code.split('\n')).toEqual([
      '',
      'int x = ((1) + (2))',
      '              ; int y = ((3) + (4));',
      'int z;',
    ]);
  });

  it('records the call on the line it starts on, and what follows where it is', () => {
    const macros = preprocessSource(
      `${add}int x = ADD(1,\n            2); int y = ADD(3, 4);`
    ).expansions.filter((expansion) => expansion.kind === 'macro');
    expect(
      macros.map(({ line, column, length, text }) => [
        line,
        column,
        length,
        text,
      ])
    ).toEqual([
      [2, 8, 6, '((1) + (2))'],
      [3, 24, 9, '((3) + (4))'],
    ]);
  });

  it('reads comments and blank lines between the arguments as space', () => {
    expect(
      preprocess(`${add}int x = ADD(\n  1, /* one\n  still one */\n\n  2\n);`)
    ).toBe('\nint x = ((1) + (2))\n\n\n\n\n ;');
  });

  it('finds the parenthesis on the line below the name', () => {
    expect(preprocess(`${add}int x = ADD\n  (1, 2);`)).toBe(
      '\nint x = ((1) + (2))\n        ;'
    );
    // A name that is not called is still only a name.
    expect(preprocess(`${add}void *f = ADD\n;`)).toBe('\nvoid *f = ADD\n;');
  });

  it('runs the program', async () => {
    const run = await exec(`#include <stdio.h>
#define ADD(a, b) ((a) + (b))
int main(void)
{
	int x = ADD(1,
	            2);
	printf("%d\\n", x);
	return 0;
}`);
    expect(run.response.errors).toEqual([]);
    expect(run.output).toBe('3\n');
  });
});

describe('#if expressions that are not constant expressions', () => {
  const said = (expression: string): string[] =>
    messages(`#if ${expression}\n#endif`);

  it('reports what is missing', () => {
    expect(messages('#if\n#endif')).toEqual(['#if with no expression']);
    expect(messages('#if 0\n#elif\n#endif')).toEqual([
      '#elif with no expression',
    ]);
    expect(said('(1')).toEqual(["missing ')' in expression"]);
    expect(said('1)')).toEqual(["missing '(' in expression"]);
    expect(said('()')).toEqual(["missing expression between '(' and ')'"]);
    expect(said('1 +')).toEqual(["operator '+' has no right operand"]);
    expect(said('* 2')).toEqual(["operator '*' has no left operand"]);
    expect(said('1 ? 2')).toEqual(["'?' without following ':'"]);
    expect(said('1 : 2')).toEqual(["':' without preceding '?'"]);
  });

  it('reports what does not belong', () => {
    expect(said('1.5')).toEqual([
      'floating constant in preprocessor expression',
    ]);
    expect(said('"x"')).toEqual([
      'token ""x"" is not valid in preprocessor expressions',
    ]);
    expect(said('X = 1')).toEqual([
      'token "=" is not valid in preprocessor expressions',
    ]);
    expect(said('3 3')).toEqual(['missing binary operator before token "3"']);
    expect(said('7up')).toEqual(['invalid suffix "up" on integer constant']);
    // What an undefined function-like macro looks like to `#if`.
    expect(said('AT_LEAST(2)')).toEqual([
      'missing binary operator before token "("',
    ]);
  });

  it('reports a division by zero that is evaluated, and only then', () => {
    expect(said('1 / 0')).toEqual(['division by zero in #if']);
    expect(said('1 % 0')).toEqual(['division by zero in #if']);
    expect(said('0 && 1 / 0')).toEqual([]);
    expect(said('1 || 1 / 0')).toEqual([]);
    expect(said('1 ? 2 : 1 / 0')).toEqual([]);
  });

  it('reports a defined that names nothing', () => {
    expect(said('defined')).toEqual([
      'operator "defined" requires an identifier',
    ]);
    expect(said('defined(3)')).toEqual([
      'operator "defined" requires an identifier',
    ]);
    expect(said('defined(X')).toEqual(['missing \')\' after "defined"']);
  });

  it('skips the group, as gcc does, instead of choosing by accident', () => {
    // `1 / 0` counted as zero and quietly took the `#else`.
    const processed = preprocessSource(
      '#if 1 / 0\nint a;\n#else\nint b;\n#endif'
    );
    expect(processed.code.trim()).toBe('int b;');
    expect(processed.errors).toHaveLength(1);
  });

  it('is not evaluated where nothing depends on it', () => {
    expect(messages('#if 0\n#if 1 +\n#endif\n#endif')).toEqual([]);
    expect(messages('#if 1\n#elif 1 +\n#endif')).toEqual([]);
  });

  it('reads comments, character constants, ?: and the comma', () => {
    const kept = (expression: string): boolean =>
      preprocess(`#if ${expression}\nyes\n#endif`).includes('yes');
    expect(messages("#if 'a' == 97 /* a */ // yes\n#endif // done")).toEqual(
      []
    );
    expect(kept("'a' == 97 /* a */ // yes")).toBe(true);
    expect(kept("'\\n' == 10 && '\\0' == 0 && '\\x41' == 'A'")).toBe(true);
    expect(kept('1 ? 0 : 1')).toBe(false);
    expect(kept('0 ? 0 : 2 ? 3 : 0')).toBe(true);
    expect(kept('(0, 1)')).toBe(true);
    expect(kept('0b101 == 5')).toBe(true);
    expect(kept('defined X || (defined(__LINE__) && !defined Y)')).toBe(true);
  });
});

describe('the macros the language predefines', () => {
  it('defines __STDC__, __STDC_VERSION__ and __STDC_HOSTED__', () => {
    expect(
      preprocess(
        'int a = __STDC__ + __STDC_HOSTED__;\nlong v = __STDC_VERSION__;'
      )
    ).toBe('int a = 1 + 1;\nlong v = 201112L;');
  });

  it('keeps a group that asks for C99 or later', async () => {
    // Undefined, the name compared as zero and `main` was left out.
    const run = await exec(
      `#include <stdio.h>\n#if __STDC_VERSION__ >= 199901L && defined(__STDC__)\n${MAIN}\n#endif`
    );
    expect(run.response.errors).toEqual([]);
    expect(run.output).toBe('ran\n');
  });
});

describe('definitions that are not definitions', () => {
  it('reports a name that is missing or is not one', () => {
    expect(errors('#define')).toEqual([
      [1, 0, 'no macro name given in #define directive'],
    ]);
    expect(messages('#undef')).toEqual([
      'no macro name given in #undef directive',
    ]);
    expect(messages('#ifdef\n#endif')).toEqual([
      'no macro name given in #ifdef directive',
    ]);
    expect(messages('#ifndef\n#endif')).toEqual([
      'no macro name given in #ifndef directive',
    ]);
    expect(messages('#define 3 x')).toEqual([
      'macro names must be identifiers',
    ]);
    expect(messages('#ifdef 3\n#endif')).toEqual([
      'macro names must be identifiers',
    ]);
    expect(messages('#define defined 1')).toEqual([
      '"defined" cannot be used as a macro name',
    ]);
  });

  it('skips an #ifndef that names nothing, as gcc does', () => {
    expect(preprocess('#ifndef\nint a;\n#endif\nint b;').trim()).toBe('int b;');
  });

  it('reports a parameter list that is not one', () => {
    const said = (list: string): string[] => messages(`#define F(${list}`);
    expect(said('a')).toEqual(["expected ')' before end of line"]);
    expect(said('a,')).toEqual(['expected parameter name before end of line']);
    expect(said('1) x')).toEqual(['expected parameter name, found "1"']);
    expect(said('a b) x')).toEqual(["expected ',' or ')', found \"b\""]);
    expect(said('a,) x')).toEqual(['expected parameter name, found ")"']);
    expect(said(',a) x')).toEqual(['expected parameter name, found ","']);
    expect(said('a, a) a')).toEqual(['duplicate macro parameter "a"']);
    expect(said('..., a) a')).toEqual(['expected \')\' after "..."']);
  });

  it('defines nothing from a directive it refuses', () => {
    expect(preprocess('#define F(a, a) a\nint x = F(1, 2);').trim()).toBe(
      'int x = F(1, 2);'
    );
    // What was there before stays.
    expect(preprocess('#define N 1\n#define N(\nint x = N;').trim()).toBe(
      'int x = 1;'
    );
  });

  it('reports a ## with nothing on one side of it', () => {
    const message = "'##' cannot appear at either end of a macro expansion";
    expect(messages('#define P(x) ## x')).toEqual([message]);
    expect(messages('#define P(x) x ##')).toEqual([message]);
    expect(messages('#define P ## x')).toEqual([message]);
    expect(messages('#define S "a ## b"\n#define P(x) a ## x ## b')).toEqual(
      []
    );
  });

  it('reports a literal the replacement list never closes', () => {
    expect(messages('#define S "abc\nconst char *s = S;')).toEqual([
      'missing terminating " character',
    ]);
    expect(messages("#define C 'a\nchar c = C;")).toEqual([
      "missing terminating ' character",
    ]);
    expect(messages('#define S "a\\"b" \'\\\'\'')).toEqual([]);
  });

  it('refuses the run a broken definition used to break later', async () => {
    const run = await exec(
      '#include <stdio.h>\n#define S "abc\nint main(void) { const char *s = S; return 0; }'
    );
    expect(run.response.errors.map((error) => error.msg)).toEqual([
      'line 2:0 missing terminating " character',
    ]);
  });
});

describe('pasting what does not make a token', () => {
  it('reports the two tokens, at the call', () => {
    expect(errors('#define P(a, b) a ## b\nint x = P(1, +);')).toEqual([
      [2, 8, 'pasting "1" and "+" does not give a valid preprocessing token'],
    ]);
    expect(messages('#define P(a) a ## (\nint x = P(f) 1);')).toEqual([
      'pasting "f" and "(" does not give a valid preprocessing token',
    ]);
  });

  it('accepts what does', () => {
    expect(
      messages(
        '#define P(a, b) a ## b\n' +
          'int P(x, y) = P(1, 2) P(<, <) P(-, >) P(1, e3) P(L, "w") P(, z) P(z, );\n' +
          '#define LOG(fmt, ...) printf(fmt, ##__VA_ARGS__)\nLOG("a"); LOG("%d", 1);'
      )
    ).toEqual([]);
  });
});

describe('#include of what nobody has', () => {
  const said = (include: string): string[] =>
    messages(`#include ${include}\n${MAIN}`);

  it('reports a header the standard library does not have', () => {
    expect(errors(`#include <nosuch.h>\n${MAIN}`)).toEqual([
      [1, 0, 'nosuch.h: No such file or directory'],
    ]);
    expect(said('<unistd.h>')).toEqual(['unistd.h: No such file or directory']);
  });

  it('accepts every header the standard library has, in either form', () => {
    expect(
      messages(
        [
          '<assert.h>',
          '<ctype.h>',
          '<errno.h>',
          '<float.h>',
          '<inttypes.h>',
          '<limits.h>',
          '<math.h>',
          '<stdarg.h>',
          '<stdbool.h>',
          '<stddef.h>',
          '<stdint.h>',
          '<stdio.h>',
          '<stdlib.h>',
          '<string.h>',
          '<time.h>',
          '"stdlib.h"',
        ]
          .map((header) => `#include ${header}`)
          .join('\n')
      )
    ).toEqual([]);
  });

  it('reports a directive that names no file', () => {
    const expects = '#include expects "FILENAME" or <FILENAME>';
    expect(messages(`#include\n${MAIN}`)).toEqual([expects]);
    expect(said('stdio.h')).toEqual([expects]);
    expect(said('<stdio.h')).toEqual([expects]);
    expect(said('<>')).toEqual(['empty filename in #include']);
    expect(said('""')).toEqual(['empty filename in #include']);
  });

  it('expands a name that stands for the file', () => {
    expect(messages('#define IO <stdio.h>\n#include IO')).toEqual([]);
    expect(messages('#define IO <nosuch.h>\n#include IO')).toEqual([
      'nosuch.h: No such file or directory',
    ]);
  });

  it('says nothing in a group that is skipped', () => {
    expect(messages('#if 0\n#include <nosuch.h>\n#endif')).toEqual([]);
  });

  it('takes a quoted name on trust where nobody said which files there are', () => {
    expect(said('"shelf.h"')).toEqual([]);
  });

  it('looks for a quoted name among the files of the program', async () => {
    const files = [
      {
        path: 'main.c',
        text: `#include <stdio.h>\n#include "inc/a.h"\n#include "inc/nope.h"\n${MAIN}\n`,
      },
      // Beside the file that includes it, which is where C looks first.
      { path: 'inc/a.h', text: '#include "b.h"\nint a;\n' },
      { path: 'inc/b.h', text: 'int b;\n' },
    ];
    expect(await refusal(files)).toEqual([
      'main.c:3 inc/nope.h: No such file or directory',
    ]);
    expect((await check(files)).errors.map((error) => error.msg)).toEqual([
      'line 3:0 inc/nope.h: No such file or directory',
    ]);
  });

  it('does not find a file of the program between angle brackets', async () => {
    expect(
      await refusal([
        {
          path: 'main.c',
          text: `#include <stdio.h>\n#include <a.h>\n${MAIN}\n`,
        },
        { path: 'a.h', text: 'int a;\n' },
      ])
    ).toEqual(['main.c:2 a.h: No such file or directory']);
  });

  it('refuses the run', async () => {
    const run = await exec(`#include <stdio.h>\n#include "missing.h"\n${MAIN}`);
    expect(run.response.debugState).toBe('Stop');
    expect(run.response.errors.map((error) => error.msg)).toEqual([
      'line 2:0 missing.h: No such file or directory',
    ]);
  });
});

describe('comments and literals that never end', () => {
  it('reports a comment the file ends inside, where it opened', () => {
    expect(errors(`int a;\n  /* never closed\n${MAIN}`)).toEqual([
      [2, 2, 'unterminated comment'],
    ]);
    expect(errors('#define N 1 /* never closed\nint a;')).toEqual([
      [1, 12, 'unterminated comment'],
    ]);
    expect(messages('/* closed */ int a; // /* not a comment')).toEqual([]);
  });

  it('reads a comment a directive opens and a later line closes', () => {
    const processed = preprocessSource(
      '#define N 1 /* one\n  still the comment */ + 2\nint x = N;'
    );
    expect(processed.errors).toEqual([]);
    // The comment is one space, between the two the directive wrote.
    expect(processed.code).toBe('\n\nint x = 1   + 2;');
  });

  it('reports a literal its line does not close', () => {
    expect(errors('int main(void) {\n  const char *s = "abc;\n}')).toEqual([
      [2, 18, 'missing terminating " character'],
    ]);
    expect(messages("char c = 'a;")).toEqual([
      "missing terminating ' character",
    ]);
    expect(messages("char *s = \"it's\"; char c = '\"'; // don't")).toEqual([]);
  });

  it('says nothing where no literal is read', () => {
    expect(messages("#if 0\ndon't\n#endif\n/* don't */\n#error don't")).toEqual(
      ["#error don't"]
    );
    // A `\` at the end of a line carries a literal on to the next one.
    expect(messages('char *s = "abc\\\ndef";')).toEqual([]);
  });
});

describe('what is said and translated anyway', () => {
  it('raises #warning with its message', () => {
    expect(warnings(`#warning check the size\n${MAIN}`)).toEqual([
      ['warning-directive', 1, '#warning check the size'],
    ]);
    expect(warnings('#if 0\n#warning never\n#endif')).toEqual([]);
    expect(messages('#warning check the size')).toEqual([]);
  });

  it('raises a macro defined again as something else', () => {
    expect(warnings('#define N 1\n#define N 2\nint x = N;')).toEqual([
      [
        'macro-redefined',
        2,
        '"N" redefined: it already has a different definition, which this ' +
          'one replaces from here on',
      ],
    ]);
    expect(preprocess('#define N 1\n#define N 2\nint x = N;').trim()).toBe(
      'int x = 2;'
    );
  });

  it('accepts the same definition twice, and one after an #undef', () => {
    expect(
      warnings(
        '#define N (1 + 2)\n#define N (1  +  2)\n#define F(a) a\n#define F(a) a\n' +
          '#undef N\n#define N 4\n#define true 1\n#define false 0'
      )
    ).toEqual([]);
    expect(warnings('#define F(a) a\n#define F(b) b')[0][0]).toBe(
      'macro-redefined'
    );
  });

  it('raises text after a directive that takes none', () => {
    expect(warnings('#if 1\n#else junk\n#endif DEBUG')).toEqual([
      ['extra-tokens', 2, 'extra tokens at end of #else directive'],
      ['extra-tokens', 3, 'extra tokens at end of #endif directive'],
    ]);
    expect(warnings('#ifdef A B\n#endif\n#undef A B')).toEqual([
      ['extra-tokens', 1, 'extra tokens at end of #ifdef directive'],
      ['extra-tokens', 3, 'extra tokens at end of #undef directive'],
    ]);
    expect(
      warnings(
        '#if 1\n#else // not taken\n#endif /* DEBUG */\n#undef A // gone'
      )
    ).toEqual([]);
  });

  it('raises __VA_ARGS__ in a macro that has no variable part', () => {
    expect(warnings('#define F(a) __VA_ARGS__')).toEqual([
      [
        'va-args',
        1,
        '__VA_ARGS__ can only appear in the expansion of a C99 variadic macro',
      ],
    ]);
    expect(warnings('#define F(...) g(__VA_ARGS__)')).toEqual([]);
  });

  it('reaches the editor as lint on the directive, and the program runs', async () => {
    const code = `#include <stdio.h>\n  #warning check the size\n${MAIN}`;
    const response = await check([{ path: 'main.c', text: code }]);
    expect(response.errors).toEqual([]);
    expect(response.lints).toEqual([
      {
        rule: 'warning-directive',
        severity: 'warning',
        message: '#warning check the size',
        line: 2,
        column: 2,
        endLine: 2,
        endColumn: 25,
      },
    ]);
    expect((await exec(code)).output).toBe('ran\n');
  });
});

describe('a file checked on its own', () => {
  const files = [
    {
      path: 'main.c',
      text:
        '#include "config.h"\n#ifndef LIMIT\n#error "define LIMIT"\n#endif\n' +
        '#if AT_LEAST(2)\nint enough;\n#endif\n#include IO\n' +
        'int main(void) { return LIMIT - 3; }\n',
    },
    {
      path: 'config.h',
      text:
        '#ifndef CONFIG_H\n#define CONFIG_H\n#define LIMIT 3\n' +
        '#define AT_LEAST(n) (LIMIT >= (n))\n#define IO <stdio.h>\n' +
        'extern int configured;\n#endif\n',
    },
  ];

  it('is read with what the headers it includes define', async () => {
    // Read alone, `LIMIT` was undefined and the `#error` its header is there
    // to prevent was reported in the tab; so would the `#if` be now, whose
    // operand is only an expression once `AT_LEAST` is a macro.
    const response = await check(files);
    expect(response.errors).toEqual([]);
    expect(response.programErrors).toEqual([]);
  });

  it('reports the header that is at fault in the header', async () => {
    const broken = [
      files[0],
      { path: 'config.h', text: `${files[1].text}#if 1\n` },
    ];
    expect((await check(broken)).errors).toEqual([]);
    expect(
      (await check(broken, 'config.h')).errors.map((error) => error.msg)
    ).toEqual(['line 8:0 unterminated #if']);
    expect(await refusal(broken)).toEqual(['config.h:8 unterminated #if']);
  });

  it('is not confused by headers that include each other', async () => {
    const response = await check([
      {
        path: 'main.c',
        text: '#include "a.h"\nint main(void) { return A + B; }\n',
      },
      { path: 'a.h', text: '#include "b.h"\n#define A 1\n' },
      { path: 'b.h', text: '#include "a.h"\n#define B 2\n' },
    ]);
    expect(response.errors).toEqual([]);
  });

  it('warns about redefining what a header defined', async () => {
    const response = await check([
      {
        path: 'main.c',
        text: '#include "a.h"\n#define A 2\nint main(void) { return A; }\n',
      },
      { path: 'a.h', text: '#define A 1\n' },
    ]);
    expect((response.lints ?? []).map((lint) => lint.rule)).toEqual([
      'macro-redefined',
    ]);
  });
});

describe('a file that declares nothing', () => {
  // What is left of a header of macros once the preprocessor has read it is
  // blank lines and its comment, and the grammar wanted a declaration: the
  // tab of `log.h` said "unexpected end of file" on the line after its last.
  const LOG_H =
    '/* log.h: the logging macro. */\n#ifndef LOG_H\n#define LOG_H\n' +
    '#include <stdio.h>\n#ifdef DEBUG\n' +
    '#define LOG(...) do { printf(__VA_ARGS__); } while (0)\n#else\n' +
    '#define LOG(...) do { } while (0)\n#endif\n#endif\n';
  const MAIN_C =
    '#define DEBUG\n#include "log.h"\n' +
    'int main(void)\n{\n\tLOG("ran\\n");\n\treturn 0;\n}\n';

  it('is not refused where it is a header of macros', async () => {
    const files = [
      { path: 'main.c', text: MAIN_C },
      { path: 'log.h', text: LOG_H },
    ];
    for (const active of ['main.c', 'log.h']) {
      const response = await check(files, active);
      expect(response.errors).toEqual([]);
      expect(response.programErrors).toEqual([]);
    }
    expect(
      (await exec(MAIN_C.replace('#include "log.h"\n', LOG_H))).output
    ).toBe('ran\n');
  });

  it('has no main to run where it is the program', async () => {
    // What ld says of it, and no longer a syntax error on its last line.
    for (const text of ['', '/* nothing yet */\n', '#define LIMIT 3\n']) {
      const files = [{ path: 'main.c', text }];
      expect((await check(files)).errors).toEqual([]);
      expect(await refusal(files)).toEqual([
        expect.stringMatching(/^main\.c:1 undefined reference to 'main'/),
      ]);
    }
  });
});

describe('the syntax check', () => {
  it('says what the preprocessor refused before what the parser did', () => {
    const errors = new PlivetCPP14Interpreter().checkSyntaxError(
      '#define ADD(a, b) ((a) + (b))\nint main(void) { return ADD(1, 2; }'
    );
    expect(errors.map(({ line, msg }) => [line, msg])).toEqual([
      [2, 'unterminated argument list invoking macro "ADD"'],
      [2, "expected ',' or ')' before ';'"],
    ]);
  });
});
