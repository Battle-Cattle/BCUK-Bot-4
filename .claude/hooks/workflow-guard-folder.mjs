// workflow-guard-folder: works out which folder a `git commit` or `git push` on a Bash command line runs
// in, for workflow-guard.mjs. It reads the words bash would see, so a quoted `cd "/path"` or `-C "/path"`
// is followed like an unquoted one.

import os from 'node:os';
import path from 'node:path';
import { splitCommands } from './workflow-guard-words.mjs';

/** The git options that take their value as the next word. */
const VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);
/** A git command word, with an optional path before it. */
const GIT_WORD = /(?:^|\/)git$/;

/**
 * Resolves a folder named on the command line. A variable other than a leading `~` is left as written.
 * @param from the folder the name is relative to
 * @param name the folder as the command names it
 * @returns the absolute path
 */
function resolveFolder(from, name) {
  return path.resolve(from, name.replace(/^~(?=$|\/)/, os.homedir()));
}

/**
 * Reads the options of one git invocation.
 * @param words the words after `git`
 * @param start the folder git is started in
 * @returns the subcommand, and the folder after every `-C`
 */
function readGitWords(words, start) {
  let dir = start;
  let i = 0;
  while (words[i]?.startsWith('-')) {
    if (words[i] === '-C' && words[i + 1] !== undefined) dir = resolveFolder(dir, words[i + 1]);
    i += VALUE_OPTIONS.has(words[i]) ? 2 : 1;
  }
  return { subcommand: words[i], dir };
}

/**
 * Follows a `cd` in one command.
 * @param words the command's words
 * @param from the folder before the command
 * @returns the folder after it, unchanged when the command has no `cd` to a named folder
 */
function folderAfter(words, from) {
  const at = words.indexOf('cd');
  const target = at === -1 ? undefined : words.slice(at + 1).find((word) => !word.startsWith('-'));
  return target === undefined ? from : resolveFolder(from, target);
}

/**
 * Finds the folder a git subcommand runs in: the `cd`s before it on the line, then its own `-C`.
 * @param command the Bash command line, without heredoc bodies
 * @param subcommand commit or push
 * @param cwd the folder the command starts in
 * @returns the absolute folder
 */
export function gitFolder(command, subcommand, cwd) {
  let dir = cwd;
  for (const words of splitCommands(command)) {
    const at = words.findIndex((word) => GIT_WORD.test(word));
    if (at !== -1) {
      const git = readGitWords(words.slice(at + 1), dir);
      if (git.subcommand === subcommand) return git.dir;
    }
    dir = folderAfter(words, dir);
  }
  return dir;
}
