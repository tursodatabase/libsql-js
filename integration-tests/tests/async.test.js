import test from "ava";
import crypto from 'crypto';
import fs from 'fs';


test.beforeEach(async (t) => {
  const [db, errorType] = await connect();
  await db.exec(`
      DROP TABLE IF EXISTS users;
      CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT)
  `);
  await db.exec(
    "INSERT INTO users (id, name, email) VALUES (1, 'Alice', 'alice@example.org')"
  );
  await db.exec(
    "INSERT INTO users (id, name, email) VALUES (2, 'Bob', 'bob@example.com')"
  );
  t.context = {
    db,
    errorType
  };
});

test.after.always(async (t) => {
  if (t.context.db != undefined) {
    t.context.db.close();
  }
});

test.serial("Open in-memory database", async (t) => {
  const [db] = await connect(":memory:");
  t.is(db.memory, true);
});

test.serial("Statement.prepare() error", async (t) => {
  const db = t.context.db;

  await t.throwsAsync(async () => {
    return await db.prepare("SYNTAX ERROR");
  }, {
    instanceOf: t.context.errorType,
    message: 'near "SYNTAX": syntax error'
  });
});

test.serial("Statement.run() [positional]", async (t) => {
  const db = t.context.db;

  const stmt = await db.prepare("INSERT INTO users(name, email) VALUES (?, ?)");
  const info = await stmt.run(["Carol", "carol@example.net"]);
  t.is(info.changes, 1);
  t.is(info.lastInsertRowid, 3);

  // Verify that the data is inserted
  const stmt2 = await db.prepare("SELECT * FROM users WHERE id = 3");
  t.is((await stmt2.get()).name, "Carol");
  t.is((await stmt2.get()).email, "carol@example.net");
});

test.serial("Statement.get() returns no rows", async (t) => {
  const db = t.context.db;

  const stmt = await db.prepare("SELECT * FROM users WHERE id = 0");
  t.is((await stmt.get()), undefined);
});

test.serial("Statement.get() [no parameters]", async (t) => {
  const db = t.context.db;

  var stmt = 0;

  stmt = await db.prepare("SELECT * FROM users");
  t.is((await stmt.get()).name, "Alice");
  t.deepEqual(await stmt.raw().get(), [1, 'Alice', 'alice@example.org']);
});

test.serial("Statement.get() [positional]", async (t) => {
  const db = t.context.db;

  var stmt = 0;

  stmt = await db.prepare("SELECT * FROM users WHERE id = ?");
  t.is((await stmt.get(0)), undefined);
  t.is((await stmt.get([0])), undefined);
  t.is((await stmt.get(1)).name, "Alice");
  t.is((await stmt.get(2)).name, "Bob");

  stmt = await db.prepare("SELECT * FROM users WHERE id = ?1");
  t.is((await stmt.get({1: 0})), undefined);
  t.is((await stmt.get({1: 1})).name, "Alice");
  t.is((await stmt.get({1: 2})).name, "Bob");
});

test.serial("Statement.get() [named]", async (t) => {
  const db = t.context.db;

  var stmt = undefined;

  stmt = await db.prepare("SELECT * FROM users WHERE id = :id");
  t.is((await stmt.get({ id: 0 })), undefined);
  t.is((await stmt.get({ id: 1 })).name, "Alice");
  t.is((await stmt.get({ id: 2 })).name, "Bob");

  stmt = await db.prepare("SELECT * FROM users WHERE id = @id");
  t.is((await stmt.get({ id: 0 })), undefined);
  t.is((await stmt.get({ id: 1 })).name, "Alice");
  t.is((await stmt.get({ id: 2 })).name, "Bob");

  stmt = await db.prepare("SELECT * FROM users WHERE id = $id");
  t.is((await stmt.get({ id: 0 })), undefined);
  t.is((await stmt.get({ id: 1 })).name, "Alice");
  t.is((await stmt.get({ id: 2 })).name, "Bob");
});


test.serial("Statement.get() [raw]", async (t) => {
  const db = t.context.db;

  const stmt = await db.prepare("SELECT * FROM users WHERE id = ?");
  t.deepEqual(await stmt.raw().get(1), [1, "Alice", "alice@example.org"]);
});

test.serial("Statement.iterate() [empty]", async (t) => {
  const db = t.context.db;

  const stmt = await db.prepare("SELECT * FROM users WHERE id = 0");
  const it = await stmt.iterate();
  t.is((await it.next()).done, true);
});

test.serial("Statement.iterate()", async (t) => {
  const db = t.context.db;

  const stmt = await db.prepare("SELECT * FROM users");
  const expected = [1, 2];
  var idx = 0;
  for await (const row of await stmt.iterate()) {
    t.is(row.id, expected[idx++]);
  }
});

test.serial("Statement.iterate() preserves concurrent next() order", async (t) => {
  const db = t.context.db;
  const stmt = await db.prepare("SELECT 1 AS value UNION ALL SELECT 2 UNION ALL SELECT 3");
  const iterator = await stmt.iterate(undefined, { batchSize: 2 });

  t.deepEqual(await Promise.all([
    iterator.next(),
    iterator.next(),
    iterator.next(),
    iterator.next(),
  ]), [
    { done: false, value: { value: 1 } },
    { done: false, value: { value: 2 } },
    { done: false, value: { value: 3 } },
    { done: true, value: null },
  ]);
});

