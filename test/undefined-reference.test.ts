import { Response, Server } from '../src/core';

/**
 * What a linker refuses: a name that is used and that nothing defines, and
 * a program with no `main`.
 *
 * Both were marked and run. A call of a function with a prototype and no
 * body was reached, printed nothing and the run reported success; a program
 * without `main` threw "No entry point" out of Start, which a reader saw as
 * buttons that did nothing. gcc translates every file of such a program and
 * ld makes no binary of them, so they are refused before a run begins, in
 * ld's words: `undefined reference to 'calculate'`.
 *
 * What is refused has to be wrong, so most of this is about what is not an
 * undefined reference: a library function declared by hand, a name that a
 * parameter or a member has as well, a declaration nothing uses.
 */

interface File {
  path: string;
  text: string;
}

const quiet = async <T>(work: () => Promise<T> | T): Promise<T> => {
  const logged = console.log;
  const errored = console.error;
  const asserted = console.assert;
  console.log = () => undefined;
  console.error = () => undefined;
  // The engine asserts where it runs a library call it has no model of.
  console.assert = () => undefined;
  try {
    return await work();
  } finally {
    console.log = logged;
    console.error = errored;
    console.assert = asserted;
  }
};

const one = (text: string): File[] => [{ path: 'main.c', text }];

/** What the check says, as `main.c:3 [rule] sentence`. */
const found = async (files: File[]): Promise<string[]> => {
  const response = await quiet(() =>
    new Server().send({
      controlEvent: 'SyntaxCheck',
      sourcecode: files[0].text,
      files,
      entry: 'main.c',
      active: 'main.c',
    })
  );
  expect(response.errors).toEqual([]);
  expect(response.programErrors).toEqual([]);
  return (response.programLints ?? []).flatMap((file) =>
    file.lints.map((lint) => {
      expect(lint.severity).toBe('error');
      return `${file.path}:${lint.line} [${lint.rule}] ${lint.message}`;
    })
  );
};

/** What a refused start says, as `main.c:3 sentence`; nothing if it starts. */
const refused = async (
  files: File[],
  controlEvent: 'Start' | 'Exec' = 'Start'
): Promise<string[]> => {
  const response = await quiet(() =>
    new Server().send({
      controlEvent,
      sourcecode: files[0].text,
      files,
      entry: 'main.c',
    })
  );
  if (response.debugState !== 'Stop') {
    return [];
  }
  return (response.fileErrors ?? []).flatMap((file) =>
    file.errors.map((error) => `${file.path}:${error.line} ${error.msg}`)
  );
};

/** What the program prints when it is let run. */
const output = async (files: File[]): Promise<string> => {
  const server = new Server();
  const finished = new Promise<Response>((resolve) => {
    server.onRunEvent = (_event, response) => resolve(response);
  });
  const response = await quiet(async () => {
    const started = await server.send({
      controlEvent: 'Exec',
      sourcecode: files[0].text,
      files,
      entry: 'main.c',
    });
    return started.debugState === 'Executing' ? finished : started;
  });
  expect(response.fileErrors).toBeUndefined();
  return response.output;
};

const NO_FUNCTION =
  'but no file of the program defines it. A declaration gives a function ' +
  'its type; the definition is the body that runs. Write the definition, ' +
  'or add the file that has it.';

const NO_OBJECT =
  'but no file of the program defines it. extern says only that the ' +
  'object exists somewhere: one .c file has to define it, without extern.';

