#!/usr/bin/env node

// src/main.ts
import { readFile as readFile8 } from "node:fs/promises";

// src/output.ts
var INSTANCE_CLI_VERSION = "1";
var EXIT_FAILURE = 1;
var EXIT_USAGE = 2;
var EXIT_API = 3;
var EXIT_AWAITING_APPROVAL = 4;

class CliError extends Error {
  body;
  exitCode;
  constructor(body, exitCode = EXIT_USAGE) {
    super(body.message);
    this.name = "CliError";
    this.body = body;
    this.exitCode = exitCode;
  }
}
function fail(message, code = "invalid_arguments", hint) {
  throw new CliError({ code, message, ...hint ? { hint } : {} });
}
function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value)}
`);
}

class CliExit extends Error {
  exitCode;
  constructor(exitCode) {
    super(`The Sixb CLI exited with code ${exitCode}.`);
    this.exitCode = exitCode;
    this.name = "CliExit";
  }
}
function writeRequestResult(value) {
  writeJson(value);
  const status = typeof value === "object" && value !== null ? Reflect.get(value, "status") : null;
  if (status === "awaiting_approval")
    throw new CliExit(EXIT_AWAITING_APPROVAL);
}
function statusLine() {
  let shown = "";
  return {
    show(line) {
      if (process.stderr.isTTY !== true || line === shown)
        return;
      shown = line;
      process.stderr.write(`\r\x1B[2K${line}`);
    },
    clear() {
      if (shown)
        process.stderr.write("\r\x1B[2K");
      shown = "";
    }
  };
}
function writeText(value) {
  process.stdout.write(value.endsWith(`
`) ? value : `${value}
`);
}
function reportError(error, options = {}) {
  if (error instanceof CliExit)
    return error.exitCode;
  const cliError = error instanceof CliError ? error : new CliError({
    code: "internal_error",
    message: error instanceof Error ? error.message : "The Sixb CLI failed unexpectedly."
  }, EXIT_FAILURE);
  const asJson = options.json === true || process.env.SIXB_OUTPUT === "json" || process.stderr.isTTY !== true;
  if (asJson) {
    process.stderr.write(`${JSON.stringify({ error: cliError.body })}
`);
  } else {
    const color = !process.env.NO_COLOR;
    const prefix = color ? "\x1B[31merror:\x1B[0m" : "error:";
    process.stderr.write(`${prefix} ${cliError.body.message}
`);
    if (cliError.body.hint) {
      const hintPrefix = color ? "\x1B[2mhint:\x1B[0m" : "hint:";
      process.stderr.write(`${hintPrefix} ${cliError.body.hint}
`);
    }
  }
  return cliError.exitCode;
}

// src/arguments.ts
function parseCommandArgs(args, kinds, command, positionalCount = 0) {
  const positionals = [];
  const options = {};
  let positionalOnly = false;
  for (let index = 0;index < args.length; index++) {
    const argument = args[index] ?? "";
    if (!positionalOnly && argument === "--") {
      positionalOnly = true;
      continue;
    }
    if (positionalOnly || !argument.startsWith("-") || argument === "-") {
      positionals.push(argument);
      continue;
    }
    const equals = argument.indexOf("=");
    const flag = equals < 0 ? argument : argument.slice(0, equals);
    if (!Object.hasOwn(kinds, flag))
      fail(`Unknown ${command} option '${flag}'.`);
    if (Object.hasOwn(options, flag) && kinds[flag] !== "strings") {
      fail(`${flag} may only be provided once.`);
    }
    if (kinds[flag] === "boolean") {
      if (equals >= 0)
        fail(`${flag} does not accept a value.`);
      options[flag] = true;
    } else {
      const value = equals < 0 ? args[++index] : argument.slice(equals + 1);
      if (!value || equals < 0 && value.startsWith("--")) {
        fail(`${flag} requires a value.`);
      }
      const previous = options[flag];
      options[flag] = kinds[flag] === "strings" ? [...Array.isArray(previous) ? previous : [], value] : value;
    }
  }
  const [minimum, maximum] = typeof positionalCount === "number" ? [positionalCount, positionalCount] : positionalCount;
  if (positionals.length < minimum || positionals.length > maximum) {
    const given = positionals.map((positional) => `'${positional}'`).join(" ");
    fail(`Invalid arguments for '${command}': it takes ${argumentCount(minimum, maximum)}, not ${positionals.length}${given ? ` (${given})` : ""}.`, "invalid_arguments", `Run \`sixb ${command} --help\`.`);
  }
  return {
    positionals,
    options
  };
}
function argumentCount(minimum, maximum) {
  if (maximum === Number.POSITIVE_INFINITY)
    return `at least ${minimum} arguments`;
  if (minimum !== maximum)
    return `${minimum} to ${maximum} arguments`;
  if (minimum === 0)
    return "no arguments";
  return minimum === 1 ? "1 argument" : `${minimum} arguments`;
}
function requestsHelp(args) {
  const separator = args.indexOf("--");
  const beforeSeparator = separator < 0 ? args : args.slice(0, separator);
  return isHelp(args[0]) || beforeSeparator.includes("--help") || beforeSeparator.includes("-h");
}
var RFC3339_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
function isHelp(value) {
  return value === "-h" || value === "--help" || value === "help";
}
function requireExact(args, count, message) {
  if (args.length !== count)
    fail(message);
}
function integerInRange(flag, value, minimum, maximum) {
  if (!/^[0-9]+$/.test(value)) {
    fail(`${flag} must be an integer from ${minimum} through ${maximum}.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    fail(`${flag} must be an integer from ${minimum} through ${maximum}.`);
  }
  return parsed;
}
function nonNegativeInteger(flag, value) {
  if (!/^[0-9]+$/.test(value)) {
    fail(`${flag} must be a non-negative integer.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    fail(`${flag} must be a non-negative safe integer.`);
  }
  return parsed;
}
function rfc3339Value(flag, value) {
  if (!RFC3339_TIMESTAMP.test(value) || Number.isNaN(Date.parse(value))) {
    fail(`${flag} must be an RFC 3339 timestamp.`);
  }
  return value;
}
function requireOrderedRange(afterFlag, after, beforeFlag, before) {
  if (after && before && Date.parse(after) > Date.parse(before)) {
    fail(`${afterFlag} must be before or equal to ${beforeFlag}.`);
  }
}
function enumValue(flag, value, allowed) {
  if (!allowed.includes(value))
    fail(`${flag} must be ${formatAlternatives(allowed)}.`);
  return value;
}
function formatAlternatives(values) {
  if (values.length < 2)
    return values[0] ?? "a supported value";
  if (values.length === 2)
    return `${values[0]} or ${values[1]}`;
  return `${values.slice(0, -1).join(", ")}, or ${values.at(-1)}`;
}

// src/branch-here.ts
import { createHash } from "node:crypto";
import { chmod as chmod2, mkdir as mkdir2, readFile as readFile3, rm as rm3, writeFile as writeFile3 } from "node:fs/promises";
import { dirname as dirname3, join as join3 } from "node:path";

// src/profiles.ts
import { randomUUID as randomUUID2 } from "node:crypto";
import { chmod, mkdir, readFile as readFile2, rename, rm as rm2, writeFile as writeFile2 } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname as dirname2, isAbsolute, join as join2 } from "node:path";

// src/file-lock.ts
import { randomUUID } from "node:crypto";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
var RETRY_MS = 15;
var ABANDONED_AFTER_MS = 30000;
async function withFileLock(path, work, waitMs = Number.POSITIVE_INFINITY) {
  const owner = JSON.stringify({ host: hostname(), pid: process.pid, id: randomUUID() });
  const giveUpAt = performance.now() + waitMs;
  while (!await take(path, owner)) {
    const abandoned = await abandonedOwner(path);
    if (abandoned === null)
      await sleep(RETRY_MS + Math.random() * RETRY_MS);
    else
      await breakLock(path, abandoned);
    if (performance.now() >= giveUpAt) {
      throw new Error("Other sixb commands kept this one waiting too long.");
    }
  }
  try {
    return await work();
  } finally {
    if (await ownerOf(path) === owner)
      await rm(path, { force: true });
  }
}
async function take(path, owner) {
  try {
    await writeFile(path, owner, { flag: "wx", mode: 384 });
    return true;
  } catch (error) {
    if (hasCode(error, "EEXIST"))
      return false;
    throw error;
  }
}
async function abandonedOwner(path) {
  const owner = await ownerOf(path);
  if (owner === null)
    return null;
  if (isDeadHere(owner))
    return owner;
  const age = await stat(path).then(({ mtimeMs }) => Date.now() - mtimeMs, () => 0);
  return age > ABANDONED_AFTER_MS ? owner : null;
}
async function breakLock(path, abandoned) {
  await withFileLock(`${path}.break`, async () => {
    if (await ownerOf(path) === abandoned)
      await rm(path, { force: true });
  });
}
async function ownerOf(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT"))
      return null;
    throw error;
  }
}
function isDeadHere(owner) {
  let parsed;
  try {
    parsed = JSON.parse(owner);
  } catch {
    return false;
  }
  if (parsed.host !== hostname() || typeof parsed.pid !== "number")
    return false;
  try {
    process.kill(parsed.pid, 0);
    return false;
  } catch (error) {
    return hasCode(error, "ESRCH");
  }
}
function hasCode(error, code) {
  return error instanceof Error && "code" in error && error.code === code;
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// src/project.ts
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
var PROJECT_COMMANDS = new Set([
  "dev",
  "serve",
  "check",
  "typegen",
  "build",
  "run",
  "env",
  "deploy",
  "desktop",
  "db",
  "lake",
  "connect"
]);
function findProjectSixb(cwd = process.cwd()) {
  if (!process.versions.bun)
    return null;
  const installedIn = findInstalledSixb(cwd);
  if (!installedIn)
    return null;
  try {
    return createRequire(join(installedIn, "package.json")).resolve("@sixb/sixb/command");
  } catch (error) {
    if (isNotFound(error))
      return null;
    throw error;
  }
}
function findInstalledSixb(cwd) {
  for (let dir = resolve(cwd);; dir = dirname(dir)) {
    if (existsSync(join(dir, "node_modules", "@sixb", "sixb", "package.json")))
      return dir;
    if (dirname(dir) === dir)
      return null;
  }
}
async function runProjectSixb(entry) {
  process.argv[1] = entry;
  await import(pathToFileURL(entry).href);
}
function findProjectRoot(cwd = process.cwd()) {
  for (let dir = resolve(cwd);; dir = dirname(dir)) {
    if (existsSync(join(dir, "sixb.config.ts")))
      return dir;
    if (dirname(dir) === dir)
      return null;
  }
}
function isNotFound(error) {
  const code = error?.code;
  return code === "MODULE_NOT_FOUND" || code === "ERR_PACKAGE_PATH_NOT_EXPORTED";
}

// src/session.ts
class SixbSessionEndedError extends Error {
  name = "SixbSessionEndedError";
}
var REFRESH_MARGIN_MS = 60000;
var REFRESH_TIMEOUT_MS = 20000;
var TURN_TIMEOUT_MS = 40000;
function normalizeApiUrl(value) {
  const trimmed = value.trim();
  if (trimmed.startsWith("unix:")) {
    const socketPath = trimmed.slice("unix:".length);
    if (!socketPath) {
      fail(`Invalid API URL '${value}'. Use a full http(s) URL or unix:<path>.`);
    }
    return trimmed;
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    fail(`Invalid API URL '${value}'. Use a full http(s) URL.`);
  }
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    fail(`Invalid API URL '${value}'. Use a full http(s) URL.`);
  }
  const pathname = url.pathname.replace(/\/+$/, "").replace(/\/api$/, "");
  return `${url.origin}${pathname}`;
}
async function startDeviceLogin(options) {
  const baseUrl = normalizeApiUrl(options.baseUrl);
  const response = await postJson(baseUrl, "/api/auth/device-authorizations", {
    clientName: options.clientName
  });
  if (!response.ok)
    throw await responseError(response, "start device login");
  const body = asRecord(await response.json());
  const deviceCode = nonblank(body.deviceCode);
  const userCode = nonblank(body.userCode);
  const verificationUriComplete = nonblank(body.verificationUriComplete);
  const expiresAt = nonblank(body.expiresAt);
  const interval = body.interval;
  if (!deviceCode || !userCode || !verificationUriComplete || !expiresAt || !Number.isFinite(Date.parse(expiresAt)) || typeof interval !== "number" || !Number.isFinite(interval)) {
    throw apiFailure("The Sixb API returned an invalid device login response.", "invalid_api_response");
  }
  if (new URL(verificationUriComplete).origin !== new URL(baseUrl).origin) {
    throw apiFailure("The device login page is not on the Sixb API origin.", "invalid_api_response");
  }
  const intervalMs = Math.max(1, Math.min(10, interval)) * 1000;
  return {
    userCode,
    verificationUriComplete,
    async complete() {
      while (Date.now() < Date.parse(expiresAt)) {
        const poll = await postJson(baseUrl, "/api/auth/device-authorizations/token", {
          deviceCode
        });
        if (!poll.ok)
          throw await responseError(poll, "complete device login");
        const result = asRecord(await poll.json());
        if (result.status === "approved")
          return parseSessionTokens(result);
        if (result.status === "denied")
          throw apiFailure("Device login was denied.", "login_failed");
        if (result.status === "expired")
          break;
        if (result.status !== "pending") {
          throw apiFailure("The Sixb API returned an unknown device login status.", "invalid_api_response");
        }
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
      throw apiFailure("Device login expired. Start it again.", "login_failed");
    }
  };
}
async function getSessionAccessToken(options) {
  const tokens = await options.store.load();
  if (!tokens)
    return null;
  const remainingMs = Date.parse(tokens.accessExpiresAt) - Date.now();
  if (remainingMs > REFRESH_MARGIN_MS)
    return tokens.accessToken;
  try {
    return await renewSessionAccessToken({ ...options, replacing: tokens.accessToken });
  } catch (error) {
    if (!(error instanceof SixbSessionEndedError) && remainingMs > 0)
      return tokens.accessToken;
    throw error;
  }
}
async function signOutSession(options) {
  let accessToken = null;
  try {
    accessToken = await getSessionAccessToken(options);
  } catch (error) {
    if (error instanceof SixbSessionEndedError)
      return;
  }
  const baseUrl = normalizeApiUrl(options.baseUrl);
  if (accessToken) {
    const response = await fetch(`${baseUrl}/api/auth/sign-out`, {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}` }
    });
    if (!response.ok && response.status !== 401) {
      throw await responseError(response, "sign out");
    }
  }
  await options.store.clear();
}
async function renewSessionAccessToken(options) {
  const { store } = options;
  return store.exclusive(async () => {
    const current = await store.load();
    if (!current)
      throw sessionEnded();
    if (current.accessToken !== options.replacing)
      return current.accessToken;
    const response = await postJson(normalizeApiUrl(options.baseUrl), "/api/auth/refresh", { refreshToken: current.refreshToken }, AbortSignal.timeout(REFRESH_TIMEOUT_MS));
    if (response.status === 401) {
      const latest = await store.load();
      if (latest && latest.accessToken !== current.accessToken)
        return latest.accessToken;
      await store.clear();
      throw sessionEnded();
    }
    if (!response.ok)
      throw await responseError(response, "refresh the session");
    const next = parseSessionTokens(asRecord(await response.json()));
    await store.save(next);
    return next.accessToken;
  }, TURN_TIMEOUT_MS);
}
function sessionEnded() {
  return new SixbSessionEndedError("The session has ended. Sign in again.");
}
async function postJson(baseUrl, path, body, signal) {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    ...signal ? { signal } : {}
  });
}
function parseSessionTokens(record) {
  const accessToken = nonblank(record.accessToken);
  const refreshToken = nonblank(record.refreshToken);
  const rawExpiresAt = nonblank(record.accessExpiresAt);
  const expiresIn = record.expiresIn;
  const accessExpiresAt = rawExpiresAt && !Number.isNaN(Date.parse(rawExpiresAt)) ? rawExpiresAt : typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0 ? new Date(Date.now() + expiresIn * 1000).toISOString() : undefined;
  if (!accessToken || !refreshToken || !accessExpiresAt) {
    throw apiFailure("The Sixb API returned invalid session tokens.", "invalid_api_response");
  }
  return { accessToken, refreshToken, accessExpiresAt };
}
function apiFailure(message, code, status) {
  return new CliError({ code, ...status === undefined ? {} : { status }, message }, EXIT_API);
}
async function responseError(response, action) {
  const text = await response.text().catch(() => "");
  try {
    const parsed = asRecord(JSON.parse(text));
    if (typeof parsed.error === "string" && parsed.error) {
      return apiFailure(`Failed to ${action}: ${parsed.error}`, "api_error", response.status);
    }
  } catch {}
  return apiFailure(`Failed to ${action} (HTTP ${response.status}).`, "api_error", response.status);
}
function nonblank(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
function asRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
}

// src/profiles.ts
var CONFIG_DIRECTORY_MODE = 448;
var CONFIG_FILE_MODE = 384;
var PROFILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
var LOCAL_DEV_API_URL = "http://localhost:3000";
function resolveConfigPath(options = {}) {
  const env = options.env ?? process.env;
  const configuredRoot = nonblank2(env.XDG_CONFIG_HOME);
  if (configuredRoot && !isAbsolute(configuredRoot)) {
    fail("XDG_CONFIG_HOME must be an absolute path.", "invalid_config");
  }
  const root = configuredRoot ?? join2(options.homeDirectory ?? homedir(), ".config");
  return join2(root, "sixb", "config.json");
}
async function readConfig(options = {}) {
  const path = resolveConfigPath(options);
  let text;
  try {
    text = await readFile2(path, "utf8");
  } catch (error) {
    if (isFileError(error, "ENOENT"))
      return emptyConfig();
    throw error;
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    fail(`Profile config '${path}' is not valid JSON.`, "invalid_config");
  }
  return parseConfig(value, path);
}
async function updateConfig(update, options = {}) {
  const path = resolveConfigPath(options);
  const directory = dirname2(path);
  await ensureConfigDirectory(directory);
  return withFileLock(`${path}.lock`, async () => {
    const config = parseConfig(update(await readConfig(options)), path);
    await writeConfig(path, config);
    return config;
  });
}
async function ensureConfigDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: CONFIG_DIRECTORY_MODE });
  await chmod(directory, CONFIG_DIRECTORY_MODE);
}
async function writeConfig(path, config) {
  const temporary = join2(dirname2(path), `.config-${process.pid}-${randomUUID2()}.tmp`);
  try {
    await writeFile2(temporary, `${JSON.stringify(config, null, 2)}
`, {
      encoding: "utf8",
      flag: "wx",
      mode: CONFIG_FILE_MODE
    });
    await rename(temporary, path);
    await chmod(path, CONFIG_FILE_MODE);
  } catch (error) {
    await rm2(temporary, { force: true }).catch(() => {});
    throw error;
  }
}
async function selectInstance(input = {}) {
  const env = input.env ?? process.env;
  const saved = async (name, source) => {
    const stored = requireProfile(await readConfig(input), name);
    return { apiUrl: stored.apiUrl, source, profile: { name, stored } };
  };
  const apiUrlFlag = nonblank2(input.apiUrl);
  if (apiUrlFlag)
    return { apiUrl: normalizeApiUrl(apiUrlFlag), source: "api-url-flag" };
  const profileFlag = nonblank2(input.profile);
  if (profileFlag)
    return saved(profileFlag, "profile-flag");
  const envApiUrl = nonblank2(env.SIXB_API_URL);
  if (envApiUrl)
    return { apiUrl: normalizeApiUrl(envApiUrl), source: "environment" };
  const envProfile = nonblank2(env.SIXB_PROFILE);
  if (envProfile)
    return saved(envProfile, "profile-environment");
  const { currentProfile } = await readConfig(input);
  return currentProfile ? saved(currentProfile, "current-profile") : null;
}
async function resolveProfile(input = {}) {
  const env = input.env ?? process.env;
  const runId = nonblank2(env.SIXB_RUN_ID);
  const selected = await selectInstance(input);
  const base = {
    apiUrl: selected?.apiUrl ?? (findProjectRoot(input.cwd) ? LOCAL_DEV_API_URL : ""),
    source: selected?.source ?? "default",
    ...selected?.profile ? { profile: selected.profile.name } : {},
    ...runId ? { runId } : {}
  };
  const explicitToken = nonblank2(input.token);
  if (explicitToken)
    return { ...base, token: explicitToken, tokenSource: "--token" };
  if (selected?.profile) {
    return { ...base, ...await profileToken(selected.profile, input) };
  }
  const envToken = nonblank2(env.SIXB_API_TOKEN);
  if (selected?.source === "environment" && envToken) {
    return { ...base, token: envToken, tokenSource: "SIXB_API_TOKEN" };
  }
  return base;
}
function requireProfile(config, name) {
  assertProfileName(name);
  const profile = config.profiles[name];
  if (!profile) {
    fail(`Profile '${name}' does not exist.`, "profile_not_found", "sixb profile list");
  }
  return profile;
}
function assertProfileName(name) {
  if (!PROFILE_NAME_PATTERN.test(name)) {
    fail("Profile names must be 1-64 characters using letters, numbers, '.', '_', or '-'.");
  }
}

class ProfileUnansweredError extends Error {
  apiUrl;
  constructor(apiUrl, cause) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.apiUrl = apiUrl;
    this.name = "ProfileUnansweredError";
  }
}
function signedOutOf(profile, apiUrl, message = `Profile '${profile}' is not signed in.`) {
  return new CliError({
    code: "signed_out",
    message,
    hint: `sixb login ${apiUrl} --profile ${profile}`
  }, EXIT_API);
}
async function profileToken({ name, stored }, options) {
  if (!stored.session) {
    return stored.token ? { token: stored.token, tokenSource: "profile" } : {};
  }
  const session = { baseUrl: stored.apiUrl, store: profileSessionStore(name, options) };
  const signedIn = async (asked) => {
    const token = await asked.catch((error) => {
      if (!(error instanceof SixbSessionEndedError)) {
        throw new ProfileUnansweredError(stored.apiUrl, error);
      }
      return null;
    });
    if (token)
      return token;
    throw signedOutOf(name, stored.apiUrl, `The sign-in for profile '${name}' has ended.`);
  };
  return {
    token: await signedIn(getSessionAccessToken(session)),
    tokenSource: "session",
    renewToken: (refused) => signedIn(renewSessionAccessToken({ ...session, replacing: refused }))
  };
}
function profileSessionStore(profile, options = {}) {
  assertProfileName(profile);
  const update = (change) => updateConfig((config) => ({
    ...config,
    profiles: { ...config.profiles, [profile]: change(requireProfile(config, profile)) }
  }), options);
  return {
    load: async () => requireProfile(await readConfig(options), profile).session ?? null,
    save: async (session) => void await update((stored) => ({ ...stored, session })),
    clear: async () => void await update(({ session: _ended, ...stored }) => stored),
    exclusive: async (work, waitMs) => {
      const directory = dirname2(resolveConfigPath(options));
      await ensureConfigDirectory(directory);
      return withFileLock(join2(directory, `session-${profile}.lock`), work, waitMs);
    }
  };
}
function emptyConfig() {
  return { version: 1, profiles: {} };
}
function parseConfig(value, path) {
  const record = asRecord2(value);
  if (record.version !== 1 || !isRecord(record.profiles)) {
    failInvalidConfig(path);
  }
  const profiles = {};
  for (const [name, rawProfile] of Object.entries(record.profiles)) {
    assertProfileName(name);
    const profile = asRecord2(rawProfile);
    const apiUrl = nonblankString(profile.apiUrl);
    const projectId = nonblankString(profile.projectId);
    const token = profile.token === undefined ? undefined : nonblankString(profile.token);
    const session = profile.session === undefined ? undefined : parseStoredSession(profile.session);
    const branch = profile.branch === undefined ? undefined : parseProfileBranch(profile.branch);
    if (!apiUrl || !projectId || profile.token !== undefined && !token || profile.session !== undefined && !session || profile.branch !== undefined && !branch || token && session) {
      failInvalidConfig(path);
    }
    profiles[name] = {
      apiUrl: normalizeApiUrl(apiUrl),
      projectId,
      ...token ? { token } : {},
      ...session ? { session } : {},
      ...branch ? { branch } : {}
    };
  }
  const currentProfile = record.currentProfile === undefined ? undefined : nonblankString(record.currentProfile);
  if (record.currentProfile !== undefined && !currentProfile || currentProfile && !profiles[currentProfile]) {
    failInvalidConfig(path);
  }
  return {
    version: 1,
    ...currentProfile ? { currentProfile } : {},
    profiles
  };
}
function parseStoredSession(value) {
  const record = asRecord2(value);
  const accessToken = nonblankString(record.accessToken);
  const refreshToken = nonblankString(record.refreshToken);
  const accessExpiresAt = nonblankString(record.accessExpiresAt);
  if (!accessToken || !refreshToken || !accessExpiresAt || Number.isNaN(Date.parse(accessExpiresAt))) {
    return;
  }
  return { accessToken, refreshToken, accessExpiresAt };
}
function parseProfileBranch(value) {
  const record = asRecord2(value);
  const name = nonblankString(record.name);
  if (!name)
    return;
  if (record.token === undefined)
    return { name };
  const token = asRecord2(record.token);
  const tokenValue = nonblankString(token.value);
  const origin = nonblankString(token.origin);
  const expiresAt = nonblankString(token.expiresAt);
  if (!tokenValue || !origin || !URL.canParse(origin) || !expiresAt)
    return;
  if (Number.isNaN(Date.parse(expiresAt)))
    return;
  return { name, token: { value: tokenValue, origin, expiresAt } };
}
function failInvalidConfig(path) {
  fail(`Profile config '${path}' has an invalid shape.`, "invalid_config");
}
function nonblank2(value) {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
function nonblankString(value) {
  return typeof value === "string" ? nonblank2(value) : undefined;
}
function asRecord2(value) {
  return isRecord(value) ? value : {};
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isFileError(error, code) {
  return error instanceof Error && "code" in error && error.code === code;
}

// src/branch-here.ts
var PROBE_TIMEOUT_MS = 2000;
var HERE_SIGN_IN_SECRET_HEADER = "x-sixb-here-secret";
var SIGN_IN_TIMEOUT_MS = 15000;
async function branchRunningHere(productionApiUrl, branch, options = {}) {
  const here = await readHere(hereFile(productionApiUrl, branch, options));
  if (!here || here.branch !== branch)
    return null;
  if (here.productionApiUrl !== normalizeApiUrl(productionApiUrl))
    return null;
  if (!isRunning(here.pid))
    return null;
  const serving = await servedBranch(here);
  return serving === undefined || serving === branch ? here : null;
}
async function servedBranch(here) {
  const response = await fetch(new URL("/api/project", here.apiOrigin), {
    ...here.token ? { headers: { authorization: `Bearer ${here.token.value}` } } : {},
    redirect: "error",
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
  }).catch(() => null);
  if (!response || response.status === 401)
    return;
  const project = await response.json().catch(() => null);
  const name = project?.branch?.name;
  return typeof name === "string" ? name : null;
}
async function signInHere(here) {
  if (!here.signIn) {
    throw new CliError({
      code: "branch.here",
      message: `The 'sixb dev --branch' running ${here.branch} here hands out no sign-in link.`,
      hint: "Stop it and run 'sixb dev --branch' again: it opens the branch signed in."
    }, EXIT_API);
  }
  const response = await fetch(here.signIn.url, {
    method: "POST",
    headers: { [HERE_SIGN_IN_SECRET_HEADER]: here.signIn.secret },
    redirect: "error",
    signal: AbortSignal.timeout(SIGN_IN_TIMEOUT_MS)
  }).catch(() => null);
  const answer = await response?.json().catch(() => null);
  if (response?.ok && typeof answer?.url === "string")
    return answer.url;
  throw new CliError({
    code: "branch.here",
    message: `The 'sixb dev --branch' running ${here.branch} here did not sign you in${typeof answer?.error === "string" ? `: ${answer.error}` : "."}`,
    hint: "Run 'sixb preview --local' again once the branch serves."
  }, EXIT_API);
}
function hereFile(productionApiUrl, branch, options) {
  const key = createHash("sha256").update(`${normalizeApiUrl(productionApiUrl)}
${branch}`).digest("hex").slice(0, 32);
  return join3(dirname3(resolveConfigPath(options)), "branches-here", `${key}.json`);
}
async function readHere(path) {
  const text = await readFile3(path, "utf8").catch(() => null);
  if (text === null)
    return null;
  try {
    const value = JSON.parse(text);
    const valid = typeof value.branch === "string" && typeof value.productionApiUrl === "string" && typeof value.apiOrigin === "string" && URL.canParse(value.apiOrigin) && Number.isInteger(value.pid) && (value.token === undefined || typeof value.token?.value === "string" && typeof value.token?.expiresAt === "string") && (value.signIn === undefined || typeof value.signIn?.url === "string" && URL.canParse(value.signIn.url) && typeof value.signIn?.secret === "string");
    return valid ? value : null;
  } catch {
    return null;
  }
}
function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// src/branches.ts
import { hostname as hostname2 } from "node:os";
async function productionBranches(api) {
  const session = asRecord3(await answer(api.get("/api/auth/session"), "read your sign-in"));
  const user = asRecord3(session.user);
  const userId = session.authenticated === true && typeof user.id === "string" ? user.id : null;
  return {
    userId,
    async list() {
      return await answer(api.get("/api/branches"), "list the branches");
    },
    async delete(name) {
      await answer(api.delete("/api/branches", { name }), "delete the branch");
    },
    async signIn(name) {
      return await answer(api.post("/api/branches/sign-in", { name }), "sign you into the branch");
    },
    async signInCli(name) {
      return await answer(api.post("/api/branches/cli-sign-in", { name }, { signal: AbortSignal.timeout(15000) }), "let this computer's commands into the branch");
    },
    async personName(id) {
      if (id === userId && typeof user.displayName === "string")
        return user.displayName;
      const person = asRecord3(await api.get(`/api/users/${encodeURIComponent(id)}`).catch(() => null));
      const name = person.displayName || person.email;
      return typeof name === "string" && name ? name : null;
    }
  };
}
function machineName() {
  const name = hostname2().replace(/\.local$/, "").trim();
  return (name || "this computer").slice(0, 200);
}
function age(at, now = Date.now()) {
  const minutes = Math.max(0, Math.floor((now - at) / 60000));
  if (minutes < 1)
    return "just now";
  if (minutes < 60)
    return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48)
    return `${hours} h ago`;
  return `${Math.floor(hours / 24)} days ago`;
}
async function answer(request, doing) {
  try {
    return await request;
  } catch (error) {
    if (!(error instanceof CliError))
      throw error;
    if (error.body.code === "api_unreachable" || error.body.code === "signed_out")
      throw error;
    throw refusal(doing, error);
  }
}
function refusal(doing, error) {
  const { status, code } = error.body;
  if (status === 401) {
    return new CliError({
      code,
      status,
      message: "Production no longer knows your sign-in.",
      hint: "Run 'sixb login <production api url>' again."
    }, EXIT_API);
  }
  const reason = error.body.message;
  if (status === 403 && reason.startsWith("[Sixb] ") && !reason.startsWith("[Sixb] Principal ")) {
    return new CliError({ code, status, message: plain(reason) }, EXIT_API);
  }
  if (status === 403) {
    return new CliError({
      code,
      status,
      message: `You may not manage branches in production, so it would not ${doing}.`,
      hint: "Ask someone who manages the project's code to grant you that."
    }, EXIT_API);
  }
  return new CliError({
    code,
    status,
    message: `Production would not ${doing}: ${plain(reason)}`
  }, EXIT_API);
}
function plain(message) {
  return message.replace(/^\[Sixb[A-Za-z]*\]\s*/, "");
}
function asRecord3(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
}

// src/api-client.ts
import { randomUUID as randomUUID3 } from "node:crypto";
import { createWriteStream } from "node:fs";
import { readFile as readFile4, rename as rename2, rm as rm4 } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { basename, dirname as dirname4, join as join4 } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
var UNIX_BASE_URL_PREFIX = "unix:";
var RUN_HEADER = "x-sixb-run";

class ApiClient {
  baseUrl;
  socketPath;
  currentToken;
  renewToken;
  renewing;
  runId;
  constructor(options) {
    const baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.socketPath = baseUrl.startsWith(UNIX_BASE_URL_PREFIX) ? baseUrl.slice(UNIX_BASE_URL_PREFIX.length) : undefined;
    this.baseUrl = this.socketPath === undefined ? baseUrl : "http://localhost";
    this.currentToken = options.token || undefined;
    this.renewToken = options.renewToken;
    this.runId = options.runId || undefined;
  }
  get token() {
    return this.currentToken;
  }
  async request(method, path, options = {}) {
    const url = this.url(path, options.query);
    const init = {
      method,
      ...options.signal ? { signal: options.signal } : {}
    };
    if (options.body !== undefined) {
      init.headers = { "content-type": "application/json" };
      init.body = JSON.stringify(options.body);
    }
    return this.json(url, init);
  }
  async get(path, query) {
    return this.request("GET", path, { query });
  }
  async delete(path, query) {
    return this.request("DELETE", path, { query });
  }
  async post(path, body, options = {}) {
    return this.request("POST", path, { body, signal: options.signal });
  }
  async putJson(path, body) {
    return this.request("PUT", path, { body });
  }
  async put(path, body, sizeBytes) {
    return this.json(this.url(path), {
      method: "PUT",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(sizeBytes)
      },
      body,
      duplex: "half"
    });
  }
  async upload(path, source, logicalPath, mediaType) {
    const form = new FormData;
    const bytes = new Uint8Array(await readFile4(source));
    form.append("file", new Blob([bytes], mediaType ? { type: mediaType } : undefined), basename(source));
    if (logicalPath)
      form.append("logicalPath", logicalPath);
    return this.json(this.url(path), { method: "POST", body: form });
  }
  async download(path, output, query) {
    const response = await this.fetch(this.url(path, query), { method: "GET" });
    const temporary = join4(dirname4(output), `.${basename(output)}.sixb-${randomUUID3()}.tmp`);
    try {
      const body = response.body ? Readable.fromWeb(response.body) : Readable.from([]);
      await pipeline(body, createWriteStream(temporary, { flags: "wx" }));
      await rename2(temporary, output);
    } catch (error) {
      await rm4(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }
  url(path, query) {
    if (!this.baseUrl) {
      fail("No Sixb API URL is configured. Run 'sixb login <api-url>' or set SIXB_API_URL.", "runtime_unavailable");
    }
    validateApiPath(path);
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined)
        url.searchParams.set(key, value);
    }
    return url;
  }
  async json(url, init) {
    const response = await this.fetch(url, init);
    const text = await response.text();
    if (!text)
      return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new CliError({ code: "invalid_api_response", message: "The Sixb API returned invalid JSON." }, EXIT_API);
    }
  }
  async fetch(url, init) {
    const sentWith = this.currentToken;
    let response = await this.send(url, init);
    if (response.status === 401 && sentWith && this.renewToken && !(init.body instanceof ReadableStream)) {
      await response.body?.cancel();
      if (this.currentToken === sentWith)
        this.currentToken = await this.renewed(sentWith);
      response = await this.send(url, init);
    }
    if (response.ok)
      return response;
    const body = await response.text();
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = undefined;
    }
    const record = asRecord4(parsed);
    const error = record.error;
    const nested = asRecord4(error);
    const code = stringField(record, "code") ?? stringField(nested, "code") ?? "http_error";
    const message = stringField(record, "message") ?? stringField(nested, "message") ?? (typeof error === "string" ? error : plainText(response, body) ?? `The Sixb API request failed with HTTP ${response.status}.`);
    const hint = stringField(record, "hint") ?? stringField(nested, "hint");
    const issues = Array.isArray(record.issues) ? record.issues : Array.isArray(nested.issues) ? nested.issues : undefined;
    throw new CliError({
      code,
      status: response.status,
      message,
      ...hint ? { hint } : {},
      ...issues ? { issues } : {}
    }, EXIT_API);
  }
  renewed(refused) {
    const renew = this.renewToken;
    if (!renew)
      return Promise.reject(new Error("Nothing renews this token."));
    this.renewing ??= renew(refused).finally(() => {
      this.renewing = undefined;
    });
    return this.renewing;
  }
  async send(url, init) {
    try {
      const headers = new Headers(init.headers);
      if (this.token)
        headers.set("authorization", `Bearer ${this.token}`);
      if (this.runId)
        headers.set(RUN_HEADER, this.runId);
      return await send(url, { ...init, headers }, this.socketPath);
    } catch (error) {
      if (init.signal?.aborted)
        throw error;
      throw new CliError({
        code: "api_unreachable",
        message: "The Sixb API could not be reached.",
        hint: "Run 'sixb status' to check the connection."
      }, EXIT_API);
    }
  }
}
function validateApiPath(path) {
  const invalid = () => fail("API paths must be relative and start with /api/.");
  if (path.includes("\\") || path.includes("#"))
    invalid();
  const normalized = (() => {
    try {
      return new URL(path, "http://sixb.invalid");
    } catch {
      return invalid();
    }
  })();
  if (normalized.origin !== "http://sixb.invalid" || normalized.pathname !== "/api" && !normalized.pathname.startsWith("/api/")) {
    invalid();
  }
}
function plainText(response, body) {
  const text = body.trim();
  const plain = response.headers.get("content-type")?.startsWith("text/plain") ?? false;
  return plain && text && text.length <= 300 && !text.includes(`
`) ? text : undefined;
}
function asRecord4(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
}
function stringField(record, key) {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}
function send(url, init, socketPath) {
  if (socketPath === undefined)
    return fetch(url, init);
  if (typeof Bun !== "undefined")
    return fetch(url, { ...init, unix: socketPath });
  return sendOverNodeSocket(url, init, socketPath);
}
async function sendOverNodeSocket(url, init, socketPath) {
  const outgoing = new Request(url, init);
  const headers = Object.fromEntries(outgoing.headers);
  const streamed = init.body instanceof ReadableStream;
  const body = outgoing.body && !streamed ? Buffer.from(await outgoing.arrayBuffer()) : undefined;
  if (body)
    headers["content-length"] = String(body.byteLength);
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      socketPath,
      method: outgoing.method,
      path: `${url.pathname}${url.search}`,
      headers: { ...headers, host: "localhost" },
      ...init.signal ? { signal: init.signal } : {}
    }, (response) => {
      const responseHeaders = new Headers;
      for (const [name, value] of Object.entries(response.headers)) {
        for (const each of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
          responseHeaders.append(name, each);
        }
      }
      const status = response.statusCode ?? 502;
      const empty = status === 204 || status === 304;
      resolve(new Response(empty ? null : nodeBody(response), {
        status,
        statusText: response.statusMessage ?? "",
        headers: responseHeaders
      }));
    });
    request.on("error", reject);
    if (streamed && outgoing.body) {
      Readable.fromWeb(outgoing.body).on("error", (error) => request.destroy(error)).pipe(request);
    } else
      request.end(body);
  });
}
function nodeBody(response) {
  return Readable.toWeb(response);
}

// src/run.ts
function createInstanceApiClient(connection) {
  return new ApiClient({
    baseUrl: connection.baseUrl,
    ...connection.token ? { token: connection.token } : {},
    ...connection.renewToken ? { renewToken: connection.renewToken } : {},
    ...connection.runId ? { runId: connection.runId } : {}
  });
}

// src/branch-use.ts
var RENEW_BEFORE_MS = 60000;
var TOKEN_TIMEOUT_MS = 15000;
var TOKEN_PATH = "/api/branch-handover/token";
async function instanceTarget(resolved, dependencies = {}) {
  const branch = resolved.branch;
  const profile = resolved.profile;
  if (!branch || !profile) {
    return {
      kind: "production",
      baseUrl: resolved.apiUrl,
      ...resolved.token ? { token: resolved.token } : {},
      ...resolved.renewToken ? { renewToken: resolved.renewToken } : {}
    };
  }
  const here = await branchRunningHere(resolved.apiUrl, branch.name, dependencies.store);
  if (here) {
    return {
      kind: "here",
      branch: branch.name,
      baseUrl: here.apiOrigin,
      ...here.token ? { token: here.token.value } : {}
    };
  }
  const renewToken = async () => {
    const token = await mintBranchToken(profile, branch.name, dependencies);
    return token.value;
  };
  const fresh = branch.token && Date.parse(branch.token.expiresAt) - Date.now() > RENEW_BEFORE_MS ? branch.token : await mintBranchToken(profile, branch.name, dependencies);
  return {
    kind: "branch",
    branch: branch.name,
    baseUrl: fresh.origin,
    token: fresh.value,
    renewToken
  };
}
function branchFailure(error, target) {
  if (target.kind === "production" || !(error instanceof CliError))
    return error;
  const { body } = error;
  if (target.kind === "here" && body.code === "api_unreachable") {
    return new CliError({
      code: "branch_unavailable",
      message: `${target.branch} runs on this computer, but its 'sixb dev --branch' doesn't answer at ${target.baseUrl}.`,
      hint: "Wait until it says it is ready, or stop it: commands then reach the branch's preview."
    }, EXIT_API);
  }
  if (target.kind === "here" && !target.token && body.status === 401) {
    return new CliError({
      code: "branch_unavailable",
      message: `${target.branch} is still starting on this computer.`,
      hint: "Wait until its 'sixb dev --branch' says it is ready."
    }, EXIT_API);
  }
  if (target.kind !== "branch")
    return error;
  const down = body.status === 502 || body.status === 504 || body.code === "api_unreachable";
  if (!down)
    return error;
  return new CliError({
    code: "branch_unavailable",
    ...body.status ? { status: body.status } : {},
    message: `${target.branch}'s preview did not answer at ${target.baseUrl}.`,
    hint: `Run 'sixb branches' to see whether it is still deployed. Run 'sixb use production' to work on production meanwhile.`
  }, EXIT_API);
}
async function selectBranch(input, dependencies = {}) {
  const resolved = await profileOf(input.profile, dependencies.store);
  const profile = resolved.profile;
  const previous = resolved.branch;
  const here = await branchRunningHere(resolved.apiUrl, input.name, dependencies.store);
  if (here) {
    await saveBranch(profile, { name: input.name }, dependencies.store);
    if (previous)
      await signOutOfBranch(previous);
    return {
      using: "branch",
      profile,
      branch: input.name,
      reached: "here",
      url: here.apiOrigin,
      tokenExpiresAt: null
    };
  }
  const token = await mintBranchToken(profile, input.name, dependencies, { save: false });
  await saveBranch(profile, { name: input.name, token }, dependencies.store);
  if (previous && previous.token?.value !== token.value)
    await signOutOfBranch(previous);
  return {
    using: "branch",
    profile,
    branch: input.name,
    reached: "origin",
    url: token.origin,
    tokenExpiresAt: token.expiresAt
  };
}
async function selectProduction(input, dependencies = {}) {
  const resolved = await profileOf(input.profile, dependencies.store);
  await updateConfig((config) => {
    const { branch: _left, ...stored } = requireProfile(config, resolved.profile);
    return { ...config, profiles: { ...config.profiles, [resolved.profile]: stored } };
  }, dependencies.store);
  if (resolved.branch)
    await signOutOfBranch(resolved.branch);
  return { using: "production", profile: resolved.profile };
}
async function branchInUse(input, dependencies = {}) {
  const resolved = await profileOf(input.profile, dependencies.store);
  const branch = resolved.branch;
  if (!branch)
    return { using: "production", profile: resolved.profile };
  const here = await branchRunningHere(resolved.apiUrl, branch.name, dependencies.store);
  if (here) {
    return {
      using: "branch",
      profile: resolved.profile,
      branch: branch.name,
      reached: "here",
      url: here.apiOrigin,
      tokenExpiresAt: null
    };
  }
  const token = branch.token && Date.parse(branch.token.expiresAt) > Date.now() ? branch.token : null;
  return {
    using: "branch",
    profile: resolved.profile,
    branch: branch.name,
    reached: "origin",
    url: token?.origin ?? null,
    tokenExpiresAt: token?.expiresAt ?? null
  };
}
async function profileOf(profile, store) {
  const selected = await selectInstance({ ...store, ...profile ? { profile } : {} });
  if (selected?.profile) {
    const { name, stored } = selected.profile;
    return {
      profile: name,
      apiUrl: stored.apiUrl,
      ...stored.branch ? { branch: stored.branch } : {}
    };
  }
  const fromEnvironment = selected?.source === "environment";
  const where = fromEnvironment ? "SIXB_API_URL chooses where commands go here" : "no profile is signed in";
  fail(`'sixb use' keeps its choice on a profile, and ${where}.`, "profile_required", fromEnvironment ? "Unset SIXB_API_URL, or pass --profile <name>." : "Run 'sixb login <production api url>' first.");
}
async function mintBranchToken(profile, branch, dependencies, options = {}) {
  const production = await (dependencies.production ?? ((name) => signedInProduction(name, dependencies.store)))(profile);
  const { origin, code } = await production.signInCli(branch);
  const token = await (dependencies.exchange ?? exchangeCode)({ origin, code, branch });
  if (options.save === false)
    return token;
  let kept = false;
  await updateConfig((config) => {
    const stored = requireProfile(config, profile);
    kept = stored.branch?.name === branch;
    if (!kept)
      return config;
    return {
      ...config,
      profiles: { ...config.profiles, [profile]: { ...stored, branch: { name: branch, token } } }
    };
  }, dependencies.store);
  if (!kept) {
    await signOutOfBranch({ name: branch, token });
    throw new CliError({
      code: "branch_unavailable",
      message: `'sixb use' left ${branch} as this command ran.`,
      hint: "Run the command again: it goes where 'sixb use' now says."
    }, EXIT_API);
  }
  return token;
}
async function signedInProduction(profile, store) {
  const resolved = await resolveProfile({ ...store, profile });
  return productionBranches(createInstanceApiClient({
    baseUrl: resolved.apiUrl,
    ...resolved.token ? { token: resolved.token } : {},
    ...resolved.renewToken ? { renewToken: resolved.renewToken } : {}
  }));
}
async function exchangeCode(input) {
  const response = await fetch(new URL(TOKEN_PATH, input.origin), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: input.code, clientName: `sixb use on ${machineName()}` }),
    redirect: "error",
    signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS)
  }).catch((error) => {
    throw new CliError({
      code: "branch_unavailable",
      message: `${input.branch} did not answer at ${input.origin}: ${errorText(error)}`,
      hint: "Check that this computer reaches the branch's preview, then try again."
    }, EXIT_API);
  });
  const text = await response.text();
  const answer = parseJson(text);
  if (!response.ok || typeof answer.token !== "string" || typeof answer.expiresAt !== "string") {
    const words = response.ok ? "" : text.trim().slice(0, 300);
    const reason = typeof answer.error === "string" ? answer.error : words;
    throw new CliError({
      code: "branch_unavailable",
      status: response.status,
      message: `${input.branch} did not let this computer's commands in: ${reason || `HTTP ${response.status}`}`,
      hint: `Run 'sixb use ${input.branch}' again in a moment.`
    }, EXIT_API);
  }
  return { value: answer.token, origin: input.origin, expiresAt: answer.expiresAt };
}
async function signOutOfBranch(branch) {
  const token = branch.token;
  if (!token || Date.parse(token.expiresAt) <= Date.now())
    return;
  await fetch(new URL("/api/auth/sign-out", token.origin), {
    method: "POST",
    headers: { authorization: `Bearer ${token.value}` },
    redirect: "error",
    signal: AbortSignal.timeout(5000)
  }).then((response) => response.body?.cancel()).catch(() => {});
}
async function saveBranch(profile, branch, store) {
  await updateConfig((config) => {
    const stored = requireProfile(config, profile);
    return { ...config, profiles: { ...config.profiles, [profile]: { ...stored, branch } } };
  }, store);
}
function parseJson(text) {
  try {
    const value = JSON.parse(text);
    return typeof value === "object" && value !== null ? value : {};
  } catch {
    return {};
  }
}
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