test.serial("Statement.iterate() discards buffered rows after return()", async (t) => {
  const db = t.context.db;
  const stmt = await db.prepare("SELECT * FROM users ORDER BY id");
  const iterator = await stmt.iterate(undefined, { batchSize: 2 });

  await iterator.next();
  iterator.return();

  t.deepEqual(await iterator.next(), { done: true, value: null });
});

test.serial("Statement.iterate() return() during an in-flight batch releases the statement", async (t) => {
  const path = genDatabaseFilename();
  const [conn1] = await connect(path);
  await conn1.exec("CREATE TABLE t(x)");
  await conn1.exec(`
    WITH RECURSIVE numbers(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM numbers WHERE x < 20000)
    INSERT INTO t SELECT x FROM numbers
  `);
  const stmt = await conn1.prepare("SELECT x FROM t");
  const iterator = await stmt.iterate(undefined, { batchSize: 10_000 });

  const pending = iterator.next();
  // Let the wrapper issue nextBatch() before closing the iterator.
  await null;
  iterator.return();
  await pending;

  // An active reader would hold a SHARED lock and make this write fail with SQLITE_BUSY.
  const [conn2] = await connect(path);
  await t.notThrowsAsync(() => conn2.exec("INSERT INTO t VALUES (0)"));

  conn1.close();
  conn2.close();
  fs.unlinkSync(path);
});

test.serial("Statement.iterate() with invalid bind parameter", async (t) => {
  const db = t.context.db;

  const stmt = await db.prepare("SELECT * FROM users WHERE id = ?");
  const error = await t.throwsAsync(async () => {
    await stmt.iterate([[1, 2, 3]]);
  });
  t.is(error.message, "SQLite3 can only bind numbers, strings, bigints, buffers, and null");
});

test.serial("Statement.all()", async (t) => {
  const db = t.context.db;

  const stmt = await db.prepare("SELECT * FROM users");
  const expected = [
    { id: 1, name: "Alice", email: "alice@example.org" },
    { id: 2, name: "Bob", email: "bob@example.com" },
  ];
  t.deepEqual(await stmt.all(), expected);

  const namedStmt = await db.prepare("SELECT :batchSize AS value");
  t.deepEqual(await namedStmt.all({ batchSize: 2 }), [{ value: 2 }]);
});

test.serial("Statement.all() rejects invalid batch sizes", async (t) => {
  const db = t.context.db;
  const stmt = await db.prepare("SELECT * FROM users");

  const iterator = await stmt.iterate(undefined, { batchSize: 0 });
  await t.throwsAsync(() => iterator.next(), {
    message: "maxRows must be an integer between 1 and 10000",
  });
  iterator.return();
  t.deepEqual(await iterator.next(), { done: true, value: null });

  for (const batchSize of [-1, 1.5, NaN, Infinity, 10_001]) {
    await t.throwsAsync(() => stmt.all(undefined, { batchSize }), {
      message: "maxRows must be an integer between 1 and 10000",
    });
  }

  t.is((await stmt.all(undefined, { batchSize: 10_000 })).length, 2);
});

test.serial("Invalid batch size in for await releases the statement", async (t) => {
  const path = genDatabaseFilename();
  const [conn1] = await connect(path);
  await conn1.exec("CREATE TABLE t(x)");
  await conn1.exec("INSERT INTO t VALUES (1), (2)");
  const stmt = await conn1.prepare("SELECT x FROM t");

  // A rejected next() does not call return(), so the statement must be released natively.
  await t.throwsAsync(async () => {
    for await (const _ of await stmt.iterate(undefined, { batchSize: 0 })) {
    }
  }, {
    message: "maxRows must be an integer between 1 and 10000",
  });

  // An active reader would hold a SHARED lock and make this write fail with SQLITE_BUSY.
  const [conn2] = await connect(path);
  await t.notThrowsAsync(() => conn2.exec("INSERT INTO t VALUES (0)"));

  conn1.close();
  conn2.close();
  fs.unlinkSync(path);
});

test.serial("defaultBatchSize applies and batchSize overrides it", async (t) => {
  const [db] = await connect(":memory:", { defaultBatchSize: 0 });
  const stmt = await db.prepare("SELECT 1 AS value");

  await t.throwsAsync(() => stmt.all(), {
    message: "maxRows must be an integer between 1 and 10000",
  });
  t.deepEqual(await stmt.all(undefined, { batchSize: 1 }), [{ value: 1 }]);

  db.close();
});

test.serial("Statement.all() [raw]", async (t) => {
  const db = t.context.db;

  const stmt = await db.prepare("SELECT * FROM users");
  const expected = [
    [1, "Alice", "alice@example.org"],
    [2, "Bob", "bob@example.com"],
  ];
  t.deepEqual(await stmt.raw().all(undefined, { batchSize: 250 }), expected);
});

