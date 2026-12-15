#!/usr/bin/env node
// Fake `claude mcp ...` for tests: appends its argv as one JSON line to FAKE_CLAUDE_LOG, then exits 0.
// With FAKE_CLAUDE_FAIL=1 it prints an error to stderr and exits 1 (the `add` call; `remove` also fails then, which is ignored).
"use strict";
const fs = require("fs");

const log = process.env.FAKE_CLAUDE_LOG;
if (log) fs.appendFileSync(log, JSON.stringify(process.argv.slice(2)) + "\n");
if (process.env.FAKE_CLAUDE_FAIL === "1") {
  process.stderr.write("fake claude: cannot write config\n");
  process.exit(1);
}
process.stdout.write("Added stdio MCP server agenv\n");