// src/commands/actions.ts
import { randomUUID as randomUUID4 } from "node:crypto";

// src/policies.ts
var CLI_LIMITS = {
  list: { default: 20, maximum: 1000 },
  search: { default: 20, maximum: 50 },
  vectorSearchText: { maximum: 8000 },
  telemetryHistory: { default: 100, maximum: 1000 },
  linkPage: { default: 100, maximum: 1000 },
  users: { default: 20, maximum: 200 },
  history: { default: 20, maximum: 100 },
  historySearch: { default: 10, maximum: 25 },
  datasetVersions: { default: 20, maximum: 100 },
  datasetRows: { default: 100, maximum: 1000 },
  inspect: {
    depth: { default: 2, maximum: 3 },
    objects: { default: 20, maximum: 100 },
    links: { default: 50, maximum: 500 },
    maximumPages: 10
  }
};
var DEFAULT_LIST_ORDER = "desc";
var DEFAULT_OBJECT_ORDER_BY = "updatedAt";
var DEFAULT_TELEMETRY_ORDER = "desc";

// src/commands/metadata.ts
var HELP_INTRO = `Sixb CLI

Usage:
  sixb <command> [options]

API commands print JSON. In a terminal, login, profile, status, tokens, service-accounts, shares,
branches, and preview print summaries and tables instead; --json or SIXB_OUTPUT=json keeps JSON.
Help, version, and examples print text. Downloads write to --output and emit a JSON receipt.`;
var DISCOVERY_COMMANDS = `Discovery:
  sixb status                         Check API connection, project, and runtime
  sixb project show                   Show project metadata
  sixb ontology list                  Compact visible type and relationship catalog
  sixb ontology get <type>            Inspect one object type, properties, links, and actions`;
var API_COMMANDS = `Objects:
  sixb objects inspect <type> <id>    Inspect an object and its related graph in one command
  sixb objects list [options]         Browse materialized objects
  sixb objects get <type> <id>...     Exact lookup through opaque object references
  sixb objects get-by <type> <property> <value>
                                      The object holding a value of a unique property
  sixb objects search <text>          Search visible objects by id prefix and full text
  sixb objects search <text> --type <type>
                                      Semantic search through the type's vector profile
  sixb objects query --file <file|->  Execute query IR from JSON
  sixb objects count --file <file|->  Count a query without returning rows
  sixb objects exists --file <file|-> Test whether a query has a match
  sixb objects facets --file <file|-> Run a {query, facets} request
  sixb objects links <type> <id>      Read exact persisted links

Telemetry:
  sixb telemetry latest <type> <id> <property>
  sixb telemetry history <type> <id> <property> [options]
  sixb telemetry query --file <file|->

Actions and workflows:
  sixb actions list|get|request ...
  sixb action-runs list|get ...
  sixb workflows list|get|start ...
  sixb workflow-runs list|get|cancel|retry ...

Data:
  sixb datasets list|get|versions|rows ...
  sixb syncs list|get|run ...         Syncs you may run, each with its latest run
  sixb sync-runs list ...
  sixb pipelines list|get|run ...     Pipelines you may run, each with its latest run
  sixb pipeline-runs list|get ...
  sixb schedules run <schedule-id>    Run a cron schedule now
  sixb ontology retry-vectors <type>  Retry objects whose vector indexing failed

Files:
  sixb files upload|download ...

Members and access:
  sixb users search <text>            Find members by name or email
  sixb users list|get|groups ...
  sixb tokens list|create|revoke ...
  sixb service-accounts list|create|disable|tokens ...
  sixb shares list|create|revoke ...

Threads and memory:
  sixb threads list|get|messages|runs|approvals|search ...
  sixb memory get|pull|save ...

Artifacts:
  sixb artifacts publish <folder>     Publish a folder, new or changed, as an artifact
  sixb artifacts pull <artifact-id> <folder>
                                      Download an artifact's files, to read or change
  sixb artifacts list|get|version|freeze|delete ...
  sixb artifacts comments list <artifact-id>
                                      Open comments, as threads with where each is
  sixb artifacts comments resolve|reply ...
  sixb artifacts media <artifact-id> --path <file-path> ...
                                      A video's or sound's proxy, poster, cuts, transcript
  sixb artifacts export <artifact-id> --output <path.mp4>
                                      A video's MP4, rendered, then downloaded

Observability:
  sixb logs list ...
  sixb activity summary|visits|users ...
  sixb connectors accounts <connector-id>`;
var USER_REFERENCE_NOTE = `A user parameter or property is {"type":"user","id":"<user-id>"}. Find the id with
\`sixb users search <name>\`. A group one is {"type":"group","id":"<group-id>"}: find the id with
\`sixb users groups\`.`;
var HELP_FOOTER = `Run \`sixb <group> --help\` or \`sixb <group> <command> --help\` for exact arguments.
For query IR, run \`sixb objects query --help\` and \`sixb objects query --example list\`.`;
var MODEL_COMMANDS = `Models:
  sixb models list|get ...            The project's models and their prices
  sixb models text|image|video|speech|transcribe ...
                                      Make text, an image, a clip, speech or a transcript
  sixb models calls files <call-id>   Download what an earlier call made`;
var BRANCH_COMMANDS = `Branches, next to production:
  sixb branches                       The branches next to production, and how each stands
  sixb branches delete [name]         Delete a branch, with every copy of production on it
  sixb preview [name]                 Open a branch's preview, signed in
  sixb use <branch>|production        Send instance commands to a branch, or back to production`;
var ACCOUNT_COMMANDS = `Account:
  sixb login <api-url>                Sign in to a Sixb instance and save it as a profile
  sixb logout                         Sign out of a saved profile
  sixb profile list|show|use ...      Saved profiles; --profile picks one for a command`;
var PROJECT_COMMANDS_HELP = `Project commands, in a Sixb project:
  sixb dev                            Run the project locally, restarting as you edit
  sixb dev --branch [name]            Run it on your own copy of production's data
  sixb check                          Validate project configuration and health
  sixb typegen                        Generate ontology types for typed queries
  sixb build                          Build the runtime and the app for production
  sixb run <script>                   Run a script against the project, here or in production
  sixb env init|pull|set|status       Keep the project's environment variables in one place
  sixb deploy                         Deploy the project described in sixb.deploy.ts
  sixb deploy --preview <branch>      Deploy a git branch's preview, on a copy of production
  sixb deploy check|status|logs ...   Check, inspect and follow a deployment
  sixb deploy restart|start|stop ...  Control its services
  sixb serve <role>                   Run a production role: web, orchestrator, agents,
                                      worker
  sixb db migrate|prepare             Manage runtime storage
  sixb lake check|cleanup|rejected    Inspect and maintain lake storage
  sixb desktop build                  Ship the app as a desktop app

Agent on this computer:
  sixb connect                        Run messages from the web in folders on this computer`;
