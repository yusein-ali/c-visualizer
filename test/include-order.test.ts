import { ExecutionSource, Response, Server } from '../src/core';
import { preprocessSource } from '../src/interpreter/preprocess';

/**
 * A header is read where it is included.
 *
 * The program that is checked and run is composed, every file once and
 * headers first, and the preprocessor read it in that order: a header
 * before the file that includes it, so before anything that file defines
 * above its `#include`. A `main.c` that begins `#define DEBUG` and then
 * includes a `log.h` that asks `#ifdef DEBUG` got the `#else` of it - the
 * program printed none of its log lines, and the tab of `log.h` showed the
 * group it was written for as left out.
 *
 * The files are still written out where the composed program holds them.
 * What changed is the order they are read in: each translation unit from
 * nothing, as a compiler starts each, and a header at the first `#include`
 * of it, with the macros defined by then.
 */

interface File {
  path: string;
  text: string;
}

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

/** What the program prints, run the way the page runs it. */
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
  expect(response.debugState).toBe('EOF');
  return response.output;
};

/** The composed program, preprocessed as the run preprocesses it. */
const composed = (files: File[]) => {
  const execution = new ExecutionSource(files, 'main.c', files[0].text);
  const result = preprocessSource(execution.code, {
    segments: execution.files,
    files,
  });
  /** The preprocessed lines of one file. */
  const linesOf = (path: string): string[] => {
    const all = result.code.split('\n');
    const first = execution.globalLine(path, 1);
    if (first === null) {
      throw new Error(`${path} is not in the program`);
    }
    const count = files
      .find((file) => file.path === path)!
      .text.replace(/\n$/, '')
      .split('\n').length;
    return all.slice(first - 1, first - 1 + count);
  };
  /** Where a line of one file is in the composed program. */
  const lineOf = (path: string, line: number): number => {
    const found = execution.globalLine(path, line);
    if (found === null) {
      throw new Error(`${path}:${line} is not in the program`);
    }
    return found;
  };
  return { ...result, linesOf, lineOf };
};

const LOG_H = `#ifndef LOG_H
#define LOG_H
#include <stdio.h>
#ifdef DEBUG
#define LOG(...) do { printf("[%s] ", __func__); printf(__VA_ARGS__); } while (0)
#else
#define LOG(...) do { } while (0)
#endif
#endif
`;

const BODY = `int add_pages(int read, int pages)
{
	LOG("adding %d pages to %d\\n", pages, read);
	return read + pages;
}

int main(void)
{
	int read = add_pages(0, 40);
	LOG("reporting %d pages\\n", read);
	printf("Read %d pages\\n", read);
	return 0;
}
`;

describe('a macro defined above the #include of a header', () => {
  it('is defined in the header', async () => {
    expect(
      await output([
        { path: 'main.c', text: `#define DEBUG\n#include "log.h"\n${BODY}` },
        { path: 'log.h', text: LOG_H },
      ])
    ).toBe(
      '[add_pages] adding 40 pages to 0\n' +
        '[main] reporting 40 pages\n' +
        'Read 40 pages\n'
    );
  });

  it('is not, when its line is in a comment', async () => {
    expect(
      await output([
        {
          path: 'main.c',
          text: `/* #define DEBUG */\n#include "log.h"\n${BODY}`,
        },
        { path: 'log.h', text: LOG_H },
      ])
    ).toBe('Read 40 pages\n');
  });

  it('is not, when it is defined below the #include', async () => {
    expect(
      await output([
        { path: 'main.c', text: `#include "log.h"\n#define DEBUG\n${BODY}` },
        { path: 'log.h', text: LOG_H },
      ])
    ).toBe('Read 40 pages\n');
  });

  it('decides which group of the header its tab shows as kept', () => {
    const files = [
      { path: 'main.c', text: `#define DEBUG\n#include "log.h"\n${BODY}` },
      { path: 'log.h', text: LOG_H },
    ];
    const { expansions, lineOf } = composed(files);
    const directive = (line: number) =>
      expansions.find(
        (expansion) =>
          expansion.kind === 'directive' &&
          expansion.line === lineOf('log.h', line)
      );
    expect(directive(4)).toMatchObject({ name: '#ifdef', taken: true });
    expect(directive(5)).toMatchObject({ name: '#define', active: true });
    expect(directive(6)).toMatchObject({ name: '#else', taken: false });
    expect(directive(7)).toMatchObject({ name: '#define', active: false });
  });

  it('is reported in the order of the text, not of the reading', () => {
    const { expansions, lineOf } = composed([
      { path: 'main.c', text: `#define DEBUG\n#include "log.h"\n${BODY}` },
      { path: 'log.h', text: LOG_H },
    ]);
    const lines = expansions.map((expansion) => expansion.line);
    expect(lines).toEqual(lines.slice().sort((a, b) => a - b));
    // A use in `main.c` still says which line of the header defines it.
    const use = expansions.find(
      (expansion) =>
        expansion.kind === 'macro' &&
        expansion.name === 'LOG' &&
        expansion.line === lineOf('main.c', 5)
    );
    expect(use?.definedAt).toBe(lineOf('log.h', 5));
  });
});

