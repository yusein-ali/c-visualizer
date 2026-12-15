import { Response, Server } from '../src/core';
import { defaultProgram } from '../src/defaultProgram';
import { PlivetCPP14Interpreter } from '../src/interpreter/CPP14';
import { readingsOf } from '../src/interpreter/preprocess';

/**
 * A definition that is only multiple because the preprocessor reads it more
 * than once.
 *
 * The program that is checked is composed - every file once, headers first,
 * each `#include "point.h"` dropped because the header is there already -
 * so a header without an include guard that `main.c` includes twice was one
 * `struct point`, and a header that defines `int limit = 10;` for two `.c`
 * files was one `limit`. gcc refuses the first (redefinition of 'struct
 * point') and the linker the second (multiple definition of 'limit'), and
 * nothing was said about either.
 *
 * The sentences begin with gcc's and ld's. They are rule
 * `multipleDefinition`, which refuses the run: the composed program would
 * run, and the program a compiler is given makes no binary.
 */

const RULE = 'multipleDefinition';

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
  // The engine asserts as it runs a program with two definitions of a name.
  console.assert = () => undefined;
  try {
    return await work();
  } finally {
    console.log = logged;
    console.error = errored;
    console.assert = asserted;
  }
};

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

/** `point.h:1:7 redefinition of 'struct point'`: where, and gcc's part of it. */
const found = async (files: File[], active = 'main.c'): Promise<string[]> => {
  const response = await check(files, active);
  expect(response.errors).toEqual([]);
  expect(response.programErrors).toEqual([]);
  return (response.programLints ?? []).flatMap((file) =>
    file.lints
      .filter((lint) => lint.rule === RULE)
      .map((lint) => {
        expect(lint.severity).toBe('error');
        return `${file.path}:${lint.line}:${lint.column} ${
          lint.message.split(':')[0]
        }`;
      })
  );
};

/** What a refused start says, file by file: `point.h:1 redefinition of ...`. */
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
    file.errors.map(
      (error) => `${file.path}:${error.line} ${error.msg.split(':')[0]}`
    )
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

/** The whole sentence said at one place. */
const said = async (files: File[], at: string): Promise<string> => {
  const response = await check(files);
  for (const file of response.programLints ?? []) {
    for (const lint of file.lints) {
      if (`${file.path}:${lint.line}` === at && lint.rule === RULE) {
        return lint.message;
      }
    }
  }
  throw new Error(`nothing is said at ${at}`);
};

const MAIN = 'int main(void) { struct point p = {1, 2}; return p.x; }\n';

const POINT = 'struct point { int x; int y; };\n';

const GUARDED = `#ifndef POINT_H
#define POINT_H
${POINT}#endif
`;