function renderHelp() {
  return [
    HELP_INTRO,
    ACCOUNT_COMMANDS,
    DISCOVERY_COMMANDS,
    API_COMMANDS,
    MODEL_COMMANDS,
    BRANCH_COMMANDS,
    USER_REFERENCE_NOTE,
    PROJECT_COMMANDS_HELP,
    HELP_FOOTER
  ].join(`

`);
}
var SEARCH_DETAILS = `Without --type, search matches primary-id prefixes and full-text fields across visible types.
With --type, the server embeds the text with the profile's model and ranks results by score,
a cosine similarity where higher is closer; a type with no vector profile is searched by its
full-text fields instead. \`sixb ontology list\` shows each type's vectorProfiles. To combine semantic search with filters, run
\`sixb objects query --example vector\`.`;
var SEARCH_HELP = `Usage:
  sixb objects search <text> [--limit <1-${CLI_LIMITS.search.maximum}>]
  sixb objects search <text> --type <object-type> [--vector-profile <name>] [--limit <1-${CLI_LIMITS.search.maximum}>]

--limit defaults to ${CLI_LIMITS.search.default}. --vector-profile is required when the type declares several
profiles.

${SEARCH_DETAILS}`;
var GET_BY_HELP = `Usage:
  sixb objects get-by <object-type> <property> <value> [--json]

Prints the object of exactly <object-type> holding <value> for a property marked unique in its
ontology doc, or null when no visible object holds it. Values match exactly, case included.
The value is a string; with --json it is parsed as JSON, for an integer (42) or a user
reference ({"type":"user","id":"usr_1"}).`;
var OBJECTS_HELP = `Usage:
  sixb objects inspect <object-type> <primary-id> [options]
  sixb objects list [options]
  sixb objects get <object-type> <primary-id>...
  sixb objects get-by <object-type> <property> <value> [--json]
  sixb objects search <text> [--type <object-type> [--vector-profile <name>]] [--limit <n>]
  sixb objects query --file <path|-> [--include-total|--no-total]
  sixb objects query --example <name>
  sixb objects count --file <path|->
  sixb objects exists --file <path|->
  sixb objects facets --file <path|->
  sixb objects facets --example
  sixb objects links <object-type> <primary-id> [options]

List options:
  --type <id>                         Exact ontology object type id
  --limit <1-${CLI_LIMITS.list.maximum}>                    Defaults to ${CLI_LIMITS.list.default}
  --offset <n>                        Non-negative; defaults to 0
  --order-by createdAt|updatedAt|primaryId  Defaults to ${DEFAULT_OBJECT_ORDER_BY}
  --order asc|desc                    Defaults to ${DEFAULT_LIST_ORDER}
  --id-prefix <value>                 Primary-id prefix
  --id-suffix <value>                 Primary-id suffix
  --created-after|--created-before <RFC3339>
  --updated-after|--updated-before <RFC3339>

Search options:
  --limit <1-${CLI_LIMITS.search.maximum}>                      Defaults to ${CLI_LIMITS.search.default}
  --type <id>                         Semantic search through this type's vector profile
  --vector-profile <name>             Required when the type declares several profiles

Links options:
  --link <link-id>
  --direction outgoing|incoming|both  Defaults to both
  --page-size <1-${CLI_LIMITS.linkPage.maximum}>                Defaults to ${CLI_LIMITS.linkPage.default}
  --page-token <token>                Continue an edge page
  --include-objects                   Include selected and current-page endpoint objects

Inspect options:
  --depth <0-${CLI_LIMITS.inspect.depth.maximum}>                       Defaults to ${CLI_LIMITS.inspect.depth.default}; use 0 for only the object
  --max-objects <1-${CLI_LIMITS.inspect.objects.maximum}>               Defaults to ${CLI_LIMITS.inspect.objects.default}
  --max-links <1-${CLI_LIMITS.inspect.links.maximum}>                 Defaults to ${CLI_LIMITS.inspect.links.default}
  --full                              Include timestamps and encountered type definitions

Use \`objects get\` first when context provides an exact object reference. Use \`objects inspect\`
only when related objects are needed; it follows both relationship directions to depth 2 by
default and returns a bounded graph.
Inspect omits materialization timestamps and ontology definitions by default. Use \`--full\` when
storage timestamps, declared links, or available actions are needed.

${SEARCH_DETAILS}

\`objects get\` uses a refs query without identity URL paths. Opaque ids containing :, /, #, ?, or
% are safe. Identifiers are case-sensitive.`;
var QUERY_HELP = `Usage:
  sixb objects query --file <path|-> [--include-total|--no-total]
  sixb objects query --example <name>
  sixb objects query --example list

Input is a query node. A full {"query": ...} request is also accepted.

Query nodes compose through input:
  start     {"kind":"start","objectTypeId":"Type","includeSubtypes":false}
  refs      {"kind":"refs","refs":[{"objectTypeId":"Type","primaryId":"opaque:id"}]}
  filter    {"kind":"filter","input":<query>,"predicate":<predicate>}
  text      {"kind":"text","input":<query>,"query":"words","fields":["name"]}
  traverse  {"kind":"traverse","input":<query>,"linkId":"link","direction":"outgoing"}
  set       {"kind":"set","op":"union","inputs":[<query>,<query>]}  op: union, intersect, subtract
  sort      {"kind":"sort","input":<query>,"fields":[{"kind":"property","propertyId":"name","direction":"asc"}]}
  limit     {"kind":"limit","input":<query>,"limit":${CLI_LIMITS.list.default}}
  page      {"kind":"page","input":<query>,"pageSize":${CLI_LIMITS.list.default},"pageToken":"from nextPageToken"}
  project   {"kind":"project","input":<query>,"properties":["name","status"]}
  expand    {"kind":"expand","input":<query>,"expansions":[{"linkId":"link","direction":"outgoing","limit":5}],"users":["assignee"]}
  vector    {"kind":"vector","input":<start|filter>,"vector":"text","profile":"name","k":10}
  rerank    {"kind":"rerank","input":<vector>,"model":{"provider":"provider","modelId":"model"}}

Predicates use op, not kind:
  {"op":"and","items":[<predicate>,<predicate>]}  or: same shape
  {"op":"not","item":<predicate>}
  {"op":"eq","propertyId":"status","value":"open"}  neq, lt, lte, gt, gte: same shape
  {"op":"in","propertyId":"status","values":["open","blocked"]}
  {"op":"exists","propertyId":"dueDate","value":true}
  {"op":"contains","propertyId":"tags","value":"urgent"}
  {"op":"eq","propertyId":"assignee","value":{"type":"currentUser"}}  the caller, on a user reference: neq, in, contains too
  {"op":"in","propertyId":"team","values":[{"type":"currentGroups"}]}  the caller's groups, on a group reference
  {"op":"contains","propertyId":"sharedWith","value":{"type":"currentGroups"}}  the same, on a list of them

Every field shown is required except includeSubtypes, fields, pageToken, properties, a sort
direction, an expansion's limit, and users. Sort by relevance after text or vector with
{"kind":"relevance"}. Wrap the outermost node in project to return only the properties you need.

An expand's users, or an expansion's, lists user-reference properties: each row then carries the
members' profiles under users (id, email, displayName, avatarUrl, status). Without access to the
member directory, users is empty.

Traversal and expansion directions are outgoing or incoming. For incoming relationships, the link
is declared on the child/source type; add sourceObjectTypeId when needed to disambiguate it.

Never guess property or link ids: run \`sixb ontology get <type>\` (in the agent sandbox, read
the type's file under $SIXB_ONTOLOGY_DIR). Use refs for exact
identities. Put limits and pages inside the query tree.

Vector profile names are the keys of the type's search.vectors. Vector input is a start node,
optionally under filters; k bounds the ranked matches and results carry a score.`;
var GROUP_HELP = {
  status: "Usage: sixb status [--json]",
  threads: `Usage:
  sixb threads list [--limit <1-${CLI_LIMITS.list.maximum}>] [--offset <n>]
  sixb threads get [thread-id]
  sixb threads messages [thread-id] [--offset <n>] [--limit <1-${CLI_LIMITS.history.maximum}>] [--seq <n>] [--json]
  sixb threads runs [thread-id]
  sixb threads approvals [thread-id]
  sixb threads search <text> [--since <date>] [--until <date>] [--limit <1-${CLI_LIMITS.historySearch.maximum}>]

When [thread-id] is omitted, SIXB_THREAD_ID is used.

\`threads messages\` prints the conversation as text, oldest first, including turns summarized
when it was compacted: what was said, files sent, and each tool call with its result. A page
holds ${CLI_LIMITS.history.default} messages by default and cuts long text; pass \`--seq <n>\` to print one message
whole, or \`--json\` for raw JSON. A thread id reads another of the user's conversations the same way.

\`threads search\` finds the user's earlier conversations by meaning, the closest first, each
with its best turns and the command that reads each; ${CLI_LIMITS.historySearch.default} by default. --since and
--until take a timestamp with its offset, or a date: a day in the user's time zone
($SIXB_TIME_ZONE, UTC without it), --since from its start and --until through its end.`,
  memory: `Usage:
  sixb memory get <repo>
  sixb memory pull [repo] [--dir <path>]
  sixb memory save <repo> -m <message> [--dir <path>]

<repo> is user or project. --dir defaults to $SIXB_MEMORY_DIR.

A save is rejected for files another conversation changed since they were loaded. Their
current contents are written next to yours as <file>.theirs: merge each into its file, delete
it, then save again. Changes others made to other files are brought in by save and pull.`,
  project: "Usage: sixb project show",
  ontology: `Usage:
  sixb ontology list [--full]
  sixb ontology get <object-type>
  sixb ontology retry-vectors <object-type> [--code <failure-code>]

\`ontology retry-vectors\` sends objects whose automatic vector indexing failed to the embedding
model again, within a minute, and prints how many: all of them, or only those that failed with the
code, such as vector.rate_limited.`,
  telemetry: `Usage:
  sixb telemetry latest <object-type> <primary-id> <property-id>
  sixb telemetry history <object-type> <primary-id> <property-id> [options]
  sixb telemetry query --file <path|->

History options:
  --from <RFC3339>
  --to <RFC3339>
  --limit <1-${CLI_LIMITS.telemetryHistory.maximum}>                  Defaults to ${CLI_LIMITS.telemetryHistory.default}
  --order <asc|desc>                  Timestamp order; defaults to ${DEFAULT_TELEMETRY_ORDER}`,
  actions: `Usage:
  sixb actions list [--type <object-type>]
  sixb actions get <action-id>
  sixb actions request <action-id> [--subject <id> [--type <object-type>]] [--file <path|->] [--run-id <id>]
                                  [--writeback <json> | --fail <message>]

\`actions get\` includes inputSchema, the exact JSON shape accepted by the Action. The JSON file
contains that parameter object; use - to read standard input. \`actions request\` runs the Action
and prints its finished run, with its status and any error. It waits at most 25 seconds: a run that
takes longer keeps running, and the error names the run to read with \`action-runs get\`. A request
that waits for the user's approval prints \`"status": "awaiting_approval"\` and exits with code 4.

--subject names the object the Action acts on, in the Action's type; --type names its subtype when
it has one. On a branch, --writeback answers the Action's writeback with that JSON reply, and
--fail fails it with that message, instead of the Action's \`.simulate()\`.`,
  "action-runs": `Usage:
  sixb action-runs list [options]
  sixb action-runs get <run-id>

List options:
  --action <action-id>
  --type <object-type>
  --id <primary-id>
  --status succeeded|failed
  --started-after|--started-before <RFC3339>
  --limit <1-${CLI_LIMITS.list.maximum}>              Defaults to ${CLI_LIMITS.list.default}
  --offset <n>                  Non-negative; defaults to 0
  --order <asc|desc>            Started-time order; defaults to ${DEFAULT_LIST_ORDER}`,
  files: `Usage:
  sixb files upload <local-path> [--logical-path <path>] [--media-type <type>]
  sixb files download object <type> <id> --path <json-pointer> --output <local-path>
  sixb files download action-run|workflow-run <run-id> --path <json-pointer> --output <local-path>
  sixb files download artifact <artifact-id> <version> --path <file-path> --output <local-path>
  sixb files download url <content-url> --output <local-path>

\`upload\` prints the file's reference as JSON. A file past 25 MB, up to 2 GB, is sent in stages
from disk and checked against its SHA-256; on a terminal, stderr shows how far it is.`,
  workflows: `Usage:
  sixb workflows list
  sixb workflows get <workflow-id>
  sixb workflows start <workflow-id> [--file <path|->] [--run-id <id>]
                                   [--writeback <step>=<json>]... [--fail <step>=<message>]...

The JSON file contains the workflow input object. Use - to read standard input. A start that waits
for the user's approval prints \`"status": "awaiting_approval"\` and exits with code 4.

On a branch, --writeback answers the writeback of the Action a step requests with that JSON reply,
and --fail fails it with that message, instead of the Action's \`.simulate()\`. Repeat them for
several steps; name a child workflow's step through its own, such as \`remind.sendEmail\`.`,
  users: `Usage:
  sixb users list [options]
  sixb users search <text> [options]
  sixb users get <user-id|email>
  sixb users groups

Options:
  --status active|suspended|all       Defaults to active
  --group <group-id>                  Only the members of this group
  --limit <1-${CLI_LIMITS.users.maximum}>                     Defaults to ${CLI_LIMITS.users.default}
  --offset <n>                        Non-negative; defaults to 0

\`users search\` matches part of a display name or email, ignoring case; \`users get\` takes an
exact email, ignoring case, and finds suspended members too. Each member is
{"id","email","displayName","avatarUrl","status"}; a user parameter takes
{"type":"user","id":"<id>"}. \`users groups\` lists the groups the project defines, as
{"id","label","description"}; a group parameter takes {"type":"group","id":"<id>"}. Reading members
and groups requires can.view(project.users).`,
  artifacts: `Usage:
  sixb artifacts publish <folder|file> --kind <kind> --title <title>
  sixb artifacts publish <folder> [--title <title>]
  sixb artifacts publish <folder|file> --id <artifact-id> --revision <n> [--title <title>]
  sixb artifacts pull <artifact-id> <folder> [--discard]
  sixb artifacts list [--limit <n>] [--offset <n>]
  sixb artifacts get <artifact-id>
  sixb artifacts version <artifact-id> <version>
  sixb artifacts freeze <artifact-id>
  sixb artifacts delete <artifact-id>
  sixb artifacts comments list <artifact-id> [--status open|resolved|all]
  sixb artifacts comments resolve <artifact-id> <comment-id> [--reopen]
  sixb artifacts comments reply <artifact-id> <comment-id> <text>|--file <path|->
  sixb artifacts export <artifact-id> [--version <n|latest>] [--retry] [--output <path.mp4>]
  sixb artifacts media <artifact-id> --path <file-path> [--version <n|latest>] [--retry]
  sixb artifacts media <artifact-id> --path <file-path> --part <part> --output <local-path>

\`publish\` makes a new artifact from --kind (document, sheet, slides, page, canvas, video or file)
and --title, and prints its id, version, revision and {"warnings"} to fix. The folder remembers its
artifact in .sixb-artifact.json: publish it again to update that artifact, whose files the folder's
replace. Files and folders whose names start with a dot are not published. When someone else
changed the artifact since, your changes to a document, a canvas or a video are merged, and the
folder gets the result; any other kind is refused with artifact_moved. A file on its own has no
folder to remember it: update it with --id, and --revision, the one it was made from.

\`pull\` downloads an artifact's latest version into a new folder, or brings one that holds it up to
date. It refuses to lose changes you have not published, unless --discard says so.

\`comments list\` prints {"threads"}, open ones by default: each comment with its anchor (board, element
address and label on a canvas; at, in milliseconds, and scene on a video; revision), its body,
authorName and its replies. A message quoting comments
names each one's id as \`comment <id>\`. Resolve a comment once the change it asks for is made;
reply to one to say why it is not. Reading takes access to the artifact; resolving, the right to
change it or being the comment's author.

\`export\` asks for a video's MP4 and prints {"status"}: ready, rendering with {"progress"} (its
segments ready of all of them), or failed with its reason; --retry renders what failed anew.
With --output it waits while the video renders, then downloads the MP4 there. Each scene renders
once and is kept, so a version that changes one scene renders only that one again.

\`media\` prints what is derived of a video or a sound in the version: {"parts"}, each ready,
pending, unavailable or failed with its reason: probe, proxy, poster, filmstrip, waveform, cuts
and transcript. --retry derives each failed part anew. --part proxy|poster|filmstrip|waveform|
transcript downloads that part's file once it is ready: a proxy is a 720p H.264 copy to look at
footage with, never to publish in the original's place.`,
  models: `Usage:
  sixb models list [--kind language|image|video|speech|transcription]
  sixb models get <model> [--kind <kind>]
  sixb models text "<prompt>"|--file <path|-> [--model <tier|model>] [--instructions <text>]
                   [--max-output-tokens <n>] [--reasoning <level>]
  sixb models image "<prompt>" --output <path> [--model <model>] [--n <n>]
                    [--size <size>] [--aspect-ratio <ratio>] [--quality <q>] [--style <s>]
                    [--seed <n>] [--image <file>]...
  sixb models video "<prompt>" --output <path> [--model <model>] [--duration <seconds>]
                    [--resolution <WxH>] [--aspect-ratio <ratio>] [--audio|--no-audio]
                    [--first-frame <file>] [--last-frame <file>] [--reference <file>]...
                    [--n <n>] [--seed <n>] [--no-wait]
  sixb models video --call <call-id> --output <path> [--no-wait]
  sixb models speech "<text>" --output <path> [--model <model>] [--voice <voice>]
                     [--format mp3|wav|ogg|aac|flac] [--instructions <text>]
                     [--speed <n>] [--language <code>]
  sixb models transcribe <file> [--model <model>]
  sixb models calls files <call-id> [--output <path>]

<model> is a model id, or provider:model-id when two providers share one; without --model, the
kind's default answers. \`list\` shows each model's kind, default, description and price; \`get\`
adds the sizes, voices and other options a request can use. Prices are in USD.

\`text\` also takes a tier (light, standard or heavy) for --model, and reads a long prompt from
--file: a path, or - for standard input. \`transcribe\` prints the text, and its words and segments,
each timed in milliseconds, when the model times them.

--output is a file, numbered when a call returns several, or a directory ending in /. The
extension follows the file's type, and the result lists the paths written. --image uploads a
reference image; repeat it for several. \`calls files\` lists a past call's files, or downloads
them again.

\`video\` takes minutes: it starts the video, waits for it and downloads it. The video keeps
generating if the command stops; \`--call <call-id>\` picks it up again, and \`--no-wait\` prints
where it stands and returns. --first-frame and --last-frame are the images the clip starts from
and ends on; --reference shows a character, object or style, and repeats.`,
  "workflow-runs": `Usage:
  sixb workflow-runs list [options]
  sixb workflow-runs get <run-id>
  sixb workflow-runs cancel <run-id>
  sixb workflow-runs retry <run-id>

List options:
  --workflow <workflow-id>
  --status queued|running|waiting|succeeded|failed|cancelled
  --started-after|--started-before <RFC3339>
  --limit <1-${CLI_LIMITS.list.maximum}>              Defaults to ${CLI_LIMITS.list.default}
  --offset <n>                  Non-negative; defaults to 0
  --order <asc|desc>            Started-time order; defaults to ${DEFAULT_LIST_ORDER}`,
  datasets: `Usage:
  sixb datasets list
  sixb datasets get <dataset-id>
  sixb datasets versions <dataset-id> [--limit <1-${CLI_LIMITS.datasetVersions.maximum}>]
  sixb datasets rows <dataset-id> [options]

Rows options:
  --version <version-id>        Defaults to the latest version
  --columns <a,b,...>           Defaults to every column
  --limit <1-${CLI_LIMITS.datasetRows.maximum}>              Defaults to ${CLI_LIMITS.datasetRows.default}
  --offset <n>                  Non-negative; defaults to 0

\`list\` and \`get\` show a dataset's schema, its latest version, and the syncs and pipelines you
may run that read or write it. \`versions\` lists the newest first. \`rows\` leaves out the
columns your clearances do not cover and names them under redactions.`,
  syncs: `Usage:
  sixb syncs list
  sixb syncs get <sync-id>
  sixb syncs run <sync-id> [--file <path|->]

Lists, inspects, or triggers syncs you may run. \`sixb sync-runs list\` shows the history.`,
  "sync-runs": `Usage:
  sixb sync-runs list [options]

List options:
  --sync <sync-id>
  --dataset <dataset-id>
  --status queued|running|succeeded|failed|cancelled
  --started-after|--started-before <RFC3339>
  --limit <1-${CLI_LIMITS.list.maximum}>              Defaults to ${CLI_LIMITS.list.default}
  --offset <n>                  Non-negative; defaults to 0
  --order <asc|desc>            Started-time order; defaults to ${DEFAULT_LIST_ORDER}`,
  pipelines: `Usage:
  sixb pipelines list
  sixb pipelines get <pipeline-id>
  sixb pipelines run <pipeline-id>

Lists, inspects, or triggers pipelines you may run. \`sixb pipeline-runs\` shows the history and
each run's steps.`,
  schedules: `Usage:
  sixb schedules run <schedule-id>

Runs a cron schedule now, as its next occurrence would: the syncs, pipelines and workflows it starts
run as on any occurrence, not as you. It takes managing the project's source and the right to run
each of them. On a branch, where no cron schedule runs on its own clock, this is how one runs; one
that starts a sync is refused there.`,
  "pipeline-runs": `Usage:
  sixb pipeline-runs list [options]
  sixb pipeline-runs get <run-id>

List options:
  --pipeline <pipeline-id>
  --status queued|running|succeeded|failed|cancelled
  --started-after|--started-before <RFC3339>
  --limit <1-${CLI_LIMITS.list.maximum}>              Defaults to ${CLI_LIMITS.list.default}
  --offset <n>                  Non-negative; defaults to 0
  --order <asc|desc>            Started-time order; defaults to ${DEFAULT_LIST_ORDER}

\`get\` includes the run's steps.`,
  tokens: `Usage:
  sixb tokens list [--json]
  sixb tokens create <name> [--expires-in <duration>|--expires-at <iso>] [--group <id>]... [--json]
  sixb tokens revoke <token-id> [--json]

Manage personal access tokens. Creating a token requires a signed-in session (\`sixb login\`).`,
  "service-accounts": `Usage:
  sixb service-accounts list [--json]
  sixb service-accounts create <name> [--id <id>] [--description <text>] [--group <id>]... [--json]
  sixb service-accounts disable <service-account-id> [--json]
  sixb service-accounts tokens list <service-account-id> [--json]
  sixb service-accounts tokens create <service-account-id> <name> [--expires-in <duration>|--expires-at <iso>] [--group <id>]... [--json]
  sixb service-accounts tokens revoke <service-account-id> <token-id> [--json]

Manage service accounts and their access tokens.`,
  branches: `Usage:
  sixb branches [--json]
  sixb branches delete [name] [--yes] [--json]

The branches next to production, as you see them, with their copies of production's data: how old
each one is, whose it is, and what runs on it. \`sixb dev --branch\` runs a branch on your computer,
on a copy of your own; \`sixb deploy --preview <branch>\` deploys its preview, on another.

\`delete\` drops the branch: everyone's copies, and what its deployed preview runs on. It asks
first; --yes answers for you. A name defaults to the current git branch. A copy of yours that nobody
ran for 7 days is deleted on its own.`,
  preview: `Usage:
  sixb preview [name] [--local] [--json]

Signs you into a branch's deployed preview through production, and opens it in your browser. With
--local, it opens the branch as \`sixb dev --branch\` runs it on this computer. The link lets one
browser in, once, within a minute: where no browser opens, it is printed instead. A name defaults to
the current git branch.`,
  use: `Usage:
  sixb use [<branch>|production] [--profile <name>] [--json]

Sends the profile's instance commands (\`sixb objects\`, \`sixb actions\`…) to a branch's deployed
preview, as you, until \`sixb use production\`. Alone, it says where they go now. The
choice is the profile's, never git's. While \`sixb dev --branch\` runs the branch on this
computer, they go to it there.`,
  shares: `Usage:
  sixb shares list [--definition <id>] [--primary-id <id>] [--json]
  sixb shares create --file <path|-> [--json]
  sixb shares revoke <grant-id> [--json]

List, create, and revoke shared-access grants.`,
  logs: `Usage:
  sixb logs list [--limit <n>] [--level <level>] [--service <name>] [--search <text>] [--from <RFC3339>] [--to <RFC3339>]`,
  activity: `Usage:
  sixb activity summary [--from <RFC3339>] [--to <RFC3339>]
  sixb activity visits [--from <RFC3339>] [--to <RFC3339>] [--limit <n>]
  sixb activity users [--from <RFC3339>] [--to <RFC3339>] [--limit <n>]`,
  connectors: `Usage:
  sixb connectors accounts <connector-id>`
};
var QUERY_EXAMPLES = {
  exact: '{"kind":"refs","refs":[{"objectTypeId":"RepositoryIssue","primaryId":"github:issue:owner/repo#297"}]}',
  filter: `{"kind":"limit","input":{"kind":"filter","input":{"kind":"start","objectTypeId":"Customer"},"predicate":{"op":"eq","propertyId":"status","value":"active"}},"limit":${CLI_LIMITS.list.default}}`,
  text: `{"kind":"limit","input":{"kind":"text","input":{"kind":"start","objectTypeId":"Customer"},"query":"acme","fields":["name"]},"limit":${CLI_LIMITS.list.default}}`,
  and: `{"kind":"limit","input":{"kind":"filter","input":{"kind":"start","objectTypeId":"Customer"},"predicate":{"op":"and","items":[{"op":"eq","propertyId":"status","value":"active"},{"op":"gte","propertyId":"createdAt","value":"2026-01-01T00:00:00Z"}]}},"limit":${CLI_LIMITS.list.default}}`,
  not: `{"kind":"limit","input":{"kind":"filter","input":{"kind":"start","objectTypeId":"Customer"},"predicate":{"op":"not","item":{"op":"eq","propertyId":"status","value":"churned"}}},"limit":${CLI_LIMITS.list.default}}`,
  in: `{"kind":"limit","input":{"kind":"filter","input":{"kind":"start","objectTypeId":"Customer"},"predicate":{"op":"in","propertyId":"status","values":["active","trial"]}},"limit":${CLI_LIMITS.list.default}}`,
  exists: `{"kind":"limit","input":{"kind":"filter","input":{"kind":"start","objectTypeId":"Customer"},"predicate":{"op":"exists","propertyId":"accountManager","value":false}},"limit":${CLI_LIMITS.list.default}}`,
  mine: `{"kind":"limit","input":{"kind":"filter","input":{"kind":"start","objectTypeId":"Task"},"predicate":{"op":"eq","propertyId":"assignee","value":{"type":"currentUser"}}},"limit":${CLI_LIMITS.list.default}}`,
  project: `{"kind":"project","input":{"kind":"limit","input":{"kind":"start","objectTypeId":"Customer"},"limit":${CLI_LIMITS.list.default}},"properties":["name","status"]}`,
  incoming: '{"kind":"traverse","input":{"kind":"refs","refs":[{"objectTypeId":"RepositoryIssue","primaryId":"github:issue:owner/repo#297"}]},"linkId":"issue","direction":"incoming","sourceObjectTypeId":"RepositoryComment"}',
  expand: `{"kind":"expand","input":{"kind":"refs","refs":[{"objectTypeId":"RepositoryIssue","primaryId":"github:issue:owner/repo#297"}]},"expansions":[{"linkId":"issue","direction":"incoming","sourceObjectTypeId":"RepositoryComment","limit":${CLI_LIMITS.list.default}}]}`,
  users: `{"kind":"expand","input":{"kind":"limit","input":{"kind":"start","objectTypeId":"Task"},"limit":${CLI_LIMITS.list.default}},"expansions":[],"users":["assignee"]}`,
  sort: `{"kind":"limit","input":{"kind":"sort","input":{"kind":"start","objectTypeId":"Customer"},"fields":[{"kind":"property","propertyId":"name","direction":"asc"}]},"limit":${CLI_LIMITS.list.default}}`,
  page: `{"kind":"page","input":{"kind":"start","objectTypeId":"Customer"},"pageSize":${CLI_LIMITS.list.default}}`,
  vector: `{"kind":"vector","input":{"kind":"filter","input":{"kind":"start","objectTypeId":"Product"},"predicate":{"op":"eq","propertyId":"status","value":"active"}},"vector":"waterproof trail shoes","profile":"content","k":${CLI_LIMITS.search.default}}`
};
var FACETS_EXAMPLE = '{"query":{"kind":"start","objectTypeId":"WorkOrder"},"facets":[{"propertyId":"status","limit":10}]}';

// src/commands/shared.ts
import { readFile as readFile5 } from "node:fs/promises";
function idSegment(value) {
  if (!value || value === "." || value === "..")
    fail(`'${value ?? ""}' is not an id.`);
  return encodeURIComponent(value);
}
function parseQueryOptions(args, names, command) {
  const kinds = Object.fromEntries(Object.keys(names).map((flag) => [flag, "string"]));
  const { options } = parseCommandArgs(args, kinds, command);
  const query = {};
  for (const [flag, value] of Object.entries(options)) {
    const name = names[flag];
    if (name)
      query[name] = value;
  }
  return query;
}
function normalizeWindowOptions(options, policy) {
  const normalized = {
    ...options,
    limit: String(integerInRange("--limit", options.limit ?? String(policy.defaultLimit), 1, policy.maximumLimit)),
    order: enumValue("--order", options.order ?? policy.defaultOrder, ["asc", "desc"])
  };
  if (policy.offset && options.offset !== undefined) {
    normalized.offset = String(nonNegativeInteger("--offset", options.offset));
  }
  return normalized;
}
function singleFileOption(args, command) {
  const { options } = parseCommandArgs(args, { "--file": "string" }, command);
  if (!options["--file"])
    fail(`${command} requires --file <path|->.`);
  return options["--file"];
}
async function readJson(source) {
  const text = await readText(source, "JSON file");
  try {
    return JSON.parse(text);
  } catch {
    fail(source === "-" ? "Standard input is not valid JSON." : `JSON file '${source}' is not valid JSON.`, "invalid_json");
  }
}
async function readText(source, noun) {
  try {
    return source === "-" ? await readStdin() : await readFile5(source, "utf8");
  } catch (error) {
    if (isFileError2(error, "ENOENT"))
      fail(`${noun} '${source}' does not exist.`);
    throw error;
  }
}
function asRecord5(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
}
function asRecords(value) {
  return Array.isArray(value) ? value.map(asRecord5) : [];
}
function vectorProfileNames(objectType) {
  return Object.keys(asRecord5(asRecord5(objectType.search).vectors));
}
function isFileError2(error, code) {
  return error instanceof Error && "code" in error && error.code === code;
}
async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

// src/commands/actions.ts
var ACTION_REQUEST_WAIT_MS = 25000;
async function actions(api, args, requestWaitMs = ACTION_REQUEST_WAIT_MS) {
  const [sub, ...rest] = args;
  if (!sub || isHelp(sub) || requestsHelp(rest))
    return writeText(GROUP_HELP.actions);
  if (sub === "get") {
    const { positionals } = parseCommandArgs(rest, {}, "actions get", 1);
    return writeJson(await api.get(`/api/actions/${idSegment(positionals[0])}`));
  }
  if (sub === "list") {
    const options = parseQueryOptions(rest, { "--type": "objectTypeId" }, "actions list");
    const response = await api.get("/api/actions");
    if (!options.objectTypeId)
      return writeJson(response);
    if (!Array.isArray(response))
      fail("The actions API returned an invalid response.");
    return writeJson(response.filter((value) => asRecord5(value).objectTypeId === options.objectTypeId));
  }
  if (sub === "request") {
    const { positionals, options } = parseCommandArgs(rest, {
      "--subject": "string",
      "--type": "string",
      "--file": "string",
      "--run-id": "string",
      "--writeback": "string",
      "--fail": "string"
    }, "actions request", 1);
    const actionId = positionals[0] ?? "";
    const subjectId = options["--subject"];
    const runId = options["--run-id"];
    const params = options["--file"] ? await readJson(options["--file"]) : {};
    if (Array.isArray(params) || typeof params !== "object" || params === null) {
      fail("Action params must be a JSON object.");
    }
    const simulate = parseSimulation(options["--writeback"], options["--fail"]);
    if (options["--type"] && !subjectId)
      fail("--type names the --subject's type: give both.");
    const subject = subjectId ? await objectSubject(api, actionId, subjectId, options["--type"]) : undefined;
    const requestedRunId = runId ?? `act_${randomUUID4()}`;
    const waiting = AbortSignal.timeout(requestWaitMs);
    try {
      return writeRequestResult(await api.post(`/api/actions/${idSegment(actionId)}`, {
        params,
        ...subject ? { subject } : {},
        runId: requestedRunId,
        ...simulate ? { simulate } : {}
      }, { signal: waiting }));
    } catch (error) {
      if (!waiting.aborted)
        throw subject ? error : withSubjectHint(error);
      throw new CliError({
        code: "action_wait_timeout",
        message: `Action run '${requestedRunId}' did not finish within ${requestWaitMs / 1000} ` + "seconds. It was not cancelled.",
        hint: `Read it with 'sixb action-runs get ${requestedRunId}': its record exists once it ` + `has ended. A repeated request must pass '--run-id ${requestedRunId}', or the ` + "Action runs twice."
      }, EXIT_API);
    }
  }
  fail(`Unknown actions command '${sub}'.`);
}
async function objectSubject(api, actionId, primaryId, objectTypeId) {
  if (objectTypeId)
    return { kind: "object", objectTypeId, primaryId };
  const action = asRecord5(await api.get(`/api/actions/${idSegment(actionId)}`));
  if (typeof action.objectTypeId !== "string") {
    fail(`Action '${actionId}' acts on no object: request it without --subject.`);
  }
  return { kind: "object", objectTypeId: action.objectTypeId, primaryId };
}
function parseSimulation(writeback, failure) {
  if (writeback !== undefined && failure !== undefined) {
    fail("--writeback and --fail each decide the writeback: give one.");
  }
  if (failure !== undefined)
    return { fail: failure };
  if (writeback === undefined)
    return;
  try {
    return { writeback: JSON.parse(writeback) };
  } catch {
    fail(`--writeback must be the writeback's reply as JSON, such as '{"id":"inv_1"}'.`);
  }
}
function withSubjectHint(error) {
  if (!(error instanceof CliError) || error.body.hint !== undefined)
    return error;
  if (!error.body.message.includes("requires an object subject"))
    return error;
  return new CliError({
    ...error.body,
    hint: "Name it with --subject <id>: the --file JSON holds only its params."
  }, error.exitCode);
}

// src/commands/artifact-publish.ts
import { mkdir as mkdir4, readdir as readdir2, stat as stat4 } from "node:fs/promises";
import { basename as basename4, resolve as resolve2 } from "node:path";

// src/artifact-folder.ts
import { createHash as createHash2, randomUUID as randomUUID5 } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir as mkdir3, readdir, readFile as readFile6, rename as rename3, rm as rm5, stat as stat2, writeFile as writeFile4 } from "node:fs/promises";
import { basename as basename2, dirname as dirname5, join as join5 } from "node:path";
var ARTIFACT_FOLDER_FILE = ".sixb-artifact.json";
var MAX_ARTIFACT_FILES = 500;
async function readArtifactFolder(folder) {
  const path = join5(folder, ARTIFACT_FOLDER_FILE);
  let text;
  try {
    text = await readFile6(path, "utf8");
  } catch (error) {
    if (isFileError2(error, "ENOENT"))
      return;
    throw error;
  }
  let held = {};
  try {
    held = asRecord5(JSON.parse(text));
  } catch {}
  const files = versionFiles(held.files);
  if (typeof held.id !== "string" || typeof held.kind !== "string" || typeof held.version !== "number" || typeof held.revision !== "number" || !files) {
    fail(`'${path}' does not say which artifact this folder holds.`, "invalid_artifact_folder", "Pull the artifact to a new folder, or delete that file to publish this one as a new artifact.");
  }
  const { id, kind, version, revision } = held;
  return { id, kind, version, revision, files };
}
async function writeArtifactFolder(folder, held) {
  const { id, kind, version, revision, files } = held;
  await writeFile4(join5(folder, ARTIFACT_FOLDER_FILE), `${JSON.stringify({ id, kind, version, revision, files }, null, 2)}
`);
}
async function listFolder(folder) {
  const files = [];
  const visit = async (directory, prefix) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name.startsWith("."))
        continue;
      const source = join5(directory, entry.name);
      const path = `${prefix}${entry.name}`;
      if (entry.isDirectory()) {
        await visit(source, `${path}/`);
        continue;
      }
      if (entry.isSymbolicLink()) {
        fail(`'${source}' is a link. Put the file itself in the folder to publish it.`);
      }
      if (!entry.isFile())
        continue;
      if (files.length === MAX_ARTIFACT_FILES) {
        fail(`'${folder}' holds more than ${MAX_ARTIFACT_FILES} files, the most a version holds.`);
      }
      files.push({ path, source, sizeBytes: (await stat2(source)).size });
    }
  };
  await visit(folder, "");
  return files.sort((left, right) => left.path < right.path ? -1 : 1);
}
async function holdsFile(local, stored) {
  return local.sizeBytes === stored.sizeBytes && await fileDigest(local.source) === stored.digest;
}
async function changedFiles(folder, held) {
  const local = new Map((await listFolder(folder)).map((file) => [file.path, file]));
  const changed = [];
  for (const { path, file } of held.files) {
    const found = local.get(path);
    if (!found || !await holdsFile(found, file))
      changed.push(path);
    local.delete(path);
  }
  return [...changed, ...local.keys()].sort();
}
async function installFiles(api, folder, next, present, onFile) {
  const holds = new Map(present.map(({ path, file }) => [path, file.digest]));
  const missing = next.files.filter(({ path, file }) => holds.get(path) !== file.digest);
  for (const { path } of missing)
    checkVersionPath(path);
  if (missing.length > 0)
    await fetchFiles(api, folder, next, missing, onFile);
  const kept = new Set(next.files.map(({ path }) => path));
  for (const { path } of present) {
    if (!kept.has(path))
      await rm5(join5(folder, checkVersionPath(path)), { force: true });
  }
  await writeArtifactFolder(folder, next);
}
async function fetchFiles(api, folder, next, missing, onFile) {
  const staging = join5(folder, `.sixb-${randomUUID5()}.tmp`);
  try {
    await mkdir3(staging, { recursive: true });
    for (const [index, { path, file }] of missing.entries()) {
      onFile?.(index, missing.length);
      const staged = join5(staging, String(index));
      await api.download(`/api/artifacts/${idSegment(next.id)}/versions/${next.version}/content`, staged, { path });
      if (await fileDigest(staged) !== file.digest) {
        throw new CliError({
          code: "artifact_moved",
          message: `'${path}' changed while it was downloaded.`,
          hint: "Run the command again to get the artifact as it is now."
        }, EXIT_API);
      }
    }
    for (const [index, { path }] of missing.entries()) {
      const target = join5(folder, path);
      await mkdir3(dirname5(target), { recursive: true });
      await rename3(join5(staging, String(index)), target);
    }
  } finally {
    await rm5(staging, { recursive: true, force: true });
  }
}
function versionFiles(value) {
  if (!Array.isArray(value))
    return;
  const files = [];
  for (const entry of value.map(asRecord5)) {
    const file = asRecord5(entry.file);
    const { digest, sizeBytes } = file;
    if (typeof entry.path !== "string")
      return;
    if (typeof digest !== "string" || typeof sizeBytes !== "number")
      return;
    files.push({ path: entry.path, file: { ...file, digest, sizeBytes } });
  }
  return files;
}
function singleFilePath(kind, source) {
  if (kind !== "document")
    return basename2(source);
  return /\.html?$/i.test(source) ? "document.html" : "document.md";
}
function checkVersionPath(path) {
  const inside = !path.startsWith("/") && !path.includes("\\") && path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
  if (!inside)
    fail(`The artifact lists a file at '${path}', outside its folder.`, "invalid_path");
  return path;
}
async function fileDigest(path) {
  const hash = createHash2("sha256");
  for await (const chunk of createReadStream(path))
    hash.update(chunk);
  return `sha256:${hash.digest("hex")}`;
}

