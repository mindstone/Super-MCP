/**
 * Keeps secrets from a connector's configuration out of text the model or a person reads (errors,
 * health advice, help). A person may put an API key anywhere in a connector's address (userinfo,
 * path, query, fragment), in a local connector's command and arguments, or in its environment and
 * headers, so only the parts that cannot hold one are shown.
 */
import type { PackageConfig } from "./types.js";
import { mayBeWindowsCommandLine } from "./clients/windowsCommand.js";

export const WINDOWS_COMMAND_LINE_LABEL = "configured command line";

export function commandBasename(command: string): string {
  return command.split(/[\\/]/).pop() ?? "";
}

export function connectorProgramLabel(command: string | undefined): string {
  const program = process.platform === "win32" ? command?.trim().replace(/^"([^"]+)"$/, "$1") : command;
  return commandBasename(program || "echo") || "configured executable";
}

/** A local connector's program name only: no directory, no arguments. */
export function connectorCommandLabel(command: string | undefined, cwd?: string, env?: NodeJS.ProcessEnv): string {
  if (command && mayBeWindowsCommandLine(command, cwd, env)) return WINDOWS_COMMAND_LINE_LABEL;
  return connectorProgramLabel(command);
}

/** A connector address's scheme, host and port only. */
export function connectorUrlLabel(url: string | undefined): string {
  if (!url) return "not set";
  try {
    const { origin } = new URL(url);
    return origin === "null" ? "configured address" : origin;
  } catch {
    return "configured address";
  }
}

const REDACTED = "[redacted]";
// Shorter pieces of configuration ("-y", "v1", "Bearer") are not keys, and replacing them everywhere
// would garble the text. Fields that are secrets by definition (an address's password, an OAuth
// client secret) are removed from a shorter length.
const MIN_SECRET_LENGTH = 8;
const MIN_DECLARED_SECRET_LENGTH = 4;

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** A value, and each piece of it split at separators, so "Bearer KEY" or "--key=KEY" yields KEY. */
function withPieces(value: string): string[] {
  return [value, ...value.split(/[\s=:,;&/?#@"'\\]+/)];
}

/**
 * A URL part's pieces, raw and decoded. Each piece is decoded on its own, so one malformed escape
 * elsewhere in the part does not stop the rest being decoded.
 */
function withEncodings(value: string): string[] {
  const pieces = [...withPieces(value), ...withPieces(safeDecode(value))];
  return pieces.flatMap((piece) => [piece, safeDecode(piece), encodeURIComponent(safeDecode(piece))]);
}

function urlCandidates(url: string): string[] {
  try {
    const parsed = new URL(url);
    const values = [
      parsed.username,
      parsed.pathname,
      parsed.search,
      parsed.hash,
      parsed.hash.slice(1),
      ...parsed.searchParams.values(),
    ];
    return values.flatMap(withEncodings);
  } catch {
    return withPieces(url);
  }
}

function declaredSecrets(config: PackageConfig): string[] {
  const secrets: string[] = [];
  if (config.oauthClientSecret) secrets.push(config.oauthClientSecret);
  if (config.base_url) {
    try {
      const { password } = new URL(config.base_url);
      if (password) secrets.push(...withEncodings(password));
    } catch {
      // Not a URL: urlCandidates covers its pieces.
    }
  }
  return secrets.filter((value) => value.length >= MIN_DECLARED_SECRET_LENGTH);
}

function secretCandidates(config: PackageConfig, commandLine: boolean): string[] {
  const values = [
    ...(config.base_url ? urlCandidates(config.base_url) : []),
    ...(config.command ? [
      ...withPieces(config.command),
      ...(commandLine ? config.command.split(/[|<>()^%!]+/).flatMap(withPieces) : []),
    ] : []),
    ...(config.args ?? []).flatMap(withPieces),
    ...Object.values(config.env ?? {}).flatMap(withPieces),
    ...Object.values(config.extra_headers ?? {}).flatMap(withPieces),
  ].filter((value) => value.length >= MIN_SECRET_LENGTH);
  // A routed command has no safe program label to exempt.
  const program = !commandLine && config.command ? connectorProgramLabel(config.command) : "";
  return [...values, ...declaredSecrets(config)].filter(
    (value) => !config.id.includes(value) && !config.name.includes(value) && !program.includes(value),
  );
}

/**
 * Removes every secret-bearing value of the connectors' configuration from text: a full address
 * becomes its origin, a full command its program name, and any part of the address, command
 * directory, argument, environment value or header value becomes "[redacted]". Connector ids and
 * names are not secrets, so the text still says which connector failed.
 */
export function redactConnectorSecrets(
  text: string,
  configs: PackageConfig | readonly PackageConfig[],
  routedWindowsLaunch = false,
): string {
  const list = Array.isArray(configs) ? configs : [configs as PackageConfig];
  return createConnectorRedactor(list, routedWindowsLaunch)(text);
}

function createConnectorRedactor(configs: readonly PackageConfig[], routedWindowsLaunch = false) {
  const replacements: Array<[value: string, label: string]> = [];
  const addReplacement = (value: string, label: string) => {
    if (value && value !== label) replacements.push([value, label]);
  };

  // Whole values first, so a full address or command keeps a readable label.
  const secrets = new Set<string>();
  for (const config of configs) {
    if (config.base_url) {
      const label = connectorUrlLabel(config.base_url);
      addReplacement(config.base_url, label);
      try {
        addReplacement(new URL(config.base_url).href, label);
      } catch {
        // Not a URL: its pieces are removed below.
      }
    }
    const commandLine = routedWindowsLaunch ||
      Boolean(config.command && mayBeWindowsCommandLine(config.command, config.cwd, config.env));
    if (config.command && config.command !== config.id && config.command !== config.name) {
      addReplacement(config.command, commandLine ? WINDOWS_COMMAND_LINE_LABEL : connectorProgramLabel(config.command));
    }
    for (const secret of secretCandidates(config, commandLine)) secrets.add(secret);
  }

  // Longest first, so a value that contains another is removed whole.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) addReplacement(secret, REDACTED);
  return (text: string) => {
    let result = text;
    for (const [value, label] of replacements) result = result.split(value).join(label);
    return result;
  };
}

/** Applies redactConnectorSecrets to every string in an error's message and data. */
export function redactConnectorSecretsDeep<T>(value: T, configs: readonly PackageConfig[]): T {
  // One lookup per connector for the entire diagnostic, and none when it has no strings.
  let redact: ((text: string) => string) | undefined;
  const visit = <Item>(item: Item): Item => {
    if (typeof item === "string") return (redact ??= createConnectorRedactor(configs))(item) as Item;
    if (Array.isArray(item)) return item.map(visit) as Item;
    if (item && typeof item === "object" && Object.getPrototypeOf(item) === Object.prototype) {
      return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, visit(entry)])) as Item;
    }
    return item;
  };
  return visit(value);
}
