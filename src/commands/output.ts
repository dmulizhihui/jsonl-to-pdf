import { constants } from "node:fs";
import { copyFile, link, mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

// Publish only a completed PDF. A hard link claims the destination atomically,
// even when two converters finish at once. Some removable drives lack links.
async function publish(source: string, destination: string): Promise<void> {
  try {
    await link(source, destination);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "ENOTSUP" && code !== "ENOSYS") throw error;
    await copyFile(source, destination, constants.COPYFILE_EXCL);
  }
}

export async function writeExport(
  output: string | undefined,
  title: string,
  render: (path: string) => Promise<void>,
): Promise<string> {
  const dir = await mkdtemp(join(output ? dirname(output) : ".", ".jsonl-to-pdf-"));
  const staged = join(dir, "export.pdf");
  try {
    await render(staged);
    for (let n = 1; ; n++) {
      const path = output ?? `${title}${n === 1 ? "" : `-${n}`}.pdf`;
      try {
        await publish(staged, path);
        return path;
      } catch (error) {
        if (output || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
