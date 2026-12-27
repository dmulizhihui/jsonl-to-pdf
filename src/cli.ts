#!/usr/bin/env node
import { defineCommand, runMain } from "citty";
import { convertCommand } from "./commands/convert.js";
import { listCommand } from "./commands/list.js";
import { ExitCode, fail } from "./utils/exit.js";
import { log } from "./utils/log.js";

// If the first positional argument doesn't name a known subcommand, default
// to `convert` so `jsonl-to-pdf <file>` and `jsonl-to-pdf` (no args) both work
// without colliding with citty's subcommand routing.
const KNOWN = new Set(["convert", "list", "--help", "-h", "--version", "-v"]);
const argv = process.argv.slice(2);
if (argv.length === 0 || !KNOWN.has(argv[0])) {
  argv.unshift("convert");
}

// citty treats a standalone dash after a string option as another flag.
// Preserve the documented stdout destination without touching positional arguments.
for (let i = 1; i < argv.length && argv[i] !== "--"; i++) {
  if ((argv[i] === "-o" || argv[i] === "--output") && argv[i + 1] === "-") {
    argv.splice(i, 2, "--output=-");
  }
}

type OptionKind = "boolean" | "value";

const CONVERT_OPTIONS: ReadonlyMap<string, OptionKind> = new Map([
  ["--output", "value"],
  ["-o", "value"],
  ["--subagents", "boolean"],
  ["--subagents-mode", "value"],
  ["--compact", "boolean"],
  ["--thinking", "boolean"],
  ["--dark", "boolean"],
  ["--redact", "boolean"],
  ["--agent", "value"],
  ["--current", "boolean"],
]);

const LIST_OPTIONS: ReadonlyMap<string, OptionKind> = new Map([
  ["--json", "boolean"],
  ["--titles", "boolean"],
]);

const GLOBAL_OPTIONS = new Set(["--help", "-h", "--version", "-v"]);

validateOptions(argv);

/**
 * citty intentionally ignores unknown options. That is dangerous for this CLI:
 * a misspelled privacy flag can silently produce an export with the wrong
 * contents. Validate the selected command before discovery, prompts or file
 * conversion so a typo fails closed without reading session data or creating a
 * PDF.
 */
function validateOptions(rawArgs: string[]): void {
  const command = rawArgs[0];
  if (GLOBAL_OPTIONS.has(command)) return;

  const options = command === "list" ? LIST_OPTIONS : CONVERT_OPTIONS;
  for (let index = 0; index < rawArgs.length; index += 1) {
    const token = rawArgs[index];
    if (token === "--") return;
    if (!token.startsWith("-") || token === "-") continue;
    if (GLOBAL_OPTIONS.has(token)) continue;

    const equals = token.indexOf("=");
    const name = equals === -1 ? token : token.slice(0, equals);
    const negativeName = name.startsWith("--no-") ? `--${name.slice(5)}` : undefined;
    const optionName = negativeName ?? name;
    const kind = options.get(optionName);
    if (kind === undefined || (negativeName !== undefined && kind !== "boolean")) {
      fail(
        ExitCode.BadArgs,
        `Unknown option ${JSON.stringify(name)}. Run 'jsonl-to-pdf ${command} --help' for available options.`,
      );
    }

    if (kind === "value" && equals === -1) {
      const next = rawArgs[index + 1];
      if (next === undefined || next === "--" || (next.startsWith("-") && next !== "-")) {
        fail(ExitCode.BadArgs, `Option ${JSON.stringify(name)} needs a value.`);
      }
      index += 1;
    }
  }
}

const main = defineCommand({
  meta: {
    name: "jsonl-to-pdf",
    version: "1.0.3",
    description:
      "Turn AI coding-agent sessions (Claude Code today, more soon) into shareable PDFs.",
  },
  subCommands: {
    convert: convertCommand,
    list: listCommand,
  },
});

process.on("SIGINT", () => {
  process.stderr.write("\nInterrupted.\n");
  process.exit(ExitCode.Sigint);
});

runMain(main, { rawArgs: argv }).catch((err: unknown) => {
  if (err instanceof Error) {
    log.error(err.message);
    if (process.env.DEBUG) process.stderr.write(`${err.stack}\n`);
  } else {
    log.error(String(err));
  }
  process.exit(ExitCode.Generic);
});