describe('a translation unit', () => {
  const SHELF_H = `#ifndef SHELF_H
#define SHELF_H
#define SHELF_SIZE 4
void shelve(void);
#endif
`;

  it('starts from nothing: what another .c file defined is not defined', () => {
    const { linesOf } = composed([
      {
        path: 'main.c',
        text: '#define LIMIT 3\nint first = LIMIT;\nint main(void) { return 0; }\n',
      },
      { path: 'other.c', text: 'int second = LIMIT;\n' },
    ]);
    expect(linesOf('main.c')[1]).toBe('int first = 3;');
    expect(linesOf('other.c')[0]).toBe('int second = LIMIT;');
  });

  it('gets the macros of a header that a unit before it included', () => {
    // The include guard is not defined in the second unit, which starts
    // from nothing, so the header defines its macros there again.
    const { linesOf, expansions, lineOf } = composed([
      {
        path: 'main.c',
        text: '#include "shelf.h"\nint first = SHELF_SIZE;\nint main(void) { return 0; }\n',
      },
      {
        path: 'shelf.c',
        text: '#include "shelf.h"\nint second = SHELF_SIZE;\nvoid shelve(void) { }\n',
      },
      { path: 'shelf.h', text: SHELF_H },
    ]);
    expect(linesOf('main.c')[1]).toBe('int first = 4;');
    expect(linesOf('shelf.c')[1]).toBe('int second = 4;');
    // The header is in the program once, as it was written out first.
    expect(linesOf('shelf.h')[3]).toBe('void shelve(void);');
    const use = expansions.find(
      (expansion) =>
        expansion.kind === 'macro' && expansion.line === lineOf('shelf.c', 2)
    );
    expect(use?.definedAt).toBe(lineOf('shelf.h', 3));
  });

  it('reads a header with its own macros, not those of the unit before', async () => {
    expect(
      await output([
        {
          path: 'main.c',
          text:
            '#define DEBUG\n#include "log.h"\nvoid shelve(void);\n' +
            'int main(void)\n{\n\tLOG("in main\\n");\n\tshelve();\n\treturn 0;\n}\n',
        },
        {
          path: 'shelf.c',
          text:
            '#include "log.h"\nvoid shelve(void)\n{\n' +
            '\tLOG("in shelve\\n");\n\tprintf("shelved\\n");\n}\n',
        },
        { path: 'log.h', text: LOG_H },
      ])
    ).toBe('[main] in main\nshelved\n');
  });

  it('keeps the second #include of a guarded header out', () => {
    const { linesOf, warnings } = composed([
      {
        path: 'main.c',
        text:
          '#include "shelf.h"\n#undef SHELF_SIZE\n#define SHELF_SIZE 9\n' +
          '#include "shelf.h"\nint size = SHELF_SIZE;\nint main(void) { return 0; }\n',
      },
      { path: 'shelf.h', text: SHELF_H },
    ]);
    expect(linesOf('main.c')[4]).toBe('int size = 9;');
    expect(warnings).toEqual([]);
  });

  it('reads a header with #pragma once one time', () => {
    const { linesOf } = composed([
      {
        path: 'main.c',
        text:
          '#include "count.h"\n#undef COUNT\n#include "count.h"\n' +
          'int count = COUNT;\nint main(void) { return 0; }\n',
      },
      { path: 'count.h', text: '#pragma once\n#define COUNT 2\n' },
    ]);
    expect(linesOf('main.c')[3]).toBe('int count = COUNT;');
  });
});

