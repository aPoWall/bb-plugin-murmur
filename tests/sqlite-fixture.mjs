import { writeFile, chmod } from "node:fs/promises";

// Legacy production uses the sqlite3 CLI. Exercise its exact SQL in hermetic
// tests without requiring a system package on a developer's host.
export async function installSqliteFixture(directory) {
  const file = `${directory}/sqlite3`;
  await writeFile(file, `#!${process.execPath}
const { DatabaseSync } = require('node:sqlite');
const args = process.argv.slice(2).filter(a => !['-readonly', '-json'].includes(a));
const db = new DatabaseSync(args[0], { readOnly: true });
try { process.stdout.write(JSON.stringify(db.prepare(args[1]).all())); }
finally { db.close(); }
`);
  await chmod(file, 0o700);
  process.env.PATH = `${directory}:${process.env.PATH}`;
}
