#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import pg from "pg";
const { Pool } = pg;
// 1. Initialize the PostgreSQL Connection Pool
// Uses standard database environment variables matching local-mcp-mysql-reader
const parsedPort = Number.parseInt(process.env.DB_PORT || "5432", 10);
const sslEnabled = process.env.DB_SSL === "true" || process.env.DB_SSL === "require";
const pool = new Pool({
    host: process.env.DB_HOST || "localhost",
    user: process.env.DB_USER || "",
    password: process.env.DB_PASSWORD || "",
    database: process.env.DB_NAME || "",
    port: Number.isNaN(parsedPort) ? 5432 : parsedPort,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    ...(sslEnabled ? { ssl: { rejectUnauthorized: false } } : {})
});
const READ_ONLY_LEADING_KEYWORDS = new Set([
    "SELECT",
    "WITH",
    "EXPLAIN",
    "SHOW",
    "VALUES",
    "TABLE"
]);
const FORBIDDEN_KEYWORDS = new Set([
    "INSERT",
    "UPDATE",
    "DELETE",
    "DROP",
    "ALTER",
    "TRUNCATE",
    "CREATE",
    "GRANT",
    "REVOKE",
    "COPY",
    "CALL",
    "DO",
    "MERGE",
    "VACUUM",
    "REINDEX",
    "CLUSTER",
    "LOCK",
    "COMMENT",
    "SECURITY",
    "SET",
    "RESET",
    "DISCARD",
    "BEGIN",
    "COMMIT",
    "ROLLBACK",
    "SAVEPOINT",
    "PREPARE",
    "EXECUTE",
    "DEALLOCATE",
    "LISTEN",
    "NOTIFY",
    "UNLISTEN"
]);
/**
 * Strips SQL comments and string/dollar-quoted literals so keyword and
 * statement-boundary checks do not false-positive on literal values or
 * miss obfuscated statements.
 */