describe('what a translation unit reads', () => {
  const read = (files: File[], unit = 'main.c') =>
    readingsOf(files, unit).map((reading) => ({
      path: reading.path,
      via: reading.via.map((include) => `${include.path}:${include.line}`),
      kept: Array.from(reading.kept.keys()),
    }));

  it('is its own file, and a header once for every #include of it', () => {
    expect(
      read([
        {
          path: 'main.c',
          text: `#include "point.h"\n#include "point.h"\n${MAIN}`,
        },
        { path: 'point.h', text: POINT },
      ])
    ).toEqual([
      // The trailing newline is a last, empty line, and it is kept too.
      { path: 'main.c', via: [], kept: [3, 4] },
      { path: 'point.h', via: ['main.c:1'], kept: [1, 2] },
      { path: 'point.h', via: ['main.c:2'], kept: [1, 2] },
    ]);
  });

  it('keeps nothing of a second reading that an include guard is around', () => {
    const readings = read([
      {
        path: 'main.c',
        text: `#include "point.h"\n#include "point.h"\n${MAIN}`,
      },
      { path: 'point.h', text: GUARDED },
    ]);
    expect(readings[1]).toEqual({
      path: 'point.h',
      via: ['main.c:1'],
      kept: [3, 5],
    });
    // Only the empty line after the `#endif`, which is outside the guard.
    expect(readings[2]).toEqual({
      path: 'point.h',
      via: ['main.c:2'],
      kept: [5],
    });
  });

  it('does not read a `#pragma once` file again', () => {
    expect(
      read([
        {
          path: 'main.c',
          text: `#include "point.h"\n#include "point.h"\n${MAIN}`,
        },
        { path: 'point.h', text: `#pragma once\n${POINT}` },
      ]).map((reading) => reading.path)
    ).toEqual(['main.c', 'point.h']);
  });

  it('follows a header into the headers it includes, and says the way', () => {
    expect(
      read([
        { path: 'main.c', text: `#include "shape.h"\n${MAIN}` },
        { path: 'geo/point.h', text: POINT },
        { path: 'shape.h', text: '\n#include "geo/point.h"\n' },
      ]).map((reading) => reading.via)
    ).toEqual([[], ['main.c:1'], ['main.c:1', 'shape.h:2']]);
  });

  it('reads with the macros the unit has defined by then', () => {
    const [, first, second] = read([
      {
        path: 'main.c',
        text: `#include "point.h"\n#define QUIET\n#include "point.h"\n${MAIN}`,
      },
      { path: 'point.h', text: `#ifndef QUIET\n${POINT}#endif` },
    ]);
    expect(first.kept).toEqual([2]);
    expect(second.kept).toEqual([]);
  });

  it('stops at a header that includes itself', () => {
    expect(
      read([
        { path: 'main.c', text: `#include "point.h"\n${MAIN}` },
        { path: 'point.h', text: `#include "point.h"\n${POINT}` },
      ]).map((reading) => reading.path)
    ).toEqual(['main.c', 'point.h']);
  });

  it('is nothing for a file the program does not have', () => {
    expect(read([{ path: 'main.c', text: MAIN }], 'other.c')).toEqual([]);
  });
});