test.serial("Statement.all() [pluck]", async (t) => {
  const db = t.context.db;

  const stmt = await db.prepare("SELECT * FROM users");
  const expected = [
    1,
    2,
  ];
  t.deepEqual(await stmt.pluck().all(undefined, { batchSize: 250 }), expected);
});

test.serial("Statement.all() [default safe integers]", async (t) => {
  const db = t.context.db;
  db.defaultSafeIntegers();
  const stmt = await db.prepare("SELECT * FROM users");
  const expected = [
    [1n, "Alice", "alice@example.org"],
    [2n, "Bob", "bob@example.com"],
  ];
  t.deepEqual(await stmt.raw().all(undefined, { batchSize: 250 }), expected);
});

test.serial("Statement.all() [statement safe integers]", async (t) => {
  const db = t.context.db;
  const stmt = await db.prepare("SELECT * FROM users");
  stmt.safeIntegers();
  const expected = [
    [1n, "Alice", "alice@example.org"],
    [2n, "Bob", "bob@example.com"],
  ];
  t.deepEqual(await stmt.raw().all(undefined, { batchSize: 250 }), expected);
});

test.serial("Statement.raw() [failure]", async (t) => {
  const db = t.context.db;
  const stmt = await db.prepare("INSERT INTO users (id, name, email) VALUES (?, ?, ?)");
  await t.throws(() => {
    stmt.raw()
  }, {
    message: 'The raw() method is only for statements that return data'
  });
});

test.serial("Statement.columns()", async (t) => {
  const db = t.context.db;

  var stmt = undefined;

  stmt = await db.prepare("SELECT 1");
  t.deepEqual(stmt.columns(), [
    {
      column: null,
      database: null,
      name: '1',
      table: null,
      type: null,
    },
  ]);

  stmt = await db.prepare("SELECT * FROM users WHERE id = ?");
  t.deepEqual(stmt.columns(), [
    {
      column: "id",
      database: "main",
      name: "id",
      table: "users",
      type: "INTEGER",
    },
    {
      column: "name",
      database: "main",
      name: "name",
      table: "users",
      type: "TEXT",
    },
    {
      column: "email",
      database: "main",
      name: "email",
      table: "users",
      type: "TEXT",
    },
  ]);
});

test.serial("Database.transaction()", async (t) => {
  const db = t.context.db;

  const insert = await db.prepare(
    "INSERT INTO users(name, email) VALUES (:name, :email)"
  );

  const insertMany = db.transaction(async (users) => {
    t.is(db.inTransaction, true);
    for (const user of users) await insert.run(user);
  });

  t.is(db.inTransaction, false);
  await insertMany([
    { name: "Joey", email: "joey@example.org" },
    { name: "Sally", email: "sally@example.org" },
    { name: "Junior", email: "junior@example.org" },
  ]);
  t.is(db.inTransaction, false);

  const stmt = await db.prepare("SELECT * FROM users WHERE id = ?");
  t.is((await stmt.get(3)).name, "Joey");
  t.is((await stmt.get(4)).name, "Sally");
  t.is((await stmt.get(5)).name, "Junior");
});

test.serial("Database.transaction().immediate()", async (t) => {
  const db = t.context.db;
  const insert = await db.prepare(
    "INSERT INTO users(name, email) VALUES (:name, :email)"
  );
  const insertMany = db.transaction(async (users) => {
    t.is(db.inTransaction, true);
    for (const user of users) await insert.run(user);
  });
  t.is(db.inTransaction, false);
  await insertMany.immediate([
    { name: "Joey", email: "joey@example.org" },
    { name: "Sally", email: "sally@example.org" },
    { name: "Junior", email: "junior@example.org" },
  ]);
  t.is(db.inTransaction, false);
});

test.serial("Database.transaction() rethrows the error when SQLite already rolled back", async (t) => {
  const db = t.context.db;
  const insert = await db.prepare(
    "INSERT OR ROLLBACK INTO users(id, name, email) VALUES (?, ?, ?)"
  );
  const insertMany = db.transaction(async (users) => {
    for (const user of users) await insert.run(user.id, user.name, user.email);
  });
  await t.throwsAsync(async () => {
    await insertMany([
      { id: 3, name: "Joey", email: "joey@example.org" },
      { id: 1, name: "Sally", email: "sally@example.org" },
    ]);
  }, {
    instanceOf: t.context.errorType,
    code: "SQLITE_CONSTRAINT_PRIMARYKEY",
  });
  t.is(db.inTransaction, false);
  const stmt = await db.prepare("SELECT * FROM users WHERE id = ?");
  t.is(await stmt.get(3), undefined);
});

test.serial("Database.pragma()", async (t) => {
  const db = t.context.db;
  await db.pragma("cache_size = 2000");
  t.deepEqual(await db.pragma("cache_size"), [{ "cache_size": 2000 }]);
});

test.serial("errors", async (t) => {
  const db = t.context.db;

  const syntaxError = await t.throwsAsync(async () => {
    await db.exec("SYNTAX ERROR");
  }, {
    instanceOf: t.context.errorType,
    message: 'near "SYNTAX": syntax error',
    code: 'SQLITE_ERROR'
  });

  t.is(syntaxError.rawCode, 1)
  const noTableError = await t.throwsAsync(async () => {
    await db.exec("SELECT * FROM missing_table");
  }, {
    instanceOf: t.context.errorType,
    message: "no such table: missing_table",
    code: 'SQLITE_ERROR'
  });
  t.is(noTableError.rawCode, 1)
});