// src/upload.ts
import { createHash as createHash3 } from "node:crypto";
import { createReadStream as createReadStream2, openAsBlob } from "node:fs";
import { stat as stat3 } from "node:fs/promises";
import { basename as basename3 } from "node:path";
import { Readable as Readable2 } from "node:stream";
var SIMPLE_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
var READ_CHUNK_BYTES = 1024 * 1024;
async function uploadFile(api, source, options = {}) {
  const sizeBytes = await regularFileSize(source);
  if (sizeBytes <= SIMPLE_UPLOAD_MAX_BYTES) {
    const fileRef = await api.upload("/api/files", source, options.logicalPath, options.mediaType);
    options.onProgress?.({ stage: "upload", loadedBytes: sizeBytes, totalBytes: sizeBytes });
    return fileRef;
  }
  const progress = (stage, loadedBytes) => options.onProgress?.({ stage, loadedBytes, totalBytes: sizeBytes });
  const digest = await fileDigest2(source, (hashedBytes) => progress("hash", hashedBytes));
  const upload = stagedUpload(await api.post("/api/files/uploads", {
    fileName: basename3(source),
    ...options.mediaType ? { mediaType: options.mediaType } : {},
    sizeBytes,
    digest,
    ...options.logicalPath ? { logicalPath: options.logicalPath } : {}
  }));
  try {
    progress("upload", 0);
    const parts = await sendContent(api, upload, source, sizeBytes, (sentBytes) => progress("upload", sentBytes));
    return await api.post(`/api/files/uploads/${encodeURIComponent(upload.uploadId)}/complete`, {
      digest,
      sizeBytes,
      ...parts ? { parts } : {}
    });
  } catch (error) {
    await api.post(`/api/files/uploads/${encodeURIComponent(upload.uploadId)}/abort`, {}).catch(() => {});
    throw error;
  }
}
async function sendContent(api, upload, source, sizeBytes, onSent) {
  if (upload.strategy === "server") {
    await api.put(upload.url, fileStream(source, { onBytes: onSent }), sizeBytes);
    return;
  }
  const file = await openAsBlob(source);
  if (upload.strategy === "direct-put") {
    await signedPut(upload.url, upload.headers, file);
    onSent(sizeBytes);
    return;
  }
  const parts = [];
  for (let offset = 0, partNumber = 1;offset < sizeBytes; partNumber += 1) {
    const end = Math.min(sizeBytes, offset + upload.partSizeBytes);
    const signed = signedPart(await api.post(`/api/files/uploads/${encodeURIComponent(upload.uploadId)}/parts/${partNumber}`, {}));
    const etag = await signedPut(signed.url, signed.headers, file.slice(offset, end));
    if (upload.partReceipt === "etag" && !etag) {
      throw uploadFailed(`Part ${partNumber} of the upload returned no ETag.`);
    }
    parts.push(upload.partReceipt === "etag" && etag ? { partNumber, etag } : { partNumber });
    onSent(end);
    offset = end;
  }
  return parts;
}
async function signedPut(url, headers, body) {
  let response;
  try {
    response = await fetch(url, { method: "PUT", headers, body });
  } catch {
    throw uploadFailed("Blob storage could not be reached to upload the file.");
  }
  if (!response.ok) {
    throw uploadFailed(`Blob storage refused the upload with HTTP ${response.status}.`);
  }
  return response.headers.get("etag");
}
async function regularFileSize(source) {
  const info = await stat3(source).catch(() => null);
  if (!info)
    fail(`Upload file '${source}' does not exist.`);
  if (!info.isFile())
    fail(`Upload file '${source}' is not a regular file.`);
  return info.size;
}
async function fileDigest2(source, onBytes) {
  const hash = createHash3("sha256");
  let hashedBytes = 0;
  for await (const chunk of createReadStream2(source, { highWaterMark: READ_CHUNK_BYTES })) {
    hash.update(chunk);
    hashedBytes += chunk.byteLength;
    onBytes(hashedBytes);
  }
  return `sha256:${hash.digest("hex")}`;
}
function fileStream(source, options) {
  const stream = Readable2.toWeb(createReadStream2(source, { highWaterMark: READ_CHUNK_BYTES }));
  let readBytes = 0;
  return stream.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      readBytes += chunk.byteLength;
      options.onBytes(readBytes);
      controller.enqueue(chunk);
    }
  }));
}
function stagedUpload(value) {
  const upload = value;
  const uploadId = upload?.uploadId;
  if (typeof uploadId !== "string")
    throw invalidResponse();
  if (upload?.strategy === "server" && typeof upload.url === "string") {
    return { strategy: "server", uploadId, url: upload.url };
  }
  if (upload?.strategy === "direct-put" && typeof upload.url === "string") {
    return {
      strategy: "direct-put",
      uploadId,
      url: upload.url,
      headers: stringRecord(upload.headers)
    };
  }
  if (upload?.strategy === "multipart" && typeof upload.partSizeBytes === "number" && upload.partSizeBytes > 0) {
    return {
      strategy: "multipart",
      uploadId,
      partSizeBytes: upload.partSizeBytes,
      partReceipt: upload.partReceipt === "none" ? "none" : "etag"
    };
  }
  throw invalidResponse();
}
function signedPart(value) {
  const part = value;
  if (typeof part?.url !== "string")
    throw invalidResponse();
  return { url: part.url, headers: stringRecord(part.headers) };
}
function stringRecord(value) {
  if (typeof value !== "object" || value === null)
    return {};
  return Object.fromEntries(Object.entries(value).filter((entry) => typeof entry[1] === "string"));
}
function invalidResponse() {
  return new CliError({
    code: "invalid_api_response",
    message: "The Sixb API described the upload in a way the CLI does not know."
  }, EXIT_API);
}
function uploadFailed(message) {
  return new CliError({ code: "upload_failed", message }, EXIT_API);
}

// src/commands/artifact-publish.ts
var ARTIFACT_KINDS = [
  "document",
  "sheet",
  "slides",
  "page",
  "canvas",
  "video",
  "file"
];
var MERGED_KINDS = ["document", "canvas", "video"];
var UPLOADS_AT_ONCE = 4;
async function publishArtifact(api, args) {
  const { positionals, options } = parseCommandArgs(args, { "--kind": "string", "--title": "string", "--id": "string", "--revision": "string" }, "artifacts publish", 1);
  const source = resolve2(positionals[0] ?? "");
  const kind = options["--kind"] && enumValue("--kind", options["--kind"], ARTIFACT_KINDS);
  const title = options["--title"]?.trim();
  const id = options["--id"]?.trim();
  const revision = options["--revision"] === undefined ? undefined : integerInRange("--revision", options["--revision"], 1, Number.MAX_SAFE_INTEGER);
  const folder = await isFolder(source) ? source : undefined;
  const held = folder ? await readArtifactFolder(folder) : undefined;
  const target = await publishTarget(api, { kind, title, id, revision, held });
  const files = folder ? await listFolder(folder) : [await singleFile(source, kindOf(target))];
  if (files.length === 0)
    fail(`'${source}' holds no files to publish.`);
  const sent = await storeFiles(api, files, "held" in target ? target.held : []);
  const content = { kind: kindOf(target), title: target.title, files: sent };
  const answer = asRecord5("artifact" in target ? await updateArtifact(api, target, content) : await api.post("/api/artifacts", content));
  const published = publishedVersion(answer);
  const merged = answer.merged === true;
  const warnings = Array.isArray(answer.warnings) ? [...answer.warnings] : [];
  if (folder) {
    const kept = await keepFolder(api, folder, published, sent);
    if (kept)
      warnings.push(kept);
  }
  return writeJson({
    id: published.id,
    kind: published.kind,
    title: published.title,
    version: published.version,
    revision: published.revision,
    created: !("artifact" in target),
    ...merged ? { merged: true } : {},
    warnings
  });
}
async function pullArtifact(api, args) {
  const { positionals, options } = parseCommandArgs(args, { "--discard": "boolean" }, "artifacts pull", 2);
  const id = positionals[0]?.trim() ?? "";
  const folder = resolve2(positionals[1] ?? "");
  const held = await pulledBefore(folder, id, options["--discard"] === true);
  const artifact = await readArtifact(api, id);
  const version = asRecord5(await api.get(`/api/artifacts/${idSegment(id)}/versions/${artifact.latestVersion}`));
  const next = { ...folderState({ ...version, kind: artifact.kind }), id: artifact.id };
  await mkdir4(folder, { recursive: true });
  const progress = statusLine();
  try {
    await installFiles(api, folder, next, held, (done, total) => progress.show(`Downloading… ${done} of ${total} files`));
  } finally {
    progress.clear();
  }
  return writeJson({
    id: artifact.id,
    kind: artifact.kind,
    title: artifact.title,
    version: next.version,
    revision: next.revision,
    access: artifact.access,
    folder,
    files: next.files.map(({ path }) => path)
  });
}
async function publishTarget(api, input) {
  const { kind, title, held } = input;
  if (held && input.id && input.id !== held.id) {
    fail(`This folder holds artifact '${held.id}', not '${input.id}'.`);
  }
  const id = held?.id ?? input.id;
  if (!id) {
    if (input.revision !== undefined)
      fail("--revision is for an update: pass --id with it.");
    if (!kind) {
      fail("artifacts publish requires --kind and --title for a new artifact.", "invalid_arguments", "To update one, run `sixb artifacts pull <artifact-id> <folder>` and publish that folder.");
    }
    if (!title)
      fail("artifacts publish requires --title for a new artifact.");
    return { kind, title };
  }
  const baseRevision = held?.revision ?? input.revision;
  if (baseRevision === undefined) {
    fail("artifacts publish --id requires --revision, the revision your files were made from.", "invalid_arguments", `Or run \`sixb artifacts pull ${id} <folder>\`, change its files, and publish that folder.`);
  }
  const artifact = await readArtifact(api, id);
  if (artifact.access === "read") {
    fail(`You can read artifact '${id}', but not change it.`, "not_allowed");
  }
  if (kind && kind !== artifact.kind) {
    fail(`Artifact '${id}' is a ${artifact.kind}, and an update keeps its kind.`);
  }
  return { artifact, title: title || artifact.title, baseRevision, held: held?.files ?? [] };
}
function kindOf(target) {
  return "artifact" in target ? target.artifact.kind : target.kind;
}
async function storeFiles(api, files, held) {
  const known = new Map(held.map(({ path, file }) => [path, file]));
  const stored = [];
  const waiting = [...files.entries()];
  const progress = statusLine();
  let done = 0;
  const work = async () => {
    for (let next = waiting.shift();next; next = waiting.shift()) {
      const [index, file] = next;
      const same = known.get(file.path);
      const ref = same && await holdsFile(file, same) ? same : await uploadFile(api, file.source);
      const [entry] = versionFiles([{ path: file.path, file: ref }]) ?? [];
      if (!entry)
        throw unreadable("the file it stored");
      stored[index] = entry;
      done += 1;
      progress.show(`Uploading… ${done} of ${files.length} files`);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(UPLOADS_AT_ONCE, files.length) }, work));
  } finally {
    waiting.length = 0;
    progress.clear();
  }
  return stored;
}
async function keepFolder(api, folder, published, sent) {
  try {
    await installFiles(api, folder, published, sent);
    return;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      code: "folder_not_updated",
      message: `It is published, but the folder could not be brought up to date: ${reason} Pull it to a new folder before you change it again.`
    };
  }
}
async function pulledBefore(folder, id, discard) {
  let names;
  try {
    names = await readdir2(folder);
  } catch (error) {
    if (isFileError2(error, "ENOENT"))
      return [];
    if (isFileError2(error, "ENOTDIR"))
      fail(`'${folder}' is a file, not a folder.`);
    throw error;
  }
  const held = await readArtifactFolder(folder);
  if (!held) {
    if (names.length > 0)
      fail(`'${folder}' holds other files. Pull into a new folder.`);
    return [];
  }
  if (held.id !== id)
    fail(`'${folder}' holds artifact '${held.id}'. Pull into another folder.`);
  const changed = await changedFiles(folder, held);
  if (changed.length === 0)
    return held.files;
  if (!discard) {
    fail(`'${folder}' has changes that are not published: ${changed.join(", ")}.`, "unpublished_changes", "Publish the folder, pull into another one, or pass --discard to lose the changes.");
  }
  const unchanged = held.files.filter(({ path }) => !changed.includes(path));
  return [
    ...unchanged,
    ...changed.map((path) => ({ path, file: { digest: "changed", sizeBytes: 0 } }))
  ];
}
async function readArtifact(api, id) {
  const answer = asRecord5(await api.get(`/api/artifacts/${idSegment(id)}`));
  const { kind, title, latestVersion } = asRecord5(answer.artifact);
  if (typeof kind !== "string" || typeof title !== "string" || typeof latestVersion !== "number") {
    throw unreadable("the artifact");
  }
  return {
    id,
    kind,
    title,
    latestVersion,
    ...typeof answer.access === "string" ? { access: answer.access } : {}
  };
}
function publishedVersion(answer) {
  const artifact = asRecord5(answer.artifact);
  const version = asRecord5(answer.version);
  if (typeof version.title !== "string")
    throw unreadable("what was published");
  return { ...folderState({ ...version, kind: artifact.kind }), title: version.title };
}
function folderState(version) {
  const { artifactId, kind, version: number, revision } = version;
  const files = versionFiles(version.files);
  if (typeof artifactId !== "string" || typeof kind !== "string" || typeof number !== "number" || typeof revision !== "number" || !files) {
    throw unreadable("the version");
  }
  return { id: artifactId, kind, version: number, revision, files };
}
async function updateArtifact(api, target, content) {
  const route = `/api/artifacts/${idSegment(target.artifact.id)}/content`;
  const update = { ...content, baseRevision: target.baseRevision };
  try {
    return await api.putJson(route, update);
  } catch (error) {
    if (!isMoved(error))
      throw error;
    if (!MERGED_KINDS.includes(content.kind) || target.held.length === 0) {
      throw movedError(error, target.artifact.id);
    }
    return await api.putJson(route, { ...update, baseFiles: target.held }).catch((failed) => {
      const unknown = failed instanceof CliError && failed.body.status === 400;
      throw unknown || isMoved(failed) ? movedError(error, target.artifact.id) : failed;
    });
  }
}
function isMoved(error) {
  return error instanceof CliError && error.body.code === "artifact_moved";
}
function movedError(error, id) {
  return new CliError({
    ...error.body,
    hint: `Nothing was published. Run \`sixb artifacts pull ${id} <another-folder>\`, make your changes there, and publish that folder.`
  }, error.exitCode);
}
async function isFolder(source) {
  const info = await stat4(source).catch((error) => {
    if (isFileError2(error, "ENOENT"))
      fail(`There is no file or folder at '${source}'.`);
    throw error;
  });
  return info.isDirectory();
}
async function singleFile(source, kind) {
  const { size } = await stat4(source);
  return { path: singleFilePath(kind, basename4(source)), source, sizeBytes: size };
}
function unreadable(what) {
  return new CliError({
    code: "invalid_api_response",
    message: `The Sixb API described ${what} in a way the CLI does not know.`
  }, EXIT_API);
}

// src/commands/artifacts.ts
var STATUSES = ["open", "resolved", "all"];
var MAX_BODY_LENGTH = 4000;
async function artifacts(api, args) {
  const [group, sub, ...rest] = args;
  if (!group || requestsHelp(args))
    return writeText(GROUP_HELP.artifacts);
  if (group === "list") {
    const { options } = parseCommandArgs(args.slice(1), { "--limit": "string", "--offset": "string" }, "artifacts list");
    return writeJson(await api.get("/api/artifacts", {
      ...options["--limit"] ? { limit: options["--limit"] } : {},
      ...options["--offset"] ? { offset: options["--offset"] } : {}
    }));
  }
  if (group === "publish")
    return publishArtifact(api, args.slice(1));
  if (group === "pull")
    return pullArtifact(api, args.slice(1));
  if (group === "get") {
    const { positionals } = parseCommandArgs(args.slice(1), {}, "artifacts get", 1);
    return writeJson(await api.get(`/api/artifacts/${idSegment(positionals[0]?.trim())}`));
  }
  if (group === "version") {
    const { positionals } = parseCommandArgs(args.slice(1), {}, "artifacts version", 2);
    const [artifactId, version] = positionals;
    return writeJson(await api.get(`/api/artifacts/${idSegment(artifactId?.trim())}/versions/${idSegment(version?.trim())}`));
  }
  if (group === "freeze") {
    const { positionals } = parseCommandArgs(args.slice(1), {}, "artifacts freeze", 1);
    return writeJson(await api.post(`/api/artifacts/${idSegment(positionals[0]?.trim())}/freeze`, {}));
  }
  if (group === "delete") {
    const { positionals } = parseCommandArgs(args.slice(1), {}, "artifacts delete", 1);
    return writeJson(await api.delete(`/api/artifacts/${idSegment(positionals[0]?.trim())}`));
  }
  if (group === "export")
    return exportVideo(api, args.slice(1));
  if (group === "media")
    return media(api, args.slice(1));
  if (group !== "comments")
    fail(`Unknown artifacts command '${group}'.`);
  if (!sub || isHelp(sub) || requestsHelp(rest))
    return writeText(GROUP_HELP.artifacts);
  if (sub === "list") {
    const { positionals, options } = parseCommandArgs(rest, { "--status": "string" }, "artifacts comments list", 1);
    const artifact = idSegment(positionals[0]?.trim());
    const status = enumValue("--status", options["--status"] ?? "open", STATUSES);
    const page = await api.get(`/api/artifacts/${artifact}/comments`);
    return writeJson({ threads: threadsOf(commentsOf(page), status) });
  }
  if (sub === "resolve") {
    const { positionals, options } = parseCommandArgs(rest, { "--reopen": "boolean" }, "artifacts comments resolve", 2);
    const [artifact, comment] = positionals.map((value) => idSegment(value.trim()));
    return writeJson(await api.post(`/api/artifacts/${artifact}/comments/${comment}/resolve`, {
      resolved: options["--reopen"] !== true
    }));
  }
  if (sub === "reply") {
    const { positionals, options } = parseCommandArgs(rest, { "--file": "string" }, "artifacts comments reply", [2, 3]);
    const [artifactId, commentId, words] = positionals;
    const body = (options["--file"] ? await readText(options["--file"], "reply") : words ?? "").trim();
    if (!body)
      fail("artifacts comments reply requires the reply's words, or --file <path|->.");
    if (body.length > MAX_BODY_LENGTH) {
      fail(`A reply holds at most ${MAX_BODY_LENGTH} characters.`);
    }
    return writeJson(await api.post(`/api/artifacts/${idSegment(artifactId?.trim())}/comments`, {
      body,
      parentId: commentId?.trim()
    }));
  }
  fail(`Unknown artifacts comments command '${sub}'.`);
}
var EXPORT_POLL_MS = 3000;
var EXPORT_WAIT_MS = 60 * 60000;
async function exportVideo(api, args) {
  if (requestsHelp(args))
    return writeText(GROUP_HELP.artifacts);
  const { positionals, options } = parseCommandArgs(args, { "--version": "string", "--retry": "boolean", "--output": "string" }, "artifacts export", 1);
  const version = options["--version"]?.trim() || "latest";
  if (!/^(latest|[1-9]\d*)$/.test(version)) {
    fail('artifacts export --version is a version number, or "latest".');
  }
  const path = `/api/artifacts/${idSegment(positionals[0]?.trim())}/versions/${version}/video`;
  const ask = async (retry) => await api.post(`${path}${retry ? "?retry=true" : ""}`, {});
  let asked = await ask(options["--retry"] === true);
  const output = options["--output"];
  if (!output)
    return writeJson(asked);
  const progress = process.stderr.isTTY ? exportProgress() : undefined;
  const deadline = Date.now() + EXPORT_WAIT_MS;
  try {
    while (asked.status === "rendering") {
      progress?.show(asked);
      if (Date.now() > deadline) {
        fail("The video is still rendering. Run the command again to keep waiting.", "timeout");
      }
      await new Promise((resolve) => setTimeout(resolve, EXPORT_POLL_MS));
      asked = await ask(false);
    }
  } finally {
    progress?.clear();
  }
  if (asked.status === "failed") {
    fail(`The video could not be rendered: ${asked.reason ?? "no reason given"}`, "video_failed", "Run the command again with --retry to render what failed anew.");
  }
  await api.download(path, output);
  return writeJson({ ...asked, downloaded: true, output });
}
function exportProgress() {
  let shown = "";
  return {
    show({ progress }) {
      const line = progress?.assembling ? "Joining the scenes…" : `Rendering… ${progress?.ready ?? 0} of ${progress?.total ?? 0} segments`;
      if (line === shown)
        return;
      shown = line;
      process.stderr.write(`\r\x1B[2K${line}`);
    },
    clear() {
      if (shown)
        process.stderr.write("\r\x1B[2K");
    }
  };
}
var MEDIA_FILES = ["proxy", "poster", "filmstrip", "waveform", "transcript"];
async function media(api, args) {
  if (requestsHelp(args))
    return writeText(GROUP_HELP.artifacts);
  const { positionals, options } = parseCommandArgs(args, {
    "--path": "string",
    "--version": "string",
    "--part": "string",
    "--output": "string",
    "--retry": "boolean"
  }, "artifacts media", 1);
  const path = options["--path"]?.trim();
  if (!path)
    fail("artifacts media requires --path <file-path>, the video or sound in the version.");
  const version = options["--version"]?.trim() || "latest";
  if (!/^(latest|[1-9]\d*)$/.test(version)) {
    fail('artifacts media --version is a version number, or "latest".');
  }
  const part = options["--part"] && enumValue("--part", options["--part"], MEDIA_FILES);
  const output = options["--output"];
  if (part && !output)
    fail("artifacts media --part requires --output <local-path>.");
  const route = `/api/artifacts/${idSegment(positionals[0]?.trim())}/versions/${version}/media`;
  const derived = await api.get(route, {
    path,
    ...options["--retry"] === true ? { retry: "true" } : {}
  });
  if (!part || !output)
    return writeJson(derived);
  const wanted = derived.parts?.[part];
  if (wanted?.status === "pending") {
    fail(`The ${part} of ${path} is still being made.`, "media_pending", "Ask again in a few seconds.");
  }
  if (wanted?.status !== "ready" || !wanted.url) {
    fail(`${path} has no ${part}: ${wanted?.reason ?? "it was not derived"}`, "media_unavailable", wanted?.status === "failed" ? "Run the command again with --retry to derive it anew." : undefined);
  }
  const url = new URL(wanted.url, "http://sixb.invalid");
  await api.download(url.pathname, output, Object.fromEntries(url.searchParams));
  return writeJson({ downloaded: true, part, output });
}
function commentsOf(page) {
  const comments = typeof page === "object" && page !== null && "comments" in page ? page.comments : [];
  return Array.isArray(comments) ? comments.filter((comment) => typeof comment === "object" && comment !== null && typeof comment.id === "string") : [];
}
function threadsOf(comments, status) {
  return comments.filter((comment) => !comment.parentId).filter((comment) => status === "all" || status === "resolved" === Boolean(comment.resolvedAt)).map((comment) => ({
    ...comment,
    replies: comments.filter((reply) => reply.parentId === comment.id)
  }));
}

// src/commands/branches.ts
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";

// src/format.ts
function wantsJson(explicitJson) {
  if (explicitJson === true)
    return true;
  if (process.env.SIXB_OUTPUT === "json")
    return true;
  return process.stdout.isTTY !== true;
}
function renderOutput(data, options) {
  if (wantsJson(options.json)) {
    writeJson(data);
    return;
  }
  writeText(options.renderText());
}
var useColor = () => process.stdout.isTTY === true && !process.env.NO_COLOR;
var style = {
  bold: (text) => useColor() ? `\x1B[1m${text}\x1B[0m` : text,
  dim: (text) => useColor() ? `\x1B[2m${text}\x1B[0m` : text,
  blue: (text) => useColor() ? `\x1B[34m${text}\x1B[0m` : text,
  green: (text) => useColor() ? `\x1B[32m${text}\x1B[0m` : text,
  red: (text) => useColor() ? `\x1B[31m${text}\x1B[0m` : text
};
function renderTable(options) {
  const lines = [];
  if (options.title || options.subtitle) {
    const heading = [
      options.title ? style.bold(options.title) : "",
      options.subtitle ? style.dim(options.subtitle) : ""
    ].filter(Boolean).join("  ");
    lines.push(heading);
  }
  if (options.rows.length === 0) {
    lines.push(style.dim(options.emptyMessage ?? "No results."));
    return lines.join(`
`);
  }
  const widths = options.headers.map((header, column) => Math.max(header.length, ...options.rows.map((row) => (row[column] ?? "").length)));
  const formatRow = (cells) => cells.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join("  ");
  lines.push(style.dim(formatRow(options.headers)));
  for (const row of options.rows) {
    lines.push(formatRow(options.headers.map((_, index) => row[index] ?? "")));
  }
  return lines.join(`
`);
}
function renderKeyValues(options) {
  const lines = [];
  if (options.title) {
    const painted = options.titleTone === "green" ? style.green(style.bold(options.title)) : options.titleTone === "red" ? style.red(style.bold(options.title)) : style.bold(options.title);
    lines.push(options.subtitle ? `${painted}  ${style.dim(options.subtitle)}` : painted);
  }
  const width = Math.max(0, ...options.items.map((item) => item.label.length));
  for (const item of options.items) {
    lines.push(`${style.dim(`${item.label.padEnd(width)}:`)} ${item.value}`);
  }
  if (options.note)
    lines.push("", options.note);
  return lines.join(`
`);
}
function formatShortDate(value) {
  if (typeof value !== "string" || !value)
    return "—";
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed))
    return value;
  return new Date(parsed).toISOString().slice(0, 10);
}
function formatGroups(value) {
  if (!Array.isArray(value) || value.length === 0)
    return "all";
  return value.map(String).join(", ");
}

// src/git-branch.ts
import { execFile } from "node:child_process";
var GIT_TIMEOUT_MS = 1e4;
function currentGitBranch(cwd) {
  return new Promise((resolve, reject) => {
    execFile("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd, timeout: GIT_TIMEOUT_MS }, (error, stdout, stderr) => {
      const name = stdout.trim();
      if (!error && name)
        return resolve(name);
      const code = error && typeof error.code === "number" ? error.code : null;
      if (code === 1 && !stderr.trim()) {
        return reject(new CliError({
          code: "no_git_branch",
          message: "This checkout is on no branch (a detached HEAD).",
          hint: "Check a branch out, or name the branch."
        }));
      }
      reject(new CliError({
        code: "no_git_branch",
        message: `Couldn't read the current git branch here: ${stderr.trim() || error?.message || "git named none"}`,
        hint: "Run this in the project's git checkout, or name the branch."
      }));
    });
  });
}