describe('a header without an include guard, included twice', () => {
  const header = `struct point { int x; int y; };
enum color { RED, GREEN };
enum { LOW, HIGH };
typedef struct { int a; } Pair;
int limit = 10;
static int hidden = 1;
int twice(int n) { return n * 2; }
typedef int Number;
int count;
extern int shared;
int proto(int n);
#define SIZE 3
`;
  const files = [
    { path: 'main.c', text: `#include "point.h"\n#include "point.h"\n${MAIN}` },
    { path: 'point.h', text: header },
  ];

  it("redefines what one unit may define once, each said in gcc's words", async () => {
    expect(await found(files)).toEqual([
      "point.h:1:7 redefinition of 'struct point'",
      "point.h:2:5 redeclaration of 'enum color'",
      "point.h:3:7 redeclaration of enumerator 'LOW'",
      "point.h:4:26 conflicting types for 'Pair'",
      "point.h:5:4 redefinition of 'limit'",
      "point.h:6:11 redefinition of 'hidden'",
      "point.h:7:4 redefinition of 'twice'",
      'main.c:2:0 this reads point.h into main.c again',
    ]);
  });

  it('leaves alone what may be repeated', async () => {
    // A typedef of a named type, a tentative definition, a declaration, a
    // prototype and a macro defined the same way again (C11 6.7p3, 6.9.2p2,
    // 6.10.3p2).
    const lines = (await found(files)).map((one) => one.split(':')[1]);
    expect(lines).not.toEqual(expect.arrayContaining(['8']));
    expect(lines).not.toEqual(expect.arrayContaining(['9']));
    expect(lines).not.toEqual(expect.arrayContaining(['10']));
    expect(lines).not.toEqual(expect.arrayContaining(['11']));
    expect(lines).not.toEqual(expect.arrayContaining(['12']));
  });

  it('says which #includes read it, and what keeps the second out', async () => {
    expect(await said(files, 'point.h:1')).toBe(
      "redefinition of 'struct point': main.c reads point.h twice, at " +
        'main.c:1 and main.c:2, and nothing in point.h keeps the second ' +
        'reading out. Give it an include guard: #ifndef POINT_H and ' +
        '#define POINT_H at its top, #endif at its end.'
    );
  });

  it('says so on the #include that reads it again, over the whole directive', async () => {
    const response = await check(files);
    const [include] = (response.programLints ?? [])
      .filter((file) => file.path === 'main.c')
      .flatMap((file) => file.lints);
    expect(include).toMatchObject({
      rule: RULE,
      line: 2,
      column: 0,
      endLine: 2,
      endColumn: '#include "point.h"'.length,
    });
    expect(include.message).toBe(
      'this reads point.h into main.c again: it was already read at ' +
        'main.c:1, and nothing in point.h keeps a second reading out, so ' +
        "'struct point', 'enum color', 'LOW' and 4 more are defined again. " +
        'Give point.h an include guard.'
    );
  });

  it('is found whichever tab the check is asked about', async () => {
    expect(await found(files, 'point.h')).toEqual(await found(files));
  });

  it.each(['Start', 'Exec'] as const)(
    'refuses %s, in the header and at the #include',
    async (controlEvent) => {
      expect(await refused(files, controlEvent)).toEqual([
        "point.h:1 redefinition of 'struct point'",
        "point.h:2 redeclaration of 'enum color'",
        "point.h:3 redeclaration of enumerator 'LOW'",
        "point.h:4 conflicting types for 'Pair'",
        "point.h:5 redefinition of 'limit'",
        "point.h:6 redefinition of 'hidden'",
        "point.h:7 redefinition of 'twice'",
        'main.c:2 this reads point.h into main.c again',
      ]);
    }
  );

  it('runs once the header has its guard', async () => {
    const guarded = files.map((file) =>
      file.path === 'point.h'
        ? {
            ...file,
            text: `#ifndef POINT_H\n#define POINT_H\n${header}#endif\n`,
          }
        : file
    );
    expect(await refused(guarded)).toEqual([]);
  });
});