test.serial("Database.prepare() after close()", async (t) => {
  const db = t.context.db;
  db.close();
  await t.throwsAsync(async () => {
    await db.prepare("SELECT 1");
  }, {
    instanceOf: TypeError,
    message: "The database connection is not open"
  });
});

test.serial("Database.exec() after close()", async (t) => {
  const db = t.context.db;
  db.close();
  await t.throwsAsync(async () => {
    await db.exec("SELECT 1");
  }, {
    instanceOf: TypeError,
    message: "The database connection is not open"
  });
});

test.serial("Database.interrupt()", async (t) => {
  const db = t.context.db;
  const stmt = await db.prepare("WITH RECURSIVE infinite_loop(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM infinite_loop) SELECT * FROM infinite_loop;");
  const fut = stmt.all();
  // Wait for the query to start executing on the tokio runtime before
  // interrupting, otherwise the interrupt flag may be set before the first
  // sqlite3_step() and get consumed without effect on some platforms.
  await new Promise(resolve => setTimeout(resolve, 100));
  db.interrupt();
  await t.throwsAsync(async () => {
    await fut;
  }, {
    instanceOf: t.context.errorType,
    message: 'interrupted',
    code: 'SQLITE_INTERRUPT'
  });
});


test.serial("Statement.interrupt()", async (t) => {
  const db = t.context.db;
  const stmt = await db.prepare("WITH RECURSIVE infinite_loop(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM infinite_loop) SELECT * FROM infinite_loop;");
  const fut = stmt.all();
  await new Promise(resolve => setTimeout(resolve, 100));
  stmt.interrupt();
  await t.throwsAsync(async () => {
    await fut;
  }, {
    instanceOf: t.context.errorType,
    message: 'interrupted',
    code: 'SQLITE_INTERRUPT'
  });
});

test.serial("Database.close() releases open statements and iterators", async (t) => {
  const path = genDatabaseFilename();
  const [conn1] = await connect(path);
  await conn1.exec("CREATE TABLE t(x)");
  await conn1.exec("INSERT INTO t VALUES (1), (2)");
  const stmt = await conn1.prepare("SELECT x FROM t");
  const iterator = await stmt.iterate();
  // A partially consumed iterator keeps a read transaction open.
  t.is((await iterator.next()).value.x, 1);
  conn1.close();

  // A live reader would hold a SHARED lock and make this write fail with SQLITE_BUSY.
  const [conn2] = await connect(path);
  await t.notThrowsAsync(() => conn2.exec("INSERT INTO t VALUES (3)"));
  await t.throwsAsync(() => stmt.all(), {
    instanceOf: TypeError,
    message: "The database connection is not open",
  });
  await t.throwsAsync(() => iterator.next(), {
    instanceOf: TypeError,
    message: "The database connection is not open",
  });
  conn2.close();
  // Fails with EBUSY on Windows if the database file is still open.
  fs.unlinkSync(path);
});

test.serial("Timeout option", async (t) => {
  const timeout = 1000;
  const path = genDatabaseFilename();
  const [conn1] = await connect(path);
  await conn1.exec("CREATE TABLE t(x)");
  await conn1.exec("BEGIN IMMEDIATE");
  await conn1.exec("INSERT INTO t VALUES (1)")
  const options = { timeout };
  const [conn2] = await connect(path, options);
  const start = Date.now();
  try {
    await conn2.exec("INSERT INTO t VALUES (1)")
  } catch (e) {
    t.is(e.code, "SQLITE_BUSY");
    const end = Date.now();
    const elapsed = end - start;
    // Allow some tolerance for the timeout.
    t.is(elapsed > timeout/2, true);
  }
  conn1.close();
  conn2.close();
  fs.unlinkSync(path);
});

test.serial("Query timeout option interrupts long-running query", async (t) => {
  const queryTimeout = 100;
  const [db, errorType] = await connect(":memory:", { defaultQueryTimeout: queryTimeout });
  const stmt = await db.prepare(
    "WITH RECURSIVE infinite_loop(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM infinite_loop) SELECT * FROM infinite_loop;"
  );

  await t.throwsAsync(async () => {
    await stmt.all();
  }, {
    instanceOf: errorType,
    message: "interrupted",
    code: "SQLITE_INTERRUPT",
  });

  db.close();
});

test.serial("Query timeout resets batched Statement.all() for reuse", async (t) => {
  const [db, errorType] = await connect(":memory:");
  const stmt = await db.prepare(`
    WITH RECURSIVE numbers(value) AS (
      SELECT 1
      UNION ALL
      SELECT value + 1 FROM numbers WHERE value < ?
    )
    SELECT value FROM numbers
  `);

  await t.throwsAsync(async () => {
    await stmt.all(1_000_000_000, { queryTimeout: 100, batchSize: 100 });
  }, {
    instanceOf: errorType,
    message: "interrupted",
    code: "SQLITE_INTERRUPT",
  });

  t.deepEqual(await stmt.all(3, { batchSize: 2 }), [
    { value: 1 },
    { value: 2 },
    { value: 3 },
  ]);

  db.close();
});

