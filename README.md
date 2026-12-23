# local-mcp-postgresql-reader

[![npm version](https://img.shields.io/npm/v/local-mcp-postgresql-reader.svg)](https://www.npmjs.com/package/local-mcp-postgresql-reader)
[![License: ISC](https://img.shields.io/badge/License-ISC-blue.svg)](https://opensource.org/licenses/ISC)

An open-source [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server that allows AI assistants (Cursor, Claude Desktop, Windsurf, Antigravity, etc.) to safely read schemas and execute `SELECT` queries on your local PostgreSQL databases.

---

## 🌟 Features

* **Safe & Read-Only:** Enforces both query-level validation (allowing only single read-only statements such as `SELECT`, `WITH`, `EXPLAIN`, `SHOW`, `VALUES`, and `TABLE`) and database-level enforcement via `BEGIN TRANSACTION READ ONLY` (always rolled back after execution).
* **Smart Identifier Handling:** Ignores comments and string/identifier literals during inspection, so columns like `updated_at`, `created_at`, or `deleted_at` are allowed without false positives.
* **Environment Variable Configuration:** Credentials are kept secure and passed dynamically via environment variables.
* **Formatted JSON Output:** Formats query rows as clean, structured JSON so AI models can easily parse, analyze, and synthesize query results.
* **Plug-and-Play:** Zero manual schema boilerplate needed—just plug it into your MCP-compatible IDE or assistant and start asking questions.

---

## 📋 Prerequisites

* **Node.js**: `v18.0.0` or higher
* **PostgreSQL Server**: Accessible local database

---

## ⚙️ Environment Variables

The server uses standard database environment variables to establish a connection:

| Variable | Description | Default Value | Required |
| :--- | :--- | :--- | :--- |
| `DB_USER` | PostgreSQL database username | - | **Yes** |
| `DB_PASSWORD` | PostgreSQL database password | - | No (if empty) |
| `DB_NAME` | Database name to query | - | **Yes** |
| `DB_HOST` | Host address of the database | `localhost` | No |
| `DB_PORT` | Port of the database | `5432` | No |
| `DB_SSL` | Enable SSL (`true` or `require`) | `false` | No |

---

## 🚀 Quick Setup Guide

### 1. Build Locally

```bash
npm install
npm run build
```

### 2. Cursor IDE

Go to **Cursor Settings** > **Features** > **MCP Servers** > **+ Add New MCP Server**.

* **Name:** `local-mcp-postgresql-reader`
* **Type:** `command`
* **Command:**

  * **macOS / Linux:**
    ```bash
    npx -y local-mcp-postgresql-reader
    ```
  * **Windows:**
    ```cmd
    npx.cmd -y local-mcp-postgresql-reader
    ```

* **Environment Variables:**
  ```env
  DB_USER=your_db_user
  DB_PASSWORD=your_db_password
  DB_NAME=your_db_name
  DB_HOST=localhost
  DB_PORT=5432
  ```

### 3. Local Development Config (JSON)

```json
{
  "mcpServers": {
    "local-mcp-postgresql-reader": {
      "command": "node",
      "args": ["/path/to/local-mcp-postgresql-reader/dist/index.js"],
      "env": {
        "DB_USER": "your_db_user",
        "DB_PASSWORD": "your_db_password",
        "DB_NAME": "your_db_name",
        "DB_HOST": "localhost",
        "DB_PORT": "5432"
      }
    }
  }
}
```