// src/commands/branches.ts
async function branches(api, args) {
  const [sub, ...rest] = args;
  if (isHelp(sub) || requestsHelp(rest))
    return writeText(GROUP_HELP.branches);
  if (sub === undefined || sub === "list" || sub.startsWith("-")) {
    const { options } = parseCommandArgs(sub === undefined || sub === "list" ? rest : args, { "--json": "boolean" }, "branches list");
    return runBranches({
      action: "list",
      json: options["--json"],
      api: () => productionBranches(api)
    });
  }
  if (sub === "delete") {
    const { positionals, options } = parseCommandArgs(rest, { "--yes": "boolean", "--json": "boolean" }, "branches delete", [0, 1]);
    return runBranches({
      action: "delete",
      ...positionals[0] ? { name: positionals[0] } : {},
      yes: options["--yes"],
      json: options["--json"],
      api: () => productionBranches(api)
    });
  }
  fail(`Unknown branches command '${sub}'.`);
}
async function preview(api, args) {
  if (requestsHelp(args))
    return writeText(GROUP_HELP.preview);
  const { positionals, options } = parseCommandArgs(args, { "--local": "boolean", "--json": "boolean" }, "preview", [0, 1]);
  return runPreview({
    ...positionals[0] ? { name: positionals[0] } : {},
    local: options["--local"],
    json: options["--json"],
    api: () => productionBranches(api),
    here: (name) => branchRunningHere(api.baseUrl, name)
  });
}
async function runBranches(options) {
  const api = await options.api();
  if (options.action === "list")
    return listBranches(api, options);
  const name = options.name ?? await currentGitBranch(options.cwd ?? process.cwd());
  return deleteBranch(api, await findBranch(api, name), options);
}
async function listBranches(api, options) {
  const listing = await api.list();
  const now = Date.parse(listing.now) || Date.now();
  const rows = await Promise.all(listing.branches.flatMap((branch) => branch.copies.map(async (copy) => {
    const isPreview = copy.holder.kind === "preview";
    return [
      branch.name,
      await holderWords(api, copy),
      dataWords(copy, now),
      sizeWords(copy.sizeBytes),
      isPreview ? previewWords(branch) : runtimeWords(copy),
      isPreview && branch.previewUrl || "—"
    ];
  })));
  renderOutput(listing, {
    ...options.json ? { json: true } : {},
    renderText: () => renderTable({
      headers: ["Branch", "Copy", "Production's data", "Size", "Runs", "Address"],
      rows,
      emptyMessage: listing.unavailable ? `Production can't branch its data: it needs ${listing.unavailable.message}.` : "No branch next to production yet. In a git branch, run 'sixb dev --branch' to work on a copy of its data, or 'sixb deploy --preview <branch>' to deploy a preview on one."
    })
  });
}
async function deleteBranch(api, branch, options) {
  const running = branch.copies.filter((copy) => copy.runtime && copy.holder.kind !== "preview");
  const stopping = await Promise.all(running.map((copy) => runWords(api, copy)));
  const confirmed = await confirm({
    question: `Delete ${style.bold(branch.name)} next to production?`,
    lost: [
      "Every copy of production on it goes, with what was written there: its objects, its datasets and its files.",
      ...branch.deployment ? [
        `Its deployed preview stops working: 'sixb deploy --destroy-preview ${branch.name}' takes it down.`
      ] : [],
      ...stopping.map((run) => `${run} stops.`),
      `Your git branch and its commits stay: 'sixb dev --branch ${branch.name}' copies production again, as it is then.`
    ],
    verb: "Delete",
    yes: options.yes === true
  });
  if (!confirmed)
    return;
  await api.delete(branch.name);
  renderOutput({ name: branch.name, deleted: true }, {
    ...options.json ? { json: true } : {},
    renderText: () => renderKeyValues({
      title: `${branch.name} is being deleted`,
      items: [{ label: "Branch", value: branch.name }],
      note: "Production drops its copies within a minute or two."
    })
  });
}
async function runPreview(options) {
  const name = options.name ?? await currentGitBranch(options.cwd ?? process.cwd());
  if (options.local)
    return openLocal(name, options);
  const api = await options.api();
  const { branches } = await api.list();
  if (!branches.find((branch) => branch.name === name)?.previewUrl) {
    throw new CliError({
      code: "not_found",
      message: `${name} has no preview.`,
      hint: `Run 'sixb deploy --preview ${name}' to deploy one, or 'sixb dev --branch ${name}' to run it on this computer.`
    }, EXIT_API);
  }
  const { url } = await api.signIn(name);
  return openSignedIn(name, url, options);
}
async function openLocal(name, options) {
  const here = await options.here?.(name);
  if (here)
    return openSignedIn(name, await signInHere(here), options);
  throw new CliError({
    code: "branch.here",
    message: `${name} doesn't run on this computer.`,
    hint: `Run 'sixb dev --branch ${name}' to run it here, or 'sixb preview ${name}' to open its preview.`
  }, EXIT_API);
}
async function openSignedIn(name, url, options) {
  const signedIn = { name, url };
  const person = options.json !== true && process.stdout.isTTY === true && process.env.SIXB_OUTPUT !== "json";
  const opened = person && process.env.SIXB_CLI_NO_BROWSER !== "1" && await (options.open ?? openUrl)(url);
  renderOutput(signedIn, {
    ...options.json ? { json: true } : {},
    renderText: () => renderKeyValues({
      title: opened ? `Opened ${name} in your browser, signed in` : `Open this link to sign into ${name}`,
      items: [{ label: "Preview", value: opened ? new URL(url).origin : url }],
      ...opened ? {} : {
        note: `It signs one browser in, once, within a minute: run 'sixb preview ${name}${options.local ? " --local" : ""}' again for another.`
      }
    })
  });
}
async function findBranch(api, name) {
  const branch = (await api.list()).branches.find((candidate) => candidate.name === name);
  if (branch)
    return branch;
  throw new CliError({
    code: "not_found",
    message: `There is no branch '${name}' next to production.`,
    hint: "Run 'sixb branches' to list them."
  }, EXIT_API);
}
async function holderWords(api, copy) {
  if (copy.holder.kind === "preview")
    return "Preview";
  const theirs = copy.requestedBy.id === api.userId ? null : await personWords(api, copy.requestedBy.id);
  if (copy.holder.kind === "agent")
    return theirs ? `${theirs}'s agent` : "Your agent";
  return theirs ?? "Yours";
}
async function personWords(api, userId) {
  return await api.personName(userId) ?? "Someone";
}
function dataWords(copy, now) {
  switch (copy.data.state) {
    case "ready":
      return `from ${age(Date.parse(copy.data.takenAt), now)}`;
    case "copying":
      return "Copying";
    case "failed":
      return "Copy failed";
    case "deleting":
      return "Deleting";
  }
}
function sizeWords(bytes) {
  if (bytes === null)
    return "—";
  const units = ["MB", "GB", "TB"];
  let size = bytes / 1024 ** 2;
  while (size >= 1024 && units.length > 1) {
    size /= 1024;
    units.shift();
  }
  return `${size < 10 ? size.toFixed(1) : Math.round(size)} ${units[0]}`;
}
function runtimeWords(copy) {
  return copy.runtime ? `On ${copy.runtime.machine}` : "Not running";
}
function previewWords({ deployment, remoteCommit }) {
  if (!deployment)
    return "Not deployed";
  const behind = remoteCommit !== null && remoteCommit !== deployment.commit;
  return `${deployment.commit.slice(0, 7)}${behind ? ", not the last push" : ""}`;
}
async function runWords(api, copy) {
  const machine = copy.runtime?.machine;
  if (copy.runtime?.userId === api.userId)
    return `Your run on ${machine}`;
  return `${await personWords(api, copy.requestedBy.id)}'s run on ${machine}`;
}
async function confirm(input) {
  if (input.yes)
    return true;
  if (!process.stdin.isTTY) {
    fail(`${input.verb} needs a yes, and nobody is here to say it.`, "confirmation_required", "Pass --yes to go ahead without being asked.");
  }
  const say = (line) => process.stderr.write(`${line}
`);
  say(input.question);
  for (const line of input.lost)
    say(style.dim(`  ${line}`));
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await prompt.question(`${input.verb}? [y/N] `).finally(() => prompt.close());
  const confirmed = /^y(es)?$/i.test(answer.trim());
  if (!confirmed)
    say(style.dim("Nothing changed."));
  return confirmed;
}
function openUrl(url) {
  const [command, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "ignore" });
    child.once("error", () => resolve(false));
    child.once("exit", (code) => resolve(code === 0));
  });
}

// src/commands/data.ts
async function datasets(api, args) {
  const [sub, ...rest] = args;
  if (!sub || isHelp(sub) || requestsHelp(rest))
    return writeText(GROUP_HELP.datasets);
  if (sub === "list") {
    parseCommandArgs(rest, {}, "datasets list");
    return writeJson(await api.get("/api/datasets"));
  }
  if (sub === "get") {
    const { positionals } = parseCommandArgs(rest, {}, "datasets get", 1);
    return writeJson(await api.get(`/api/datasets/${idSegment(positionals[0])}`));
  }
  if (sub === "versions") {
    const { positionals, options } = parseCommandArgs(rest, { "--limit": "string" }, "datasets versions", 1);
    const { default: fallback, maximum } = CLI_LIMITS.datasetVersions;
    const limit = integerInRange("--limit", options["--limit"] ?? String(fallback), 1, maximum);
    return writeJson(await api.get(`/api/datasets/${idSegment(positionals[0])}/versions`, { limit: String(limit) }));
  }
  if (sub === "rows") {
    const { positionals, options } = parseCommandArgs(rest, { "--version": "string", "--columns": "string", "--limit": "string", "--offset": "string" }, "datasets rows", 1);
    const { default: fallback, maximum } = CLI_LIMITS.datasetRows;
    const query = {
      limit: String(integerInRange("--limit", options["--limit"] ?? String(fallback), 1, maximum)),
      ...options["--version"] === undefined ? {} : { versionId: options["--version"] },
      ...options["--columns"] === undefined ? {} : { columns: columnList(options["--columns"]) },
      ...options["--offset"] === undefined ? {} : { offset: String(nonNegativeInteger("--offset", options["--offset"])) }
    };
    return writeJson(await api.get(`/api/datasets/${idSegment(positionals[0])}/rows`, query));
  }
  fail(`Unknown datasets command '${sub}'.`);
}
async function runnables(api, group, args) {
  const [sub, ...rest] = args;
  if (!sub || isHelp(sub) || requestsHelp(rest))
    return writeText(GROUP_HELP[group]);
  if (sub === "list") {
    parseCommandArgs(rest, {}, `${group} list`);
    return writeJson(await api.get(`/api/${group}`));
  }
  if (sub === "get") {
    const { positionals } = parseCommandArgs(rest, {}, `${group} get`, 1);
    return writeJson(await api.get(`/api/${group}/${idSegment(positionals[0])}`));
  }
  if (sub === "run") {
    const { positionals, options } = parseCommandArgs(rest, group === "syncs" ? { "--file": "string" } : {}, `${group} run`, 1);
    const file = typeof options["--file"] === "string" ? options["--file"] : undefined;
    const body = group === "syncs" && file ? await readJson(file) : {};
    return writeJson(await api.post(`/api/${group}/${idSegment(positionals[0])}/runs`, body));
  }
  fail(`Unknown ${group} command '${sub}'.`);
}
function columnList(value) {
  const columns = value.split(",").map((column) => column.trim());
  if (columns.some((column) => !column))
    fail("--columns takes column names separated by commas.");
  return columns.join(",");
}

// src/commands/files.ts
import { basename as basename5 } from "node:path";
async function files(api, args) {
  const [sub, ...rest] = args;
  if (!sub || isHelp(sub) || requestsHelp(rest))
    return writeText(GROUP_HELP.files);
  if (sub === "upload") {
    const { positionals, options } = parseCommandArgs(rest, { "--logical-path": "string", "--media-type": "string" }, "files upload", 1);
    const source = positionals[0] ?? "";
    const logicalPath = options["--logical-path"];
    const mediaType = options["--media-type"];
    const progress = process.stderr.isTTY ? progressLine(basename5(source)) : undefined;
    try {
      const fileRef = await uploadFile(api, source, {
        ...logicalPath ? { logicalPath } : {},
        ...mediaType ? { mediaType } : {},
        ...progress ? { onProgress: progress.show } : {}
      });
      progress?.clear();
      return writeJson(fileRef);
    } catch (error) {
      progress?.clear();
      throw error;
    }
  }
  if (sub === "download") {
    const { positionals, options } = parseCommandArgs(rest, { "--path": "string", "--output": "string" }, "files download", [2, 3]);
    const context = positionals[0];
    const output = options["--output"];
    if (context === "url") {
      requireExact(positionals, 2, "files download url requires exactly one content URL.");
      const url = parseContentUrl(positionals[1] ?? "");
      if (!output)
        fail("files download requires --output <local-path>.");
      await api.download(url.pathname, output, Object.fromEntries(url.searchParams));
      return writeJson({ downloaded: true, output });
    }
    let route;
    if (context === "object") {
      requireExact(positionals, 3, "files download object requires object type and primary id.");
      const type = positionals[1] ?? "";
      const id = positionals[2] ?? "";
      route = `/api/objects/${idSegment(type)}/${idSegment(id)}/files/content`;
    } else if (context === "artifact") {
      requireExact(positionals, 3, "files download artifact requires an artifact id and a version.");
      const id = positionals[1] ?? "";
      const version = positionals[2] ?? "";
      if (!/^[1-9]\d*$/.test(version))
        fail(`'${version}' is not a version number.`);
      route = `/api/artifacts/${idSegment(id)}/versions/${version}/content`;
    } else if (context === "action-run" || context === "workflow-run") {
      requireExact(positionals, 2, `files download ${context} requires exactly one run id.`);
      const id = positionals[1] ?? "";
      route = `/api/${context}s/${idSegment(id)}/files/content`;
    } else
      fail(`Unknown file download context '${context}'.`);
    const path = options["--path"];
    if (!path) {
      fail(`files download requires --path <${context === "artifact" ? "file-path" : "json-pointer"}>.`);
    }
    if (!output)
      fail("files download requires --output <local-path>.");
    await api.download(route, output, { path });
    return writeJson({ downloaded: true, output });
  }
  fail(`Unknown files command '${sub}'.`);
}
function progressLine(name) {
  let shown = "";
  return {
    show({ stage, loadedBytes, totalBytes }) {
      const percent = Math.floor(loadedBytes / Math.max(1, totalBytes) * 100);
      const line = stage === "hash" ? `Checking ${name}… ${percent}%` : `Uploading ${name}… ${percent}% of ${megabytes(totalBytes)}`;
      if (line === shown)
        return;
      shown = line;
      process.stderr.write(`\r\x1B[2K${line}`);
    },
    clear() {
      if (shown)
        process.stderr.write("\r\x1B[2K");
    }
  };
}
function megabytes(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
function parseContentUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    fail(`'${value}' is not a URL.`);
  }
  if (!url.pathname.startsWith("/api/") || !url.pathname.endsWith("/files/content")) {
    fail(`'${value}' is not a Sixb file content URL.`);
  }
  return url;
}

// src/commands/memory.ts
import { lstat, mkdir as mkdir5, readdir as readdir3, readFile as readFile7, rm as rm6, writeFile as writeFile5 } from "node:fs/promises";
import { dirname as dirname6, join as join6 } from "node:path";

// src/memory.ts
import { createHash as createHash4 } from "node:crypto";
var AGENT_MEMORY_MANIFEST = "context/memory.json";
var AGENT_MEMORY_ENTRY = "MEMORY.md";
var AGENT_MEMORY_STARTER = `# Memory

`;
function agentMemoryFileHash(contents) {
  return createHash4("sha256").update(contents).digest("hex");
}

// src/commands/memory.ts
var THEIRS = ".theirs";
var LOCAL_MANIFEST_NAME = ".sixb-memory.json";
var CONFLICT_HINT = "Merge each .theirs file into its file, delete it, then save again.";
async function memory(api, args) {
  const [sub, ...rest] = args;
  if (!sub || isHelp(sub) || requestsHelp(rest))
    return writeText(GROUP_HELP.memory);
  if (sub === "get")
    return get(api, rest);
  if (sub === "save")
    return save(api, rest);
  if (sub === "pull")
    return pull(api, rest);
  fail(`Unknown memory command '${sub}'. Run 'sixb memory --help'.`);
}
async function get(api, args) {
  const { positionals } = parseCommandArgs(args, {}, "memory get", 1);
  const repo = parseRepo(positionals[0] ?? "");
  const remote = await fetchRepo(api, repo);
  writeJson({
    repo,
    revision: remote.revision,
    files: [...remote.files.entries()].map(([path, contents]) => ({ path, contents }))
  });
}
async function save(api, args) {
  const { repo, message, dir } = parseSaveArgs(args);
  const local = localMemory(dir);
  const manifest = await local.readManifest();
  const loaded = manifest.repos[repo];
  if (!loaded)
    fail(`Memory repo '${repo}' is not installed.`, "invalid_arguments", `Run 'sixb memory pull ${repo}'.`);
  const files = await local.readRepo(repo);
  const unresolved = [...files.keys()].filter((path) => path.endsWith(THEIRS));
  if (unresolved.length > 0) {
    fail(`Resolve ${unresolved.join(", ")} first.`, "unresolved_conflicts", CONFLICT_HINT);
  }
  const changes = [...new Set([...files.keys(), ...Object.keys(loaded.files)])].sort().flatMap((path) => {
    const contents = files.get(path);
    const changed = (contents === undefined ? undefined : agentMemoryFileHash(contents)) !== loaded.files[path];
    return changed ? [{ path, contents: contents ?? null }] : [];
  });
  if (changes.length === 0) {
    return writeJson({
      repo,
      saved: false,
      changed: [],
      hint: "No file changed since it was loaded."
    });
  }
  let saved;
  try {
    saved = asRecord5(await api.post(`/api/agent-memory/${repo}/revisions`, {
      baseRevision: loaded.revision,
      message,
      changes
    }));
  } catch (error) {
    if (!(error instanceof CliError) || error.body.status !== 409)
      throw error;
    const { revision, conflicts } = await update(local, repo, manifest, await fetchRepo(api, repo));
    process.exitCode = 1;
    return writeJson({ repo, saved: false, revision, conflicts, hint: CONFLICT_HINT });
  }
  const savedFiles = { ...loaded.files };
  for (const change of changes) {
    if (change.contents === null)
      delete savedFiles[change.path];
    else
      savedFiles[change.path] = agentMemoryFileHash(change.contents);
  }
  const after = {
    repos: { ...manifest.repos, [repo]: { ...loaded, files: savedFiles } }
  };
  const { revision, conflicts } = await update(local, repo, after, await fetchRepo(api, repo));
  const warnings = Array.isArray(saved.warnings) ? saved.warnings : [];
  writeJson({
    repo,
    saved: true,
    revision,
    changed: changes.map((change) => change.path),
    ...warnings.length > 0 ? { warnings } : {},
    ...conflicts.length > 0 ? { conflicts, hint: CONFLICT_HINT } : {}
  });
}
async function pull(api, args) {
  const { positionals, options } = parseCommandArgs(args, { "--dir": "string" }, "memory pull", [0, 1]);
  const local = localMemory(options["--dir"]);
  const manifest = await local.readManifest();
  const repos = positionals[0] === undefined ? installedRepos(manifest) : [parseRepo(positionals[0])];
  if (repos.length === 0) {
    fail("No memory repo is installed.", "invalid_arguments", "Run 'sixb memory pull user'.");
  }
  let current = manifest;
  for (const repo of repos) {
    const result = await update(local, repo, current, await fetchRepo(api, repo));
    current = result.manifest;
    writeJson({
      repo,
      revision: result.revision,
      updated: result.updated,
      conflicts: result.conflicts,
      ...result.conflicts.length > 0 ? { hint: CONFLICT_HINT } : {}
    });
  }
}
async function update(local, repo, manifest, remote) {
  const base = manifest.repos[repo]?.files ?? {};
  const files = await local.readRepo(repo);
  const updated = [];
  const conflicts = [];
  for (const path of [
    ...new Set([...files.keys(), ...remote.files.keys(), ...Object.keys(base)])
  ].sort()) {
    if (path.endsWith(THEIRS))
      continue;
    const mine = files.get(path);
    const theirs = remote.files.get(path);
    const mineHash = mine === undefined ? undefined : agentMemoryFileHash(mine);
    const theirsHash = theirs === undefined ? undefined : agentMemoryFileHash(theirs);
    if (theirsHash === base[path] || theirsHash === mineHash)
      continue;
    if (mineHash === base[path]) {
      await local.write(repo, path, theirs);
      updated.push(path);
    } else if (theirs === undefined) {
      conflicts.push({ path, theirs: null });
    } else {
      await local.write(repo, `${path}${THEIRS}`, theirs);
      conflicts.push({ path, theirs: `${path}${THEIRS}` });
    }
  }
  if (!remote.files.has(AGENT_MEMORY_ENTRY) && !(await local.readRepo(repo)).has(AGENT_MEMORY_ENTRY)) {
    await local.write(repo, AGENT_MEMORY_ENTRY, AGENT_MEMORY_STARTER);
  }
  const next = {
    repos: {
      ...manifest.repos,
      [repo]: {
        revision: remote.revision,
        files: Object.fromEntries([...remote.files].map(([path, contents]) => [path, agentMemoryFileHash(contents)]))
      }
    }
  };
  await local.writeManifest(next);
  return { manifest: next, revision: remote.revision, updated, conflicts };
}
async function fetchRepo(api, repo) {
  const body = asRecord5(await api.get(`/api/agent-memory/${repo}`));
  const files = Array.isArray(body.files) ? body.files.map(asRecord5) : null;
  if (typeof body.revision !== "number" || !files?.every((file) => typeof file.path === "string" && typeof file.contents === "string")) {
    throw new CliError({ code: "invalid_api_response", message: "The Sixb API returned an invalid memory repo." }, EXIT_API);
  }
  return {
    revision: body.revision,
    files: new Map(files.map((file) => [String(file.path), String(file.contents)]))
  };
}
function localMemory(explicitDir) {
  const root = explicitDir || process.env.SIXB_MEMORY_DIR;
  const contextDir = explicitDir ? undefined : process.env.SIXB_CONTEXT_DIR;
  if (!root) {
    fail("Specify --dir <path> or set SIXB_MEMORY_DIR.", "invalid_arguments", "Run 'sixb memory get user' to read memory without a local directory.");
  }
  const manifestPath = contextDir ? join6(contextDir, ...AGENT_MEMORY_MANIFEST.split("/")) : join6(root, LOCAL_MANIFEST_NAME);
  const fileOf = (repo, path) => join6(root, repo, ...path.split("/"));
  return {
    async readManifest() {
      let text;
      try {
        text = await readFile7(manifestPath, "utf8");
      } catch (error) {
        if (isFileError2(error, "ENOENT"))
          return { repos: {} };
        throw error;
      }
      try {
        return parseManifest(JSON.parse(text));
      } catch {
        fail(`Memory manifest '${manifestPath}' is not valid.`, "invalid_json");
      }
    },
    async writeManifest(manifest) {
      await mkdir5(dirname6(manifestPath), { recursive: true });
      await writeFile5(manifestPath, `${JSON.stringify(manifest, null, 2)}
`);
    },
    async readRepo(repo) {
      const files = new Map;
      const walk = async (directory, prefix) => {
        let entries;
        try {
          entries = await readdir3(directory);
        } catch (error) {
          if (isFileError2(error, "ENOENT"))
            return;
          throw error;
        }
        for (const name of entries) {
          const path = prefix ? `${prefix}/${name}` : name;
          const stats = await lstat(join6(directory, name));
          if (stats.isDirectory())
            await walk(join6(directory, name), path);
          else if (stats.isFile())
            files.set(path, await readFile7(join6(directory, name), "utf8"));
          else
            fail(`Memory file '${repo}/${path}' is not a regular file.`);
        }
      };
      await walk(join6(root, repo), "");
      return files;
    },
    async write(repo, path, contents) {
      const file = fileOf(repo, path);
      if (contents === undefined) {
        await rm6(file, { force: true });
        return;
      }
      await mkdir5(dirname6(file), { recursive: true });
      await writeFile5(file, contents);
    }
  };
}
function parseSaveArgs(args) {
  const positionals = [];
  let message;
  let dir;
  for (let index = 0;index < args.length; index++) {
    const argument = args[index] ?? "";
    if (argument === "-m" || argument === "--message") {
      if (message !== undefined)
        fail(`${argument} may only be provided once.`);
      message = args[++index];
      if (!message)
        fail(`${argument} requires a value.`);
    } else if (argument === "--dir") {
      if (dir !== undefined)
        fail("--dir may only be provided once.");
      dir = args[++index];
      if (!dir)
        fail("--dir requires a value.");
    } else if (argument.startsWith("--dir=")) {
      if (dir !== undefined)
        fail("--dir may only be provided once.");
      dir = argument.slice("--dir=".length);
      if (!dir)
        fail("--dir requires a value.");
    } else if (argument.startsWith("-")) {
      fail(`Unknown memory save option '${argument}'.`);
    } else {
      positionals.push(argument);
    }
  }
  if (positionals.length !== 1)
    fail("Invalid arguments for 'memory save'.");
  if (message === undefined || message.trim().length === 0) {
    fail("memory save requires -m <what you learned>.");
  }
  return { repo: parseRepo(positionals[0] ?? ""), message, ...dir ? { dir } : {} };
}
function parseRepo(value) {
  if (value === "user" || value === "project")
    return value;
  fail(`Unknown memory repo '${value}'. Use 'user' or 'project'.`);
}
function installedRepos(manifest) {
  return ["user", "project"].filter((repo) => manifest.repos[repo] !== undefined);
}
function parseManifest(value) {
  const repos = asRecord5(asRecord5(value).repos);
  const parsed = {};
  for (const repo of ["user", "project"]) {
    if (repos[repo] === undefined)
      continue;
    const entry = asRecord5(repos[repo]);
    const files = asRecord5(entry.files);
    if (typeof entry.revision !== "number" || !Object.values(files).every((digest) => typeof digest === "string")) {
      throw new Error("invalid memory manifest");
    }
    parsed[repo] = {
      revision: entry.revision,
      files
    };
  }
  return { repos: parsed };
}