test.serial("Query timeout option interrupts long-running Statement.get()", async (t) => {
  const [db, errorType] = await connect(":memory:", { defaultQueryTimeout: 100 });
  const stmt = await db.prepare(`
    WITH RECURSIVE numbers(value) AS (
      SELECT 1
      UNION ALL
      SELECT value + 1 FROM numbers WHERE value < 1000000000
    )
    SELECT sum(value) FROM numbers;
  `);

  const error = await t.throwsAsync(async () => {
    await stmt.get();
  });
  t.truthy(error);
  t.true(error instanceof Error);
  t.true(error instanceof errorType);
  t.true(error.message.toLowerCase().includes("interrupt"));
  t.is(error.code, "SQLITE_INTERRUPT");

  db.close();
});

test.serial("Query timeout option allows short-running query", async (t) => {
  const [db] = await connect(":memory:", { defaultQueryTimeout: 100 });
  const stmt = await db.prepare("SELECT 1 AS value");
  t.deepEqual(await stmt.get(), { value: 1 });
  db.close();
});

test.serial("Stale timeout guard from exhausted iterator does not interrupt later queries", async (t) => {
  t.timeout(30_000);
  const [db] = await connect(":memory:", { defaultQueryTimeout: 1_000 });

  // Insert test data.
  await db.exec("CREATE TABLE t(x INTEGER)");
  const insert = await db.prepare("INSERT INTO t VALUES (?)");
  for (let i = 0; i < 2_000; i++) {
    await insert.run(i);
  }

  // Run many sequential queries via stmt.all() (which uses iterate() internally).
  // Each query finishes well under the timeout, but if the RowsIterator's
  // TimeoutGuard is not released until GC, stale guards will fire and
  // interrupt unrelated later queries.
  const stmt = await db.prepare("SELECT * FROM t ORDER BY x ASC");
  for (let i = 0; i < 150; i++) {
    const rows = await stmt.all(undefined, { batchSize: 250 });
    t.is(rows.length, 2_000);
  }

  db.close();
});

test.serial("Per-query timeout option interrupts long-running Statement.all()", async (t) => {
  const [db, errorType] = await connect(":memory:");
  const stmt = await db.prepare(
    "WITH RECURSIVE infinite_loop(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM infinite_loop) SELECT * FROM infinite_loop;"
  );

  await t.throwsAsync(async () => {
    await stmt.all(undefined, { queryTimeout: 100 });
  }, {
    instanceOf: errorType,
    message: "interrupted",
    code: "SQLITE_INTERRUPT",
  });

  db.close();
});

test.serial("Per-query timeout option interrupts long-running Statement.get()", async (t) => {
  const [db, errorType] = await connect(":memory:");
  const stmt = await db.prepare(`
    WITH RECURSIVE numbers(value) AS (
      SELECT 1
      UNION ALL
      SELECT value + 1 FROM numbers WHERE value < 1000000000
    )
    SELECT sum(value) FROM numbers;
  `);

  const error = await t.throwsAsync(async () => {
    await stmt.get(undefined, { queryTimeout: 100 });
  });
  t.truthy(error);
  t.true(error instanceof Error);
  t.true(error instanceof errorType);
  t.true(error.message.toLowerCase().includes("interrupt"));
  t.is(error.code, "SQLITE_INTERRUPT");

  db.close();
});

test.serial("Timeout on Statement.get() does not leak into later prepare()/EXPLAIN", async (t) => {
  t.timeout(30_000);
  const [db, errorType] = await connect(":memory:");
  const longRunningStmt = await db.prepare(`
    WITH RECURSIVE numbers(value) AS (
      SELECT 1
      UNION ALL
      SELECT value + 1 FROM numbers WHERE value < 1000000000
    )
    SELECT sum(value) FROM numbers;
  `);

  for (let i = 0; i < 20; i++) {
    const error = await t.throwsAsync(async () => {
      await longRunningStmt.get(undefined, { queryTimeout: 50 });
    });
    t.truthy(error);
    t.true(error instanceof errorType);
    t.true(error.message.toLowerCase().includes("interrupt"));

    const explainStmt = await db.prepare("EXPLAIN QUERY PLAN SELECT 1");
    const explainRows = await explainStmt.all();
    t.true(explainRows.length > 0);
  }

  db.close();
});

test.serial("Query timeout interrupts long-running queries under concurrency", async (t) => {
  t.timeout(30_000);
  const [db] = await connect(":memory:");

  // Run many never-ending queries concurrently, each on its own statement so
  // they genuinely run in parallel. Every one must be interrupted by its own
  // query timeout, leaving no query running.
  const CONCURRENCY = 20;
  const sql =
    "WITH RECURSIVE inf(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM inf) SELECT * FROM inf";

  let interrupts = 0;
  const promises = [];
  for (let i = 0; i < CONCURRENCY; i++) {
    promises.push(
      db.prepare(sql).then((stmt) =>
        stmt.all(undefined, { queryTimeout: 100 }).catch((err) => {
          if (err.code === "SQLITE_INTERRUPT") {
            interrupts++;
          } else {
            throw err;
          }
        })
      )
    );
  }
  await Promise.all(promises);

  t.is(interrupts, CONCURRENCY, `expected every query to time out, got ${interrupts}`);

  db.close();
});

