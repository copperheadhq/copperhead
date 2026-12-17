import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';

export function cursorCommand(env: NodeJS.ProcessEnv): string {
  return env.COPPERHEAD_CURSOR_PATH || 'agent';
}

/** Check the provider's launcher without starting Cursor or touching its login. */
export function cursorCliAvailable(env: NodeJS.ProcessEnv): boolean {
  const command = cursorCommand(env);
  const windows = process.platform === 'win32';
  const direct = command.includes('/') || (windows && command.includes('\\'));
  const searchPath = env.PATH ?? (windows ? '' : '/usr/bin:/bin');
  const dirs = direct ? [''] : searchPath.split(path.delimiter);
  const suffixes = [''];
  if (windows) {
    // execa resolves command shims in the working directory and on PATH.
    if (!direct) dirs.unshift(process.cwd());
    suffixes.push(...(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';'));
  }
  return dirs.some((dir) => {
    const folder = windows ? dir.replace(/^"(.*)"$/, '$1') : dir;
    // Preserve symlink/.. segments for the OS, as exec does.
    const base = folder ? `${folder}${path.sep}${command}` : command;
    return suffixes.some((suffix) => {
      const file = base + suffix;
      try {
        if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
        accessSync(file, constants.X_OK);
        return true;
      } catch (err) {
        // An inaccessible candidate must not hide a later executable on PATH.
        if (err instanceof Error && 'code' in err) return false;
        throw err;
      }
    });
  });
}
