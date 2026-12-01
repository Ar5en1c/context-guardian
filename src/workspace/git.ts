import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface GitSnapshot {
  /** HEAD commit, or undefined for a repo with no commits yet. */
  head?: string;
  branch?: string;
  /** Candidate files relative to the workspace root: tracked plus untracked, minus whatever .gitignore excludes. */
  files: string[];
  /** Paths `git status` lists: modified, staged, untracked, deleted or renamed. */
  dirty: Set<string>;
  /** Paths that differ between the HEAD of the last sync and the current HEAD (`git diff`). Empty when HEAD did not move. */
  movedSinceLastSync: Set<string>;
}

export type GitRunner = (args: string[], cwd: string) => Promise<string>;

const defaultRunner: GitRunner = async (args, cwd) => {
  const { stdout } = await execFileAsync('git', args, { cwd, maxBuffer: 256 * 1024 * 1024, timeout: 30_000 });
  return stdout;
};

/** Returns undefined when `root` is not inside a git work tree or git is missing. */
export async function readGitSnapshot(
  root: string,
  previousHead?: string,
  run: GitRunner = defaultRunner,
): Promise<GitSnapshot | undefined> {
  let prefix: string;
  try {
    // One call for both answers: line 1 is true or false, line 2 is the folder's path inside the repo.
    const [inside, show] = (await run(['rev-parse', '--is-inside-work-tree', '--show-prefix'], root)).split('\n');
    if (inside.trim() !== 'true') return undefined;
    prefix = (show ?? '').trim();
  } catch {
    return undefined;
  }

  const [headOut, branchOut, filesOut, statusOut] = await Promise.all([
    run(['rev-parse', '--verify', '-q', 'HEAD'], root).catch(() => ''),
    run(['rev-parse', '--abbrev-ref', 'HEAD'], root).catch(() => ''),
    run(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], root),
    run(['status', '--porcelain=v1', '-z', '--untracked-files=all'], root).catch(() => ''),
  ]);

  const head = headOut.trim() || undefined;
  const branch = branchOut.trim() && branchOut.trim() !== 'HEAD' ? branchOut.trim() : undefined;
  const files = [...new Set(filesOut.split('\0').filter(Boolean))];

  const dirty = new Set<string>();
  const movedSinceLastSync = new Set<string>();
  const local = (path: string): string | undefined => {
    if (!prefix) return path;
    return path.startsWith(prefix) ? path.slice(prefix.length) : undefined;
  };

  // porcelain v1 -z: "XY path\0", and for renames/copies "XY new\0old\0".
  const entries = statusOut.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const path = local(entry.slice(3));
    if (code[0] === 'R' || code[0] === 'C') {
      const original = local(entries[++i] ?? '');
      if (original) dirty.add(original);
    }
    if (path) dirty.add(path);
  }

  const isSafeRef = (value: string | undefined): value is string =>
    Boolean(value && !value.startsWith('-') && /^[A-Za-z0-9._/@^{}~-]+$/.test(value));
  if (isSafeRef(previousHead) && isSafeRef(head) && previousHead !== head) {
    try {
      const diff = await run(['diff', '--name-status', '-z', '--no-renames', '--relative', '--end-of-options', previousHead, head], root);
      const parts = diff.split('\0');
      for (let i = 0; i + 1 < parts.length; i += 2) {
        movedSinceLastSync.add(parts[i + 1]);
      }
    } catch {
      // The old commit may be gone after a rebase or gc. The stat check still catches every change.
    }
  }

  return { head, branch, files, dirty, movedSinceLastSync };
}