test.serial("Per-query timeout option is accepted by Database.exec()", async (t) => {
  const [db] = await connect(":memory:");
  await db.exec("SELECT 1", { queryTimeout: 100 });
  t.pass();

  db.close();
});

// Build a statement that keeps the connection busy on a runtime thread for
// ~600ms on the current CPU (calibrating once so emulated runners like QEMU
// don't time out on a fixed iteration count).
let longRunningSql;
const getLongRunningSql = async (db) => {
  if (longRunningSql) return longRunningSql;
  const probeN = 100_000;
  const start = performance.now();
  await db.exec(`
    WITH RECURSIVE numbers(value) AS (
      SELECT 1
      UNION ALL
      SELECT value + 1 FROM numbers WHERE value < ${probeN}
    )
    SELECT sum(value) FROM numbers;
  `);
  const probeMs = Math.max(performance.now() - start, 1);
  const targetN = Math.max(
    10_000,
    Math.min(10_000_000, Math.round((probeN * 600) / probeMs))
  );
  longRunningSql = `
    WITH RECURSIVE numbers(value) AS (
      SELECT 1
      UNION ALL
      SELECT value + 1 FROM numbers WHERE value < ${targetN}
    )
    SELECT sum(value) FROM numbers;
  `;
  return longRunningSql;
};

