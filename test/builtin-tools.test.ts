import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ListDatabasesTool,
  ListTablesTool,
  ListViewsTool,
  DescribeTableTool,
  GetForeignKeysTool,
  GetTableStatsTool,
} from '../src/tools/index.js';
import { ParameterValidator } from '../src/validation.js';

/**
 * The SQL each built-in tool generates, for every argument it accepts.
 *
 * These run without a database: a fake connection records the query. The tools
 * send their own SQL through the read-only validator, so a tool that generated
 * SQL the validator rejects would throw here. Behaviour against a real SQL
 * Server is covered by test/integration/tools.integration.test.ts.
 *
 * Why this exists: describe_table was broken for everyone, and list_tables for
 * anyone passing a schema, because a helper that brackets NAMES (`[dbo]`) was
 * used on VALUES. `TABLE_SCHEMA = [dbo]` reads `dbo` as a column. Earlier checks
 * only called each tool with its required arguments, which is why list_tables
 * looked fine.
 */

function harness() {
  const sqls: string[] = [];
  const connection: any = {
    connect: async () => undefined,
    query: async (text: string) => {
      sqls.push(text);
      return { recordset: [] };
    },
    isConnected: () => true,
    getConfig: () => ({}),
  };
  return { sqls, connection };
}

const oneLine = (sql: string) => sql.replace(/\s+/g, ' ').trim();

/** Every tool that takes arguments, with the argument shapes worth covering. */
const CASES: Array<[string, new (c: any, n?: number) => any, Array<Record<string, unknown>>]> = [
  ['list_databases', ListDatabasesTool, [{}]],
  ['list_tables', ListTablesTool, [{}, { schema: 'dbo' }, { schema: 'sales' }]],
  ['list_views', ListViewsTool, [{}, { schema: 'dbo' }, { schema: "o'brien" }]],
  [
    'describe_table',
    DescribeTableTool,
    [{ table_name: 'items' }, { table_name: 'items', schema: 'sales' }],
  ],
  ['get_foreign_keys', GetForeignKeysTool, [{}, { table_name: 'items' }, { table_name: 'items', schema: 'sales' }, { table_name: "o'brien" }]],
  ['get_table_stats', GetTableStatsTool, [{}, { table_name: 'items' }, { table_name: 'items', schema: 'sales' }, { table_name: "o'brien" }]],
];

test('every tool, with every argument shape, generates SQL the read-only validator accepts', async () => {
  for (const [name, Tool, variants] of CASES) {
    for (const args of variants) {
      const { connection } = harness();
      await assert.doesNotReject(new Tool(connection, 1000).execute(args), `${name} ${JSON.stringify(args)}`);
    }
  }
});

