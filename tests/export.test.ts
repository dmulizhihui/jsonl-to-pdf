import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { writeExport } from "../src/commands/output.js";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const run = promisify(execFile);

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "j2pdf-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const id of ["first", "second"]) {
    await writeFile(join(dir, id + ".jsonl"), [
      { type: "ai-title", aiTitle: "Same title" },
      { type: "user", sessionId: id, message: { role: "user", content: id } },
    ].map((line) => JSON.stringify(line)).join("\n"));
  }
  const convert = (...args: string[]) => run(process.execPath, ["--import", loader, cli, ...args], {
    cwd: dir,
    env: { ...process.env, HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: dir },
    encoding: "buffer",
    timeout: 30000,
  });
  return { dir, convert };
}

function assertPdf(bytes: Buffer) {
  assert.equal(bytes.subarray(0, 5).toString(), "%PDF-");
  assert.match(bytes.subarray(-16).toString(), /%%EOF\s*$/);
}

test("CLI sharing flags produce the same PDFs as omitting the private blocks at source", async (t) => {
  const { dir, convert } = await fixture(t);
  const render = async (thinking: boolean, child: boolean, ...flags: string[]) => {
    const id = child ? "first" : "second";
    const line = (marker: string) => JSON.stringify({
      type: "assistant", sessionId: id,
      message: { role: "assistant", content: [
        ...(thinking ? [{ type: "thinking", thinking: "Private " + marker }] : []),
        { type: "text", text: marker },
      ] },
    });
    const title = JSON.stringify({ type: "ai-title", aiTitle: "Synthetic session" });
    await writeFile(join(dir, id + ".jsonl"), title + "\n" + line("Answer"));
    if (child) {
      const sub = join(dir, id, "subagents");
      await mkdir(sub, { recursive: true });
      await writeFile(join(sub, "agent.jsonl"), line("Child"));
    }
    const { stdout } = await convert("convert", id + ".jsonl", ...flags, "-o", "-");
    assertPdf(stdout);
    return stdout;
  };
  // The renderer derives PDF metadata from the fixture, so byte comparison
  // covers both the compressed pages and the document info without a PDF parser.
  const full = await render(true, true);
  const noThinking = await render(false, true);
  const noChildren = await render(true, false);
  const answerOnly = await render(false, false);
  assert.ok(!full.equals(noThinking) && !full.equals(noChildren));
  assert.ok(!answerOnly.equals(noThinking) && !answerOnly.equals(noChildren));
  assert.ok((await render(true, true, "--no-thinking")).equals(noThinking));
  assert.ok((await render(true, true, "--compact")).equals(noThinking));
  assert.ok((await render(true, true, "--no-subagents")).equals(noChildren));
  assert.ok((await render(true, true, "--subagents-mode", "none")).equals(noChildren));
  assert.ok((await render(true, true, "--no-thinking", "--no-subagents", "--subagents-mode", "appendix")).equals(answerOnly));
  const appendix = await render(false, true, "--subagents-mode", "appendix");
  assert.ok(!appendix.equals(answerOnly));
  assert.ok((await render(true, true, "--no-thinking", "--subagents-mode", "appendix")).equals(appendix));
  await assert.rejects(convert("first.jsonl", "--subagents-mode", "off", "-o", "-"), { code: 2 });
});

test("redaction covers PDF metadata, pages, generated filename and progress messages", async (t) => {
  const { dir, convert } = await fixture(t);
  const marker = "ghp_" + "SyntheticMarker".repeat(2);
  const file = marker + ".jsonl";
  const session = (value: string) => [
    { type: "ai-title", aiTitle: "Review " + value },
    { type: "user", sessionId: "test", cwd: "/" + value, gitBranch: value,
      message: { role: "user", content: value } },
    { type: "assistant", message: { role: "assistant", model: value, content: "Done" } },
  ].map((line) => JSON.stringify(line)).join("\n");
  await writeFile(join(dir, file), session(marker));
  const { stdout, stderr } = await convert(file, "--redact");
  assert.ok(!stdout.includes(marker) && !stderr.includes(marker));
  const path = stdout.toString().trim();
  assert.match(basename(path), /redacted/);
  const result = await readFile(path);
  assertPdf(result);
  assert.ok(!result.includes(marker));
  await writeFile(join(dir, "control.jsonl"), session("[redacted:github-token]"));
  const control = await convert("control.jsonl", "--output=-");
  assert.ok(result.equals(control.stdout));
});