describe('a name that is declared, used and never defined', () => {
  const CALL = one(
    '#include <stdio.h>\nint calculate(int n);\nint main(void) { printf("%d\\n", calculate(3)); return 0; }\n'
  );
  const SAID =
    "undefined reference to 'calculate': calculate is declared on line 2 " +
    `and called here, ${NO_FUNCTION}`;

  it('is marked at the call, in the words of the linker', async () => {
    expect(await found(CALL)).toEqual([
      `main.c:3 [undefinedReference] ${SAID}`,
    ]);
  });

  it.each(['Start', 'Exec'] as const)('refuses %s', async (controlEvent) => {
    // It ran to the call, printed nothing and ended as a run that worked.
    expect(await refused(CALL, controlEvent)).toEqual([`main.c:3 ${SAID}`]);
  });

  it('names the line of the header that declares it', async () => {
    // The header is composed above `main.c`, so the tree's line is not the
    // header's own only by luck of its being first.
    const files = [
      {
        path: 'main.c',
        text: '#include <stdio.h>\n#include "book.h"\nint main(void) { printf("%d\\n", reading_minutes(10, 2)); return 0; }\n',
      },
      { path: 'notes.h', text: '/* notes */\n\n\n' },
      {
        path: 'book.h',
        text: '#ifndef BOOK_H\n#define BOOK_H\n\n\nint reading_minutes(int pages, int rate);\n#endif\n',
      },
      { path: 'book.c', text: '#include "book.h"\n' },
    ];
    expect(await refused(files)).toEqual([
      "main.c:3 undefined reference to 'reading_minutes': reading_minutes " +
        `is declared on line 5 of book.h and called here, ${NO_FUNCTION}`,
    ]);
  });

  it('runs once the function has its body', async () => {
    const files = [
      ...CALL,
      { path: 'calculate.c', text: 'int calculate(int n) { return n + 1; }\n' },
    ];
    expect(await found(files)).toEqual([]);
    expect(await output(files)).toBe('4\n');
  });

  it('is a reference when the function is named and not called', async () => {
    expect(
      await refused(
        one(
          'int helper(int n);\nint main(void) { int (*f)(int) = helper; return f(2); }\n'
        )
      )
    ).toEqual([
      "main.c:2 undefined reference to 'helper': helper is declared on " +
        `line 1 and used here, ${NO_FUNCTION}`,
    ]);
  });

  it('is an object that is only ever declared extern', async () => {
    // It printed 0.
    expect(
      await refused(
        one(
          '#include <stdio.h>\nextern int limit;\nint main(void) { printf("%d\\n", limit); return 0; }\n'
        )
      )
    ).toEqual([
      "main.c:3 undefined reference to 'limit': limit is declared on line " +
        `2 and used here, ${NO_OBJECT}`,
    ]);
  });

  it('is said once for a name, at its first use', async () => {
    expect(
      await found(
        one(
          'int calculate(int n);\nint twice(void) { return calculate(1) + calculate(2); }\nint main(void) { return calculate(3) + twice(); }\n'
        )
      )
    ).toEqual([
      "main.c:2 [undefinedReference] undefined reference to 'calculate': " +
        `calculate is declared on line 1 and called here, ${NO_FUNCTION}`,
    ]);
  });

  it('is not said of a declaration that nothing uses', async () => {
    // The linker is never asked for either of them.
    const files = one(
      '#include <stdio.h>\nextern int limit;\nint unused(int n);\nint main(void) { printf("ok\\n"); return 0; }\n'
    );
    expect(await found(files)).toEqual([]);
    expect(await output(files)).toBe('ok\n');
  });
});

