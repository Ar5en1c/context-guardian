/**
 * Minimal .gitignore matcher for directories that are not git repositories.
 * Inside a git repo the sync asks git itself (see git.ts), which is exact.
 * This covers: comments, negation, trailing-slash directory rules, anchored
 * rules, `*`, `?`, `**` and character classes. Nested .gitignore files apply
 * relative to their own directory.
 */

interface Rule {
  regex: RegExp;
  negated: boolean;
  dirOnly: boolean;
}

export class IgnoreRules {
  private constructor(private readonly rules: Rule[], private readonly base: string) {}

  static parse(text: string, base = ''): IgnoreRules {
    const rules: Rule[] = [];
    for (const raw of text.split(/\r?\n/)) {
      let line = raw.replace(/\s+$/, '');
      if (!line || line.startsWith('#')) continue;
      let negated = false;
      if (line.startsWith('!')) {
        negated = true;
        line = line.slice(1);
      }
      if (line.startsWith('\\')) line = line.slice(1);
      let dirOnly = false;
      if (line.endsWith('/')) {
        dirOnly = true;
        line = line.slice(0, -1);
      }
      if (!line) continue;
      const anchored = line.includes('/');
      if (line.startsWith('/')) line = line.slice(1);
      rules.push({ regex: globToRegex(line, anchored), negated, dirOnly });
    }
    return new IgnoreRules(rules, base);
  }

  /** Verdict for a path relative to the repo root: true ignored, false re-included, undefined no opinion. */
  verdict(path: string, isDir: boolean): boolean | undefined {
    if (this.base && !path.startsWith(`${this.base}/`)) return undefined;
    const local = this.base ? path.slice(this.base.length + 1) : path;
    let result: boolean | undefined;
    for (const rule of this.rules) {
      if (rule.dirOnly && !isDir) continue;
      if (rule.regex.test(local)) result = !rule.negated;
    }
    return result;
  }
}

export class IgnoreStack {
  private readonly layers: IgnoreRules[] = [];

  push(rules: IgnoreRules) {
    this.layers.push(rules);
  }

  pop() {
    this.layers.pop();
  }

  isIgnored(path: string, isDir: boolean): boolean {
    let result = false;
    for (const layer of this.layers) {
      const verdict = layer.verdict(path, isDir);
      if (verdict !== undefined) result = verdict;
    }
    return result;
  }
}

function globToRegex(glob: string, anchored: boolean): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        const atStart = i === 0 || glob[i - 1] === '/';
        const slashAfter = glob[i + 2] === '/';
        if (atStart && slashAfter) {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if (c === '[') {
      const end = glob.indexOf(']', i + 1);
      if (end > i + 1) {
        const body = glob.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\');
        out += `[${body}]`;
        i = end;
      } else {
        out += '\\[';
      }
    } else if ('\\^$+.()|{}'.includes(c)) {
      out += `\\${c}`;
    } else {
      out += c;
    }
  }
  // Unanchored rules match at any depth; every rule also matches things inside a matched directory.
  const prefix = anchored ? '^' : '^(?:.*/)?';
  return new RegExp(`${prefix}${out}(?:/.*)?$`);
}

/** Never indexed, whatever .gitignore says. */
export const ALWAYS_EXCLUDED_DIRS = ['.git', '.context-guardian', 'node_modules'];

/** Noise that gitignore usually covers but non-git folders may not. */
export const DEFAULT_EXCLUDED_DIRS = ['dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.turbo', '.cache', '__pycache__', '.venv', 'venv', 'target', '.gradle', '.idea', '.vscode'];

const NOISE_FILE = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb|Cargo\.lock|poetry\.lock|composer\.lock|Gemfile\.lock|\.DS_Store)$|\.(?:min\.(?:js|css)|map|lock|log|sqlite|db|png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|tar|7z|woff2?|ttf|otf|eot|mp[34]|mov|wasm|so|dylib|dll|exe|class|jar|pyc)$/i;

export function isNoiseFile(path: string): boolean {
  return NOISE_FILE.test(path);
}

export function isInExcludedDir(path: string, dirs: string[]): boolean {
  const parts = path.split('/');
  parts.pop();
  return parts.some((part) => dirs.includes(part));
}