function sanitizeSqlForInspection(sql) {
    let out = "";
    let i = 0;
    while (i < sql.length) {
        const ch = sql[i];
        const next = sql[i + 1];
        // Line comment: -- ...
        if (ch === "-" && next === "-") {
            i += 2;
            while (i < sql.length && sql[i] !== "\n") {
                i += 1;
            }
            out += " ";
            continue;
        }
        // Block comment: /* ... */ (supports nesting in PostgreSQL)
        if (ch === "/" && next === "*") {
            let depth = 1;
            i += 2;
            while (i < sql.length && depth > 0) {
                if (sql[i] === "/" && sql[i + 1] === "*") {
                    depth += 1;
                    i += 2;
                }
                else if (sql[i] === "*" && sql[i + 1] === "/") {
                    depth -= 1;
                    i += 2;
                }
                else {
                    i += 1;
                }
            }
            if (depth > 0) {
                return { sanitized: "", error: "Unterminated block comment in SQL query." };
            }
            out += " ";
            continue;
        }
        // Escape string literal: E'...' / e'...' (supports \' and '' escapes)
        const prev = i > 0 ? sql[i - 1] : undefined;
        const afterWordChar = prev !== undefined && /[A-Za-z0-9_$]/.test(prev);
        if (!afterWordChar && (ch === "E" || ch === "e") && next === "'") {
            let closed = false;
            i += 2;
            while (i < sql.length) {
                if (sql[i] === "\\") {
                    i += 2;
                }
                else if (sql[i] === "'") {
                    if (sql[i + 1] === "'") {
                        i += 2;
                    }
                    else {
                        i += 1;
                        closed = true;
                        break;
                    }
                }
                else {
                    i += 1;
                }
            }
            if (!closed) {
                return { sanitized: "", error: "Unterminated string literal in SQL query." };
            }
            out += " '' ";
            continue;
        }
        // Single-quoted string literal: '...' (with '' escape)
        if (ch === "'") {
            let closed = false;
            i += 1;
            while (i < sql.length) {
                if (sql[i] === "'") {
                    if (sql[i + 1] === "'") {
                        i += 2;
                    }
                    else {
                        i += 1;
                        closed = true;
                        break;
                    }
                }
                else {
                    i += 1;
                }
            }
            if (!closed) {
                return { sanitized: "", error: "Unterminated string literal in SQL query." };
            }
            out += " '' ";
            continue;
        }
        // Double-quoted identifier: "..." (with "" escape)
        if (ch === '"') {
            let closed = false;
            i += 1;
            while (i < sql.length) {
                if (sql[i] === '"') {
                    if (sql[i + 1] === '"') {
                        i += 2;
                    }
                    else {
                        i += 1;
                        closed = true;
                        break;
                    }
                }
                else {
                    i += 1;
                }
            }
            if (!closed) {
                return { sanitized: "", error: "Unterminated quoted identifier in SQL query." };
            }
            out += ' "ident" ';
            continue;
        }
        // Dollar-quoted string literal: $tag$...$tag$
        if (ch === "$") {
            const tagMatch = sql.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
            if (tagMatch) {
                const tag = tagMatch[0];
                const endIdx = sql.indexOf(tag, i + tag.length);
                if (endIdx === -1) {
                    return { sanitized: "", error: "Unterminated dollar-quoted string in SQL query." };
                }
                i = endIdx + tag.length;
                out += " '' ";
                continue;
            }
        }
        out += ch;
        i += 1;
    }
    return { sanitized: out.trim() };
}
function validateReadOnlyQuery(sqlQuery) {
    const { sanitized, error } = sanitizeSqlForInspection(sqlQuery);
    if (error) {
        return error;
    }
    if (!sanitized) {
        return "A non-empty SQL query must be provided.";
    }
    // Allow at most one optional trailing semicolon; reject multi-statement queries
    const withoutTrailingSemicolon = sanitized.replace(/;\s*$/, "").trim();
    if (withoutTrailingSemicolon.includes(";")) {
        return "Multiple SQL statements are not permitted in read-only mode.";
    }
    const tokens = withoutTrailingSemicolon.match(/[A-Za-z_][A-Za-z0-9_]*/g);
    if (!tokens || tokens.length === 0) {
        return "Could not determine SQL statement type.";
    }
    const firstKeyword = tokens[0].toUpperCase();
    if (!READ_ONLY_LEADING_KEYWORDS.has(firstKeyword)) {
        return `Statement type "${firstKeyword}" is not allowed. Only read-only SELECT queries are permitted.`;
    }
    for (const token of tokens) {
        const upper = token.toUpperCase();
        if (FORBIDDEN_KEYWORDS.has(upper)) {
            return `Keyword "${upper}" is not allowed in read-only mode.`;
        }
    }
    return null;
}
// 2. Initialize the MCP Server
const server = new Server({ name: "local-mcp-postgresql-reader", version: "1.0.0" }, { capabilities: { tools: {} } });
// 3. Describe the tool to the AI
server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
        tools: [
            {
                name: "run_select_query",
                description: "Executes a SELECT query on the local PostgreSQL database to read data or inspect schemas. Only read-only SELECT queries are permitted.",
                inputSchema: {
                    type: "object",
                    properties: {
                        query: {
                            type: "string",
                            description: "The raw SQL SELECT query to execute."
                        }
                    },
                    required: ["query"]
                }
            }
        ]
    };
});
// 4. Handle the query execution
server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name === "run_select_query") {
        const sqlQuery = request.params.arguments?.query;
        if (typeof sqlQuery !== "string" || !sqlQuery.trim()) {
            return {
                isError: true,
                content: [{ type: "text", text: "Error: A SQL query must be provided." }]
            };
        }
        // Safety constraint: Enforce read-only query validation before execution
        const validationError = validateReadOnlyQuery(sqlQuery);
        if (validationError) {
            return {
                isError: true,
                content: [{ type: "text", text: `Error: This MCP server is in read-only mode. ${validationError}` }]
            };
        }
        let client;
        try {
            client = await pool.connect();
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {
                isError: true,
                content: [{ type: "text", text: `Database Connection Error: ${message}` }]
            };
        }
        try {
            // Defense in depth: Execute inside a PostgreSQL READ ONLY transaction
            await client.query("BEGIN TRANSACTION READ ONLY");
            const result = await client.query(sqlQuery);
            const formattedResult = JSON.stringify(result.rows, null, 2);
            return {
                content: [{ type: "text", text: `Query executed successfully.\n\n${formattedResult}` }]
            };
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {
                isError: true,
                content: [{ type: "text", text: `Database Error: ${message}` }]
            };
        }
        finally {
            try {
                await client.query("ROLLBACK");
            }
            catch {
                // Ignore rollback errors if connection is already broken
            }
            client.release();
        }
    }
    throw new Error("Tool not found");
});
// 5. Start the server using stdio transport
async function run() {
    if (!process.env.DB_USER || !process.env.DB_NAME) {
        console.error("Missing required environment variables. Please provide DB_USER and DB_NAME.");
        process.exit(1);
    }
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error("Local PostgreSQL Reader MCP Server running on stdio");
}
run().catch((error) => {
    console.error(error);
    process.exit(1);
});
//# sourceMappingURL=index.js.map