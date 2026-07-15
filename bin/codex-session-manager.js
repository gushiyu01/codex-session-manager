#!/usr/bin/env node
import { runCli } from '../src/cli.js';

try {
  const code = await runCli(process.argv.slice(2));
  if (Number.isInteger(code)) process.exitCode = code;
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Error: ${message}\n`);
  process.exitCode = 1;
}