describe('a header read twice by one unit', () => {
  it('is fine with an include guard', async () => {
    expect(
      await found([
        {
          path: 'main.c',
          text: `#include "point.h"\n#include "point.h"\n${MAIN}`,
        },
        { path: 'point.h', text: GUARDED },
      ])
    ).toEqual([]);
  });

  it('is fine with `#pragma once`', async () => {
    expect(
      await found([
        {
          path: 'main.c',
          text: `#include "point.h"\n#include "point.h"\n${MAIN}`,
        },
        { path: 'point.h', text: `#pragma once\n${POINT}` },
      ])
    ).toEqual([]);
  });

  it('is not, with a guard that tests one name and defines another', async () => {
    expect(
      await found([
        {
          path: 'main.c',
          text: `#include "point.h"\n#include "point.h"\n${MAIN}`,
        },
        {
          path: 'point.h',
          text: `#ifndef POINT_H\n#define POINT_HH\n${POINT}#endif\n`,
        },
      ])
    ).toEqual([
      "point.h:3:7 redefinition of 'struct point'",
      'main.c:2:0 this reads point.h into main.c again',
    ]);
  });

  it('is read the second time through another header', async () => {
    const files = [
      {
        path: 'main.c',
        text: `#include <stdio.h>\n#include "shape.h"\n#include "point.h"\n${MAIN}`,
      },
      { path: 'point.h', text: POINT },
      {
        path: 'shape.h',
        text: '#ifndef SHAPE_H\n#define SHAPE_H\n#include "point.h"\nstruct shape { struct point at; };\n#endif\n',
      },
    ];
    expect(await found(files)).toEqual([
      "point.h:1:7 redefinition of 'struct point'",
      'main.c:3:0 this reads point.h into main.c again',
    ]);
    expect(await said(files, 'point.h:1')).toContain(
      'main.c reads point.h twice, at shape.h:3 (included from main.c:2) ' +
        'and main.c:3,'
    );
    expect(await said(files, 'main.c:3')).toContain(
      'it was already read at shape.h:3 (included from main.c:2)'
    );
  });

  it('is said at every #include after the first', async () => {
    const files = [
      {
        path: 'main.c',
        text: `#include "a.h"\n#include "b.h"\n#include "point.h"\n${MAIN}`,
      },
      { path: 'point.h', text: POINT },
      { path: 'a.h', text: '#include "point.h"\n' },
      { path: 'b.h', text: '#include "point.h"\n' },
    ];
    expect(await found(files)).toEqual([
      "point.h:1:7 redefinition of 'struct point'",
      'main.c:2:0 this reads point.h into main.c again, through b.h',
      'main.c:3:0 this reads point.h into main.c again',
    ]);
    expect(await said(files, 'point.h:1')).toContain(
      'main.c reads point.h three times, at a.h:1 (included from ' +
        'main.c:1), b.h:1 (included from main.c:2) and main.c:3, and ' +
        'nothing in point.h keeps the later readings out.'
    );
  });

  it('keeps only what the unit has not switched off by then', async () => {
    expect(
      await found([
        {
          path: 'main.c',
          text: `#include "point.h"\n#define QUIET\n#include "point.h"\n${MAIN}`,
        },
        { path: 'point.h', text: `#ifndef QUIET\n${POINT}#endif\n` },
      ])
    ).toEqual([]);
  });

  it('is found where the tag is written, under a macro that spells the keyword', async () => {
    expect(
      await found([
        {
          path: 'main.c',
          text: `#include "point.h"\n#include "point.h"\n${MAIN}`,
        },
        {
          path: 'point.h',
          text: '#define RECORD struct\nRECORD point { int x; int y; };\n',
        },
      ])
    ).toEqual([
      "point.h:2:7 redefinition of 'struct point'",
      'main.c:2:0 this reads point.h into main.c again',
    ]);
  });
});

describe('a header that defines, read by two units', () => {
  const files = [
    {
      path: 'main.c',
      text: '#include "util.h"\nint helper(void);\nint main(void) { return twice(helper()); }\n',
    },
    {
      path: 'util.h',
      text: `#ifndef UTIL_H
#define UTIL_H
int limit = 10;
int count;
int twice(int n) { return n * 2; }
static int hidden = 2;
static inline int thrice(int n) { return n * 3; }
inline int fast(int n) { return n; }
struct point { int x; };
enum color { RED };
typedef struct { int a; } Pair;
extern int shared;
int proto(int n);
#endif
`,
    },
    {
      path: 'helper.c',
      text: '#include "util.h"\nint helper(void) { return twice(limit); }\n',
    },
  ];

  it('defines each object and function with external linkage twice', async () => {
    // And nothing else: what is `static` or `inline`, a type, an enumerator
    // and a declaration belong to each unit that reads them.
    expect(await found(files)).toEqual([
      "util.h:3:4 multiple definition of 'limit'",
      "util.h:4:4 multiple definition of 'count'",
      "util.h:5:4 multiple definition of 'twice'",
    ]);
  });

  it('says which units, and where the definition belongs', async () => {
    expect(await said(files, 'util.h:3')).toBe(
      "multiple definition of 'limit': main.c and helper.c each read this " +
        'definition from util.h, so each of them defines limit, and a ' +
        'program may define an object with external linkage only once. ' +
        'Declare it in util.h with extern and define it in one .c file.'
    );
    expect(await said(files, 'util.h:5')).toContain(
      'a program may define a function with external linkage only once. ' +
        'Keep its prototype in util.h and move the body to one .c file.'
    );
  });

  it('refuses the run, as the linker refuses the program', async () => {
    expect(await refused(files, 'Exec')).toEqual([
      "util.h:3 multiple definition of 'limit'",
      "util.h:4 multiple definition of 'count'",
      "util.h:5 multiple definition of 'twice'",
    ]);
  });

  it("is one unit's business when only one includes it", async () => {
    expect(
      await found(
        files.map((file) =>
          file.path === 'helper.c'
            ? { ...file, text: 'int helper(void) { return 2; }\n' }
            : file
        )
      )
    ).toEqual([]);
  });

  it("is the compiler's refusal first, where one unit has it twice", async () => {
    expect(
      await found([
        {
          path: 'main.c',
          text: '#include "util.h"\n#include "util.h"\nint helper(void);\nint main(void) { return twice(helper()); }\n',
        },
        { path: 'util.h', text: 'int twice(int n) { return n * 2; }\n' },
        {
          path: 'helper.c',
          text: '#include "util.h"\nint helper(void) { return twice(2); }\n',
        },
      ])
    ).toEqual([
      "util.h:1:4 redefinition of 'twice'",
      'main.c:2:0 this reads util.h into main.c again',
    ]);
  });
});

