// The local context file (SPEC section 28): which organization each repo belongs to, and that organization's accounts
// and folders, so work for one never runs under another's. It lives outside every repo (~/.harness/contexts.toml, or
// the path in HARNESS_CONTEXTS) because it names accounts and folders; it never holds a secret. The doctor reads it
// (contextLines); it changes nothing. The same functions exist in contexts.py.
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { git, lower, norm, normpath, strip } from "./common.mjs";
import { parseToml } from "./toml.mjs";

export const FORMAT = "harness-contexts/1";
export const KINDS = ["app", "site", "content", "infra"];
const ORG_KEYS = ["name", "github", "gh_user", "azure_config_dir", "claude_config_dir", "checkouts", "factory"];
const FACTORY_KEYS = ["name", "kind", "repos"];
// A key that would hold a secret: refused by name, before anything else is said about it.
const SECRET_KEY = /(?:^|_)(?:token|password|passwd|secret|key|apikey|credential|credentials)(?:_|$)/;
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

export class ContextError extends Error {}
const NOT_TOML = "it isn't TOML the kit can read (strings in double quotes, [[organization]] and [[organization.factory]] tables, lists in [ ])";
const TOML_FIX = "compare it with the example in the kit's README";
const bad = (what, fix) => new ContextError(`contexts.toml: ${what} -> ${fix}`);

/** Where the context file is: HARNESS_CONTEXTS, else ~/.harness/contexts.toml. */
export function contextsPath(env = process.env, home = homedir()) {
  const set = env.HARNESS_CONTEXTS;
  return set ? set : join(home, ".harness", "contexts.toml");
}

/** A folder from the file: ~ at the start is the home folder. */
export function expand(p, home = homedir()) {
  return p === "~" ? home : p.startsWith("~/") || p.startsWith("~\\") ? join(home, p.slice(2)) : p;
}

function secretKeys(table, where) {
  for (const k of Object.keys(table)) if (SECRET_KEY.test(lower(k))) throw bad(`${where} has "${k}", and the context file never holds a secret`, `remove ${k}; keep tokens in gh, az or your password manager`);
}
const str = (v) => typeof v === "string";
const list = (v) => Array.isArray(v) && v.every(str);

/** The file's text, validated: {organizations: [...]}. Throws ContextError naming what to fix. */
export function parseContexts(text) {
  let data;
  // The reader's own message can quote the text it choked on, a secret value included, and the two runtimes' readers
  // word it differently: so only this fixed line, the same in both.
  try { data = parseToml(text); } catch { throw bad(NOT_TOML, TOML_FIX); } // silent-ok: rethrown as the fixed message
  secretKeys(data, "the top of the file");
  for (const k of Object.keys(data)) if (k !== "format" && k !== "organization") throw bad(`unknown key "${k}" at the top`, "the top holds only format and [[organization]] tables");
  if (data.format !== FORMAT) throw bad(`format must be "${FORMAT}"`, `add format = "${FORMAT}" as the first line`);
  const orgs = data.organization ?? [];
  if (!Array.isArray(orgs) || !orgs.length) throw bad("no [[organization]] tables", "add one [[organization]] per organization you work for");
  const names = new Set(), out = [];
  orgs.forEach((o, i) => {
    const where = `organization ${i + 1}`;
    if (o === null || typeof o !== "object" || Array.isArray(o)) throw bad(`${where} isn't a table`, "write it as [[organization]]");
    secretKeys(o, where);
    for (const k of Object.keys(o)) if (!ORG_KEYS.includes(k)) throw bad(`${where} has an unknown key "${k}"`, `use only ${ORG_KEYS.join(", ")}`);
    if (!str(o.name) || !strip(o.name)) throw bad(`${where} has no name`, 'add name = "<the organization>"');
    const name = strip(o.name);
    if (names.has(lower(name))) throw bad(`two organizations are named "${name}"`, "give each its own name");
    names.add(lower(name));
    const at = `organization "${name}"`;
    if (o.github !== undefined && !(list(o.github) && o.github.every((g) => OWNER.test(g)))) throw bad(`${at}: github must be a list of GitHub owners`, 'write github = ["owner"]');
    for (const k of ["gh_user", "azure_config_dir", "claude_config_dir", "checkouts"]) if (o[k] !== undefined && !str(o[k])) throw bad(`${at}: ${k} must be text`, `write ${k} = "..."`);
    if (o.gh_user !== undefined && o.gh_user !== "" && !OWNER.test(o.gh_user)) throw bad(`${at}: gh_user isn't a GitHub account name`, "write the account's login");
    const factories = [];
    const fs = o.factory ?? [];
    if (!Array.isArray(fs)) throw bad(`${at}: factory must be [[organization.factory]] tables`, "write each as [[organization.factory]]");
    fs.forEach((f, j) => {
      const fw = `${at}, factory ${j + 1}`;
      if (f === null || typeof f !== "object" || Array.isArray(f)) throw bad(`${fw} isn't a table`, "write it as [[organization.factory]]");
      secretKeys(f, fw);
      for (const k of Object.keys(f)) if (!FACTORY_KEYS.includes(k)) throw bad(`${fw} has an unknown key "${k}"`, `use only ${FACTORY_KEYS.join(", ")}`);
      if (!str(f.name) || !strip(f.name)) throw bad(`${fw} has no name`, 'add name = "<the factory>"');
      if (f.kind !== undefined && !KINDS.includes(f.kind)) throw bad(`${fw}: kind must be ${KINDS.join(", ")}`, "fix the kind, or leave it out");
      if (f.repos !== undefined && !(list(f.repos) && f.repos.every((r) => REPO.test(r)))) throw bad(`${fw}: repos must be a list of owner/repo`, 'write repos = ["owner/repo"]');
      factories.push({ name: strip(f.name), kind: f.kind ?? "", repos: (f.repos ?? []).map(lower) });
    });
    out.push({ name, github: (o.github ?? []).map(lower), gh_user: o.gh_user ?? "", azure_config_dir: o.azure_config_dir, claude_config_dir: o.claude_config_dir,
      checkouts: o.checkouts ?? "", factories });
  });
  return { organizations: out };
}

