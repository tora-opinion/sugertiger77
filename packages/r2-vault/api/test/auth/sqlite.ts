import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

// Execute production statements verbatim and count changes including triggers, as D1 does.
export function createSqliteD1() {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = new URL('../../migrations/', import.meta.url);
  const files = readdirSync(migrations).filter((file) => /^\d{4}_.*\.sql$/.test(file)).sort();
  for (const file of files) {
    sqlite.exec(`BEGIN;\n${readFileSync(new URL(file, migrations), 'utf8')}\nCOMMIT;`);
  }

  function prepare(sql: string) {
    const statement = sqlite.prepare(sql);
    let params: SQLInputValue[] = [];
    function execute() {
      const before = sqlite.prepare('SELECT total_changes() AS total').get()!.total as number;
      const results = statement.all(...params);
      const after = sqlite.prepare('SELECT total_changes() AS total').get()!.total as number;
      return { results, meta: { changes: after - before }, success: true };
    }
    return {
      bind(...values: SQLInputValue[]) {
        params = values;
        return this;
      },
      async first() {
        return statement.get(...params) ?? null;
      },
      async run() {
        return execute();
      },
      async all() {
        return execute();
      },
      execute,
    };
  }

  const binding = {
    prepare,
    async batch(statements: ReturnType<typeof prepare>[]) {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.execute());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
  return { binding, sqlite };
}