describe('a definition the linker cannot reach', () => {
  const MAIN = {
    path: 'main.c',
    text: '#include <stdio.h>\nint pick(void);\nint main(void) { printf("%d\\n", pick()); return 0; }\n',
  };

  it('is static in another file', async () => {
    // The files are run as one program, where `pick` is in reach: it
    // printed 2.
    const files = [
      MAIN,
      { path: 'helper.c', text: 'static int pick(void) { return 2; }\n' },
    ];
    for (const controlEvent of ['Start', 'Exec'] as const) {
      expect(await refused(files, controlEvent)).toEqual([
        "main.c:3 undefined reference to 'pick': pick is declared on line " +
          '2 and called here, but its definition on line 1 of helper.c is ' +
          'static: a static function belongs to the file that defines it, ' +
          'and no other file can call it. Remove static from the ' +
          'definition to share it.',
      ]);
    }
  });

  it('is in a header that nothing includes', async () => {
    expect(
      await refused([
        MAIN,
        { path: 'unused.h', text: 'int pick(void) { return 2; }\n' },
      ])
    ).toEqual([
      "main.c:3 undefined reference to 'pick': pick is declared on line 2 " +
        'and called here, but its definition on line 1 of unused.h is in a ' +
        'file that nothing includes, so no compiler reads it. Move the ' +
        'definition into a .c file, or include unused.h.',
    ]);
  });

  it('is reached when it is static in a header each file reads', async () => {
    const files = [
      {
        path: 'main.c',
        text: '#include <stdio.h>\n#include "util.h"\nint helper(void);\nint main(void) { printf("%d\\n", twice(2) + helper()); return 0; }\n',
      },
      {
        path: 'util.h',
        text: '#ifndef UTIL_H\n#define UTIL_H\nstatic int twice(int n);\nstatic int twice(int n) { return n * 2; }\n#endif\n',
      },
      {
        path: 'helper.c',
        text: '#include "util.h"\nint helper(void) { return twice(1); }\n',
      },
    ];
    expect(await found(files)).toEqual([]);
    expect(await output(files)).toBe('6\n');
  });

  it('is asked for by every file that reads the use', async () => {
    // `wrapped` is in a header, so `main.c` calls `pick` as well, and only
    // `helper.c` has one.
    const files = [
      {
        path: 'main.c',
        text: '#include "util.h"\nint main(void) { return wrapped(); }\n',
      },
      {
        path: 'util.h',
        text: '#ifndef UTIL_H\n#define UTIL_H\nint pick(void);\nstatic int wrapped(void) { return pick(); }\n#endif\n',
      },
      {
        path: 'helper.c',
        text: '#include "util.h"\nstatic int pick(void) { return 2; }\nint other(void) { return wrapped(); }\n',
      },
    ];
    expect(await refused(files)).toEqual([
      "util.h:4 undefined reference to 'pick': pick is declared on line 3 " +
        'and called here, but its definition on line 2 of helper.c is ' +
        'static: a static function belongs to the file that defines it, ' +
        'and no other file can call it. Remove static from the definition ' +
        'to share it.',
    ]);
  });

  const USES = {
    path: 'main.c',
    text: '#include <stdio.h>\nextern int count;\nint main(void) { printf("%d\\n", count); return 0; }\n',
  };

  it('reaches an object another file defines', async () => {
    expect(
      await output([USES, { path: 'state.c', text: 'int count = 7;\n' }])
    ).toBe('7\n');
    // A tentative definition is one: `int count;` with no value.
    expect(
      await output([USES, { path: 'state.c', text: 'int count;\n' }])
    ).toBe('0\n');
  });

  it('does not reach an object that is static in another file', async () => {
    expect(
      await refused([
        USES,
        {
          path: 'state.c',
          text: 'static int count = 4;\nint peek(void) { return count; }\n',
        },
      ])
    ).toEqual([
      "main.c:3 undefined reference to 'count': count is declared on line " +
        '2 and used here, but its definition on line 1 of state.c is ' +
        'static: a static object belongs to the file that defines it, and ' +
        'no other file can use it. Remove static from the definition to ' +
        'share it.',
    ]);
  });
});

/**
 * A program that links must not be refused. Each of these was either
 * reported before the rule refused anything, or would be by a rule that
 * read every use of a name as a use of the function.
 */
describe('what is not an undefined reference', () => {
  it.each([
    [
      'abs, declared by hand instead of with stdlib.h',
      '#include <stdio.h>\nint abs(int n);\nint main(void) { printf("%d\\n", abs(-3)); return 0; }\n',
      '3\n',
    ],
    [
      'a program that declares its library functions by hand',
      'int printf(const char *format, ...);\nunsigned long strlen(const char *s);\nvoid *malloc(unsigned long n);\nvoid free(void *p);\ndouble sqrt(double x);\nint main(void) { char *p = malloc(4); free(p); printf("%lu %f\\n", strlen("abc"), sqrt(4.0)); return 0; }\n',
      '3 2.000000\n',
    ],
    [
      'a call through a parameter named like a prototype',
      '#include <stdio.h>\nint op(int n);\nint twice(int n) { return n * 2; }\nint apply(int (*op)(int), int v) { return op(v); }\nint main(void) { printf("%d\\n", apply(twice, 2)); return 0; }\n',
      '4\n',
    ],
    [
      'a call through a local pointer named like a prototype',
      '#include <stdio.h>\nint op(int n);\nint twice(int n) { return n * 2; }\nint main(void) { int (*op)(int) = twice; printf("%d\\n", op(2)); return 0; }\n',
      '4\n',
    ],
    [
      'a call through a member named like a prototype',
      '#include <stdio.h>\nint run(int n);\nint twice(int n) { return n * 2; }\nstruct ops { int (*run)(int); };\nint main(void) { struct ops r = { twice }; printf("%d\\n", r.run(2)); return 0; }\n',
      '4\n',
    ],
    [
      'a parameter named like an extern object',
      '#include <stdio.h>\nextern int limit;\nint clamp(int value, int limit) { return value > limit ? limit : value; }\nint main(void) { printf("%d\\n", clamp(9, 4)); return 0; }\n',
      '4\n',
    ],
    [
      'a function defined after it is called',
      '#include <stdio.h>\nint fact(int n);\nint main(void) { printf("%d\\n", fact(4)); return 0; }\nint fact(int n) { return n < 2 ? 1 : n * fact(n - 1); }\n',
      '24\n',
    ],
    [
      'a function handed to qsort by name',
      '#include <stdio.h>\n#include <stdlib.h>\nint cmp(const void *a, const void *b);\nint main(void) { int v[3] = {3, 1, 2}; qsort(v, 3, sizeof v[0], cmp); printf("%d\\n", v[0]); return 0; }\nint cmp(const void *a, const void *b) { return *(const int *)a - *(const int *)b; }\n',
      '1\n',
    ],
  ])('links %s', async (_what, text, printed) => {
    const files = one(text);
    expect(await found(files)).toEqual([]);
    expect(await output(files)).toBe(printed);
  });

  it('leaves a library function the interpreter lacks to the run', async () => {
    // libc defines `getenv`, so "undefined reference" would be false.
    const files = one(
      'char *getenv(const char *name);\nint main(void) { return getenv("HOME") != 0; }\n'
    );
    expect(await found(files)).toEqual([]);
    expect(await refused(files)).toEqual([]);
  });

  it('does not ask for what sizeof reads, or for what libc defines', async () => {
    const files = one(
      'extern char **environ;\nextern int table[4];\nint main(void) { return environ != 0 && sizeof table == 16; }\n'
    );
    expect(await found(files)).toEqual([]);
    expect(await refused(files)).toEqual([]);
  });
});