test('no tool compares a column against a bracketed name (the bug that broke describe_table)', async () => {
  // `col = [x]`, `col <> [x]`, `col IN ([x])`: [x] is read as a COLUMN there.
  const bracketedValue = /(=|<>|!=|\bIN\s*\()\s*\[/i;
  for (const [name, Tool, variants] of CASES) {
    for (const args of variants) {
      const { connection, sqls } = harness();
      await new Tool(connection, 1000).execute(args);
      for (const sql of sqls) {
        assert.ok(!bracketedValue.test(sql), `${name} ${JSON.stringify(args)} compares against a bracketed name:\n${oneLine(sql)}`);
      }
    }
  }
});

test('describe_table compares the table and schema as string literals, schema defaulting to dbo', async () => {
  const { connection, sqls } = harness();
  await new DescribeTableTool(connection, 1000).execute({ table_name: 'items' });
  const sql = oneLine(sqls[0]);
  assert.match(sql, /TABLE_NAME = N'items'/);
  assert.match(sql, /TABLE_SCHEMA = N'dbo'/);
});

test('describe_table honours an explicit schema', async () => {
  const { connection, sqls } = harness();
  await new DescribeTableTool(connection, 1000).execute({ table_name: 'items', schema: 'sales' });
  assert.match(oneLine(sqls[0]), /TABLE_SCHEMA = N'sales'/);
});

test('list_tables filters on the schema as a string literal, and adds nothing without one', async () => {
  const withSchema = harness();
  await new ListTablesTool(withSchema.connection, 1000).execute({ schema: 'sales' });
  assert.match(oneLine(withSchema.sqls[0]), /TABLE_SCHEMA = N'sales'/);

  const without = harness();
  await new ListTablesTool(without.connection, 1000).execute({});
  assert.ok(!/TABLE_SCHEMA =/.test(oneLine(without.sqls[0])), 'no schema filter expected');
});

test('a single quote in a value is doubled, so it cannot end the literal', async () => {
  // these three do not validate names first, so the quoting is what protects them
  for (const [name, Tool, args] of [
    ['get_foreign_keys', GetForeignKeysTool, { table_name: "o'brien" }],
    ['get_table_stats', GetTableStatsTool, { table_name: "o'brien" }],
    ['list_views', ListViewsTool, { schema: "o'brien" }],
  ] as const) {
    const { connection, sqls } = harness();
    await new Tool(connection, 1000).execute(args as any);
    assert.match(oneLine(sqls[0]), /o''brien/, `${name} did not double the quote`);
  }
});

test('describe_table and list_tables refuse quotes and brackets in names before building any SQL', async () => {
  for (const [name, Tool, args] of [
    ['describe_table', DescribeTableTool, { table_name: "o'brien" }],
    ['describe_table', DescribeTableTool, { table_name: '[items]' }],
    ['describe_table', DescribeTableTool, { table_name: 'items', schema: "x'y" }],
    ['list_tables', ListTablesTool, { schema: "o'brien" }],
    ['list_tables', ListTablesTool, { schema: '[dbo]' }],
  ] as const) {
    const { connection, sqls } = harness();
    await assert.rejects(new Tool(connection, 1000).execute(args as any), undefined, `${name} ${JSON.stringify(args)}`);
    assert.deepEqual(sqls, [], 'no SQL may be built for a rejected name');
  }
});

test('an injection attempt stays inside the literal, or is rejected outright', async () => {
  const hostile = "x'; DROP TABLE t; --";
  for (const [name, Tool, key] of [
    ['describe_table', DescribeTableTool, 'table_name'],
    ['get_foreign_keys', GetForeignKeysTool, 'table_name'],
    ['get_table_stats', GetTableStatsTool, 'table_name'],
    ['list_tables', ListTablesTool, 'schema'],
    ['list_views', ListViewsTool, 'schema'],
  ] as const) {
    const { connection, sqls } = harness();
    try {
      await new Tool(connection, 1000).execute({ [key]: hostile } as any);
    } catch {
      continue; // rejected before any SQL was built: fine
    }
    assert.match(oneLine(sqls[0]), /x''; DROP TABLE t; --'/, `${name}: the quote was not doubled`);
  }
});

// ---------------------------------------------------------------------------
// The helper
// ---------------------------------------------------------------------------

test('escapeStringLiteral: quotes a value as an N-prefixed string literal', () => {
  assert.equal(ParameterValidator.escapeStringLiteral('dbo'), "N'dbo'");
  assert.equal(ParameterValidator.escapeStringLiteral("o'brien"), "N'o''brien'");
  assert.equal(ParameterValidator.escapeStringLiteral("''"), "N''''''");
});

test('escapeStringLiteral: tolerates brackets the same way escapeIdentifier does', () => {
  assert.equal(ParameterValidator.escapeStringLiteral('[items]'), "N'items'");
  assert.equal(ParameterValidator.escapeStringLiteral('[odd]]name]'), "N'oddname'");
});

test('escapeStringLiteral: rejects empty, non-string and over-long values', () => {
  assert.throws(() => ParameterValidator.escapeStringLiteral(''));
  assert.throws(() => ParameterValidator.escapeStringLiteral('[]'));
  assert.throws(() => ParameterValidator.escapeStringLiteral(undefined as any));
  assert.throws(() => ParameterValidator.escapeStringLiteral(42 as any));
  assert.throws(() => ParameterValidator.escapeStringLiteral('x'.repeat(129)));
  assert.doesNotThrow(() => ParameterValidator.escapeStringLiteral('x'.repeat(128)));
});

test('escapeIdentifier still brackets names: it is for names, not values', () => {
  assert.equal(ParameterValidator.escapeIdentifier('dbo'), '[dbo]');
});
