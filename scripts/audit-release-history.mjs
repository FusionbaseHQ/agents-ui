#!/usr/bin/env node
// Review the metadata that ships with a release branch, including changes
// later reverted. Never print identities, message text or suspect filenames.
// This does not open file contents or replace the separate source scan.
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

const privateMailbox = /^[^@\s<>]+@(?:(?:users\.)?noreply\.github\.com|(?:[\w-]+\.)+invalid)$/i;
const localPath = /(?:\b[a-z]:[\\/]Users[\\/]|\/(?:Users|home|Volumes|private\/var\/folders|var\/folders)\/)[^\\/\s]+/i;
const privateFile = /(?:^|\/)(?:\.env(?:\..*)?|\.DS_Store|\.npmrc|\.netrc|id_(?:dsa|rsa|ecdsa|ed25519)|credentials\.json|[^/]+\.(?:p8|p12|pfx|pem|key|mobileprovision|keychain(?:-db)?|sqlite3?|xcuserstate))$/i;

export function reviewMetadata({ author, committer, message, paths }, home = homedir()) {
  const issues = new Set();
  for (const [label, identity] of [["author", author], ["committer", committer]]) {
    if (!privateMailbox.test(identity.email)) issues.add(label + " contact");
  }
  const text = [author.name, committer.name, message, ...paths].join("\n");
  const user = basename(home).toLowerCase();
  if (user.length > 2 && !["user", "runner", "root", "admin", "developer", "build"].includes(user)
      && text.toLowerCase().split(/[^a-z0-9._-]+/).includes(user)) issues.add("local account");
  if (localPath.test(text) || (home.length > 1 && text.includes(home + "/"))) issues.add("local path");
  const addresses = text.match(/[\w%+.-]+@(?:[\w-]+\.)+[a-z]{2,}/ig) ?? [];
  if (addresses.some(address => !privateMailbox.test(address))) issues.add("contact in text");
  if (/\w+:\/\/[^\s/:]+:[^\s/]+@|-----BEGIN [\w ]*PRIVATE KEY-----/i.test(text)) issues.add("possible credential");
  if (paths.some(path => privateFile.test(path))) issues.add("sensitive filename");
  return [...issues];
}

function git(...args) {
  const result = spawnSync("git", ["--no-pager", "--no-replace-objects", ...args], { encoding: "utf8" });
  if (result.status !== 0 || result.error) throw new Error("Cannot verify the release range. Check both revisions and their ancestry.");
  return result.stdout;
}

function resolve(ref) {
  return git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").trim();
}

function reviewHistory(previous, candidate) {
  const base = resolve(previous), tip = resolve(candidate);
  git("merge-base", "--is-ancestor", base, tip);
  const commits = git("rev-list", base + ".." + tip).trim().split("\n").filter(Boolean);
  if (!commits.length) throw new Error("The release range contains no new commits.");
  let flagged = 0;
  for (const sha of commits) {
    // Lowercase fields avoid mailmap substitution. Include each merge
    // parent and both halves of renames, and keep filename boundaries.
    const [name, email, other, contact, message] = git(
      "show", "-s", "--no-show-signature", "--format=%an%x00%ae%x00%cn%x00%ce%x00%B", sha,
    ).split("\0");
    const paths = git("diff-tree", "-m", "-r", "-z", "--no-commit-id", "--no-renames",
      "--name-only", sha, "--").split("\0").filter(Boolean);
    const issues = reviewMetadata({
      author: { name, email }, committer: { name: other, email: contact }, message, paths,
    });
    if (issues.length) {
      console.error(sha.slice(0, 12), "needs review for", issues.join(", "));
      flagged++;
    }
  }
  console.log("Reviewed metadata and filenames for", commits.length, "commits.", flagged, "flagged.");
  if (flagged) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length < 3 || process.argv.length > 4) {
      throw new Error("Usage is node scripts/audit-release-history.mjs previous-tag [candidate]");
    }
    reviewHistory(process.argv[2], process.argv[3] ?? "HEAD");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