// src/commands/models.ts
import { access, mkdir as mkdir6, stat as stat5 } from "node:fs/promises";
import { dirname as dirname7, extname, join as join7, parse } from "node:path";
var MODEL_KINDS = ["language", "image", "video", "speech", "transcription"];
async function models(api, args) {
  const [sub, ...rest] = args;
  if (!sub || isHelp(sub) || requestsHelp(rest))
    return writeText(GROUP_HELP.models);
  if (sub === "list") {
    const { options } = parseCommandArgs(rest, { "--kind": "string" }, "models list", 0);
    const kind = options["--kind"] === undefined ? undefined : modelKind(options["--kind"]);
    const entries = catalogEntries(await api.get("/api/models"));
    return writeJson(entries.filter((entry) => kind === undefined || entry.kind === kind).map(({ kind, entry }) => ({
      kind,
      model: entry.modelId,
      provider: entry.provider,
      ...entry.tier ? { tier: entry.tier } : {},
      ...entry.isDefault ? { default: true } : {},
      ...entry.description ? { description: entry.description } : {},
      price: describePrice(entry.rateCard)
    })));
  }
  if (sub === "get") {
    const { positionals, options } = parseCommandArgs(rest, { "--kind": "string" }, "models get", 1);
    const kind = options["--kind"] === undefined ? undefined : modelKind(options["--kind"]);
    const entries = catalogEntries(await api.get("/api/models"));
    const { kind: found, entry } = findModel(entries, positionals[0] ?? "", kind);
    const { provider, modelId, isDefault, rateCard, ...details } = entry;
    return writeJson({
      kind: found,
      model: modelId,
      provider,
      default: isDefault,
      ...details,
      price: describePrice(rateCard),
      ...rateCard ? { rateCard } : {}
    });
  }
  if (sub === "text")
    return generateText(api, rest);
  if (sub === "image")
    return generateImages(api, rest);
  if (sub === "video")
    return generateVideos(api, rest);
  if (sub === "speech")
    return generateSpeech(api, rest);
  if (sub === "transcribe")
    return transcribe(api, rest);
  if (sub === "calls")
    return calls(api, rest);
  fail(`Unknown models command '${sub}'.`);
}
var VIDEO_POLL_MS = 5000;
var VIDEO_PROGRESS_MS = 60000;
var SPEECH_FORMATS = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  aac: "audio/aac",
  flac: "audio/flac"
};
var SPEECH_FORMAT_NAMES = Object.keys(SPEECH_FORMATS);
var MEDIA_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".opus": "audio/opus",
  ".m4a": "audio/mp4",
  ".webm": "audio/webm",
  ".mp4": "video/mp4"
};
var EXTENSIONS = Object.fromEntries(Object.entries(MEDIA_TYPES).filter(([extension]) => extension !== ".jpeg").map(([extension, mediaType]) => [mediaType, extension]));
async function generateText(api, args) {
  const { positionals, options } = parseCommandArgs(args, {
    "--model": "string",
    "--instructions": "string",
    "--max-output-tokens": "string",
    "--reasoning": "string",
    "--file": "string"
  }, "models text", [0, 1]);
  const prompt = await readPrompt(positionals[0], options["--file"]);
  const maxOutputTokens = options["--max-output-tokens"];
  const result = await api.post("/api/models/language/generations", {
    ...await languageModelRef(api, options["--model"]),
    prompt,
    ...options["--instructions"] === undefined ? {} : { instructions: options["--instructions"] },
    ...maxOutputTokens === undefined ? {} : { maxOutputTokens: integerInRange("--max-output-tokens", maxOutputTokens, 1, 1e6) },
    ...options["--reasoning"] === undefined ? {} : { reasoning: options["--reasoning"] }
  });
  writeJson({
    callId: result.callId,
    model: result.model.modelId,
    text: result.text,
    finishReason: result.finishReason,
    cost: describeCost(result.cost)
  });
}
async function generateImages(api, args) {
  const { positionals, options } = parseCommandArgs(args, {
    "--output": "string",
    "--model": "string",
    "--n": "string",
    "--size": "string",
    "--aspect-ratio": "string",
    "--quality": "string",
    "--style": "string",
    "--seed": "string",
    "--image": "strings"
  }, "models image", 1);
  const output = requireOutput(options["--output"], "models image");
  const seed = options["--seed"];
  if (seed !== undefined && !/^-?[0-9]+$/.test(seed))
    fail("--seed must be an integer.");
  const model = await modelRef(api, options["--model"], "image");
  const images = [];
  for (const path of options["--image"] ?? [])
    images.push(await uploadInput(api, path, "image"));
  const result = await api.post("/api/models/image/generations", {
    ...model,
    prompt: positionals[0],
    ...options["--n"] === undefined ? {} : { n: integerInRange("--n", options["--n"], 1, 100) },
    ...optional("size", options["--size"]),
    ...optional("aspectRatio", options["--aspect-ratio"]),
    ...optional("quality", options["--quality"]),
    ...optional("style", options["--style"]),
    ...seed === undefined ? {} : { seed: Number(seed) },
    ...images.length > 0 ? { images } : {}
  });
  writeJson(await savedResult(api, result, output));
}
async function generateVideos(api, args) {
  const { positionals, options } = parseCommandArgs(args, {
    "--output": "string",
    "--call": "string",
    "--no-wait": "boolean",
    "--model": "string",
    "--n": "string",
    "--duration": "string",
    "--resolution": "string",
    "--aspect-ratio": "string",
    "--audio": "boolean",
    "--no-audio": "boolean",
    "--seed": "string",
    "--first-frame": "string",
    "--last-frame": "string",
    "--reference": "strings"
  }, "models video", [0, 1]);
  const wait = options["--no-wait"] !== true;
  const output = wait ? requireOutput(options["--output"], "models video") : options["--output"];
  const callId = options["--call"];
  if (callId === undefined === (positionals[0] === undefined)) {
    fail('models video takes a "<prompt>" to start a video, or --call <call-id> to follow one.');
  }
  let generation;
  if (callId !== undefined) {
    generation = await videoGeneration(api, callId);
  } else {
    const seed = options["--seed"];
    if (seed !== undefined && !/^-?[0-9]+$/.test(seed))
      fail("--seed must be an integer.");
    if (options["--audio"] && options["--no-audio"])
      fail("Use --audio or --no-audio, not both.");
    const resolution = options["--resolution"];
    if (resolution !== undefined && !/^[1-9][0-9]*x[1-9][0-9]*$/.test(resolution)) {
      fail("--resolution must be a frame size, such as 1280x720.");
    }
    const model = await modelRef(api, options["--model"], "video");
    const firstFrame = options["--first-frame"];
    const lastFrame = options["--last-frame"];
    const references = [];
    for (const path of options["--reference"] ?? []) {
      references.push(await uploadInput(api, path, "image"));
    }
    generation = await api.post("/api/models/video/generations", {
      ...model,
      prompt: positionals[0],
      ...options["--n"] === undefined ? {} : { n: integerInRange("--n", options["--n"], 1, 8) },
      ...options["--duration"] === undefined ? {} : { duration: integerInRange("--duration", options["--duration"], 1, 600) },
      ...optional("resolution", resolution),
      ...optional("aspectRatio", options["--aspect-ratio"]),
      ...options["--audio"] ? { audio: true } : {},
      ...options["--no-audio"] ? { audio: false } : {},
      ...seed === undefined ? {} : { seed: Number(seed) },
      ...firstFrame === undefined ? {} : { firstFrame: await uploadInput(api, firstFrame, "image") },
      ...lastFrame === undefined ? {} : { lastFrame: await uploadInput(api, lastFrame, "image") },
      ...references.length > 0 ? { referenceImages: references } : {}
    });
  }
  if (wait)
    generation = await waitForVideo(api, generation);
  if (generation.status === "failed") {
    const reason = generation.error ?? "the provider gave no reason";
    throw new CliError({
      code: "generation_failed",
      message: `Video generation ${generation.callId} failed: ${reason}`
    }, EXIT_API);
  }
  if (generation.status === "pending" || output === undefined) {
    return writeJson({
      callId: generation.callId,
      model: generation.model.modelId,
      status: generation.status,
      ...generation.status === "pending" ? {} : { files: generation.files },
      ...generation.warnings?.length ? { warnings: generation.warnings } : {},
      ...generation.status === "pending" ? {} : { cost: describeCost(generation.cost) }
    });
  }
  writeJson(await savedResult(api, generation, output));
}
async function videoGeneration(api, callId) {
  return await api.get(`/api/models/video/generations/${idSegment(callId)}`);
}
async function waitForVideo(api, started) {
  const startedAt = Date.now();
  let said = startedAt;
  let generation = started;
  if (generation.status === "pending") {
    process.stderr.write(`Generating video ${generation.callId}. If this command stops, follow it with: sixb models video --call ${generation.callId} --output <path>
`);
  }
  while (generation.status === "pending") {
    await new Promise((resolve) => setTimeout(resolve, VIDEO_POLL_MS));
    generation = await videoGeneration(api, generation.callId);
    if (generation.status === "pending" && Date.now() - said >= VIDEO_PROGRESS_MS) {
      said = Date.now();
      const minutes = Math.round((said - startedAt) / VIDEO_PROGRESS_MS);
      process.stderr.write(`Still generating ${generation.callId}, ${minutes} min so far.
`);
    }
  }
  return generation;
}
async function generateSpeech(api, args) {
  const { positionals, options } = parseCommandArgs(args, {
    "--output": "string",
    "--model": "string",
    "--voice": "string",
    "--format": "string",
    "--instructions": "string",
    "--speed": "string",
    "--language": "string"
  }, "models speech", 1);
  const output = requireOutput(options["--output"], "models speech");
  const format = options["--format"];
  const speed = options["--speed"];
  if (speed !== undefined && !(Number(speed) > 0))
    fail("--speed must be a positive number.");
  const result = await api.post("/api/models/audio/speech", {
    ...await modelRef(api, options["--model"], "speech"),
    text: positionals[0],
    ...optional("voice", options["--voice"]),
    ...format === undefined ? {} : { mediaType: SPEECH_FORMATS[enumValue("--format", format, SPEECH_FORMAT_NAMES)] },
    ...optional("instructions", options["--instructions"]),
    ...speed === undefined ? {} : { speed: Number(speed) },
    ...optional("language", options["--language"])
  });
  writeJson(await savedResult(api, result, output));
}
async function transcribe(api, args) {
  const { positionals, options } = parseCommandArgs(args, { "--model": "string" }, "models transcribe", 1);
  const model = await modelRef(api, options["--model"], "transcription");
  const audio = await uploadInput(api, positionals[0] ?? "", "audio");
  const result = await api.post("/api/models/audio/transcriptions", {
    ...model,
    audio
  });
  const { words, segments, language } = result;
  writeJson({
    callId: result.callId,
    model: result.model.modelId,
    text: result.text,
    ...language === undefined ? {} : { language },
    ...words === undefined ? {} : { words },
    ...segments === undefined ? {} : { segments },
    cost: describeCost(result.cost)
  });
}
async function calls(api, args) {
  const [sub, ...rest] = args;
  if (sub !== "files")
    fail(`Unknown models calls command '${sub ?? ""}'. Use 'models calls files'.`);
  const { positionals, options } = parseCommandArgs(rest, { "--output": "string" }, "models calls files", 1);
  const callId = positionals[0] ?? "";
  const call = await api.get(`/api/ai/model-calls/${idSegment(callId)}/files`);
  const output = options["--output"];
  if (output === undefined)
    return writeJson(call);
  writeJson({ callId: call.callId, files: await saveFiles(api, call.callId, call.files, output) });
}
async function modelRef(api, reference, kind) {
  if (reference === undefined)
    return {};
  const { entry } = findModel(catalogEntries(await api.get("/api/models")), reference, kind);
  return { model: { provider: entry.provider, modelId: entry.modelId } };
}
var LANGUAGE_TIERS = ["light", "standard", "heavy"];
async function languageModelRef(api, reference) {
  const tier = LANGUAGE_TIERS.find((candidate) => candidate === reference);
  if (tier !== undefined)
    return { model: tier };
  return modelRef(api, reference, "language");
}
async function readPrompt(argument, source) {
  if (argument !== undefined && source !== undefined) {
    fail("models text takes its prompt as an argument or from --file, not both.");
  }
  const prompt = source === undefined ? argument : await readText(source, "Prompt file");
  if (prompt === undefined) {
    fail('models text requires a prompt: "<prompt>", or --file <path|-> to read it.');
  }
  if (!prompt.trim())
    fail("The prompt is empty.");
  return prompt;
}
function requireOutput(output, command) {
  if (!output)
    fail(`${command} requires --output <path>: a file, or a directory ending in /.`);
  return output;
}
function optional(field, value) {
  return value === undefined ? {} : { [field]: value };
}
async function uploadInput(api, path, kind) {
  try {
    await access(path);
  } catch {
    fail(`Input file '${path}' does not exist.`);
  }
  const mediaType = MEDIA_TYPES[extname(path).toLowerCase()];
  if (!mediaType?.startsWith(`${kind}/`)) {
    const accepted = Object.entries(MEDIA_TYPES).filter(([, type]) => type.startsWith(`${kind}/`)).map(([extension]) => extension);
    fail(`'${path}' is not an ${kind} file. Use ${accepted.join(", ")}.`);
  }
  return api.upload("/api/files", path, undefined, mediaType);
}
async function savedResult(api, result, output) {
  return {
    callId: result.callId,
    model: result.model.modelId,
    files: await saveFiles(api, result.callId, result.files ?? [], output),
    ...result.warnings?.length ? { warnings: result.warnings } : {},
    cost: describeCost(result.cost)
  };
}
async function saveFiles(api, callId, files, output) {
  const directory = output.endsWith("/") || (await stat5(output).catch(() => null))?.isDirectory();
  const paths = files.map((file, index) => {
    const number = files.length > 1 ? `-${index + 1}` : "";
    const extension = (file.mediaType && EXTENSIONS[file.mediaType]) ?? "";
    if (directory)
      return join7(output, `${callId}${number}${extension || ".bin"}`);
    const { dir, name, ext } = parse(output);
    return join7(dir, `${name}${number}${extension || ext}`);
  });
  for (const [index, path] of paths.entries()) {
    await mkdir6(dirname7(path), { recursive: true });
    await api.download(`/api/ai/model-calls/${idSegment(callId)}/files/content`, path, {
      path: `/files/${index}`
    });
  }
  return paths;
}
function describeCost(cost) {
  if (!cost.money)
    return "unknown";
  const nanos = BigInt(cost.money.amountNanos);
  const whole = nanos / 1000000000n;
  const fraction = (nanos % 1000000000n).toString().padStart(9, "0").replace(/0+$/, "");
  return `$${whole}${fraction ? `.${fraction}` : ""}`;
}
function modelKind(value) {
  const kind = MODEL_KINDS.find((candidate) => candidate === value);
  if (!kind)
    fail(`Unknown model kind '${value}'. Use one of: ${MODEL_KINDS.join(", ")}.`);
  return kind;
}
function catalogEntries(catalog) {
  return [
    ...catalog.language.map((entry) => ({ kind: "language", entry })),
    ...catalog.image.map((entry) => ({ kind: "image", entry })),
    ...(catalog.video ?? []).map((entry) => ({ kind: "video", entry })),
    ...catalog.audio.speech.map((entry) => ({ kind: "speech", entry })),
    ...catalog.audio.transcription.map((entry) => ({ kind: "transcription", entry }))
  ];
}
function findModel(entries, reference, kind) {
  const ofKind = entries.filter((candidate) => kind === undefined || candidate.kind === kind);
  let matches = ofKind.filter((candidate) => candidate.entry.modelId === reference);
  const separator = reference.indexOf(":");
  if (matches.length === 0 && separator > 0) {
    const provider = reference.slice(0, separator);
    const modelId = reference.slice(separator + 1);
    matches = ofKind.filter((candidate) => candidate.entry.provider === provider && candidate.entry.modelId === modelId);
  }
  const [match] = matches;
  if (!match) {
    fail(`No ${kind === undefined ? "" : `${kind} `}model '${reference}' is configured. Run 'sixb models list'.`);
  }
  if (matches.length > 1) {
    const kinds = new Set(matches.map((candidate) => candidate.kind));
    fail(kinds.size > 1 ? `'${reference}' is configured as ${[...kinds].join(" and ")}. Add --kind <kind>.` : `'${reference}' is configured by ${matches.map((candidate) => candidate.entry.provider).join(" and ")}. Use provider:${reference}.`);
  }
  return match;
}
function describePrice(card) {
  if (!card)
    return "price unknown";
  const parts = [
    variantPrice(card.images, "per image", "at"),
    variantPrice(card.characters, "per 1M characters", "for"),
    variantPrice(card.audioInputSeconds, "per second of audio", "for"),
    variantPrice(card.videoOutputSeconds, "per second of video", "at"),
    card.input !== undefined && card.output !== undefined ? `${dollars(tokenPrice(card.input))} input · ${dollars(tokenPrice(card.output))} output per 1M tokens` : undefined,
    card.audioOutput === undefined ? undefined : `${dollars(tokenPrice(card.audioOutput))} per 1M audio tokens`
  ].filter((part) => part !== undefined);
  return parts.length === 0 ? "price unknown" : parts.join(" · ");
}
function variantPrice(price, unit, joiner) {
  if (price === undefined)
    return;
  if (typeof price === "string")
    return `${dollars(price)} ${unit}`;
  const only = price.default;
  if (only !== undefined && price.variants.every((variant) => variant.price === only)) {
    return `${dollars(only)} ${unit}`;
  }
  const variants = price.variants.map(({ price: amount, ...dimensions }) => {
    const label = Object.values(dimensions).join(" ");
    return `${dollars(amount)} ${joiner} ${label}`;
  });
  const otherwise = price.default === undefined ? [] : [`otherwise ${dollars(price.default)}`];
  return `${unit}: ${[...variants, ...otherwise].join(", ")}`;
}
function tokenPrice(price) {
  return typeof price === "string" ? price : price.default;
}
function dollars(amount) {
  return `$${amount}`;
}

// src/graph.ts
async function inspectGraph(api, objectTypeId, primaryId, options) {
  if (options.depth === 0)
    return inspectRoot(api, objectTypeId, primaryId, options);
  let refs = [{ objectTypeId, primaryId, distance: 0 }];
  let frontier = refs;
  const objects = new Map;
  const links = new Map;
  let objectsTruncated = false;
  let linksTruncated = false;
  let pagesTruncated = false;
  let pagesRead = 0;
  let linksExamined = 0;
  for (let level = 0;level < options.depth && frontier.length > 0; level += 1) {
    const levelObjects = new Map;
    const levelLinks = new Map;
    const seenPageTokens = new Set;
    let pageToken;
    let continuePaging = true;
    while (continuePaging) {
      const remainingLinks = options.maxLinks - linksExamined;
      if (remainingLinks <= 0) {
        linksTruncated = true;
        break;
      }
      if (pagesRead >= CLI_LIMITS.inspect.maximumPages) {
        pagesTruncated = true;
        break;
      }
      const response = asLinksResponse(await api.post("/api/objects/query/links", {
        query: {
          kind: "refs",
          refs: frontier.map(({ objectTypeId: type, primaryId: id }) => ({
            objectTypeId: type,
            primaryId: id
          }))
        },
        direction: "both",
        includeObjects: true,
        pageSize: Math.min(CLI_LIMITS.linkPage.default, remainingLinks),
        ...pageToken ? { pageToken } : {}
      }));
      pagesRead += 1;
      const pageLinks = response.links.slice(0, remainingLinks);
      linksExamined += pageLinks.length;
      linksTruncated ||= response.links.length > pageLinks.length;
      const relevantObjects = new Set(frontier.map(refKey));
      for (const link of pageLinks) {
        relevantObjects.add(refKey(link.source));
        relevantObjects.add(refKey(link.target));
      }
      for (const object of response.objects) {
        if (relevantObjects.has(refKey(object)))
          levelObjects.set(refKey(object), object);
      }
      for (const link of pageLinks) {
        const physical = {
          sourceTypeId: link.source.objectTypeId,
          sourceId: link.source.primaryId,
          linkId: link.linkId,
          targetTypeId: link.target.objectTypeId,
          targetId: link.target.primaryId,
          ...Object.hasOwn(link, "properties") ? { properties: link.properties } : {}
        };
        levelLinks.set(linkKey(physical), physical);
      }
      if (!response.hasMore) {
        continuePaging = false;
        continue;
      }
      if (linksExamined >= options.maxLinks) {
        linksTruncated = true;
        break;
      }
      if (pagesRead >= CLI_LIMITS.inspect.maximumPages) {
        pagesTruncated = true;
        break;
      }
      if (!response.nextPageToken) {
        invalidApiResponse("The object-links API reported another page without a nextPageToken.");
      }
      if (seenPageTokens.has(response.nextPageToken)) {
        invalidApiResponse("The object-links API repeated a nextPageToken while inspecting the graph.");
      }
      seenPageTokens.add(response.nextPageToken);
      pageToken = response.nextPageToken;
    }
    for (const [key, object] of levelObjects)
      objects.set(key, object);
    for (const [key, link] of levelLinks)
      links.set(key, link);
    const frontierKeys = new Set(frontier.map(refKey));
    const candidates = [];
    for (const link of levelLinks.values()) {
      const source = { objectTypeId: link.sourceTypeId, primaryId: link.sourceId };
      const target = { objectTypeId: link.targetTypeId, primaryId: link.targetId };
      if (frontierKeys.has(refKey(source)))
        candidates.push({ ...target, distance: level + 1 });
      else if (frontierKeys.has(refKey(target)))
        candidates.push({ ...source, distance: level + 1 });
    }
    const seen = new Set(refs.map(refKey));
    const all = dedupeRefs([...refs, ...candidates]);
    objectsTruncated ||= all.length > options.maxObjects;
    refs = all.slice(0, options.maxObjects);
    frontier = linksTruncated || pagesTruncated ? [] : refs.filter((ref) => !seen.has(refKey(ref)));
  }
  const kept = new Set(refs.map(refKey));
  const filteredLinks = [...links.values()].filter((link) => kept.has(refKey({ objectTypeId: link.sourceTypeId, primaryId: link.sourceId })) && kept.has(refKey({ objectTypeId: link.targetTypeId, primaryId: link.targetId }))).sort(compareLinks).map((link) => link.properties == null ? {
    sourceTypeId: link.sourceTypeId,
    sourceId: link.sourceId,
    linkId: link.linkId,
    targetTypeId: link.targetTypeId,
    targetId: link.targetId
  } : link);
  const root = objects.get(refKey({ objectTypeId, primaryId }));
  if (!root)
    objectNotFound(objectTypeId, primaryId);
  const relatedObjects = refs.filter((ref) => ref.distance > 0).flatMap((ref) => {
    const object = objects.get(refKey(ref));
    return object ? [{ ...object, distance: ref.distance }] : [];
  });
  const objectTypes = options.full ? await Promise.all([...new Set(refs.map((ref) => ref.objectTypeId))].sort((left, right) => left.localeCompare(right)).map((typeId) => api.get(`/api/object-types/${encodeURIComponent(typeId)}`))) : undefined;
  return {
    object: options.full ? root : compactObject(root),
    relatedObjects: options.full ? relatedObjects : relatedObjects.map(compactObject),
    links: filteredLinks,
    graph: {
      depth: options.depth,
      maxObjects: options.maxObjects,
      maxLinks: options.maxLinks,
      maxPages: CLI_LIMITS.inspect.maximumPages,
      objectCount: 1 + relatedObjects.length,
      linkCount: filteredLinks.length,
      pagesRead,
      linksExamined,
      truncated: objectsTruncated || linksTruncated || pagesTruncated,
      truncation: {
        objects: objectsTruncated,
        links: linksTruncated,
        pages: pagesTruncated
      }
    },
    ...objectTypes ? { objectTypes } : {}
  };
}
async function inspectRoot(api, objectTypeId, primaryId, options) {
  const response = await api.post("/api/objects/query", {
    query: { kind: "refs", refs: [{ objectTypeId, primaryId }] },
    includeTotal: false
  });
  if (typeof response !== "object" || response === null || Array.isArray(response)) {
    invalidApiResponse("The object query API returned an invalid response.");
  }
  const rows = response.objects;
  if (!Array.isArray(rows))
    invalidApiResponse("The object query API returned an invalid response.");
  const root = rows.find((value) => isMaterializedObject(value) && value.objectTypeId === objectTypeId && value.primaryId === primaryId);
  if (!root)
    objectNotFound(objectTypeId, primaryId);
  const objectTypes = options.full ? [await api.get(`/api/object-types/${encodeURIComponent(objectTypeId)}`)] : undefined;
  return {
    object: options.full ? root : compactObject(root),
    relatedObjects: [],
    links: [],
    graph: {
      depth: 0,
      maxObjects: options.maxObjects,
      maxLinks: options.maxLinks,
      maxPages: CLI_LIMITS.inspect.maximumPages,
      objectCount: 1,
      linkCount: 0,
      pagesRead: 0,
      linksExamined: 0,
      truncated: false,
      truncation: { objects: false, links: false, pages: false }
    },
    ...objectTypes ? { objectTypes } : {}
  };
}
function asLinksResponse(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    invalidLinksResponse();
  const record = value;
  if (!Array.isArray(record.objects) || !Array.isArray(record.links))
    invalidLinksResponse();
  if (typeof record.hasMore !== "boolean")
    invalidLinksResponse();
  if (record.nextPageToken !== undefined && typeof record.nextPageToken !== "string") {
    invalidLinksResponse();
  }
  if (!record.objects.every(isMaterializedObject) || !record.links.every(isPhysicalLinkResponse)) {
    invalidLinksResponse();
  }
  return record;
}
function invalidLinksResponse() {
  invalidApiResponse("The object-links API returned an invalid response.");
}
function invalidApiResponse(message) {
  throw new CliError({ code: "invalid_api_response", message }, EXIT_API);
}
function objectNotFound(objectTypeId, primaryId) {
  throw new CliError({ code: "not_found", message: `Object '${objectTypeId}/${primaryId}' was not found.` }, EXIT_API);
}
function isMaterializedObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const record = value;
  return typeof record.objectTypeId === "string" && typeof record.primaryId === "string";
}
function isPhysicalLinkResponse(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const record = value;
  return typeof record.linkId === "string" && isObjectRef(record.source) && isObjectRef(record.target);
}
function isObjectRef(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const record = value;
  return typeof record.objectTypeId === "string" && typeof record.primaryId === "string";
}
function compactObject(object) {
  const { createdAt: _createdAt, updatedAt: _updatedAt, ...compact } = object;
  return compact;
}
function dedupeRefs(values) {
  const unique = new Map;
  for (const value of values) {
    const key = refKey(value);
    const current = unique.get(key);
    if (!current || value.distance < current.distance)
      unique.set(key, value);
  }
  return [...unique.values()].sort((left, right) => left.distance - right.distance || left.objectTypeId.localeCompare(right.objectTypeId) || left.primaryId.localeCompare(right.primaryId));
}
function refKey(ref) {
  return JSON.stringify([ref.objectTypeId, ref.primaryId]);
}
function linkKey(link) {
  return JSON.stringify([
    link.sourceTypeId,
    link.sourceId,
    link.linkId,
    link.targetTypeId,
    link.targetId
  ]);
}
function compareLinks(left, right) {
  return linkKey(left).localeCompare(linkKey(right));
}

// src/commands/objects.ts
async function objects(api, args) {
  const [sub, ...rest] = args;
  if (!sub || isHelp(sub))
    return writeText(OBJECTS_HELP);
  switch (sub) {
    case "inspect":
      return objectsInspect(api, rest);
    case "list":
      return objectsList(api, rest);
    case "get":
      return objectsGet(api, rest);
    case "get-by":
      return objectsGetBy(api, rest);
    case "search":
      return objectsSearch(api, rest);
    case "query":
      return objectsQuery(api, rest);
    case "count":
    case "exists":
      return objectsScalar(api, sub, rest);
    case "facets":
      return objectsFacets(api, rest);
    case "links":
      return objectsLinks(api, rest);
    default:
      fail(`Unknown objects command '${sub}'.`);
  }
}
async function objectsInspect(api, args) {
  if (requestsHelp(args))
    return writeText(OBJECTS_HELP);
  const { positionals, options } = parseCommandArgs(args, {
    "--full": "boolean",
    "--depth": "string",
    "--max-objects": "string",
    "--max-links": "string"
  }, "objects inspect", 2);
  const objectTypeId = positionals[0] ?? "";
  const primaryId = positionals[1] ?? "";
  const depth = integerInRange("--depth", options["--depth"] ?? String(CLI_LIMITS.inspect.depth.default), 0, CLI_LIMITS.inspect.depth.maximum);
  const maxObjects = integerInRange("--max-objects", options["--max-objects"] ?? String(CLI_LIMITS.inspect.objects.default), 1, CLI_LIMITS.inspect.objects.maximum);
  const maxLinks = integerInRange("--max-links", options["--max-links"] ?? String(CLI_LIMITS.inspect.links.default), 1, CLI_LIMITS.inspect.links.maximum);
  const full = options["--full"] ?? false;
  writeJson(await inspectGraph(api, objectTypeId, primaryId, {
    depth,
    maxObjects,
    maxLinks,
    full
  }));
}
async function objectsList(api, args) {
  if (requestsHelp(args))
    return writeText(OBJECTS_HELP);
  const optionNames = {
    "--type": "objectTypeId",
    "--limit": "limit",
    "--offset": "offset",
    "--order-by": "orderBy",
    "--order": "order",
    "--id-prefix": "idPrefix",
    "--id-suffix": "idSuffix",
    "--created-after": "createdAfter",
    "--created-before": "createdBefore",
    "--updated-after": "updatedAfter",
    "--updated-before": "updatedBefore"
  };
  const options = normalizeWindowOptions(parseQueryOptions(args, optionNames, "objects list"), {
    defaultLimit: CLI_LIMITS.list.default,
    maximumLimit: CLI_LIMITS.list.maximum,
    defaultOrder: DEFAULT_LIST_ORDER,
    offset: true
  });
  options.orderBy = enumValue("--order-by", options.orderBy ?? DEFAULT_OBJECT_ORDER_BY, [
    "createdAt",
    "updatedAt",
    "primaryId"
  ]);
  for (const [name, flag] of [
    ["createdAfter", "--created-after"],
    ["createdBefore", "--created-before"],
    ["updatedAfter", "--updated-after"],
    ["updatedBefore", "--updated-before"]
  ]) {
    if (options[name] !== undefined)
      options[name] = rfc3339Value(flag, options[name]);
  }
  requireOrderedRange("--created-after", options.createdAfter, "--created-before", options.createdBefore);
  requireOrderedRange("--updated-after", options.updatedAfter, "--updated-before", options.updatedBefore);
  writeJson(await api.get("/api/objects", options));
}
async function objectsGet(api, args) {
  if (requestsHelp(args))
    return writeText("Usage: sixb objects get <object-type> <primary-id>...");
  const { positionals } = parseCommandArgs(args, {}, "objects get", [2, Number.POSITIVE_INFINITY]);
  const objectTypeId = positionals[0] ?? "";
  writeJson(await api.post("/api/objects/query", {
    query: {
      kind: "refs",
      refs: positionals.slice(1).map((primaryId) => ({ objectTypeId, primaryId }))
    },
    includeTotal: false
  }));
}
async function objectsGetBy(api, args) {
  if (requestsHelp(args))
    return writeText(GET_BY_HELP);
  const { positionals, options } = parseCommandArgs(args, { "--json": "boolean" }, "objects get-by", 3);
  const [objectTypeId = "", propertyId = "", text = ""] = positionals;
  const value = options["--json"] ? parseJsonValue(text) : text;
  const path = `/api/objects/${encodeURIComponent(objectTypeId)}/by/${encodeURIComponent(propertyId)}`;
  try {
    writeJson(await api.post(path, { value }));
  } catch (error) {
    if (!isObjectNotFound(error))
      throw error;
    writeJson(null);
  }
}
function parseJsonValue(text) {
  try {
    return JSON.parse(text);
  } catch {
    fail(`--json needs the value as JSON, such as 42 or '{"type":"user","id":"usr_1"}'.`);
  }
}
function isObjectNotFound(error) {
  return error instanceof CliError && error.body.status === 404 && error.body.code === "object.not_found";
}
async function objectsSearch(api, args) {
  if (requestsHelp(args))
    return writeText(SEARCH_HELP);
  const { positionals, options } = parseCommandArgs(args, { "--limit": "string", "--type": "string", "--vector-profile": "string" }, "objects search", 1);
  const text = positionals[0] ?? "";
  const limit = integerInRange("--limit", options["--limit"] ?? String(CLI_LIMITS.search.default), 1, CLI_LIMITS.search.maximum);
  const objectTypeId = options["--type"];
  if (!objectTypeId) {
    if (options["--vector-profile"])
      fail("--vector-profile requires --type.");
    return writeJson(await api.get("/api/objects/search", { q: text, limit: String(limit) }));
  }
  if (!text.trim() || text.length > CLI_LIMITS.vectorSearchText.maximum) {
    fail(`Semantic search text must be nonempty and at most ${CLI_LIMITS.vectorSearchText.maximum} characters.`);
  }
  const objectType = asRecord5(await api.get(`/api/object-types/${encodeURIComponent(objectTypeId)}`));
  if (vectorProfileNames(objectType).length === 0 && !options["--vector-profile"]) {
    return writeJson(await api.post("/api/objects/query", {
      query: {
        kind: "limit",
        input: { kind: "text", input: { kind: "start", objectTypeId }, query: text },
        limit
      },
      includeTotal: false
    }));
  }
  const profile = selectVectorProfile(objectTypeId, objectType, options["--vector-profile"]);
  writeJson(await api.post("/api/objects/query", {
    query: {
      kind: "vector",
      input: { kind: "start", objectTypeId },
      vector: text,
      profile,
      k: limit
    },
    includeTotal: false
  }));
}
function selectVectorProfile(objectTypeId, objectType, requested) {
  const profiles = vectorProfileNames(objectType);
  if (profiles.length === 0)
    fail(`${objectTypeId} has no vector profile to pass --vector-profile for.`);
  if (requested !== undefined) {
    if (!profiles.includes(requested)) {
      fail(`${objectTypeId} has no vector profile '${requested}'. Use ${profiles.join(", ")}.`);
    }
    return requested;
  }
  if (profiles.length > 1) {
    fail(`${objectTypeId} has vector profiles ${profiles.join(", ")}. Pass --vector-profile <name>.`);
  }
  return profiles[0] ?? "";
}
async function objectsQuery(api, args) {
  if (requestsHelp(args))
    return writeText(QUERY_HELP);
  const { options } = parseCommandArgs(args, {
    "--example": "string",
    "--file": "string",
    "--include-total": "boolean",
    "--no-total": "boolean"
  }, "objects query");
  if (options["--include-total"] && options["--no-total"])
    fail("--include-total and --no-total cannot be used together.");
  if (options["--example"]) {
    if (Object.keys(options).length !== 1)
      fail("--example cannot be combined with query options.");
    const name = options["--example"];
    if (name === "list")
      return writeText(Object.keys(QUERY_EXAMPLES).join(" "));
    const example = QUERY_EXAMPLES[name];
    if (!example)
      fail(`Unknown query example '${name}'. Run 'sixb objects query --example list'.`);
    return writeText(example);
  }
  const source = options["--file"];
  const includeTotal = options["--include-total"] ?? false;
  if (!source)
    fail("objects query requires --file <path|->.");
  const input = await readJson(source);
  const record = asRecord5(input);
  const body = isQueryRequest(record) ? { ...record, ...Object.hasOwn(record, "includeTotal") ? {} : { includeTotal } } : { query: input, includeTotal };
  writeJson(await api.post("/api/objects/query", body));
}
function isQueryRequest(record) {
  return Object.hasOwn(record, "query") && !Object.hasOwn(record, "kind");
}
async function objectsScalar(api, operation, args) {
  if (requestsHelp(args))
    return writeText(`Usage: sixb objects ${operation} --file <path|->`);
  const source = singleFileOption(args, `objects ${operation}`);
  const input = await readJson(source);
  const record = asRecord5(input);
  writeJson(await api.post(`/api/objects/query/${operation}`, {
    query: isQueryRequest(record) ? record.query : input
  }));
}
async function objectsFacets(api, args) {
  if (requestsHelp(args)) {
    return writeText(`Usage: sixb objects facets --file <path|->
       sixb objects facets --example`);
  }
  const { options } = parseCommandArgs(args, { "--file": "string", "--example": "boolean" }, "objects facets");
  if (options["--example"]) {
    if (options["--file"])
      fail("--example cannot be combined with --file.");
    return writeText(FACETS_EXAMPLE);
  }
  if (!options["--file"])
    fail("objects facets requires --file <path|->.");
  const body = await readJson(options["--file"]);
  const record = asRecord5(body);
  if (!Object.hasOwn(record, "query") || !Object.hasOwn(record, "facets")) {
    fail('objects facets reads {"query": <query>, "facets": [{"propertyId": "<property>", "limit": 10}]}.', "invalid_arguments", "Run `sixb objects facets --example`.");
  }
  writeJson(await api.post("/api/objects/query/facets", body));
}
async function objectsLinks(api, args) {
  if (requestsHelp(args))
    return writeText(OBJECTS_HELP);
  const { positionals, options } = parseCommandArgs(args, {
    "--link": "string",
    "--direction": "string",
    "--page-size": "string",
    "--page-token": "string",
    "--include-objects": "boolean"
  }, "objects links", 2);
  const objectTypeId = positionals[0] ?? "";
  const primaryId = positionals[1] ?? "";
  const linkId = options["--link"];
  const direction = enumValue("--direction", options["--direction"] ?? "both", [
    "outgoing",
    "incoming",
    "both"
  ]);
  const pageSize = integerInRange("--page-size", options["--page-size"] ?? String(CLI_LIMITS.linkPage.default), 1, CLI_LIMITS.linkPage.maximum);
  const pageToken = options["--page-token"];
  const includeObjects = options["--include-objects"] ?? false;
  writeJson(await api.post("/api/objects/query/links", {
    query: { kind: "refs", refs: [{ objectTypeId, primaryId }] },
    direction,
    includeObjects,
    pageSize,
    ...linkId ? { linkId } : {},
    ...pageToken ? { pageToken } : {}
  }));
}