/** The context file, or null when there is none. Throws ContextError when it can't be read or isn't valid. */
export function loadContexts(path) {
  // Read it directly: only "not found" means no file. An exists check first would read a file under a folder that
  // can't be listed as absent, and nothing would be checked (Codex review, round 3).
  let text, bytes;
  try { bytes = readFileSync(path); }
  catch (e) { if (e.code === "ENOENT") return null; throw bad("it couldn't be read", "check the file's and its folders' permissions"); } // silent-ok: no file is null, anything else a FIX
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { throw bad("it isn't UTF-8 text", "save it as UTF-8"); } // silent-ok: rethrown as a FIX
  return parseContexts(text);
}

/** owner/repo (lowercase) from a GitHub remote URL, or null. */
export function originRepo(url) {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(strip(url ?? ""));
  return m ? lower(`${m[1]}/${m[2]}`) : null;
}

/** Every [organization, factory|null] the file puts slug in: a factory's repos first, else the github owners. */
export function placesOf(ctx, slug) {
  const named = [];
  for (const o of ctx.organizations) for (const f of o.factories) if (f.repos.includes(slug)) named.push([o, f]);
  if (named.length) return named;
  const owner = slug.split("/")[0];
  return ctx.organizations.filter((o) => o.github.includes(owner)).map((o) => [o, null]);
}

// A folder for comparing: absolute, real when it exists, forward slashes, no trailing slash; lowercase on Windows.
function same(p) {
  let full = resolve(p);
  try { full = realpathSync.native(full); } catch { /* silent-ok: a folder that doesn't exist yet is compared as written */ }
  const n = normpath(norm(full)).replace(/\/+$/, "");
  return process.platform === "win32" ? lower(n) : n;
}
const under = (child, parent) => { const c = same(child), p = same(parent); return c === p || c.startsWith(p + "/"); };
const shown = (p) => norm(p);