// Starts the long-running statement and gives a runtime thread time to start
// stepping it. `isRunning()` tells whether it still holds the connection.
const startLongRunningStatement = async (db) => {
  const sql = await getLongRunningSql(db);
  let running = true;
  const busy = db.exec(sql).finally(() => {
    running = false;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  return { busy, isRunning: () => running };
};

// Measures how long `call` blocks the JavaScript thread while another
// statement holds the connection, without waiting for its promise.
const measureBlockingWhileBusy = async (db, call) => {
  const { busy, isRunning } = await startLongRunningStatement(db);
  const runningAtCall = isRunning();
  const start = performance.now();
  const pending = call();
  const blockedMs = performance.now() - start;
  await busy;
  const remainingMs = performance.now() - start;
  return { blockedMs, remainingMs, runningAtCall, result: await pending };
};

for (const [method, call] of [
  ["run", (stmt) => stmt.run(1)],
  // get() never reset on the JavaScript thread before it returned, so this
  // case guards against a regression rather than reproducing the bug.
  ["get", (stmt) => stmt.get(1)],
  ["all", (stmt) => stmt.all(1)],
  ["iterate", async (stmt) => {
    const rows = [];
    for await (const row of await stmt.iterate(1)) {
      rows.push(row);
    }
    return rows;
  }],
]) {
  test.serial(`Statement.${method}() does not block the event loop while the connection is busy`, async (t) => {
    const [db] = await connect(":memory:");
    await db.exec("CREATE TABLE t(x INTEGER)");
    await db.exec("INSERT INTO t VALUES (1)");
    const stmt = await db.prepare(
      method === "run" ? "UPDATE t SET x = ? WHERE x = 1" : "SELECT x FROM t WHERE x = ?"
    );
    // Run once so that the next call has a statement to reset.
    await call(stmt);

    const { blockedMs, remainingMs, runningAtCall, result } =
      await measureBlockingWhileBusy(db, () => call(stmt));
    t.true(runningAtCall, "the long-running statement finished before the call");
    // A blocking call waits until the long-running statement finishes, so it
    // takes about `remainingMs`. Compare with that rather than a fixed bound,
    // which a slow or emulated runner could exceed.
    t.true(remainingMs > 200, `long-running statement ran only ${remainingMs}ms after the call`);
    t.true(blockedMs < remainingMs / 4, `Statement.${method}() blocked for ${blockedMs}ms`);
    if (method === "run") {
      t.is(result.changes, 1);
    } else if (method === "get") {
      t.deepEqual(result, { x: 1 });
    } else {
      t.deepEqual(result, [{ x: 1 }]);
    }
    db.close();
  });
}

test.serial("Reused statement binds new parameters after reset", async (t) => {
  const [db] = await connect(":memory:");
  await db.exec("CREATE TABLE t(x INTEGER)");
  const insert = await db.prepare("INSERT INTO t VALUES (?)");
  const select = await db.prepare("SELECT x FROM t WHERE x = ?");
  for (let i = 0; i < 3; i++) {
    t.is((await insert.run(i)).changes, 1);
    t.deepEqual(await select.get(i), { x: i });
    t.deepEqual(await select.all(i), [{ x: i }]);
  }
  t.deepEqual(await select.all(3), []);
  t.is(await select.get(3), undefined);
  db.close();
});

for (const [method, call] of [
  ["run", (stmt, options) => stmt.run(1, options)],
  ["get", (stmt, options) => stmt.get(1, options)],
  ["all", (stmt, options) => stmt.all(1, options)],
  ["iterate", (stmt, options) => stmt.iterate(1, options)],
]) {
  test.serial(`Statement.${method}() queryTimeout counts waiting for the connection mutex`, async (t) => {
    const [db, errorType] = await connect(":memory:");
    await db.exec("CREATE TABLE t(x INTEGER)");
    await db.exec("INSERT INTO t VALUES (1)");
    const stmt = await db.prepare(
      method === "run" ? "UPDATE t SET x = ? WHERE x = 1" : "SELECT x FROM t WHERE x = ?"
    );
    await call(stmt);

    const { busy, isRunning } = await startLongRunningStatement(db);
    t.true(isRunning(), "the long-running statement finished before the call");
    const pending = call(stmt, { queryTimeout: 50 });
    await t.throwsAsync(() => pending, {
      instanceOf: errorType,
      code: "SQLITE_INTERRUPT",
    });
    await busy;
    db.close();
  });
}

// A timeout that fires after a statement finished leaves the interrupt flag set
// on the idle statement, as does interrupt() between calls. The next call must
// still run, because it resets the statement before it steps.
for (const [method, call, expected] of [
  ["run", (stmt) => stmt.run(1), (result) => result.changes === 0],
  ["get", (stmt) => stmt.get(1), (result) => result.x === 1],
  ["all", (stmt) => stmt.all(1), (result) => result.length === 1],
]) {
  test.serial(`Statement.${method}() ignores an interrupt of the idle statement`, async (t) => {
    const [db] = await connect(":memory:");
    await db.exec("CREATE TABLE t(x INTEGER)");
    await db.exec("INSERT INTO t VALUES (1)");
    const stmt = await db.prepare(
      method === "run" ? "UPDATE t SET x = ? WHERE x = 2" : "SELECT x FROM t WHERE x = ?"
    );
    stmt.interrupt();
    t.true(expected(await call(stmt)));
    db.close();
  });
}

test.serial("Concurrent writes over same connection", async (t) => {
  const db = t.context.db;
  await db.exec(`
    DROP TABLE IF EXISTS users;
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT)
  `);
  const stmt = await db.prepare("INSERT INTO users(name, email) VALUES (:name, :email)");
  const promises = [];
  for (let i = 0; i < 1000; i++) {
    promises.push(stmt.run({ name: "Alice", email: "alice@example.org" }));
  }
  await Promise.all(promises);
  const stmt2 = await db.prepare("SELECT * FROM users ORDER BY name");
  const rows = await stmt2.all();
  t.is(rows.length, 1000);
});

test.serial("Statement.reader [SELECT is true]", async (t) => {
  const db = t.context.db;
  const stmt = await db.prepare("SELECT * FROM users WHERE id = ?");
  t.is(stmt.reader, true);
});

test.serial("Statement.reader [INSERT is false]", async (t) => {
  const db = t.context.db;
  const stmt = await db.prepare("INSERT INTO users (name, email) VALUES (?, ?)");
  t.is(stmt.reader, false);
});

test.serial("Statement.reader [UPDATE is false]", async (t) => {
  const db = t.context.db;
  const stmt = await db.prepare("UPDATE users SET name = ? WHERE id = ?");
  t.is(stmt.reader, false);
});

test.serial("Statement.reader [DELETE is false]", async (t) => {
  const db = t.context.db;
  const stmt = await db.prepare("DELETE FROM users WHERE id = ?");
  t.is(stmt.reader, false);
});

test.serial("Statement.reader [INSERT RETURNING is true]", async (t) => {
  const db = t.context.db;
  const stmt = await db.prepare("INSERT INTO users (name, email) VALUES (?, ?) RETURNING *");
  t.is(stmt.reader, true);
});

test.serial("Statement.reader [UPDATE RETURNING is true]", async (t) => {
  const db = t.context.db;
  const stmt = await db.prepare("UPDATE users SET name = ? WHERE id = ? RETURNING *");
  t.is(stmt.reader, true);
});

test.serial("Statement.reader [DELETE RETURNING is true]", async (t) => {
  const db = t.context.db;
  const stmt = await db.prepare("DELETE FROM users WHERE id = ? RETURNING *");
  t.is(stmt.reader, true);
});

test.serial("Database.run() [positional]", async (t) => {
  const db = t.context.db;

  const info = await db.run(
    "INSERT INTO users(name, email) VALUES (?, ?)",
    "Carol",
    "carol@example.net"
  );
  t.is(info.changes, 1);
  t.is(info.lastInsertRowid, 3);

  const row = await db.get("SELECT name, email FROM users WHERE id = ?", 3);
  t.is(row.name, "Carol");
  t.is(row.email, "carol@example.net");
});

test.serial("Database.run() [named]", async (t) => {
  const db = t.context.db;

  const info = await db.run(
    "INSERT INTO users(name, email) VALUES (:name, :email)",
    { name: "Carol", email: "carol@example.net" }
  );
  t.is(info.changes, 1);
  t.is(info.lastInsertRowid, 3);
});

test.serial("Database.get() returns no rows", async (t) => {
  const db = t.context.db;
  t.is(await db.get("SELECT * FROM users WHERE id = ?", 0), undefined);
});

test.serial("Database.get() [positional]", async (t) => {
  const db = t.context.db;
  t.is((await db.get("SELECT * FROM users WHERE id = ?", 1)).name, "Alice");
  t.is((await db.get("SELECT * FROM users WHERE id = ?", 2)).name, "Bob");
});

test.serial("Database.get() [named]", async (t) => {
  const db = t.context.db;
  t.is(
    (await db.get("SELECT * FROM users WHERE id = :id", { id: 1 })).name,
    "Alice"
  );
});

test.serial("Database.all()", async (t) => {
  const db = t.context.db;
  const expected = [
    { id: 1, name: "Alice", email: "alice@example.org" },
    { id: 2, name: "Bob", email: "bob@example.com" },
  ];
  t.deepEqual(await db.all("SELECT * FROM users"), expected);
});

test.serial("Database.all() [positional]", async (t) => {
  const db = t.context.db;
  const expected = [{ id: 1, name: "Alice", email: "alice@example.org" }];
  t.deepEqual(await db.all("SELECT * FROM users WHERE id = ?", 1), expected);
});

test.serial("Database.iterate()", async (t) => {
  const db = t.context.db;
  const expected = [1, 2];
  let idx = 0;
  for await (const row of await db.iterate("SELECT * FROM users")) {
    t.is(row.id, expected[idx++]);
  }
  t.is(idx, 2);
});

test.serial("Database.iterate() [positional]", async (t) => {
  const db = t.context.db;
  let count = 0;
  for await (const row of await db.iterate(
    "SELECT * FROM users WHERE id = ?",
    2
  )) {
    t.is(row.name, "Bob");
    count++;
  }
  t.is(count, 1);
});

test.serial("Database.run() forwards queryOptions", async (t) => {
  const db = t.context.db;
  await t.throwsAsync(
    async () => {
      await db.run(
        "WITH RECURSIVE infinite(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM infinite) SELECT count(*) FROM infinite",
        { queryTimeout: 50 }
      );
    },
    { instanceOf: t.context.errorType, code: "SQLITE_INTERRUPT" }
  );
});

test.serial("Database.batch() returns per-statement result sets", async (t) => {
  const db = t.context.db;

  const results = await db.batch([
    { sql: "INSERT INTO users (id, name, email) VALUES (?, ?, ?)", args: [3, "Carol", "carol@example.org"] },
    { sql: "UPDATE users SET email = ? WHERE id = ?", args: ["alice@new.org", 1] },
    "SELECT id, name FROM users ORDER BY id",
  ]);

  t.true(Array.isArray(results));
  t.is(results.length, 3);

  // INSERT
  t.deepEqual(results[0].columns, []);
  t.deepEqual(results[0].columnTypes, []);
  t.deepEqual(results[0].rows, []);
  t.is(results[0].rowsAffected, 1);

  // UPDATE
  t.is(results[1].rowsAffected, 1);

  // SELECT
  t.deepEqual(results[2].columns, ["id", "name"]);
  t.is(results[2].rowsAffected, 0);
  t.is(results[2].rows.length, 3);

  // Default Statement.all() row shape
  const row = results[2].rows[0];
  t.false(Array.isArray(row));
  t.is(row.id, 1);
  t.is(row.name, "Alice");

  t.is(results[0].toJSON, undefined);
});

test.serial("Database.batch() with named args", async (t) => {
  const db = t.context.db;
  const results = await db.batch([
    { sql: "SELECT * FROM users WHERE id = :id", args: { id: 2 } },
  ]);
  t.is(results.length, 1);
  t.is(results[0].rows.length, 1);
  t.is(results[0].rows[0].name, "Bob");
});

test.serial("Database.batch() with raw rows", async (t) => {
  const db = t.context.db;
  const results = await db.batch([
    { sql: "SELECT id, name FROM users WHERE id = ?", args: [1] },
  ], { raw: true });
  t.is(results.length, 1);
  t.deepEqual(results[0].rows, [[1, "Alice"]]);
});

test.serial("Database.batch() rolls back on error when given a mode", async (t) => {
  const db = t.context.db;
  await t.throwsAsync(async () => {
    await db.batch([
      { sql: "INSERT INTO users (id, name, email) VALUES (?, ?, ?)", args: [10, "Dan", "dan@example.org"] },
      { sql: "INSERT INTO users (id, name, email) VALUES (?, ?, ?)", args: [1, "Dup", "dup@example.org"] },
    ], "write");
  });
  // The first insert must have been rolled back.
  const stmt = await db.prepare("SELECT count(*) AS c FROM users WHERE id = 10");
  const row = await stmt.get();
  t.is(row.c, 0);
});

test.serial("Database.batch() rejects non-array argument", async (t) => {
  const db = t.context.db;
  await t.throwsAsync(() => db.batch("SELECT 1"), { instanceOf: TypeError });
});

const connect = async (path_opt, options = {}) => {
  const path = path_opt ?? "hello.db";
  const provider = process.env.PROVIDER;
  const database = process.env.LIBSQL_DATABASE ?? path;
  const libsql = await import("libsql/promise");
  const db = await libsql.connect(database, options);
  return [db, libsql.SqliteError];
};

/// Generate a unique database filename
const genDatabaseFilename = () => {
  return `test-${crypto.randomBytes(8).toString('hex')}.db`;
};