describe('a .c file that another includes', () => {
  it('is defined by both: on its own, and where it is included', async () => {
    const files = [
      {
        path: 'main.c',
        text: '#include "helper.c"\nint main(void) { return helper(); }\n',
      },
      { path: 'helper.c', text: 'int helper(void) { return 3; }\n' },
    ];
    expect(await found(files)).toEqual([
      "helper.c:1:4 multiple definition of 'helper'",
    ]);
    expect(await said(files, 'helper.c:1')).toBe(
      "multiple definition of 'helper': helper.c is compiled as a file of " +
        'its own and main.c reads it with #include as well, so each of ' +
        'them defines helper, and a program may define a function with ' +
        'external linkage only once. Include a header that declares helper ' +
        'instead of the file that defines it.'
    );
    expect(await refused(files)).toEqual([
      "helper.c:1 multiple definition of 'helper'",
    ]);
  });
});

/**
 * The definitions the composed program has two of. A compiler refuses two
 * it finds in one program, and those refuse the run; two it keeps apart
 * are C, and are marked for what they are here - one name - and run.
 */
describe('a function or an object written twice', () => {
  /** `main.c:3 [multipleDefinition] The function ...` for both rules. */
  const written = async (files: File[]): Promise<string[]> => {
    const response = await check(files);
    return (response.programLints ?? []).flatMap((file) =>
      file.lints
        .filter((lint) => /Definition$/.test(lint.rule))
        .map(
          (lint) => `${file.path}:${lint.line} [${lint.rule}] ${lint.message}`
        )
    );
  };

  const guard = {
    path: 'limits.h',
    text: '#ifndef LIMITS_H\n#define LIMITS_H\n#define LOW 1\n#define HIGH 9\n#endif\n',
  };

  it('is refused in one file, and names the line of that file', async () => {
    // The header is composed above `main.c`, whose second line is the
    // program's seventh: the message said line 7.
    const files = [
      {
        path: 'main.c',
        text: '#include "limits.h"\nint twice(int n) { return n * 2; }\nint twice(int n) { return n + HIGH; }\nint level = LOW;\nint level = HIGH;\nint main(void) { return twice(level); }\n',
      },
      guard,
    ];
    expect(await written(files)).toEqual([
      'main.c:3 [multipleDefinition] The function `twice` is defined more ' +
        'than once; the first definition is on line 2. Only one definition ' +
        'with that identifier is permitted here.',
      'main.c:5 [multipleDefinition] The object `level` is defined more ' +
        'than once; the first definition is on line 4. Only one definition ' +
        'with that identifier is permitted here.',
    ]);
    expect(await refused(files)).toEqual([
      'main.c:3 The function `twice` is defined more than once; the first ' +
        'definition is on line 2. Only one definition with that identifier ' +
        'is permitted here.',
      'main.c:5 The object `level` is defined more than once; the first ' +
        'definition is on line 4. Only one definition with that identifier ' +
        'is permitted here.',
    ]);
  });

  it('is refused in two files that both give it external linkage', async () => {
    const files = [
      {
        path: 'main.c',
        text: 'int helper(void);\nint twice(int n) { return n * 2; }\nint main(void) { return twice(helper()); }\n',
      },
      {
        path: 'helper.c',
        text: 'int twice(int n) { return n + n; }\nint helper(void) { return twice(1); }\n',
      },
    ];
    expect(await written(files)).toEqual([
      'helper.c:1 [multipleDefinition] The function `twice` is defined ' +
        'more than once; the first definition is on line 2 of main.c. Only ' +
        'one definition with that identifier is permitted here.',
    ]);
    expect(await refused(files)).toHaveLength(1);
  });

  it('is refused in a header and again in the file that includes it', async () => {
    const files = [
      {
        path: 'main.c',
        text: '#include "util.h"\nstatic int twice(int n) { return n + n; }\nint main(void) { return twice(1); }\n',
      },
      {
        path: 'util.h',
        text: '#ifndef UTIL_H\n#define UTIL_H\nstatic int twice(int n) { return n * 2; }\n#endif\n',
      },
    ];
    expect(await written(files)).toEqual([
      'main.c:2 [multipleDefinition] The function `twice` is defined more ' +
        'than once; the first definition is on line 3 of util.h. Only one ' +
        'definition with that identifier is permitted here.',
    ]);
    expect(await refused(files)).toHaveLength(1);
  });

  it('is C when each is `static` in a file of its own: marked, and run', async () => {
    const files = [
      {
        path: 'main.c',
        text: '#include <stdio.h>\nstatic int pick(void) { return 1; }\nstatic int level = 1;\nint helper(void);\nint main(void) { printf("%d\\n", pick() + level + helper()); return 0; }\n',
      },
      {
        path: 'helper.c',
        text: 'static int pick(void) { return 2; }\nstatic int level = 2;\nint helper(void) { return pick() + level; }\n',
      },
    ];
    expect(await written(files)).toEqual([
      'helper.c:1 [mergedDefinition] To a compiler this `pick` and the one ' +
        'on line 2 of main.c are two functions that never meet, but ' +
        'c-visualizer runs all the files as one program and has a single ' +
        '`pick`: every use of the name reaches the same definition. Rename ' +
        'one of them.',
      'helper.c:2 [mergedDefinition] To a compiler this `level` and the ' +
        'one on line 3 of main.c are two objects that never meet, but ' +
        'c-visualizer runs all the files as one program and has a single ' +
        '`level`: every use of the name reaches the same definition. ' +
        'Rename one of them.',
    ]);
    expect(await refused(files)).toEqual([]);
    // What the mark is about: C prints 6, from 1 + 1 and 2 + 2.
    expect(await output(files)).toBe('8\n');
  });

  it('is C when one of them is in a header nothing includes', async () => {
    const files = [
      {
        path: 'main.c',
        text: 'int limit = 4;\nint main(void) { return limit; }\n',
      },
      { path: 'unused.h', text: 'int limit = 3;\n' },
    ];
    expect(await written(files)).toEqual([
      'main.c:1 [mergedDefinition] To a compiler this `limit` and the one ' +
        'on line 1 of unused.h are two objects that never meet, but ' +
        'c-visualizer runs all the files as one program and has a single ' +
        '`limit`: every use of the name reaches the same definition. ' +
        'Rename one of them.',
    ]);
    expect(await refused(files)).toEqual([]);
  });
});