// src/commands/observability.ts
async function logs(api, args) {
  const [sub, ...rest] = args;
  if (!sub || isHelp(sub) || requestsHelp(rest))
    return writeText(GROUP_HELP.logs);
  if (sub === "list") {
    const { options } = parseCommandArgs(rest, {
      "--limit": "string",
      "--level": "string",
      "--service": "string",
      "--search": "string",
      "--from": "string",
      "--to": "string"
    }, "logs list");
    const limit = options["--limit"] === undefined ? undefined : String(integerInRange("--limit", options["--limit"], 1, CLI_LIMITS.list.maximum));
    return writeJson(await api.get("/api/logs", {
      ...limit ? { limit } : {},
      ...options["--level"] ? { level: options["--level"] } : {},
      ...options["--service"] ? { service: options["--service"] } : {},
      ...options["--search"] ? { search: options["--search"] } : {},
      ...options["--from"] ? { from: rfc3339Value("--from", options["--from"]) } : {},
      ...options["--to"] ? { to: rfc3339Value("--to", options["--to"]) } : {}
    }));
  }
  fail(`Unknown logs command '${sub}'. Run 'sixb logs --help'.`);
}
async function activity(api, args) {
  const [sub, ...rest] = args;
  if (!sub || isHelp(sub) || requestsHelp(rest))
    return writeText(GROUP_HELP.activity);
  if (sub === "summary" || sub === "visits" || sub === "users") {
    const { options } = parseCommandArgs(rest, { "--from": "string", "--to": "string", "--limit": "string" }, `activity ${sub}`);
    const limit = options["--limit"] === undefined ? undefined : String(integerInRange("--limit", options["--limit"], 1, CLI_LIMITS.list.maximum));
    return writeJson(await api.get(`/api/activity/${sub}`, {
      ...options["--from"] ? { from: rfc3339Value("--from", options["--from"]) } : {},
      ...options["--to"] ? { to: rfc3339Value("--to", options["--to"]) } : {},
      ...limit ? { limit } : {}
    }));
  }
  fail(`Unknown activity command '${sub}'. Run 'sixb activity --help'.`);
}
async function connectors(api, args) {
  const [sub, ...rest] = args;
  if (!sub || isHelp(sub) || requestsHelp(rest))
    return writeText(GROUP_HELP.connectors);
  if (sub === "accounts") {
    const { positionals } = parseCommandArgs(rest, {}, "connectors accounts", 1);
    return writeJson(await api.get(`/api/connectors/${idSegment(positionals[0]?.trim())}/accounts`));
  }
  fail(`Unknown connectors command '${sub}'. Run 'sixb connectors --help'.`);
}

// src/commands/ontology.ts
async function ontology(api, args) {
  const [sub, ...rest] = args;
  if (!sub || isHelp(sub))
    return writeText(GROUP_HELP.ontology);
  if (sub === "list") {
    if (requestsHelp(rest))
      return writeText("Usage: sixb ontology list [--full]");
    const { options } = parseCommandArgs(rest, { "--full": "boolean" }, "ontology list");
    const full = options["--full"] ?? false;
    const value = await api.get("/api/object-types");
    if (full)
      return writeJson(value);
    if (!Array.isArray(value))
      fail("The ontology API returned an invalid response.");
    return writeJson(value.map((entry) => {
      const type = asRecord5(entry);
      const properties = asRecords(type.properties);
      const vectorProfiles = vectorProfileNames(type);
      return {
        id: type.id,
        name: type.name,
        description: type.description,
        primaryPropertyId: properties.find((property) => property.primary === true)?.id,
        ...vectorProfiles.length === 0 ? {} : { vectorProfiles },
        links: asRecords(type.links).map(({ id, name, description, targetObjectTypeId, cardinality }) => ({
          id,
          name,
          ...description === undefined ? {} : { description },
          targetObjectTypeId,
          cardinality
        })),
        actions: asRecords(type.actions).map(({ id, name, description }) => ({
          id,
          name,
          ...description === undefined ? {} : { description }
        }))
      };
    }));
  }
  if (sub === "get") {
    if (requestsHelp(rest))
      return writeText("Usage: sixb ontology get <object-type>");
    const { positionals } = parseCommandArgs(rest, {}, "ontology get", 1);
    return writeJson(await api.get(`/api/object-types/${idSegment(positionals[0])}`));
  }
  if (sub === "retry-vectors") {
    const usage = "Usage: sixb ontology retry-vectors <object-type> [--code <failure-code>]";
    if (requestsHelp(rest))
      return writeText(usage);
    const { positionals, options } = parseCommandArgs(rest, { "--code": "string" }, "ontology retry-vectors", 1);
    const code = options["--code"];
    return writeJson(await api.post(`/api/object-types/${idSegment(positionals[0])}/vectors/retry`, code === undefined ? {} : { code }));
  }
  fail(`Unknown ontology command '${sub}'.`);
}

// src/commands/project.ts
async function project(api, args) {
  if (!args[0] || isHelp(args[0]) || args[0] === "show" && requestsHelp(args.slice(1))) {
    return writeText(GROUP_HELP.project);
  }
  if (args[0] !== "show")
    fail(`Unknown project command '${args[0]}'.`);
  parseCommandArgs(args.slice(1), {}, "project show");
  writeJson(await api.get("/api/project"));
}

// src/commands/runs.ts
var ACTION_RUN_STATUSES = ["succeeded", "failed"];
var WORKFLOW_RUN_STATUSES = [
  "queued",
  "running",
  "waiting",
  "succeeded",
  "failed",
  "cancelled"
];
var DATA_RUN_STATUSES = ["queued", "running", "succeeded", "failed", "cancelled"];
var STATUSES2 = {
  action: ACTION_RUN_STATUSES,
  workflow: WORKFLOW_RUN_STATUSES,
  sync: DATA_RUN_STATUSES,
  pipeline: DATA_RUN_STATUSES
};
var FILTERS = {
  action: { "--action": "actionId", "--type": "objectTypeId", "--id": "primaryId" },
  workflow: { "--workflow": "workflowId" },
  sync: { "--sync": "syncId", "--dataset": "datasetId" },
  pipeline: { "--pipeline": "pipelineId" }
};
async function runs(api, kind, args) {
  const [sub, ...rest] = args;
  const group = `${kind}-runs`;
  if (!sub || isHelp(sub) || requestsHelp(rest))
    return writeText(GROUP_HELP[group]);
  if ((sub === "cancel" || sub === "retry") && kind === "workflow") {
    const { positionals } = parseCommandArgs(rest, {}, `workflow-runs ${sub}`, 1);
    return writeJson(await api.post(`/api/workflow-runs/${encodeURIComponent(positionals[0] ?? "")}/${sub}`, {}));
  }
  if (sub === "get" && kind !== "sync") {
    const { positionals } = parseCommandArgs(rest, {}, `${group} get`, 1);
    return writeJson(await api.get(`/api/${group}/${encodeURIComponent(positionals[0] ?? "")}`));
  }
  if (sub === "list") {
    const common = {
      "--status": "status",
      "--started-after": "startedAfter",
      "--started-before": "startedBefore",
      "--limit": "limit",
      "--offset": "offset",
      "--order": "order"
    };
    const options = normalizeWindowOptions(parseQueryOptions(rest, { ...common, ...FILTERS[kind] }, `${group} list`), {
      defaultLimit: CLI_LIMITS.list.default,
      maximumLimit: CLI_LIMITS.list.maximum,
      defaultOrder: DEFAULT_LIST_ORDER,
      offset: true
    });
    if (options.status !== undefined) {
      options.status = enumValue("--status", options.status, STATUSES2[kind]);
    }
    for (const [name, flag] of [
      ["startedAfter", "--started-after"],
      ["startedBefore", "--started-before"]
    ]) {
      if (options[name] !== undefined)
        options[name] = rfc3339Value(flag, options[name]);
    }
    requireOrderedRange("--started-after", options.startedAfter, "--started-before", options.startedBefore);
    return writeJson(await api.get(`/api/${group}`, options));
  }
  fail(`Unknown ${group} command '${sub}'.`);
}

// src/commands/schedules.ts
async function schedules(api, args) {
  const [sub, ...rest] = args;
  if (!sub || isHelp(sub) || requestsHelp(rest))
    return writeText(GROUP_HELP.schedules);
  if (sub === "run") {
    const {
      positionals: [scheduleId]
    } = parseCommandArgs(rest, {}, "schedules run", 1);
    return writeJson(await api.post(`/api/schedules/${idSegment(scheduleId)}/runs`, {}));
  }
  fail(`Unknown schedules command '${sub}'.`);
}