describe('a program with no main', () => {
  const SAID =
    "undefined reference to 'main': this program defines no `main`. " +
    'Program startup calls `main`, so there is nothing to run. Define ' +
    '`int main(void)` in one .c file.';

  it.each(['Start', 'Exec'] as const)('refuses %s', async (controlEvent) => {
    // "No entry point in Program()" was thrown out of the request.
    const files = one('int helper(void) { return 1; }\n');
    expect(await found(files)).toEqual([`main.c:1 [noEntryPoint] ${SAID}`]);
    expect(await refused(files, controlEvent)).toEqual([`main.c:1 ${SAID}`]);
  });

  it.each([
    ['a structure', 'struct point { int x; int y; };\n'],
    ['an object', 'int count;\n'],
    ['a typedef', 'typedef int count_t;\n'],
    // Read as an empty file by the time it is parsed: no tree is made.
    ['an enumeration', 'enum color { RED, GREEN };\n'],
  ])('is a file that holds only %s', async (_what, text) => {
    const files = one(text);
    expect(await found(files)).toEqual([`main.c:1 [noEntryPoint] ${SAID}`]);
    for (const controlEvent of ['Start', 'Exec'] as const) {
      expect(await refused(files, controlEvent)).toEqual([`main.c:1 ${SAID}`]);
    }
  });

  it('is a main that is only declared, and is marked there', async () => {
    const files = one('int helper(void) { return 1; }\n\nint main(void);\n');
    expect(await refused(files)).toEqual([`main.c:3 ${SAID}`]);
  });

  it('is a main in a header that nothing includes', async () => {
    expect(
      await refused([
        { path: 'main.c', text: 'int helper(void) { return 1; }\n' },
        { path: 'app.h', text: 'int main(void) { return 0; }\n' },
      ])
    ).toEqual([`main.c:1 ${SAID}`]);
  });

  it('is said in the file the program starts in', async () => {
    // The header is composed first and defines first; a reader who is sent
    // to `util.h` is told nothing about where `main` belongs.
    expect(
      await refused([
        {
          path: 'main.c',
          text: '/* the entry */\n#include "util.h"\n\nint helper(void) { return twice(2); }\n',
        },
        {
          path: 'util.h',
          text: '#ifndef UTIL_H\n#define UTIL_H\nstatic int twice(int n) { return n * 2; }\n#endif\n',
        },
      ])
    ).toEqual([`main.c:4 ${SAID}`]);
  });

  it.each([
    ['another .c file', 'int helper(void) { return 1; }\n'],
    [
      'the entry, taking arguments',
      'int main(int argc, char *argv[]) { return argc - 1; }\n',
    ],
    ['the entry, returning nothing', 'void main() { }\n'],
  ])('finds main in %s', async (_where, text) => {
    const files = [
      { path: 'main.c', text },
      ...(text.includes('main')
        ? []
        : [
            {
              path: 'app.c',
              text: 'int helper(void);\nint main(void) { return helper(); }\n',
            },
          ]),
    ];
    expect(await found(files)).toEqual([]);
    expect(await refused(files)).toEqual([]);
  });

  it('is an empty editor', async () => {
    // The grammar wanted a declaration, and said "unexpected end of file"
    // of an editor with nothing in it. A file may declare nothing - a
    // header of macros does - so what is wrong here is what ld says.
    expect(await refused(one(''))).toEqual([`main.c:1 ${SAID}`]);
  });
});