describe('a type written twice', () => {
  const lints = (code: string) =>
    quiet(() =>
      new PlivetCPP14Interpreter()
        .getLints(code)
        .filter((lint) => lint.rule === RULE)
        .map((lint) => `${lint.line}:${lint.column} ${lint.message}`)
    );

  it('refuses the run', async () => {
    expect(
      await refused([
        {
          path: 'main.c',
          text: 'struct point { int x; };\nstruct point { int x; };\nint main(void) { return 0; }\n',
        },
      ])
    ).toEqual(["main.c:2 redefinition of 'struct point'"]);
  });

  it('is a redefinition in one file', async () => {
    expect(
      await lints(`struct point { int x; };
struct point { int x; };
union value { int i; char c; };
union value { int i; };
enum mode { OFF, ON };
enum mode { LOW, HIGH };
int main(void) { return 0; }
`)
    ).toEqual([
      "2:7 redefinition of 'struct point': 'struct point' is already " +
        'defined on line 1. A tag names one type in a scope, and a ' +
        'translation unit defines that type once.',
      "4:6 redefinition of 'union value': 'union value' is already " +
        'defined on line 3. A tag names one type in a scope, and a ' +
        'translation unit defines that type once.',
      "6:5 redeclaration of 'enum mode': 'enum mode' is already defined " +
        'on line 5. A tag names one type in a scope, and a translation ' +
        'unit defines that type once.',
    ]);
  });

  it('is the wrong kind of tag when the keyword differs', async () => {
    expect(
      await lints(`union value { int i; };
struct value { int z; };
int main(void) { return 0; }
`)
    ).toEqual([
      "2:7 'value' defined as wrong kind of tag: 'union value' is already " +
        'defined on line 1. A tag names one type in a scope, and a ' +
        'translation unit defines that type once.',
    ]);
  });

  it('is two types in two blocks, and one a declaration only names', async () => {
    expect(
      await lints(`struct point { int x; };
struct point;
struct point origin = {1};
int first(void) { struct local { int a; }; struct local v = {1}; return v.a; }
int second(void) { struct local { int b; }; struct local v = {2}; return v.b; }
int main(void) { struct point { int y; } p = {3}; return p.y + first() + second(); }
`)
    ).toEqual([]);
  });

  it('is not there in a group the preprocessor skipped', async () => {
    expect(
      await lints(`#ifdef WIDE
struct point { long x; };
#else
struct point { int x; };
#endif
int main(void) { return 0; }
`)
    ).toEqual([]);
  });

  it('is a redefinition in a header and again in the file that includes it', async () => {
    const files = [
      {
        path: 'main.c',
        text: '#include "point.h"\nstruct point { int x; int y; };\nint main(void) { return 0; }\n',
      },
      { path: 'point.h', text: GUARDED },
    ];
    expect(await found(files)).toEqual([
      "main.c:2:7 redefinition of 'struct point'",
    ]);
    expect(await said(files, 'main.c:2')).toContain(
      "'struct point' is already defined at point.h:3, which main.c reads too."
    );
  });

  it('is two types in two units, each with its own', async () => {
    expect(
      await found([
        {
          path: 'main.c',
          text: 'struct point { int x; };\nint helper(void);\nint main(void) { struct point p = {1}; return p.x + helper(); }\n',
        },
        {
          path: 'helper.c',
          text: 'struct point { int x; };\nint helper(void) { struct point p = {2}; return p.x; }\n',
        },
      ])
    ).toEqual([]);
  });

  it('is not counted from a header no unit includes', async () => {
    expect(
      await found([
        {
          path: 'main.c',
          text: 'struct point { int x; };\nint main(void) { struct point p = {1}; return p.x; }\n',
        },
        {
          path: 'unused.h',
          text: 'struct point { int x; };\nint limit = 3;\n',
        },
      ])
    ).toEqual([]);
  });
});

describe('the construct tour', () => {
  it('defines nothing more than once', async () => {
    expect(await found(defaultProgram().files)).toEqual([]);
  });
});