test("the documented stdout forms emit only PDF bytes and leave no file behind", async (t) => {
  const { dir, convert } = await fixture(t);
  for (const options of [["-o", "-"], ["--output", "-"], ["--output=-"]]) {
    const { stdout, stderr } = await convert("convert", "first.jsonl", ...options);
    assertPdf(stdout);
    assert.match(stderr.toString(), /Rendering PDF/);
  }
  await assert.rejects(convert("first.jsonl", "-o"), { code: 2 });
  await assert.rejects(convert("convert", "-o", "-"), { code: 2 });
  assert.deepEqual((await readdir(dir)).sort(), ["first.jsonl", "second.jsonl"]);
});

test("a named export never overwrites a source, alias or existing PDF", async (t) => {
  const { dir, convert } = await fixture(t);
  const source = join(dir, "first.jsonl");
  const before = await readFile(source);
  await link(source, join(dir, "hardlink.pdf"));
  const paths = ["first.jsonl", "hardlink.pdf", "existing.pdf"];
  if (process.platform !== "win32") {
    await symlink(source, join(dir, "alias.pdf"));
    paths.push("alias.pdf");
  }
  await writeFile(join(dir, "existing.pdf"), "original PDF");
  for (const path of paths) {
    await assert.rejects(convert("first.jsonl", "-o", path), (error: Error & { code: number; stdout: Buffer; stderr: Buffer }) => {
      assert.equal(error.code, 2);
      assert.match(error.stderr.toString(), /File already exists/);
      assert.equal(error.stdout.length, 0);
      return true;
    });
  }
  assert.deepEqual(await readFile(source), before);
  assert.equal(await readFile(join(dir, "existing.pdf"), "utf8"), "original PDF");
});

test("simultaneous same-title exports keep both PDFs and print their actual paths", async (t) => {
  const { dir, convert } = await fixture(t);
  await writeFile(join(dir, "Same_title.pdf"), "earlier export");
  const results = await Promise.all([convert("first.jsonl"), convert("second.jsonl")]);
  const paths = results.map(({ stdout }) => stdout.toString().trim()).sort();
  assert.deepEqual(paths.map((path) => basename(path)), ["Same_title-2.pdf", "Same_title-3.pdf"]);
  for (const file of paths) {
    assert.ok(isAbsolute(file));
    assert.equal(await realpath(file), await realpath(join(dir, basename(file))));
    assertPdf(await readFile(file));
  }
  assert.equal(await readFile(join(dir, "Same_title.pdf"), "utf8"), "earlier export");
});

test("a failed renderer leaves no partial output or staging directory", async (t) => {
  const { dir } = await fixture(t);
  await assert.rejects(writeExport(join(dir, "output.pdf"), "unused", async (path) => {
    await writeFile(path, "incomplete");
    throw new Error("render failed");
  }), /render failed/);
  assert.deepEqual((await readdir(dir)).sort(), ["first.jsonl", "second.jsonl"]);
});

test("an invalid session timestamp cannot truncate an otherwise usable PDF", async (t) => {
  const { dir, convert } = await fixture(t);
  await writeFile(join(dir, "bad-time.jsonl"), JSON.stringify({
    type: "user", sessionId: "test", timestamp: "invalid", message: { role: "user", content: "ok" },
  }));
  await convert("bad-time.jsonl", "-o", "result.pdf");
  assertPdf(await readFile(join(dir, "result.pdf")));
});