// src/commands/tokens.ts
var DURATION_PATTERN = /^(\d+)([smhdwy])$/i;
var DURATION_MS = {
  s: 1000,
  m: 60000,
  h: 3600000,
  d: 86400000,
  w: 7 * 86400000,
  y: 365 * 86400000
};
async function tokens(api, args) {
  const [sub, ...rest] = args;
  if (!sub || isHelp(sub) || requestsHelp(rest))
    return writeText(GROUP_HELP.tokens);
  if (sub === "list") {
    const { options } = parseCommandArgs(rest, { "--json": "boolean" }, "tokens list");
    const result = asRecord5(await api.get("/api/auth/access-tokens"));
    const items = asRecords(result.accessTokens);
    return renderOutput(result, {
      json: options["--json"],
      renderText: () => tokenTable(items, `${items.length} visible`, "No personal access tokens.")
    });
  }
  if (sub === "create") {
    const { positionals, options } = parseCommandArgs(rest, {
      "--expires-at": "string",
      "--expires-in": "string",
      "--group": "strings",
      "--json": "boolean"
    }, "tokens create", [0, 1]);
    const name = positionals[0]?.trim();
    if (!name)
      fail("Usage: sixb tokens create <name> [--expires-in 90d] [--group <id>]");
    assertNotAccessToken(api);
    const expiresAt = resolveExpiration(options["--expires-at"], options["--expires-in"]);
    const groupIds = normalizeGroupIds(options["--group"]);
    const result = asRecord5(await api.post("/api/auth/access-tokens", {
      name,
      ...expiresAt ? { expiresAt } : {},
      ...groupIds.length > 0 ? { groupIds } : {}
    }));
    return renderOutput(result, {
      json: options["--json"],
      renderText: () => createdTokenView(result, "Created personal access token")
    });
  }
  if (sub === "revoke") {
    const { positionals, options } = parseCommandArgs(rest, { "--json": "boolean" }, "tokens revoke", [0, 1]);
    const tokenId = positionals[0]?.trim();
    if (!tokenId)
      fail("Usage: sixb tokens revoke <token-id>");
    const result = asRecord5(await api.post(`/api/auth/access-tokens/${idSegment(tokenId)}/revoke`, {}));
    return renderOutput(result, {
      json: options["--json"],
      renderText: () => revokedTokenView(result, "Revoked personal access token")
    });
  }
  fail(`Unknown tokens command '${sub}'. Run 'sixb tokens --help'.`);
}
function tokenTable(items, subtitle, emptyMessage) {
  return renderTable({
    subtitle,
    headers: ["Name", "ID", "Status", "Groups", "Last used", "Expires"],
    rows: items.map((token) => [
      String(token.name ?? ""),
      String(token.id ?? ""),
      String(token.status ?? ""),
      formatGroups(token.groupIds),
      formatShortDate(token.lastUsedAt),
      formatShortDate(token.expiresAt)
    ]),
    emptyMessage
  });
}
function createdTokenView(result, title, subtitle) {
  const token = asRecord5(result.accessToken);
  return renderKeyValues({
    title,
    titleTone: "green",
    ...subtitle ? { subtitle } : {},
    items: [
      { label: "Name", value: String(token.name ?? "") },
      { label: "ID", value: String(token.id ?? "") },
      { label: "Expires", value: formatShortDate(token.expiresAt) },
      { label: "Groups", value: formatGroups(token.groupIds) },
      { label: "Token", value: typeof result.tokenValue === "string" ? result.tokenValue : "" }
    ],
    note: "Copy this token now; it will not be shown again."
  });
}
function revokedTokenView(result, title, subtitle) {
  const token = asRecord5(result.accessToken);
  return renderKeyValues({
    title,
    ...subtitle ? { subtitle } : {},
    items: [
      { label: "Name", value: String(token.name ?? "") },
      { label: "ID", value: String(token.id ?? "") },
      { label: "Status", value: String(token.status ?? "") }
    ]
  });
}
function assertNotAccessToken(api) {
  const { token } = api;
  if (token && (token.startsWith("sixb_pat_") || token.startsWith("sixb_sat_"))) {
    throw new CliError({
      code: "session_required",
      message: `Creating a token requires signing in; an access token cannot create another token. Run \`sixb login ${api.baseUrl}\`, then create the token from that profile.`
    }, EXIT_USAGE);
  }
}
function resolveExpiration(expiresAt, expiresIn) {
  if (expiresAt && expiresIn) {
    fail("Use either --expires-at or --expires-in, not both.");
  }
  if (expiresAt) {
    const parsed = Date.parse(expiresAt);
    if (Number.isNaN(parsed))
      fail(`Invalid --expires-at timestamp '${expiresAt}'.`);
    return new Date(parsed).toISOString();
  }
  if (!expiresIn)
    return;
  const match = DURATION_PATTERN.exec(expiresIn.trim());
  if (!match)
    fail(`Invalid --expires-in duration '${expiresIn}'. Use values like 30d, 12h, or 1y.`);
  const amount = Number.parseInt(match[1] ?? "0", 10);
  const unit = (match[2] ?? "").toLowerCase();
  const multiplier = DURATION_MS[unit];
  if (!multiplier || amount <= 0)
    fail(`Invalid --expires-in duration '${expiresIn}'.`);
  return new Date(Date.now() + amount * multiplier).toISOString();
}
function normalizeGroupIds(values) {
  if (!values || values.length === 0)
    return [];
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

// src/commands/service-accounts.ts
async function serviceAccounts(api, args) {
  const [sub, ...rest] = args;
  if (!sub || isHelp(sub) || requestsHelp(rest))
    return writeText(GROUP_HELP["service-accounts"]);
  if (sub === "list") {
    const { options } = parseCommandArgs(rest, { "--json": "boolean" }, "service-accounts list");
    const result = asRecord5(await api.get("/api/auth/service-accounts"));
    const items = asRecords(result.serviceAccounts);
    return renderOutput(result, {
      json: options["--json"],
      renderText: () => renderTable({
        subtitle: `${items.length} visible`,
        headers: ["Name", "ID", "Status", "Groups", "Updated"],
        rows: items.map((sa) => [
          String(sa.name ?? ""),
          String(sa.id ?? ""),
          String(sa.status ?? ""),
          formatGroups(sa.groupIds),
          formatShortDate(sa.updatedAt)
        ]),
        emptyMessage: "No service accounts."
      })
    });
  }
  if (sub === "create") {
    const { positionals, options } = parseCommandArgs(rest, {
      "--id": "string",
      "--description": "string",
      "--group": "strings",
      "--json": "boolean"
    }, "service-accounts create", [0, 1]);
    const name = positionals[0]?.trim();
    if (!name)
      fail("Usage: sixb service-accounts create <name> [--id <id>] [--group <id>]");
    const groupIds = normalizeGroupIds(options["--group"]);
    const result = asRecord5(await api.post("/api/auth/service-accounts", {
      ...options["--id"]?.trim() ? { id: options["--id"].trim() } : {},
      name,
      ...options["--description"]?.trim() ? { description: options["--description"].trim() } : {},
      ...groupIds.length > 0 ? { groupIds } : {}
    }));
    const sa = asRecord5(result.serviceAccount);
    return renderOutput(result, {
      json: options["--json"],
      renderText: () => renderKeyValues({
        title: "Created service account",
        titleTone: "green",
        items: [
          { label: "Name", value: String(sa.name ?? "") },
          { label: "ID", value: String(sa.id ?? "") },
          { label: "Status", value: String(sa.status ?? "") },
          { label: "Groups", value: formatGroups(sa.groupIds) }
        ]
      })
    });
  }
  if (sub === "disable") {
    const { positionals, options } = parseCommandArgs(rest, { "--json": "boolean" }, "service-accounts disable", [0, 1]);
    const id = positionals[0]?.trim();
    if (!id)
      fail("Usage: sixb service-accounts disable <service-account-id>");
    const result = asRecord5(await api.post(`/api/auth/service-accounts/${idSegment(id)}/disable`, {}));
    const sa = asRecord5(result.serviceAccount);
    return renderOutput(result, {
      json: options["--json"],
      renderText: () => renderKeyValues({
        title: "Disabled service account",
        items: [
          { label: "Name", value: String(sa.name ?? "") },
          { label: "ID", value: String(sa.id ?? "") },
          { label: "Status", value: String(sa.status ?? "") }
        ]
      })
    });
  }
  if (sub === "tokens") {
    return serviceAccountTokens(api, rest);
  }
  fail(`Unknown service-accounts command '${sub}'. Run 'sixb service-accounts --help'.`);
}
async function serviceAccountTokens(api, args) {
  const [action, ...rest] = args;
  if (!action || isHelp(action) || requestsHelp(rest)) {
    return writeText(GROUP_HELP["service-accounts"]);
  }
  if (action === "list") {
    const { positionals, options } = parseCommandArgs(rest, { "--json": "boolean" }, "service-accounts tokens list", 1);
    const saId = positionals[0]?.trim() ?? "";
    const result = asRecord5(await api.get(`/api/auth/service-accounts/${idSegment(saId)}/access-tokens`));
    const items = asRecords(result.accessTokens);
    return renderOutput(result, {
      json: options["--json"],
      renderText: () => tokenTable(items, saId, "No service-account tokens.")
    });
  }
  if (action === "create") {
    const { positionals, options } = parseCommandArgs(rest, {
      "--expires-at": "string",
      "--expires-in": "string",
      "--group": "strings",
      "--json": "boolean"
    }, "service-accounts tokens create", [1, 2]);
    const saId = positionals[0]?.trim() ?? "";
    const name = positionals[1]?.trim();
    if (!name) {
      fail("Usage: sixb service-accounts tokens create <service-account-id> <name> [options]");
    }
    assertNotAccessToken(api);
    const expiresAt = resolveExpiration(options["--expires-at"], options["--expires-in"]);
    const groupIds = normalizeGroupIds(options["--group"]);
    const result = asRecord5(await api.post(`/api/auth/service-accounts/${idSegment(saId)}/access-tokens`, {
      name,
      ...expiresAt ? { expiresAt } : {},
      ...groupIds.length > 0 ? { groupIds } : {}
    }));
    return renderOutput(result, {
      json: options["--json"],
      renderText: () => createdTokenView(result, "Created service-account token", saId)
    });
  }
  if (action === "revoke") {
    const { positionals, options } = parseCommandArgs(rest, { "--json": "boolean" }, "service-accounts tokens revoke", [1, 2]);
    const saId = positionals[0]?.trim() ?? "";
    const tokenId = positionals[1]?.trim();
    if (!tokenId) {
      fail("Usage: sixb service-accounts tokens revoke <service-account-id> <token-id>");
    }
    const result = asRecord5(await api.post(`/api/auth/service-accounts/${idSegment(saId)}/access-tokens/${idSegment(tokenId)}/revoke`, {}));
    return renderOutput(result, {
      json: options["--json"],
      renderText: () => revokedTokenView(result, "Revoked service-account token", saId)
    });
  }
  fail(`Unknown service-accounts tokens command '${action}'. Run 'sixb service-accounts --help'.`);
}

// src/commands/shares.ts
async function shares(api, args) {
  const [sub, ...rest] = args;
  if (!sub || isHelp(sub) || requestsHelp(rest))
    return writeText(GROUP_HELP.shares);
  if (sub === "list") {
    const { options } = parseCommandArgs(rest, { "--definition": "string", "--primary-id": "string", "--json": "boolean" }, "shares list");
    const result = asRecord5(await api.get("/api/share-grants", {
      ...options["--definition"] ? { definitionId: options["--definition"] } : {},
      ...options["--primary-id"] ? { primaryId: options["--primary-id"] } : {}
    }));
    const grants = asRecords(result.grants);
    return renderOutput(result, {
      json: options["--json"],
      renderText: () => renderTable({
        subtitle: `${grants.length} visible`,
        headers: ["ID", "Definition", "Destination", "Status", "Expires"],
        rows: grants.map((grant) => [
          String(grant.id ?? ""),
          String(grant.definitionId ?? ""),
          String(grant.destinationPath ?? ""),
          String(grant.status ?? ""),
          formatShortDate(grant.expiresAt)
        ]),
        emptyMessage: "No shared-access grants."
      })
    });
  }
  if (sub === "create") {
    const { options } = parseCommandArgs(rest, { "--file": "string", "--json": "boolean" }, "shares create");
    if (!options["--file"]) {
      fail("shares create requires --file <path|-> with the share grant payload.");
    }
    const payload = await readJson(options["--file"]);
    const result = asRecord5(await api.post("/api/share-grants", payload));
    const grant = asRecord5(result.grant);
    return renderOutput(result, {
      json: options["--json"],
      renderText: () => renderKeyValues({
        title: "Created shared-access grant",
        titleTone: "green",
        items: [
          { label: "ID", value: String(grant.id ?? "") },
          { label: "Definition", value: String(grant.definitionId ?? "") },
          { label: "Expires", value: formatShortDate(grant.expiresAt) },
          { label: "URL", value: String(result.url ?? "") }
        ]
      })
    });
  }
  if (sub === "revoke") {
    const { positionals, options } = parseCommandArgs(rest, { "--json": "boolean" }, "shares revoke", 1);
    const grantId = positionals[0]?.trim() ?? "";
    const result = asRecord5(await api.delete(`/api/share-grants/${idSegment(grantId)}`));
    return renderOutput(result, {
      json: options["--json"],
      renderText: () => renderKeyValues({
        title: "Revoked shared-access grant",
        items: [{ label: "ID", value: grantId }]
      })
    });
  }
  fail(`Unknown shares command '${sub}'. Run 'sixb shares --help'.`);
}

// src/commands/status.ts
async function fetchStatus(api, context) {
  const project = asRecord5(await api.get("/api/project"));
  if (typeof project.id !== "string" || project.id.length === 0) {
    throw new CliError({ code: "invalid_api_response", message: "The Sixb API returned an invalid project." }, EXIT_API);
  }
  return {
    ok: true,
    connected: true,
    apiUrl: api.baseUrl,
    cli: { version: INSTANCE_CLI_VERSION },
    runtime: javascriptRuntime(),
    project: {
      id: project.id,
      ...typeof project.locale === "string" ? { locale: project.locale } : {},
      ...typeof project.timeZone === "string" ? { timeZone: project.timeZone } : {}
    },
    ...context.authenticated === undefined ? {} : { authenticated: context.authenticated },
    ...context.profile === undefined ? {} : { profile: context.profile },
    ...context.source === undefined ? {} : { source: context.source }
  };
}
async function status(api, args, context) {
  if (isHelp(args[0]))
    return writeText(GROUP_HELP.status);
  if (args.some((arg) => arg !== "--json"))
    fail("status accepts no arguments but --json.");
  const report = await fetchStatus(api, context);
  renderOutput(report, {
    json: args.includes("--json"),
    renderText: () => renderKeyValues({
      title: "Connected",
      titleTone: "green",
      items: [
        ...report.profile ? [{ label: "Profile", value: report.profile }] : [],
        { label: "Project", value: report.project.id },
        { label: "API", value: report.apiUrl },
        ...report.authenticated ? [{ label: "Authentication", value: "token" }] : [],
        { label: "Runtime", value: `${report.runtime.name} ${report.runtime.version}` }
      ]
    })
  });
}
function javascriptRuntime() {
  if (typeof globalThis.Bun === "object") {
    return { name: "bun", version: globalThis.Bun.version };
  }
  return { name: "node", version: process.versions.node };
}

// src/commands/telemetry.ts
async function telemetry(api, args) {
  const [sub, ...rest] = args;
  if (!sub || isHelp(sub) || requestsHelp(rest))
    return writeText(GROUP_HELP.telemetry);
  if (sub === "latest") {
    const { positionals } = parseCommandArgs(rest, {}, "telemetry latest", 3);
    return writeJson(await api.get(telemetryPath(positionals, "latest")));
  }
  if (sub === "history") {
    const { positionals, options } = parseCommandArgs(rest, {
      "--from": "string",
      "--to": "string",
      "--limit": "string",
      "--order": "string"
    }, "telemetry history", 3);
    const query = normalizeWindowOptions({
      from: options["--from"],
      to: options["--to"],
      limit: options["--limit"],
      order: options["--order"]
    }, {
      defaultLimit: CLI_LIMITS.telemetryHistory.default,
      maximumLimit: CLI_LIMITS.telemetryHistory.maximum,
      defaultOrder: DEFAULT_TELEMETRY_ORDER
    });
    if (query.from !== undefined)
      query.from = rfc3339Value("--from", query.from);
    if (query.to !== undefined)
      query.to = rfc3339Value("--to", query.to);
    requireOrderedRange("--from", query.from, "--to", query.to);
    return writeJson(await api.get(telemetryPath(positionals, "history"), query));
  }
  if (sub === "query") {
    return writeJson(await api.post("/api/telemetry/history", normalizeTelemetryQueryInput(await readJson(singleFileOption(rest, "telemetry query")))));
  }
  fail(`Unknown telemetry command '${sub}'.`);
}
function telemetryPath(args, terminal) {
  return `/api/objects/${idSegment(args[0])}/${idSegment(args[1])}/telemetry/${idSegment(args[2])}/${terminal}`;
}
function normalizeTelemetryQueryInput(input) {
  if (Array.isArray(input) || typeof input !== "object" || input === null) {
    fail("Telemetry query input must be a JSON object.");
  }
  const body = { ...input };
  const rawLimit = body.limitPerSeries;
  if (rawLimit !== undefined && typeof rawLimit !== "number") {
    fail("limitPerSeries must be a number.");
  }
  body.limitPerSeries = integerInRange("limitPerSeries", String(rawLimit ?? CLI_LIMITS.telemetryHistory.default), 1, CLI_LIMITS.telemetryHistory.maximum);
  const rawOrder = body.order;
  if (rawOrder !== undefined && typeof rawOrder !== "string") {
    fail("order must be a string.");
  }
  body.order = enumValue("order", rawOrder ?? DEFAULT_TELEMETRY_ORDER, ["asc", "desc"]);
  for (const field of ["from", "to"]) {
    const value = body[field];
    if (value === undefined)
      continue;
    if (typeof value !== "string")
      fail(`${field} must be an RFC 3339 timestamp.`);
    body[field] = rfc3339Value(field, value);
  }
  requireOrderedRange("from", body.from, "to", body.to);
  return body;
}

// src/commands/threads.ts
var PAGE_TEXT_CHARS = 4000;
var PAGE_TOOL_CHARS = 1000;
async function threads(api, args) {
  const [sub, ...rest] = args;
  if (!sub || isHelp(sub) || requestsHelp(rest))
    return writeText(GROUP_HELP.threads);
  if (sub === "list") {
    const { options } = parseCommandArgs(rest, { "--limit": "string", "--offset": "string" }, "threads list");
    const limit = integerInRange("--limit", options["--limit"] ?? String(CLI_LIMITS.list.default), 1, CLI_LIMITS.list.maximum);
    const offset = options["--offset"] === undefined ? undefined : nonNegativeInteger("--offset", options["--offset"]);
    return writeJson(await api.get("/api/agent-threads", {
      limit: String(limit),
      ...offset === undefined ? {} : { offset: String(offset) }
    }));
  }
  if (sub === "get") {
    const { positionals } = parseCommandArgs(rest, {}, "threads get", [0, 1]);
    const threadId = resolveThreadId(positionals[0]);
    return writeJson(await api.get(`/api/agent-threads/${idSegment(threadId)}`));
  }
  if (sub === "runs") {
    const { positionals } = parseCommandArgs(rest, {}, "threads runs", [0, 1]);
    const threadId = resolveThreadId(positionals[0]);
    return writeJson(await api.get(`/api/agent-threads/${idSegment(threadId)}/runs`));
  }
  if (sub === "approvals") {
    const { positionals } = parseCommandArgs(rest, {}, "threads approvals", [0, 1]);
    const threadId = resolveThreadId(positionals[0]);
    return writeJson(await api.get(`/api/agent-threads/${idSegment(threadId)}/approvals`));
  }
  if (sub === "messages") {
    return threadMessages(api, rest);
  }
  if (sub === "search") {
    return searchThreads(api, rest);
  }
  fail(`Unknown threads command '${sub}'. Run 'sixb threads --help'.`);
}
async function threadMessages(api, args) {
  const { positionals, options } = parseCommandArgs(args, { "--offset": "string", "--limit": "string", "--seq": "string", "--json": "boolean" }, "threads messages", [0, 1]);
  const threadId = resolveThreadId(positionals[0]);
  const explicitThread = positionals[0] !== undefined;
  const conversation = {
    id: threadId,
    own: threadId === process.env.SIXB_THREAD_ID?.trim(),
    command: explicitThread ? `sixb threads messages ${shellWord(threadId)}` : "sixb threads messages"
  };
  const path = `/api/agent-threads/${idSegment(threadId)}/messages`;
  const asJson = options["--json"] === true;
  const seqRaw = options["--seq"];
  if (seqRaw !== undefined) {
    const wanted = integerInRange("--seq", seqRaw, 1, Number.MAX_SAFE_INTEGER);
    const page = messagePage(await api.get(path, { order: "asc", offset: String(wanted - 1), limit: "1" }));
    const message = page.messages[0];
    if (message?.seq !== wanted) {
      throw new CliError({ code: "not_found", message: `The conversation has no message #${wanted}.` }, EXIT_API);
    }
    if (asJson)
      return writeJson(message);
    return writeText(renderMessage(message, page, { whole: true, conversation }));
  }
  const offset = nonNegativeInteger("--offset", options["--offset"] ?? "0");
  const limit = integerInRange("--limit", options["--limit"] ?? String(CLI_LIMITS.history.default), 1, CLI_LIMITS.history.maximum);
  const page = messagePage(await api.get(path, { order: "asc", offset: String(offset), limit: String(limit) }));
  if (asJson)
    return writeJson(page);
  const shown = page.messages.map((message) => renderMessage(message, page, { whole: false, conversation }));
  const end = offset + page.messages.length;
  const footer = page.messages.length === 0 ? `No messages from offset ${offset}: the conversation has ${page.total}.` : page.hasMore ? `Messages ${offset + 1}–${end} of ${page.total}. Next: ${conversation.command} --offset ${end}` : `Messages ${offset + 1}–${end} of ${page.total}: the end of the conversation.`;
  writeText([...shown, footer].join(`

`));
}
function resolveThreadId(explicit) {
  const threadId = explicit?.trim() || process.env.SIXB_THREAD_ID?.trim();
  if (!threadId) {
    fail("Specify a thread id, or set SIXB_THREAD_ID.");
  }
  return threadId;
}
function renderMessage(message, page, options) {
  const author = message.authorPrincipal ? page.authors.find((person) => person.id === message.authorPrincipal?.id)?.displayName : undefined;
  const heading = [`#${message.seq} ${message.role}`, author, message.createdAt].filter(Boolean).join(" · ");
  const bounds = {
    seq: message.seq,
    command: options.conversation.command,
    textChars: options.whole ? Number.POSITIVE_INFINITY : PAGE_TEXT_CHARS,
    toolChars: options.whole ? Number.POSITIVE_INFINITY : PAGE_TOOL_CHARS
  };
  return [
    `── ${heading}`,
    ...message.parts.flatMap((part, index) => [
      ...renderPart(part, bounds),
      ...renderOutputFile(part, message, index, options.conversation)
    ])
  ].join(`
`);
}
function renderOutputFile(part, message, index, conversation) {
  const file = part.type === "tool-call" ? record(part.outputFile) : undefined;
  const fileRef = record(file?.fileRef);
  if (typeof file?.path !== "string" || typeof fileRef?.sizeBytes !== "number")
    return [];
  const size = `${fileRef.sizeBytes.toLocaleString("en-US")} bytes`;
  const apiBaseUrl = process.env.SIXB_API_URL;
  const download = apiBaseUrl && message.id ? `sixb files download url ${apiBaseUrl.replace(/\/$/, "")}/api/agent-threads/${idSegment(conversation.id)}/messages/${idSegment(message.id)}/files/content?path=${encodeURIComponent(`/parts/${index}/outputFile/fileRef`)} --output <file>` : undefined;
  if (!conversation.own)
    return [`  [whole output, ${size}${download ? `: ${download}` : ""}]`];
  const contextDir = process.env.SIXB_CONTEXT_DIR;
  const path = contextDir ? `${contextDir.replace(/\/$/, "")}/${file.path}` : file.path;
  return [
    `  [whole output, ${size}: ${path}, written back to the sandbox at each run while the conversation shows this call${download ? `; else: ${download}` : ""}]`
  ];
}
function renderPart(part, bounds) {
  const cut = (value, max) => value.length <= max ? value : `${value.slice(0, max)}… [${(value.length - max).toLocaleString("en-US")} more characters: ${bounds.command} --seq ${bounds.seq}]`;
  switch (part.type) {
    case "text":
      return typeof part.text === "string" && part.text.trim() ? [cut(part.text, bounds.textChars)] : [];
    case "file": {
      const file = record(part.fileRef);
      const name = file?.fileName ?? file?.logicalPath ?? file?.blobId;
      return [`[file ${String(name)}${file?.mediaType ? `, ${String(file.mediaType)}` : ""}]`];
    }
    case "tool-call": {
      const input = cut(JSON.stringify(part.input ?? {}), bounds.toolChars);
      const outcome = part.state === "output-error" ? `error: ${cut(String(part.errorText ?? ""), bounds.toolChars)}` : part.state === "output-available" ? cut(typeof part.output === "string" ? part.output : JSON.stringify(part.output), bounds.toolChars) : String(part.state ?? "");
      return [`[${String(part.toolName)}] ${input}`, `→ ${outcome}`];
    }
    case "continuation":
      return ["[asked to continue]"];
    case "approval-outcome":
      return [`[approval ${String(part.status)}]`];
    default:
      return [];
  }
}
function messagePage(value) {
  const page = record(value);
  if (!page || !Array.isArray(page.messages) || typeof page.total !== "number") {
    throw new CliError({ code: "invalid_api_response", message: "The Sixb API returned an invalid message page." }, EXIT_API);
  }
  return {
    messages: page.messages,
    authors: Array.isArray(page.authors) ? page.authors : [],
    hasMore: page.hasMore === true,
    total: page.total
  };
}
function record(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
}
var DATE = /^\d{4}-\d{2}-\d{2}$/;
var TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
async function searchThreads(api, args) {
  const { positionals, options } = parseCommandArgs(args, { "--since": "string", "--until": "string", "--limit": "string" }, "threads search", [1, Number.POSITIVE_INFINITY]);
  const text = positionals.join(" ").trim();
  if (!text || text.length > CLI_LIMITS.vectorSearchText.maximum) {
    fail(`Search text must be nonempty and at most ${CLI_LIMITS.vectorSearchText.maximum} characters.`);
  }
  const since = options["--since"] && instant("--since", options["--since"], "start");
  const until = options["--until"] && instant("--until", options["--until"], "end");
  if (since && until && Date.parse(since) >= Date.parse(until)) {
    fail("--since must be before --until.");
  }
  const limit = options["--limit"] && integerInRange("--limit", options["--limit"], 1, CLI_LIMITS.historySearch.maximum);
  const result = record(await api.post("/api/agent-threads/search", {
    text,
    ...since ? { since } : {},
    ...until ? { until } : {},
    ...limit ? { limit } : {}
  }));
  if (!Array.isArray(result?.conversations)) {
    throw new CliError({ code: "invalid_api_response", message: "The Sixb API returned an invalid search result." }, EXIT_API);
  }
  const conversations = result.conversations;
  const searchedFrom = typeof result.searchedFrom === "string" ? result.searchedFrom : undefined;
  writeText(renderSearch(conversations, searchedFrom));
}
function instant(flag, value, edge) {
  const invalid = () => fail(`${flag} must be a date (2026-11-20) or a timestamp with its offset (2026-11-20T15:04Z).`);
  if (DATE.test(value)) {
    const day = new Date(`${value}T00:00:00.000Z`);
    if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== value)
      invalid();
    if (edge === "end")
      day.setUTCDate(day.getUTCDate() + 1);
    return new Date(startOfDay(day, userTimeZone())).toISOString();
  }
  if (!TIMESTAMP.test(value) || Number.isNaN(Date.parse(value)))
    invalid();
  return new Date(value).toISOString();
}
function userTimeZone() {
  const timeZone = process.env.SIXB_TIME_ZONE;
  if (!timeZone)
    return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return timeZone;
  } catch {
    return "UTC";
  }
}
function startOfDay(day, timeZone) {
  const midnight = day.getTime();
  const first = midnight - zoneOffset(midnight, timeZone);
  return midnight - zoneOffset(first, timeZone);
}
function zoneOffset(at, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric"
  }).formatToParts(new Date(at));
  const part = (type) => Number(parts.find((each) => each.type === type)?.value);
  const local = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"));
  return local - (at - at % 1000);
}
function renderSearch(conversations, searchedFrom) {
  const further = searchedFrom ? [
    `Only turns from ${searchedFrom} on were searched: add --until ${searchedFrom} to search earlier ones.`
  ] : [];
  if (conversations.length === 0) {
    return ["No earlier conversation matches.", ...further].join(`
`);
  }
  const found = conversations.map(({ thread, turns }) => {
    const dates = [
      `started ${minute(thread.createdAt)}`,
      thread.lastMessageAt ? `last message ${minute(thread.lastMessageAt)}` : undefined,
      thread.shared ? "shared" : undefined
    ];
    return [
      `── ${thread.id} · ${thread.title ? JSON.stringify(thread.title) : "untitled"}`,
      dates.filter(Boolean).join(" · "),
      ...turns.flatMap((turn) => [
        `  #${turn.firstSeq} · ${minute(turn.at)} · ${turn.excerpt.replace(/\s+/g, " ").trim()}`,
        ...turn.artifacts.length > 0 ? [
          `    Published: ${turn.artifacts.map((artifact) => `${JSON.stringify(artifact.title)} (artifact:${artifact.id})`).join(", ")}`
        ] : [],
        `    Read it: ${readTurnCommand(thread.id, turn)}`
      ])
    ].join(`
`);
  });
  const count = conversations.length;
  return [
    `${count} earlier conversation${count === 1 ? "" : "s"} found, the closest first.`,
    ...found,
    ["A whole conversation: sixb threads messages <id>.", ...further].join(`
`)
  ].join(`

`);
}
function readTurnCommand(threadId, turn) {
  const limit = Math.min(turn.lastSeq - turn.firstSeq + 1, CLI_LIMITS.history.maximum);
  return `sixb threads messages ${shellWord(threadId)} --offset ${turn.firstSeq - 1} --limit ${limit}`;
}
function minute(value) {
  const at = Date.parse(value);
  return Number.isNaN(at) ? value : `${new Date(at).toISOString().slice(0, 16)}Z`;
}
function shellWord(value) {
  return /^[\w.:@-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

// src/commands/users.ts
var USER_STATUSES = ["active", "suspended", "all"];
var LIST_FLAGS = {
  "--status": "string",
  "--group": "string",
  "--limit": "string",
  "--offset": "string"
};
async function users(api, args) {
  const [sub, ...rest] = args;
  if (!sub || isHelp(sub) || requestsHelp(rest))
    return writeText(GROUP_HELP.users);
  if (sub === "get") {
    const { positionals } = parseCommandArgs(rest, {}, "users get", 1);
    const user = positionals[0]?.trim();
    if (!user)
      fail("users get requires a user id or email.");
    if (!user.includes("@")) {
      return writeJson(await api.get(`/api/users/${idSegment(user)}`));
    }
    const page = await api.get("/api/users", { email: user });
    const [member] = isRecord2(page) && Array.isArray(page.users) ? page.users : [];
    if (member === undefined) {
      throw new CliError({ code: "not_found", message: `No member has the email '${user}'.` }, EXIT_API);
    }
    return writeJson(member);
  }
  if (sub === "list") {
    const { options } = parseCommandArgs(rest, LIST_FLAGS, "users list");
    return writeJson(await api.get("/api/users", listQuery(options)));
  }
  if (sub === "search") {
    const { positionals, options } = parseCommandArgs(rest, LIST_FLAGS, "users search", 1);
    const search = positionals[0]?.trim();
    if (!search)
      fail("users search requires the text to find in a name or email.");
    return writeJson(await api.get("/api/users", { ...listQuery(options), search }));
  }
  if (sub === "groups") {
    parseCommandArgs(rest, {}, "users groups");
    return writeJson(await api.get("/api/groups"));
  }
  fail(`Unknown users command '${sub}'.`);
}
function listQuery(options) {
  const limit = integerInRange("--limit", options["--limit"] ?? String(CLI_LIMITS.users.default), 1, CLI_LIMITS.users.maximum);
  return {
    status: enumValue("--status", options["--status"] ?? "active", USER_STATUSES),
    limit: String(limit),
    ...options["--group"] === undefined ? {} : { group: options["--group"] },
    ...options["--offset"] === undefined ? {} : { offset: String(nonNegativeInteger("--offset", options["--offset"])) }
  };
}
function isRecord2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// src/commands/workflows.ts
import { randomUUID as randomUUID6 } from "node:crypto";
async function workflows(api, args) {
  const [sub, ...rest] = args;
  if (!sub || isHelp(sub) || requestsHelp(rest))
    return writeText(GROUP_HELP.workflows);
  if (sub === "list") {
    parseCommandArgs(rest, {}, "workflows list");
    return writeJson(await api.get("/api/workflows"));
  }
  if (sub === "get") {
    const {
      positionals: [workflowId]
    } = parseCommandArgs(rest, {}, "workflows get", 1);
    return writeJson(await api.get(`/api/workflows/${idSegment(workflowId)}`));
  }
  if (sub === "start") {
    const {
      positionals: [workflowId],
      options
    } = parseCommandArgs(rest, {
      "--file": "string",
      "--run-id": "string",
      "--writeback": "strings",
      "--fail": "strings"
    }, "workflows start", 1);
    const input = options["--file"] ? await readJson(options["--file"]) : {};
    if (Array.isArray(input) || typeof input !== "object" || input === null) {
      fail("Workflow input must be a JSON object.");
    }
    const simulate = parseStepSimulations(options["--writeback"] ?? [], options["--fail"] ?? []);
    const runId = options["--run-id"] ?? `run_${randomUUID6()}`;
    return writeRequestResult(await api.post(`/api/workflows/${idSegment(workflowId)}/runs`, {
      input,
      runId,
      ...simulate === undefined ? {} : { simulate }
    }));
  }
  fail(`Unknown workflows command '${sub}'.`);
}
function parseStepSimulations(writebacks, failures) {
  if (writebacks.length === 0 && failures.length === 0)
    return;
  const simulate = {};
  const decided = [];
  const decide = (flag, value, decision) => {
    const separator = value.indexOf("=");
    const path = separator > 0 ? value.slice(0, separator).split(".") : [];
    if (path.some((key) => key.length === 0) || path.length === 0) {
      fail(`${flag} takes <step>=<value>, such as ${flag} createInvoice=${EXAMPLES[flag]}.`);
    }
    const step = path.join(".");
    const overlap = decided.find((other) => other === step || step.startsWith(`${other}.`) || other.startsWith(`${step}.`));
    if (overlap === step)
      fail(`Step '${step}' is decided twice: give it once.`);
    if (overlap !== undefined)
      fail(`Steps '${overlap}' and '${step}' overlap: decide one.`);
    decided.push(step);
    let parent = simulate;
    for (const key of path.slice(0, -1)) {
      const child = parent[key] ?? {};
      parent[key] = child;
      parent = child;
    }
    parent[path.at(-1) ?? ""] = decision(value.slice(separator + 1));
  };
  for (const value of writebacks) {
    decide("--writeback", value, (text) => {
      try {
        return { writeback: JSON.parse(text) };
      } catch {
        return fail(`--writeback must give the step's writeback reply as JSON, such as ` + `createInvoice=${EXAMPLES["--writeback"]}.`);
      }
    });
  }
  for (const value of failures)
    decide("--fail", value, (text) => ({ fail: text }));
  return simulate;
}
var EXAMPLES = {
  "--writeback": `'{"id":"inv_1"}'`,
  "--fail": `"Customer not found"`
};

// src/commands/index.ts
var COMMANDS = {
  status,
  project,
  ontology,
  objects,
  telemetry,
  actions: (api, args) => actions(api, args),
  "action-runs": (api, args) => runs(api, "action", args),
  workflows,
  "workflow-runs": (api, args) => runs(api, "workflow", args),
  datasets,
  syncs: (api, args) => runnables(api, "syncs", args),
  "sync-runs": (api, args) => runs(api, "sync", args),
  pipelines: (api, args) => runnables(api, "pipelines", args),
  "pipeline-runs": (api, args) => runs(api, "pipeline", args),
  schedules: (api, args) => schedules(api, args),
  files,
  users,
  tokens,
  "service-accounts": serviceAccounts,
  shares,
  threads,
  memory,
  artifacts,
  models,
  logs,
  activity,
  connectors,
  branches: (api, args) => branches(api, args),
  preview: (api, args) => preview(api, args)
};
function isInstanceCommand(command) {
  return Object.hasOwn(COMMANDS, command);
}
async function dispatch(api, command, args, context = {}) {
  const run = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!run)
    fail(`Unknown command '${command}'. Run 'sixb --help'.`);
  return run(api, args, context);
}

// src/commands/auth.ts
import { spawn as spawn2 } from "node:child_process";
import { hostname as hostname3 } from "node:os";
import { createInterface as createInterface2 } from "node:readline/promises";
var LOGIN_HELP = `Usage:
  sixb login <api-url> [--profile <name>] [--token-stdin] [--json]

Sign in to a Sixb instance and save it as a profile. Pass --token-stdin to store an access
token from standard input (for CI or scripts).`;
var LOGOUT_HELP = `Usage:
  sixb logout [--profile <name>] [--json]

Sign out of a saved profile and remove it from ~/.config/sixb/config.json.`;
var PROFILE_HELP = `Usage:
  sixb profile list [--json]
  sixb profile show [name] [--json]
  sixb profile use <name> [--json]

Manage saved Sixb API profiles.`;
async function login(args) {
  if (requestsHelp(args))
    return writeText(LOGIN_HELP);
  const { positionals, options } = parseCommandArgs(args, { "--profile": "string", "--token-stdin": "boolean", "--json": "boolean" }, "login", [0, 1]);
  let requested = positionals[0]?.trim() ?? "";
  if (!requested) {
    if (process.stdin.isTTY && process.stdout.isTTY && !options["--json"]) {
      requested = await promptForApiUrl();
    } else {
      fail("Usage: sixb login <api-url> [--profile <name>] [--token-stdin]");
    }
  }
  const apiUrl = normalizeApiUrl(requested);
  let token;
  let session;
  let projectId;
  try {
    projectId = await fetchProjectId(apiUrl);
  } catch (error) {
    if (!isAuthorizationError(error))
      throw error;
    if (options["--token-stdin"]) {
      token = await readTokenFromStdin();
    } else {
      session = await authorizeDevice(apiUrl);
    }
    projectId = await fetchProjectId(apiUrl, token ?? session?.accessToken);
  }
  const profile = options["--profile"]?.trim() || projectId;
  assertProfileName(profile);
  await profileSessionStore(profile).exclusive(() => updateConfig((config) => ({
    version: 1,
    currentProfile: profile,
    profiles: {
      ...config.profiles,
      [profile]: {
        apiUrl,
        projectId,
        ...token ? { token } : {},
        ...session ? { session } : {}
      }
    }
  })));
  const result = { profile, projectId, apiUrl, authenticated: Boolean(token ?? session) };
  renderOutput(result, {
    json: options["--json"],
    renderText: () => renderKeyValues({
      title: `Logged in with profile "${profile}"`,
      titleTone: "green",
      items: [
        { label: "Project", value: projectId },
        { label: "API", value: apiUrl },
        {
          label: "Authentication",
          value: session ? "signed in" : token ? "stored token" : "not required"
        }
      ]
    })
  });
}
async function logout(args) {
  if (requestsHelp(args))
    return writeText(LOGOUT_HELP);
  const { options } = parseCommandArgs(args, { "--profile": "string", "--json": "boolean" }, "logout");
  const config = await readConfig();
  const name = options["--profile"]?.trim() || config.currentProfile;
  if (!name)
    fail("No active profile to log out of.");
  const stored = requireProfile(config, name);
  if (stored.session) {
    await signOutSession({
      baseUrl: stored.apiUrl,
      store: profileSessionStore(name)
    }).catch(() => {});
  }
  if (stored.branch)
    await signOutOfBranch(stored.branch);
  const next = await updateConfig((current) => {
    const remaining = Object.fromEntries(Object.entries(current.profiles).filter(([entry]) => entry !== name));
    const currentProfile = current.currentProfile === name ? undefined : current.currentProfile;
    return {
      version: 1,
      ...currentProfile ? { currentProfile } : {},
      profiles: remaining
    };
  });
  const result = {
    removed: name,
    ...next.currentProfile ? { currentProfile: next.currentProfile } : {}
  };
  renderOutput(result, {
    json: options["--json"],
    renderText: () => renderKeyValues({
      title: `Logged out of profile "${name}"`,
      items: next.currentProfile ? [{ label: "Current profile", value: next.currentProfile }] : [{ label: "Current profile", value: "none" }]
    })
  });
}
async function profile(args) {
  const [sub, ...rest] = args;
  if (!sub || isHelp(sub) || requestsHelp(rest))
    return writeText(PROFILE_HELP);
  if (sub === "list") {
    const { options } = parseCommandArgs(rest, { "--json": "boolean" }, "profile list");
    const config = await readConfig();
    const entries = Object.entries(config.profiles).sort(([a], [b]) => a.localeCompare(b)).map(([name, entry]) => ({
      name,
      current: name === config.currentProfile,
      projectId: entry.projectId,
      apiUrl: entry.apiUrl,
      authenticated: Boolean(entry.session ?? entry.token)
    }));
    return renderOutput({ currentProfile: config.currentProfile ?? null, profiles: entries }, {
      json: options["--json"],
      renderText: () => renderTable({
        subtitle: `${entries.length} saved`,
        headers: ["Profile", "Project", "API", "Auth"],
        rows: entries.map((entry) => [
          entry.current ? `${entry.name} *` : entry.name,
          entry.projectId,
          entry.apiUrl,
          entry.authenticated ? "signed in" : "none"
        ]),
        emptyMessage: "No saved profiles. Run `sixb login <api-url>`."
      })
    });
  }
  if (sub === "show") {
    const { positionals, options } = parseCommandArgs(rest, { "--json": "boolean" }, "profile show", [0, 1]);
    const config = await readConfig();
    const name = positionals[0]?.trim() || config.currentProfile;
    if (!name)
      fail("No active profile. Run `sixb login <api-url>`.");
    const entry = requireProfile(config, name);
    const result = {
      name,
      current: name === config.currentProfile,
      projectId: entry.projectId,
      apiUrl: entry.apiUrl,
      authenticated: Boolean(entry.session ?? entry.token)
    };
    return renderOutput(result, {
      json: options["--json"],
      renderText: () => renderKeyValues({
        title: result.current ? `${name} (current)` : name,
        items: [
          { label: "Project", value: result.projectId },
          { label: "API", value: result.apiUrl },
          { label: "Authentication", value: result.authenticated ? "configured" : "none" }
        ]
      })
    });
  }
  if (sub === "use") {
    const { positionals, options } = parseCommandArgs(rest, { "--json": "boolean" }, "profile use", 1);
    const name = positionals[0]?.trim() ?? "";
    const config = await readConfig();
    const entry = requireProfile(config, name);
    await updateConfig((current) => ({ ...current, currentProfile: name }));
    const result = { currentProfile: name, projectId: entry.projectId, apiUrl: entry.apiUrl };
    return renderOutput(result, {
      json: options["--json"],
      renderText: () => renderKeyValues({
        title: `Switched to profile "${name}"`,
        titleTone: "green",
        items: [
          { label: "Project", value: entry.projectId },
          { label: "API", value: entry.apiUrl }
        ]
      })
    });
  }
  fail(`Unknown profile command '${sub}'. Run 'sixb profile --help'.`);
}
async function promptForApiUrl() {
  const rl = createInterface2({ input: process.stdin, output: process.stderr });
  try {
    const answer = (await rl.question("API URL (default http://localhost:3000): ")).trim();
    return answer || "http://localhost:3000";
  } finally {
    rl.close();
  }
}
async function authorizeDevice(apiUrl) {
  const device = await startDeviceLogin({
    baseUrl: apiUrl,
    clientName: `sixb CLI on ${hostname3()}`
  });
  process.stderr.write(`
  ${style.blue("→")} Opening ${device.verificationUriComplete}
` + `    Confirm code: ${style.bold(device.userCode)}

`);
  if (process.env.SIXB_CLI_NO_BROWSER !== "1") {
    openBrowser(device.verificationUriComplete);
  }
  process.stderr.write(`Waiting for browser authorization...
`);
  return device.complete();
}
function openBrowser(url) {
  const [command, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  const child = spawn2(command, args, { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}
async function fetchProjectId(apiUrl, token) {
  const api = createInstanceApiClient({
    baseUrl: apiUrl,
    ...token ? { token } : {}
  });
  const result = await api.get("/api/project");
  if (typeof result !== "object" || result === null || !("id" in result) || typeof result.id !== "string" || !result.id.trim()) {
    throw new CliError({ code: "invalid_api_response", message: "The Sixb API returned an invalid project." }, EXIT_API);
  }
  return result.id.trim();
}
function isAuthorizationError(error) {
  return error instanceof CliError && (error.body.status === 401 || error.body.status === 403);
}
async function readTokenFromStdin() {
  let value = "";
  for await (const chunk of process.stdin) {
    value += chunk.toString();
    if (value.length > 16384) {
      fail("The token read from stdin is too large.");
    }
  }
  const token = value.trim();
  if (!token)
    fail("API token cannot be empty.");
  if (/\s/.test(token))
    fail("API token cannot contain whitespace.");
  return token;
}

// src/commands/use.ts
async function use(args) {
  if (requestsHelp(args))
    return writeText(GROUP_HELP.use);
  const { positionals, options } = parseCommandArgs(args, { "--profile": "string", "--json": "boolean" }, "use", [0, 1]);
  return runUse({
    ...positionals[0] ? { name: positionals[0] } : {},
    ...options["--profile"] ? { profile: options["--profile"] } : {},
    json: options["--json"]
  });
}
async function runUse(options) {
  const { name, dependencies } = options;
  const input = options.profile ? { profile: options.profile } : {};
  const result = name === undefined ? await branchInUse(input, dependencies) : name === "production" ? await selectProduction(input, dependencies) : await selectBranch({ ...input, name }, dependencies);
  renderOutput(result, {
    ...options.json ? { json: true } : {},
    renderText: () => whereView(result, name !== undefined)
  });
}
function whereView(result, changed) {
  if (result.using === "production") {
    return renderKeyValues({
      title: `Commands go to ${result.profile}${changed ? " again" : ""}`,
      items: [{ label: "Profile", value: result.profile }],
      ...changed ? {} : { note: "Run 'sixb use <branch>' to send them to a branch." }
    });
  }
  const here = result.reached === "here";
  return renderKeyValues({
    title: `${changed ? "Commands now go to" : "Commands go to"} ${result.branch}`,
    items: [
      { label: "Profile", value: result.profile },
      {
        label: "Reached at",
        value: here ? `${result.url}, this computer's sixb dev --branch` : result.url ?? "its preview, signed in at the next command"
      },
      ...result.tokenExpiresAt ? [
        {
          label: "Signed in",
          value: `until ${clock(result.tokenExpiresAt)}, then again on its own`
        }
      ] : []
    ],
    note: "'sixb objects', 'sixb actions' and the other instance commands act on the branch, as you. Back to production: 'sixb use production'."
  });
}
function clock(iso) {
  const at = new Date(iso);
  const today = at.toDateString() === new Date().toDateString();
  return today ? at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : at.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

// src/cli.ts
var CONNECTION_FLAGS = new Set(["api-url", "profile", "token"]);
var PRODUCTION_COMMANDS = new Set(["branches", "preview"]);
async function runApiCommand(args) {
  const [command, ...rest] = args;
  const flags = leadingConnectionFlags(args);
  if (flags.length > 0) {
    const [named, ...following] = args.slice(flags.length);
    if (!named)
      fail("Connection flags go with a command: sixb status --profile <name>.");
    return runApiCommand(isHelp(named) ? [named, ...following] : [named, ...flags, ...following]);
  }
  if (!command || isHelp(command) && (rest.length === 0 || isHelp(rest[0]))) {
    writeText(renderHelp());
    return true;
  }
  if (isHelp(command))
    return runApiCommand([...rest, "--help"]);
  if (command === "login")
    await login(rest);
  else if (command === "logout")
    await logout(rest);
  else if (command === "profile")
    await profile(rest);
  else if (command === "use")
    await use(rest);
  else if (isInstanceCommand(command))
    await runInstanceCommand(args);
  else
    return false;
  return true;
}
async function runInstanceCommand(args) {
  const { commandArgs, ...flags } = extractConnectionOptions(args);
  const [command = "", ...rest] = commandArgs;
  if (requestsHelp(rest))
    return dispatch(createInstanceApiClient({ baseUrl: "" }), command, rest);
  const selected = await selectInstance(flags);
  const used = selected?.profile;
  const branch = flags.token === undefined && !PRODUCTION_COMMANDS.has(command) ? used?.stored.branch : undefined;
  const resolved = branch && used ? { apiUrl: used.stored.apiUrl, profile: used.name, branch, source: selected.source } : await resolveProfile(flags);
  if (PRODUCTION_COMMANDS.has(command) && resolved.source === "default") {
    fail("Branches run next to production, as you: no profile is signed in to it.", "profile_required", "Run 'sixb login <production api url>' first.");
  }
  const target = await instanceTarget(resolved);
  if (target.kind !== "production") {
    process.stderr.write(`→ ${target.branch}${target.kind === "here" ? " · this computer" : ""}
`);
  }
  const api = createInstanceApiClient({
    baseUrl: target.baseUrl,
    ...target.token ? { token: target.token } : {},
    ...target.kind !== "here" && target.renewToken ? { renewToken: target.renewToken } : {},
    ...resolved.runId ? { runId: resolved.runId } : {}
  });
  await dispatch(api, command, rest, {
    ...target.kind !== "production" || target.token ? { authenticated: true } : {},
    ...resolved.profile ? { profile: resolved.profile } : {},
    ...resolved.source === "default" ? {} : { source: resolved.source }
  }).catch((error) => {
    const refused = error instanceof CliError && error.body.status === 401;
    if (refused && resolved.profile && target.kind === "production" && !target.token) {
      throw signedOutOf(resolved.profile, resolved.apiUrl);
    }
    throw branchFailure(error, target);
  });
}
function leadingConnectionFlags(args) {
  let end = 0;
  while (isConnectionFlag(args[end])) {
    const separate = !args[end]?.includes("=") && !args[end + 1]?.startsWith("--");
    end += separate ? 2 : 1;
  }
  return args.slice(0, end);
}
function isConnectionFlag(argument) {
  if (!argument?.startsWith("--"))
    return false;
  return CONNECTION_FLAGS.has(argument.slice(2).split("=")[0] ?? "");
}
function extractConnectionOptions(args) {
  const commandArgs = [];
  const values = {};
  for (let index = 0;index < args.length; index++) {
    const argument = args[index];
    if (argument === "--") {
      commandArgs.push(...args.slice(index));
      break;
    }
    if (!argument?.startsWith("--")) {
      if (argument !== undefined)
        commandArgs.push(argument);
      continue;
    }
    const equalsIndex = argument.indexOf("=");
    const name = argument.slice(2, equalsIndex < 0 ? undefined : equalsIndex);
    if (!CONNECTION_FLAGS.has(name)) {
      commandArgs.push(argument);
      continue;
    }
    if (values[name] !== undefined) {
      fail(`--${name} may only be provided once.`);
    }
    const value = equalsIndex < 0 ? args[++index] : argument.slice(equalsIndex + 1);
    if (!value || value.startsWith("--")) {
      fail(`--${name} requires a value.`);
    }
    values[name] = value;
  }
  if (values["api-url"] && values.profile) {
    fail("--api-url and --profile cannot be used together.");
  }
  return {
    commandArgs,
    ...values["api-url"] ? { apiUrl: values["api-url"] } : {},
    ...values.profile ? { profile: values.profile } : {},
    ...values.token ? { token: values.token } : {}
  };
}

// src/main.ts
async function main(args) {
  const [command] = args;
  if (command === "--version" || command === "-v" || command === "version") {
    return writeText(await versionLine());
  }
  if (await runApiCommand(args))
    return;
  const project = findProjectSixb();
  if (project)
    return runProjectSixb(project);
  if (command && isHelp(command))
    return writeText(renderHelp());
  if (command && PROJECT_COMMANDS.has(command)) {
    if (!process.versions.bun) {
      fail(`'sixb ${command}' runs on Bun, and this sixb runs on Node.`, "runtime_unavailable", "Install Bun from https://bun.sh, then run the command again.");
    }
    const root = findProjectRoot();
    if (root) {
      fail(`This project has no sixb installed, which runs 'sixb ${command}'.`, "runtime_unavailable", `Run 'bun install' in ${root}, or 'bun add @sixb/sixb' if the project doesn't list it.`);
    }
    fail(`'sixb ${command}' runs in a Sixb project, and there is none here.`, "runtime_unavailable", command === "connect" ? "Run it with 'bunx @sixb/sixb@latest connect', which needs no project." : "Run it in a project folder, or create one: bun create sixb <dir>.");
  }
  fail(`Unknown ${command?.startsWith("-") ? "option" : "command"} '${command}'. Run 'sixb --help'.`);
}
async function versionLine() {
  const manifest = await readFile8(new URL("../../package.json", import.meta.url), "utf8").then((text) => JSON.parse(text)).catch(() => null);
  return manifest?.name === "@sixb/cli" ? `sixb v${manifest.version}` : `sixb CLI ${INSTANCE_CLI_VERSION}`;
}
var args = process.argv.slice(2);
try {
  await main(args);
} catch (error) {
  process.exitCode = reportError(error, { json: args.includes("--json") });
}
