import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ENTRY_PATH = fileURLToPath(new URL("../dist/index.js", import.meta.url));

class McpTestClient {
  constructor(env) {
    this.child = spawn(process.execPath, [ENTRY_PATH], {
      env: { PATH: process.env.PATH, ...env },
      stdio: ["pipe", "pipe", "pipe"]
    });
    this.buffer = "";
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = "";

    this.child.stdout.on("data", (chunk) => {
      this.buffer += chunk.toString();
      let newlineIdx;
      while ((newlineIdx = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, newlineIdx).trim();
        this.buffer = this.buffer.slice(newlineIdx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve, timer } = this.pending.get(msg.id);
          clearTimeout(timer);
          this.pending.delete(msg.id);
          resolve(msg);
        }
      }
    });

    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString();
    });

    this.child.on("close", (code) => {
      for (const [, { reject, timer }] of this.pending) {
        clearTimeout(timer);
        reject(new Error(`Server exited early with code ${code}: ${this.stderr}`));
      }
      this.pending.clear();
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for response to "${method}"`));
      }, 8000);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async close() {
    if (this.child.exitCode !== null) return;
    await new Promise((resolve) => {
      this.child.once("close", resolve);
      this.child.kill();
    });
  }
}

describe("startup validation", () => {
  it("exits with code 1 when DB_USER and DB_NAME are missing", async () => {
    const { code, stderr } = await new Promise((resolve) => {
      const child = spawn(process.execPath, [ENTRY_PATH], {
        env: { PATH: process.env.PATH },
        stdio: ["pipe", "pipe", "pipe"]
      });
      let output = "";
      child.stderr.on("data", (chunk) => {
        output += chunk.toString();
      });
      child.on("close", (exitCode) => resolve({ code: exitCode, stderr: output }));
    });

    assert.equal(code, 1);
    assert.match(stderr, /Missing required environment variables/);
  });
});

describe("MCP protocol and read-only enforcement", () => {
  /** @type {McpTestClient} */
  let client;

  before(async () => {
    client = new McpTestClient({
      DB_USER: "testuser",
      DB_NAME: "testdb",
      DB_HOST: "127.0.0.1",
      // Closed port so validated queries fail fast at connection time without a live DB
      DB_PORT: "1"
    });

    const initRes = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-runner", version: "1.0.0" }
    });
    assert.equal(initRes.result.serverInfo.name, "local-mcp-postgresql-reader");
    client.notify("notifications/initialized");
  });

  after(async () => {
    await client.close();
  });

  it("lists run_select_query with read-only annotations", async () => {
    const res = await client.request("tools/list");
    assert.equal(res.result.tools.length, 1);
    const [tool] = res.result.tools;
    assert.equal(tool.name, "run_select_query");
    assert.deepEqual(tool.inputSchema.required, ["query"]);
    assert.equal(tool.annotations?.readOnlyHint, true);
    assert.equal(tool.annotations?.destructiveHint, false);
  });

  const rejectedQueries = [
    ["empty query", "   ", /A SQL query must be provided/i],
    ["DROP statement", "DROP TABLE users", /not allowed/i],
    ["INSERT statement", "INSERT INTO users VALUES (1)", /not allowed/i],
    ["UPDATE statement", "UPDATE users SET name = 'x'", /not allowed/i],
    ["DELETE statement", "DELETE FROM users", /not allowed/i],
    ["TRUNCATE statement", "TRUNCATE users", /not allowed/i],
    ["multi-statement query", "SELECT 1; DROP TABLE users;", /Multiple SQL statements/i],
    ["SELECT FOR UPDATE", "SELECT * FROM users FOR UPDATE", /Keyword "UPDATE" is not allowed/i],
    ["write CTE", "WITH x AS (DELETE FROM users RETURNING *) SELECT * FROM x", /Keyword "DELETE" is not allowed/i],
    ["SET command", "SET default_transaction_read_only = off", /not allowed/i],
    ["unterminated block comment", "/* unterminated", /Unterminated block comment/i],
    ["unterminated dollar-quoted string", "SELECT $tag$unterminated", /Unterminated dollar-quoted/i],
    ["unterminated escape string", "SELECT E'broken\\' ; DROP TABLE x", /Unterminated string literal/i],
    ["unterminated string literal", "SELECT 'unterminated", /Unterminated string literal/i],
    ["unterminated quoted identifier", 'SELECT "unterminated', /Unterminated quoted identifier/i]
  ];

  for (const [label, query, expectedPattern] of rejectedQueries) {
    it(`rejects ${label}`, async () => {
      const res = await client.request("tools/call", {
        name: "run_select_query",
        arguments: { query }
      });
      assert.equal(res.result.isError, true);
      assert.match(res.result.content[0].text, expectedPattern);
    });
  }

  const allowedQueries = [
    ["columns containing blocked substrings", "SELECT updated_at, created_at, deleted_at FROM users;"],
    ["read-only WITH CTE", "WITH active AS (SELECT id FROM users) SELECT * FROM active"],
    ["EXPLAIN SELECT", "EXPLAIN SELECT 1"],
    ["SHOW setting", "SHOW search_path;"],
    ["escaped string literal", "SELECT E'it\\'s; DROP TABLE users' AS txt"],
    ["dollar-quoted string literal", "SELECT $tag$foo; DROP TABLE x;$tag$ AS txt"],
    ["single-quoted keywords", "SELECT 'delete update insert' AS txt"],
    ["comments containing keywords", "SELECT /* DROP TABLE users */ 1 -- DELETE FROM users"]
  ];

  for (const [label, query] of allowedQueries) {
    it(`allows ${label} past SQL validation`, async () => {
      const res = await client.request("tools/call", {
        name: "run_select_query",
        arguments: { query }
      });
      assert.equal(res.result.isError, true);
      assert.match(res.result.content[0].text, /Database Connection Error:/);
    });
  }
});
