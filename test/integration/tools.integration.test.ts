import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import sql from 'mssql';
import { SqlServerConnection } from '../../src/connection.js';
import { ConnectionConfigSchema } from '../../src/types.js';
import {
  ListDatabasesTool,
  ListTablesTool,
  ListViewsTool,
  DescribeTableTool,
  GetForeignKeysTool,
  GetTableStatsTool,
} from '../../src/tools/index.js';

/**
 * The built-in tools against a real SQL Server, each with its optional
 * arguments. See plan.integration.test.ts for the MSSQL_TEST_* variables; the
 * same scratch-database warning applies: this creates and drops objects.
 */
const env = process.env;
const configured = !!(env.MSSQL_TEST_HOST && env.MSSQL_TEST_DB && env.MSSQL_TEST_ADMIN_USER && env.MSSQL_TEST_ADMIN_PASSWORD);

const APOSTROPHE_TABLE = "tools_it_o'brien";
// Inside [brackets] a quote needs no escaping; inside a string literal it must be doubled.
const BRACKETED = `[${APOSTROPHE_TABLE}]`;
const AS_LITERAL = APOSTROPHE_TABLE.replace(/'/g, "''");

describe('built-in tools against SQL Server', { skip: configured ? false : 'MSSQL_TEST_* not set' }, () => {
  let admin: sql.ConnectionPool;
  let connection: SqlServerConnection;

  before(async () => {
    admin = await new sql.ConnectionPool({
      server: env.MSSQL_TEST_HOST!, port: Number(env.MSSQL_TEST_PORT ?? 1433), database: env.MSSQL_TEST_DB,
      user: env.MSSQL_TEST_ADMIN_USER, password: env.MSSQL_TEST_ADMIN_PASSWORD,
      options: { encrypt: true, trustServerCertificate: true },
    }).connect();
    const run = (text: string) => admin.request().batch(text);
    await run(`IF OBJECT_ID(N'tools_it.widgets') IS NOT NULL DROP TABLE tools_it.widgets`);
    await run(`IF OBJECT_ID(N'dbo.tools_it_view') IS NOT NULL DROP VIEW dbo.tools_it_view`);
    await run(`IF OBJECT_ID(N'dbo.tools_it_items') IS NOT NULL DROP TABLE dbo.tools_it_items`);
    await run(`IF OBJECT_ID(N'dbo.[${AS_LITERAL}]') IS NOT NULL DROP TABLE dbo.${BRACKETED}`);
    await run(`IF SCHEMA_ID(N'tools_it') IS NOT NULL DROP SCHEMA tools_it`);
    await run(`CREATE SCHEMA tools_it`);
    await run(`CREATE TABLE dbo.tools_it_items (id int NOT NULL PRIMARY KEY, name nvarchar(20) NULL)`);
    await run(`INSERT dbo.tools_it_items VALUES (1, N'a'), (2, N'b'), (3, N'c')`);
    await run(`CREATE TABLE tools_it.widgets (id int NOT NULL PRIMARY KEY, item_id int NOT NULL CONSTRAINT fk_tools_it_widgets_items REFERENCES dbo.tools_it_items (id))`);
    await run(`CREATE TABLE dbo.${BRACKETED} (id int NOT NULL PRIMARY KEY)`);
    // get_table_stats joins on allocated pages, so a table with no rows is not listed
    await run(`INSERT dbo.${BRACKETED} VALUES (1)`);
    await run(`CREATE VIEW dbo.tools_it_view AS SELECT id FROM dbo.tools_it_items`);

    connection = new SqlServerConnection(ConnectionConfigSchema.parse({
      server: env.MSSQL_TEST_HOST, port: Number(env.MSSQL_TEST_PORT ?? 1433), database: env.MSSQL_TEST_DB,
      user: env.MSSQL_TEST_ADMIN_USER, password: env.MSSQL_TEST_ADMIN_PASSWORD, encrypt: true, trustServerCertificate: true,
    }));
  });

  after(async () => {
    await connection?.disconnect().catch(() => undefined);
    if (!admin) return;
    const run = (text: string) => admin.request().batch(text).catch(() => undefined);
    await run(`DROP VIEW IF EXISTS dbo.tools_it_view`);
    await run(`DROP TABLE IF EXISTS tools_it.widgets`);
    await run(`DROP TABLE IF EXISTS dbo.tools_it_items`);
    await run(`DROP TABLE IF EXISTS dbo.${BRACKETED}`);
    await run(`DROP SCHEMA IF EXISTS tools_it`);
    await admin.close();
  });

  const text = (rows: unknown) => JSON.stringify(rows);

  test('describe_table: default schema (the case that always failed)', async () => {
    const rows = await new DescribeTableTool(connection, 1000).execute({ table_name: 'tools_it_items' });
    assert.deepEqual(rows.map(r => r.column_name), ['id', 'name']);
    assert.ok(rows.every(r => r.table_schema === 'dbo'));
  });

  test('describe_table: explicit schema', async () => {
    const rows = await new DescribeTableTool(connection, 1000).execute({ table_name: 'widgets', schema: 'tools_it' });
    assert.deepEqual(rows.map(r => r.column_name), ['id', 'item_id']);
    assert.ok(rows.every(r => r.table_schema === 'tools_it'));
  });

  test('describe_table: a table that does not exist gives no rows, not an error', async () => {
    assert.deepEqual(await new DescribeTableTool(connection, 1000).execute({ table_name: 'tools_it_nope' }), []);
  });

  test('describe_table: the right table is chosen when schemas differ', async () => {
    assert.deepEqual(await new DescribeTableTool(connection, 1000).execute({ table_name: 'widgets' }), [], 'widgets is not in dbo');
  });

  test('list_tables: with a schema (this also failed) and without', async () => {
    const tool = new ListTablesTool(connection, 1000);
    const inTools = text(await tool.execute({ schema: 'tools_it' }));
    assert.ok(inTools.includes('widgets') && !inTools.includes('tools_it_items'), inTools);
    const inDbo = text(await tool.execute({ schema: 'dbo' }));
    assert.ok(inDbo.includes('tools_it_items') && !inDbo.includes('widgets'), inDbo);
    const all = text(await tool.execute({}));
    assert.ok(all.includes('widgets') && all.includes('tools_it_items'));
  });

  test('list_views: with a schema', async () => {
    const rows = text(await new ListViewsTool(connection, 1000).execute({ schema: 'dbo' }));
    assert.ok(rows.includes('tools_it_view'), rows);
  });

  test('get_foreign_keys: with and without a table', async () => {
    const tool = new GetForeignKeysTool(connection, 1000);
    const one = text(await tool.execute({ table_name: 'widgets', schema: 'tools_it' }));
    assert.ok(one.includes('fk_tools_it_widgets_items') && one.includes('tools_it_items'), one);
    assert.ok(text(await tool.execute({})).includes('fk_tools_it_widgets_items'));
    assert.deepEqual(await tool.execute({ table_name: 'tools_it_items' }), [], 'items has no FK of its own');
  });

  test('get_table_stats: with a table, in a non-default schema, and without one', async () => {
    const tool = new GetTableStatsTool(connection, 1000);
    const items = text(await tool.execute({ table_name: 'tools_it_items' }));
    assert.ok(items.includes('tools_it_items'), items);
    const widgets = text(await tool.execute({ table_name: 'widgets', schema: 'tools_it' }));
    assert.ok(widgets.includes('widgets'), widgets);
    assert.ok(text(await tool.execute({})).includes('tools_it_items'));
  });

  test('a table name containing an apostrophe is matched, so the quote doubling works on a real server', async () => {
    const rows = await new GetTableStatsTool(connection, 1000).execute({ table_name: APOSTROPHE_TABLE });
    assert.equal(rows.length, 1, text(rows));
  });

  test('a hostile value is data, not SQL: nothing is dropped, nothing is returned', async () => {
    const hostile = "x'; DROP TABLE dbo.tools_it_items; --";
    assert.deepEqual(await new GetTableStatsTool(connection, 1000).execute({ table_name: hostile }), []);
    assert.deepEqual(await new GetForeignKeysTool(connection, 1000).execute({ table_name: hostile }), []);
    const still = await admin.request().query(`SELECT COUNT(*) AS n FROM dbo.tools_it_items`);
    assert.equal(still.recordset[0].n, 3, 'the table must still exist, with its rows');
  });

  test('list_databases works (it used to be rejected for selecting create_date)', async () => {
    const rows = text(await new ListDatabasesTool(connection, 1000).execute({}));
    assert.ok(rows.includes(env.MSSQL_TEST_DB!), rows.slice(0, 200));
  });
});