describe('__LINE__', () => {
  it('is the line of the file it is written in', async () => {
    // It was the line of the composed program, where the header comes
    // first: 12 here for the fourth line of `main.c`.
    expect(
      await output([
        {
          path: 'main.c',
          text:
            '#include "mark.h"\nint main(void)\n{\n' +
            '\tprintf("%d\\n", __LINE__);\n\tMARK();\n\treturn 0;\n}\n',
        },
        {
          path: 'mark.h',
          text:
            '#ifndef MARK_H\n#define MARK_H\n#include <stdio.h>\n\n' +
            '/* The line of the use, not of this definition. */\n' +
            '#define MARK() printf("mark %d\\n", __LINE__)\n' +
            'static const int marked = __LINE__;\n#endif\n',
        },
      ])
    ).toBe('4\nmark 5\n');
  });

  it('is the line of the header in a line of the header', () => {
    const { linesOf } = composed([
      {
        path: 'main.c',
        text: '#include "mark.h"\nint main(void) { return 0; }\n',
      },
      { path: 'mark.h', text: '\n\nint marked = __LINE__;\n' },
      { path: 'other.h', text: 'int other = __LINE__;\n' },
    ]);
    expect(linesOf('mark.h')[2]).toBe('int marked = 3;');
    expect(linesOf('other.h')[0]).toBe('int other = 1;');
  });
});

describe('what the reading order leaves alone', () => {
  it('a header that nothing includes is read on its own', () => {
    const { linesOf } = composed([
      {
        path: 'main.c',
        text: '#define WIDTH 8\nint main(void) { return 0; }\n',
      },
      {
        path: 'spare.h',
        text: '#define DEPTH 2\nint depth = DEPTH;\nint width = WIDTH;\n',
      },
    ]);
    expect(linesOf('spare.h')).toEqual([
      '',
      'int depth = 2;',
      'int width = WIDTH;',
    ]);
  });

  it('every file keeps its lines where the composed program has them', () => {
    const files = [
      { path: 'main.c', text: `#define DEBUG\n#include "log.h"\n${BODY}` },
      { path: 'log.h', text: LOG_H },
    ];
    const execution = new ExecutionSource(files, 'main.c', files[0].text);
    const { code, linesOf } = composed(files);
    expect(code.split('\n')).toHaveLength(execution.code.split('\n').length);
    // A directive leaves a blank line, and the statement after it its own.
    expect(linesOf('log.h').every((line) => line === '')).toBe(true);
    expect(linesOf('main.c')[2]).toBe('int add_pages(int read, int pages)');
  });

  it('headers that include each other are read once each', () => {
    const { linesOf, errors } = composed([
      {
        path: 'main.c',
        text: '#include "a.h"\nint sum = A + B;\nint main(void) { return 0; }\n',
      },
      { path: 'a.h', text: '#include "b.h"\n#define A 1\nint a;\n' },
      { path: 'b.h', text: '#include "a.h"\n#define B 2\nint b;\n' },
    ]);
    expect(errors).toEqual([]);
    expect(linesOf('main.c')[1]).toBe('int sum = 1 + 2;');
    expect(linesOf('a.h')[2]).toBe('int a;');
    expect(linesOf('b.h')[2]).toBe('int b;');
  });

  it('headers without a guard that include each other twice are read to an end', () => {
    // Each of twenty headers includes the next one twice: read as often as
    // it is named, the last one would be read a million times.
    const headers = Array.from({ length: 20 }, (_unused, index) => ({
      path: `h${index}.h`,
      text:
        index === 19
          ? '#define DEEPEST 1\n'
          : `#include "h${index + 1}.h"\n#include "h${index + 1}.h"\n`,
    }));
    const { linesOf, errors } = composed([
      {
        path: 'main.c',
        text: '#include "h0.h"\nint deepest = DEEPEST;\nint main(void) { return 0; }\n',
      },
      ...headers,
    ]);
    expect(errors).toEqual([]);
    expect(linesOf('main.c')[1]).toBe('int deepest = 1;');
  });
});
