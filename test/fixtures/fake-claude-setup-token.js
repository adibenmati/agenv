#!/usr/bin/env node
// Fake `claude setup-token` for tests. Appends what it was started with (argv, CLAUDE_CONFIG_DIR, the two auth vars)
// to the file named by FAKE_CLAUDE_RECORD, then prints a token the way a redrawing TUI does: split across two
// lines with cursor codes between the halves. A file named "silent" next to the record file makes it print no token
// (a sign-in the user abandons). Either way it then stays alive until it is killed.
"use strict";
const fs = require("fs"), path = require("path");

const rec = process.env.FAKE_CLAUDE_RECORD;
const configDir = process.env.CLAUDE_CONFIG_DIR || null;
if (rec) {
  fs.appendFileSync(rec, JSON.stringify({
    pid: process.pid, argv: process.argv.slice(2), configDir, configDirExisted: !!configDir && fs.existsSync(configDir),
    apiKey: process.env.ANTHROPIC_API_KEY || "", oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN || "",
  }) + "\n");
}
const silent = !!rec && fs.existsSync(path.join(path.dirname(rec), "silent"));

if (silent) {
  process.stdout.write("Paste code here if prompted > ");
} else {
  const half = "A".repeat(20);
  process.stdout.write(
    "\x1b[32mYour OAuth token (valid for 1 year):\x1b[39m\r\n\r\n" +
    "\x1b[1msk-ant-oat01-" + half + "\r\n\x1b[1G\x1b[2K" + half + "\x1b[22m\r\n\r\n" +
    "Store this token securely. You won't be able to see it again.\r\n");
}
setInterval(() => {}, 1000);