/** gh's active account for github.com, read from its hosts.yml (no gh run, no network); null when there's none. */
export function ghUser(env = process.env, home = homedir()) {
  const dir = env.GH_CONFIG_DIR ? env.GH_CONFIG_DIR
    : process.platform === "win32" ? join(env.APPDATA ? env.APPDATA : join(home, "AppData", "Roaming"), "GitHub CLI")
      : join(env.XDG_CONFIG_HOME ? env.XDG_CONFIG_HOME : join(home, ".config"), "gh");
  let text;
  try { text = readFileSync(join(dir, "hosts.yml"), "utf8"); } catch { return null; } // silent-ok: no hosts.yml means gh has no signed-in account here, and the caller says so
  let inside = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\S/.test(line)) { inside = /^["']?github\.com["']?:\s*$/.test(line); continue; }
    const m = inside ? /^ {4}user:\s*["']?([^"'\s#]+)["']?\s*(?:#.*)?$/.exec(line) : null;
    if (m) return m[1];
  }
  return null;
}

/**
 * The doctor's context lines: [[status, text], ...]. root: the project; cfg: harness.toml (for its kind), or null.
 * Reads the file, git's origin and gh's hosts.yml; runs nothing else and changes nothing.
 */
export function contextLines(root, cfg, env = process.env, home = homedir()) {
  const path = contextsPath(env, home);
  let ctx, problem = null;
  try { ctx = loadContexts(path); } catch (e) { if (!(e instanceof ContextError)) throw e; problem = e.message; } // silent-ok: reported as a FIX below
  if (ctx === null && problem === null) return []; // no file: one organization on this computer, and the doctor says nothing new
  const out = [];
  if (under(path, root)) out.push(["warn", "the context file is inside this repo, and it names accounts and folders -> move it out of the repo (~/.harness/contexts.toml)"]);
  if (problem !== null) return [...out, ["FIX", problem]];
  const slug = originRepo(git(root, "config", "--get", "remote.origin.url"));
  if (!slug) return [...out, ["warn", "this repo has no GitHub origin, so its organization isn't known -> add the origin, or run the doctor in a checkout of a GitHub repo"]];
  const places = placesOf(ctx, slug), orgs = [...new Set(places.map(([o]) => o))];
  if (!orgs.length) return [...out, ["warn", `${slug} isn't in any organization in the context file -> add its owner to an organization's github list, or the repo to one of its factories`]];
  if (orgs.length > 1) return [...out, ["FIX", `${slug} is in more than one organization (${orgs.map((o) => o.name).join(", ")}) -> keep it in one`]];
  if (places.length > 1) return [...out, ["FIX", `${slug} is in more than one factory of ${orgs[0].name} (${places.map(([, f]) => f.name).join(", ")}) -> keep it in one`]];
  const [org, factory] = places[0], others = ctx.organizations.filter((o) => o !== org);
  out.push(["ok", factory ? `${org.name} > ${factory.name}${factory.kind ? ` (${factory.kind})` : ""}` : `${org.name} (no factory lists ${slug})`]);
  // The checkouts folder: never under another organization's; under its own when it names one.
  const other = others.find((o) => o.checkouts && under(root, expand(o.checkouts, home)));
  if (other) out.push(["FIX", `this checkout is under ${other.name}'s checkouts folder (${shown(expand(other.checkouts, home))}) -> clone ${slug} under ${org.checkouts ? `${org.name}'s (${shown(expand(org.checkouts, home))})` : `a folder of ${org.name}'s`}`]);
  else if (org.checkouts && !under(root, expand(org.checkouts, home))) out.push(["FIX", `this checkout isn't under ${org.name}'s checkouts folder (${shown(expand(org.checkouts, home))}) -> clone it there, or change checkouts in the context file`]);
  // The Azure and Claude Code folders: the organization's when it names one ("" is the default); never another's.
  for (const [key, envName, fallback, tool] of [["azure_config_dir", "AZURE_CONFIG_DIR", ".azure", "az"], ["claude_config_dir", "CLAUDE_CONFIG_DIR", ".claude", "Claude Code"]]) {
    const active = env[envName] ? env[envName] : join(home, fallback);
    if (org[key] !== undefined) {
      const want = org[key] ? expand(org[key], home) : join(home, fallback);
      if (same(active) !== same(want)) out.push(["FIX", `${tool} would use ${shown(active)}, not ${org.name}'s folder (${shown(want)}) -> ${org[key] ? `set ${envName}=${shown(want)}` : `unset ${envName}`} for work on ${slug}`]);
      continue;
    }
    const theirs = others.find((o) => o[key] !== undefined && same(o[key] ? expand(o[key], home) : join(home, fallback)) === same(active));
    if (theirs) out.push(["FIX", `${tool} would use ${theirs.name}'s folder (${shown(active)}) -> set ${envName} to a folder of ${org.name}'s, and name it as ${key} in the context file`]);
  }
  // gh's account.
  if (org.gh_user) {
    if (env.GH_TOKEN || env.GITHUB_TOKEN) out.push(["warn", `${env.GH_TOKEN ? "GH_TOKEN" : "GITHUB_TOKEN"} is set, so gh uses that token and its account isn't checked here -> make sure it is ${org.gh_user}'s`]);
    else {
      const user = ghUser(env, home);
      if (!user) out.push(["warn", `gh has no signed-in account here -> gh auth login as ${org.gh_user}`]);
      else if (lower(user) !== lower(org.gh_user)) out.push(["FIX", `gh's active account is ${user}, not ${org.name}'s (${org.gh_user}) -> gh auth switch --user ${org.gh_user}`]);
    }
  }
  // The factory's kind against harness.toml's.
  const tomlKind = cfg?.project?.kind ?? "";
  if (factory?.kind && tomlKind && factory.kind !== tomlKind) out.push(["warn", `the context file says ${factory.name} is ${factory.kind}, harness.toml says ${tomlKind} -> make them agree`]);
  return out;
}
