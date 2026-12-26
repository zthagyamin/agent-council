/**
 * Fail-closed validator for strictly read-only filesystem/repository inspection commands.
 * Used to auto-allow benign PowerShell/shell inspection in agent-launched read-only advisory
 * peers without prompting the user, while still blocking all file mutations, network calls,
 * dynamic execution, and unknown binaries.
 */

const MAX_NESTING_DEPTH = 8;

const POWERSHELL_EXECUTABLES = new Set(["pwsh", "pwsh.exe", "powershell", "powershell.exe"]);

const SAFE_PWSH_FLAGS_NO_ARG = new Set([
  "-noprofile",
  "-nop",
  "-noninteractive",
  "-noni",
  "-nologo",
  "-nol",
  "-sta",
  "-mta",
]);

const READ_ONLY_CMDLETS = new Set([
  // Filesystem & content inspection
  "get-childitem",
  "gci",
  "dir",
  "ls",
  "get-content",
  "gc",
  "cat",
  "type",
  "get-item",
  "gi",
  "get-itemproperty",
  "gp",
  "get-itempropertyvalue",
  "gpv",
  "test-path",
  "resolve-path",
  "rvpa",
  "split-path",
  "join-path",
  "convert-path",
  "cvpa",
  "select-string",
  "sls",
  "get-filehash",
  "get-psdrive",
  "gdr",
  "get-location",
  "gl",
  "pwd",
  "set-location",
  "sl",
  "cd",
  "push-location",
  "pop-location",
  // Process-local inspection
  "get-date",
  "get-process",
  "gps",
  "get-command",
  "gcm",
  "get-member",
  "gm",
  "get-variable",
  "gv",
  "get-culture",
  "get-host",
  // In-memory pipeline & formatting (never Out-File / Tee-Object)
  "select-object",
  "select",
  "where-object",
  "where",
  "?",
  "foreach-object",
  "foreach",
  "%",
  "sort-object",
  "sort",
  "group-object",
  "group",
  "measure-object",
  "measure",
  "compare-object",
  "compare",
  "get-unique",
  "gu",
  "format-table",
  "ft",
  "format-list",
  "fl",
  "format-wide",
  "fw",
  "format-custom",
  "fc",
  "out-string",
  "out-null",
  "out-default",
  "convertfrom-json",
  "convertto-json",
  "convertfrom-csv",
  "import-csv",
  "convertto-csv",
  "convertfrom-stringdata",
  "write-output",
  "echo",
  "write-host",
  "write-verbose",
  "write-warning",
]);

const READ_ONLY_POSIX_BINARIES = new Set([
  "head",
  "tail",
  "wc",
  "grep",
  "stat",
  "file",
  "sha256sum",
  "md5sum",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "tr",
  "cut",
  "uniq",
  "diff",
  "tree",
  "printf",
  "true",
  "false",
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "cat-file",
  "blame",
  "grep",
  "describe",
  "shortlog",
  "rev-list",
  "merge-base",
  "name-rev",
  "for-each-ref",
  "symbolic-ref",
]);

const SAFE_DOTNET_STATIC_TYPES = new Set([
  "text.encoding",
  "system.text.encoding",
  "text.utf8encoding",
  "system.text.utf8encoding",
  "math",
  "system.math",
  "regex",
  "system.text.regularexpressions.regex",
  "io.path",
  "system.io.path",
  "datetime",
  "system.datetime",
  "timespan",
  "system.timespan",
  "string",
  "system.string",
  "convert",
  "system.convert",
  "char",
  "int",
  "int32",
  "int64",
  "double",
  "decimal",
  "bool",
  "boolean",
  "array",
]);

const SAFE_DOTNET_STATIC_MEMBERS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["console", new Set(["outputencoding", "inputencoding"])],
  ["system.console", new Set(["outputencoding", "inputencoding"])],
  ["io.file", new Set(["exists", "readalltext", "readalllines", "readlines"])],
  ["system.io.file", new Set(["exists", "readalltext", "readalllines", "readlines"])],
  ["io.directory", new Set(["exists", "getfiles", "getdirectories", "getfilesystementries"])],
  [
    "system.io.directory",
    new Set(["exists", "getfiles", "getdirectories", "getfilesystementries"]),
  ],
]);

const SAFE_OBJECT_METHODS = new Set([
  "tostring",
  "trim",
  "trimstart",
  "trimend",
  "tolower",
  "toupper",
  "tolowerinvariant",
  "toupperinvariant",
  "split",
  "replace",
  "substring",
  "startswith",
  "endswith",
  "contains",
  "indexof",
  "lastindexof",
  "gettype",
  "padleft",
  "padright",
  "equals",
  "compareto",
]);

const SAFE_CONTROL_KEYWORDS = new Set([
  "if",
  "elseif",
  "else",
  "foreach",
  "for",
  "while",
  "do",
  "switch",
  "try",
  "catch",
  "finally",
  "return",
  "break",
  "continue",
]);

type Token =
  | { readonly kind: "word"; readonly value: string }
  | { readonly kind: "single_string"; readonly value: string }
  | {
      readonly kind: "double_string";
      readonly value: string;
      readonly subexpressions: readonly string[];
    }
  | { readonly kind: "sep"; readonly value: ";" | "\n" | "&&" | "||" }
  | { readonly kind: "pipe" }
  | {
      readonly kind: "open";
      readonly value: "(" | "{" | "$(" | "@(" | "@{";
      readonly adjacent?: boolean;
    }
  | { readonly kind: "close"; readonly value: ")" | "}" }
  | { readonly kind: "assign"; readonly value: "=" | "+=" }
  | { readonly kind: "safe_redirect" }
  | { readonly kind: "forbidden"; readonly reason: string };

function executableBasename(raw: string): string {
  const unquoted =
    raw.length >= 2 &&
    ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))
      ? raw.slice(1, -1)
      : raw;
  const parts = unquoted.split(/[\\/]/);
  return (parts[parts.length - 1] ?? "").toLowerCase();
}

/**
 * Splits a POSIX `shlex::join`-formatted command line (used by Codex `app-server`
 * `CommandExecutionRequestApprovalParams.command`) into argv tokens.
 * Returns `undefined` on unbalanced quotes or malformed escapes.
 */
function splitPosixShlex(input: string): ReadonlyArray<string> | undefined {
  const args: Array<string> = [];
  let current = "";
  let inToken = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      if (inToken) {
        args.push(current);
        current = "";
        inToken = false;
      }
      i += 1;
      continue;
    }

    inToken = true;
    if (ch === "'") {
      i += 1;
      const start = i;
      while (i < input.length && input[i] !== "'") i += 1;
      if (i >= input.length) return undefined;
      current += input.slice(start, i);
      i += 1;
    } else if (ch === '"') {
      i += 1;
      while (i < input.length && input[i] !== '"') {
        if (input[i] === "\\" && i + 1 < input.length) {
          const next = input[i + 1]!;
          if (next === '"' || next === "\\" || next === "$" || next === "`" || next === "\n") {
            current += next;
            i += 2;
            continue;
          }
        }
        current += input[i]!;
        i += 1;
      }
      if (i >= input.length) return undefined;
      i += 1;
    } else if (ch === "\\" && i + 1 < input.length) {
      current += input[i + 1]!;
      i += 2;
    } else {
      current += ch;
      i += 1;
    }
  }

  if (inToken) {
    args.push(current);
  }
  return args;
}

/**
 * Extracts the inner script from a PowerShell CLI invocation argv (e.g. `pwsh -NoProfile -Command <script>`).
 * Returns `null` if `argv` is not a PowerShell invocation, `undefined` if it is an unsafe/unsupported
 * PowerShell invocation (e.g. `-File`, `-EncodedCommand`, unknown flags), or the script string to validate.
 */
function extractPowerShellCommandFromArgv(argv: ReadonlyArray<string>): string | null | undefined {
  if (argv.length === 0) return null;
  if (!POWERSHELL_EXECUTABLES.has(executableBasename(argv[0]!))) return null;

  let i = 1;
  while (i < argv.length) {
    const flag = argv[i]!.toLowerCase();
    if (SAFE_PWSH_FLAGS_NO_ARG.has(flag)) {
      i += 1;
      continue;
    }
    if (flag === "-executionpolicy" || flag === "-ep") {
      if (i + 1 >= argv.length) return undefined;
      i += 2;
      continue;
    }
    if (flag === "-command" || flag === "-c") {
      if (i + 1 >= argv.length) return undefined;
      return argv.slice(i + 1).join(" ");
    }
    // Reject -File, -EncodedCommand, -WorkingDirectory, etc.
    return undefined;
  }
  return undefined;
}

function readBalancedParenContent(
  input: string,
  openIndex: number,
): { readonly content: string; readonly endIndex: number } | undefined {
  let depth = 1;
  let i = openIndex + 1;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === "'") {
      i += 1;
      while (i < input.length) {
        if (input[i] === "'") {
          if (input[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < input.length) {
        if (input[i] === "`" && i + 1 < input.length) {
          i += 2;
          continue;
        }
        if (input[i] === '"') {
          if (input[i + 1] === '"') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return { content: input.slice(openIndex + 1, i), endIndex: i + 1 };
      }
    }
    i += 1;
  }
  return undefined;
}

function tokenizePowerShell(input: string): ReadonlyArray<Token> | undefined {
  const tokens: Array<Token> = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;

    // Horizontal whitespace
    if (ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
      continue;
    }

    // PowerShell line continuation: backtick followed by newline
    if (ch === "`" && (input[i + 1] === "\n" || (input[i + 1] === "\r" && input[i + 2] === "\n"))) {
      i += input[i + 1] === "\r" ? 3 : 2;
      continue;
    }

    // Comment to end of line
    if (ch === "#") {
      while (i < input.length && input[i] !== "\n") i += 1;
      continue;
    }

    // Statement separators
    if (ch === "\n") {
      tokens.push({ kind: "sep", value: "\n" });
      i += 1;
      continue;
    }
    if (ch === ";") {
      tokens.push({ kind: "sep", value: ";" });
      i += 1;
      continue;
    }
    if (ch === "&" && input[i + 1] === "&") {
      tokens.push({ kind: "sep", value: "&&" });
      i += 2;
      continue;
    }
    if (ch === "|" && input[i + 1] === "|") {
      tokens.push({ kind: "sep", value: "||" });
      i += 2;
      continue;
    }
    if (ch === "|") {
      tokens.push({ kind: "pipe" });
      i += 1;
      continue;
    }

    // Standalone & call operator is forbidden
    if (ch === "&") {
      tokens.push({ kind: "forbidden", reason: "call-operator" });
      i += 1;
      continue;
    }

    // Safe stream redirections: `2>&1`, `2>$null`, `*>$null`, etc. All other `>` or `<` are forbidden.
    const safeRedirectMatch = /^(?:[1-6*]?>&[12]|[1-6*]?>\$null)(?![A-Za-z0-9_])/.exec(
      input.slice(i),
    );
    if (safeRedirectMatch !== null) {
      tokens.push({ kind: "safe_redirect" });
      i += safeRedirectMatch[0].length;
      continue;
    }
    if (ch === ">" || ch === "<" || /^[1-6*]>/.test(input.slice(i))) {
      tokens.push({ kind: "forbidden", reason: "redirection" });
      return tokens;
    }

    // Grouping & subexpression openers
    if (ch === "$" && input[i + 1] === "(") {
      tokens.push({ kind: "open", value: "$(" });
      i += 2;
      continue;
    }
    if (ch === "@" && input[i + 1] === "(") {
      tokens.push({ kind: "open", value: "@(" });
      i += 2;
      continue;
    }
    if (ch === "@" && input[i + 1] === "{") {
      tokens.push({ kind: "open", value: "@{" });
      i += 2;
      continue;
    }
    if (ch === "(" || ch === "{") {
      const prevChar = i > 0 ? input[i - 1]! : " ";
      const adjacent =
        prevChar !== " " &&
        prevChar !== "\t" &&
        prevChar !== "\r" &&
        prevChar !== "\n" &&
        prevChar !== ";" &&
        prevChar !== "|" &&
        prevChar !== "(" &&
        prevChar !== "{" &&
        prevChar !== "=" &&
        prevChar !== ",";
      tokens.push({ kind: "open", value: ch, adjacent });
      i += 1;
      continue;
    }
    if (ch === ")" || ch === "}") {
      tokens.push({ kind: "close", value: ch });
      i += 1;
      continue;
    }

    // Assignment operators (= or +=, not ==)
    if (ch === "+" && input[i + 1] === "=") {
      tokens.push({ kind: "assign", value: "+=" });
      i += 2;
      continue;
    }
    if (ch === "=" && input[i + 1] !== "=") {
      tokens.push({ kind: "assign", value: "=" });
      i += 1;
      continue;
    }

    // Single-quoted here-string @' ... '@
    if (ch === "@" && input[i + 1] === "'" && (input[i + 2] === "\n" || input[i + 2] === "\r")) {
      i += input[i + 2] === "\r" && input[i + 3] === "\n" ? 4 : 3;
      const start = i;
      const closeIdx = input.indexOf("\n'@", start);
      const closeIdxCr = input.indexOf("\r\n'@", start);
      const end =
        closeIdxCr !== -1 && (closeIdx === -1 || closeIdxCr < closeIdx) ? closeIdxCr : closeIdx;
      if (end === -1) return undefined;
      tokens.push({ kind: "single_string", value: input.slice(start, end) });
      i = end + (input[end] === "\r" ? 4 : 3);
      continue;
    }

    // Single-quoted literal string '...'
    if (ch === "'") {
      i += 1;
      let val = "";
      let closed = false;
      while (i < input.length) {
        if (input[i] === "'") {
          if (input[i + 1] === "'") {
            val += "'";
            i += 2;
            continue;
          }
          closed = true;
          i += 1;
          break;
        }
        val += input[i]!;
        i += 1;
      }
      if (!closed) return undefined;
      tokens.push({ kind: "single_string", value: val });
      continue;
    }

    // Double-quoted string "..." (tracks unescaped $(...) subexpressions for validation)
    if (ch === '"') {
      i += 1;
      let val = "";
      const subexpressions: Array<string> = [];
      let closed = false;
      while (i < input.length) {
        const c = input[i]!;
        if (c === "`" && i + 1 < input.length) {
          val += input[i + 1]!;
          i += 2;
          continue;
        }
        if (c === "$" && input[i + 1] === "(") {
          const balanced = readBalancedParenContent(input, i + 1);
          if (balanced === undefined) return undefined;
          subexpressions.push(balanced.content);
          val += input.slice(i, balanced.endIndex);
          i = balanced.endIndex;
          continue;
        }
        if (c === '"') {
          if (input[i + 1] === '"') {
            val += '"';
            i += 2;
            continue;
          }
          closed = true;
          i += 1;
          break;
        }
        val += c;
        i += 1;
      }
      if (!closed) return undefined;
      tokens.push({ kind: "double_string", value: val, subexpressions });
      continue;
    }

    // Word token (cmdlet, variable, path, flag, [Type]::Member, etc.)
    const start = i;
    while (i < input.length) {
      const c = input[i]!;
      if (
        c === " " ||
        c === "\t" ||
        c === "\r" ||
        c === "\n" ||
        c === ";" ||
        c === "|" ||
        c === "&" ||
        c === ">" ||
        c === "<" ||
        c === "(" ||
        c === ")" ||
        c === "{" ||
        c === "}" ||
        c === "=" ||
        c === "#" ||
        c === "'" ||
        c === '"'
      ) {
        break;
      }
      if ((c === "$" || c === "@") && (input[i + 1] === "(" || input[i + 1] === "{")) {
        break;
      }
      if (c === "+" && input[i + 1] === "=") {
        break;
      }
      i += 1;
    }
    if (i === start) return undefined;
    tokens.push({ kind: "word", value: input.slice(start, i) });
  }

  return tokens;
}

function splitTopLevel(
  tokens: ReadonlyArray<Token>,
  predicate: (token: Token) => boolean,
): Array<Array<Token>> | undefined {
  const parts: Array<Array<Token>> = [];
  let current: Array<Token> = [];
  const stack: Array<"(" | "{"> = [];

  for (const token of tokens) {
    if (token.kind === "open") {
      stack.push(token.value.endsWith("{") ? "{" : "(");
      current.push(token);
      continue;
    }
    if (token.kind === "close") {
      const expected = token.value === "}" ? "{" : "(";
      if (stack.pop() !== expected) return undefined;
      current.push(token);
      continue;
    }
    if (stack.length === 0 && predicate(token)) {
      if (current.length > 0) parts.push(current);
      current = [];
      continue;
    }
    current.push(token);
  }

  if (stack.length !== 0) return undefined;
  if (current.length > 0) parts.push(current);
  return parts;
}

function findMatchingClose(tokens: ReadonlyArray<Token>, openIdx: number): number | undefined {
  const opener = tokens[openIdx];
  if (opener === undefined || opener.kind !== "open") return undefined;
  const stack: Array<"(" | "{"> = [opener.value.endsWith("{") ? "{" : "("];
  for (let i = openIdx + 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind === "open") {
      stack.push(token.value.endsWith("{") ? "{" : "(");
    } else if (token.kind === "close") {
      const expected = token.value === "}" ? "{" : "(";
      if (stack.pop() !== expected) return undefined;
      if (stack.length === 0) return i;
    }
  }
  return undefined;
}

function isAllowedDotNetStaticRef(raw: string): boolean {
  const match = /^\[([^\]]+)\]::([A-Za-z_][A-Za-z0-9_]*)$/.exec(raw);
  if (match === null) return false;
  const typeName = match[1]!.trim().toLowerCase();
  const memberName = match[2]!.trim().toLowerCase();
  if (SAFE_DOTNET_STATIC_TYPES.has(typeName)) return true;
  return SAFE_DOTNET_STATIC_MEMBERS.get(typeName)?.has(memberName) === true;
}

function isSafeCastPrefix(raw: string): boolean {
  const match = /^\[([^\]]+)\]$/.exec(raw);
  if (match === null) return false;
  return SAFE_DOTNET_STATIC_TYPES.has(match[1]!.trim().toLowerCase());
}

/**
 * Checks a single expression or property access word for forbidden static .NET calls
 * or mutating method invocations (e.g., `$item.Delete()`).
 */
function isSafeWordExpression(word: string, followedByParen: boolean): boolean {
  if (word.includes("::")) {
    return isAllowedDotNetStaticRef(word);
  }
  if (word.startsWith("[") && word.endsWith("]")) {
    return isSafeCastPrefix(word);
  }
  // If this word is followed directly by `(`, it is a method call like `$x.ToString()` or `$x.Delete()`.
  if (followedByParen) {
    const dotIdx = word.lastIndexOf(".");
    if (dotIdx === -1) return false;
    const methodName = word.slice(dotIdx + 1).toLowerCase();
    return SAFE_OBJECT_METHODS.has(methodName);
  }
  return true;
}

function isSafeAssignmentTarget(target: Token): boolean {
  if (target.kind !== "word") return false;
  const lower = target.value.toLowerCase();
  if (lower === "[console]::outputencoding" || lower === "[system.console]::outputencoding") {
    return true;
  }
  // Allow simple local variables `$work`, `$base`, `$ErrorActionPreference`, etc.
  // Forbid environment/drive-scoped mutation such as `$env:PATH = ...`.
  return /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(target.value);
}

function validateNestedBlocks(
  tokens: ReadonlyArray<Token>,
  depth: number,
  options?: { readonly allowHashtableLiterals?: boolean },
): boolean {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind === "forbidden") return false;
    if (token.kind === "double_string") {
      for (const sub of token.subexpressions) {
        if (!validateReadOnlyScript(sub, depth + 1)) return false;
      }
      continue;
    }
    if (token.kind === "word") {
      const next = tokens[i + 1];
      const followedByParen = next?.kind === "open" && next.value === "(" && next.adjacent === true;
      if (!isSafeWordExpression(token.value, followedByParen)) return false;
      continue;
    }
    if (token.kind === "open") {
      const closeIdx = findMatchingClose(tokens, i);
      if (closeIdx === undefined) return false;
      const inner = tokens.slice(i + 1, closeIdx);
      if (token.value === "@{") {
        if (options?.allowHashtableLiterals !== true) {
          if (!validateHashtableEntries(inner, depth + 1)) return false;
        } else if (!validateHashtableEntries(inner, depth + 1)) {
          return false;
        }
      } else if (token.value === "@(") {
        if (inner.length > 0 && !validateArrayOrExpr(inner, depth + 1)) return false;
      } else if (token.value === "{") {
        if (inner.length > 0 && !validateTokenStream(inner, depth + 1)) return false;
      } else {
        // `(` or `$(`
        if (inner.length > 0 && !validateArrayOrExpr(inner, depth + 1)) return false;
      }
      i = closeIdx;
    }
  }
  return true;
}

function validateHashtableEntries(tokens: ReadonlyArray<Token>, depth: number): boolean {
  if (depth > MAX_NESTING_DEPTH) return false;
  const entries = splitTopLevel(
    tokens,
    (token) => token.kind === "sep" && (token.value === ";" || token.value === "\n"),
  );
  if (entries === undefined) return false;
  for (const entry of entries) {
    const eqIdx = entry.findIndex((t) => t.kind === "assign" && t.value === "=");
    if (eqIdx <= 0 || eqIdx >= entry.length - 1) return false;
    const rhs = entry.slice(eqIdx + 1);
    if (!validateArrayOrExpr(rhs, depth + 1)) return false;
  }
  return true;
}

function validateArrayOrExpr(tokens: ReadonlyArray<Token>, depth: number): boolean {
  if (depth > MAX_NESTING_DEPTH) return false;
  if (tokens.length === 0) return true;
  // Pure literal / variable / comma-separated list (e.g. `@('a','b')`, `($_.FullName -match 'x')`)
  if (isPureExpression(tokens, depth)) return true;
  // Otherwise it may be a command/pipeline subexpression such as `(Join-Path $base $d)` or `(Test-Path $work)`
  return validateTokenStream(tokens, depth + 1);
}

function isPureExpression(tokens: ReadonlyArray<Token>, depth: number): boolean {
  if (tokens.length === 0) return false;
  const first = tokens[0]!;
  if (first.kind === "single_string" || first.kind === "double_string" || first.kind === "open") {
    return validateNestedBlocks(tokens, depth);
  }
  if (first.kind === "word") {
    const val = first.value;
    if (
      val.startsWith("$") ||
      val.startsWith("[") ||
      /^[+-]?\d+(?:\.\d+)?$/.test(val) ||
      val === "!" ||
      val.toLowerCase() === "-not"
    ) {
      // Reject if there's an ungrouped bare command word after a non-operator
      for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i]!;
        if (tok.kind === "open") {
          const closeIdx = findMatchingClose(tokens, i);
          if (closeIdx === undefined) return false;
          i = closeIdx;
          continue;
        }
        if (tok.kind === "assign" || tok.kind === "sep" || tok.kind === "pipe") return false;
      }
      return validateNestedBlocks(tokens, depth);
    }
  }
  return false;
}

function validateGitCommand(args: ReadonlyArray<Token>): boolean {
  const words: Array<string> = [];
  for (const tok of args) {
    if (tok.kind === "safe_redirect") continue;
    if (tok.kind === "word" || tok.kind === "single_string" || tok.kind === "double_string") {
      words.push(tok.value);
    } else if (tok.kind === "forbidden") {
      return false;
    }
  }

  let i = 0;
  while (i < words.length) {
    const arg = words[i]!;
    if (!arg.startsWith("-")) break;
    const lower = arg.toLowerCase();
    if (arg === "-C" || lower === "--git-dir" || lower === "--work-tree") {
      i += 2;
      continue;
    }
    if (
      arg === "-c" ||
      arg.startsWith("-c") ||
      lower.startsWith("--config-env") ||
      lower.startsWith("--exec-path") ||
      lower.startsWith("--upload-pack")
    ) {
      return false;
    }
    if (
      lower === "--no-pager" ||
      lower === "-p" ||
      lower === "--paginate" ||
      lower === "--literal-pathspecs" ||
      lower.startsWith("--git-dir=") ||
      lower.startsWith("--work-tree=")
    ) {
      i += 1;
      continue;
    }
    return false;
  }

  if (i >= words.length) return false;
  const subcommand = words[i]!.toLowerCase();
  const rest = words.slice(i + 1);

  for (const arg of rest) {
    const lower = arg.toLowerCase();
    if (
      lower === "--output" ||
      lower.startsWith("--output=") ||
      lower === "-o" ||
      lower === "--ext-diff" ||
      lower === "--textconv"
    ) {
      return false;
    }
  }

  if (READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) {
    return true;
  }
  if (subcommand === "branch") {
    for (const arg of rest) {
      const lower = arg.toLowerCase();
      if (
        !lower.startsWith("-") ||
        lower === "-d" ||
        lower === "-m" ||
        lower === "-c" ||
        lower === "-f" ||
        lower.startsWith("--delete") ||
        lower.startsWith("--move") ||
        lower.startsWith("--copy") ||
        lower.startsWith("--set-upstream") ||
        lower.startsWith("--unset-upstream") ||
        lower.startsWith("--edit-description")
      ) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function validateRgCommand(args: ReadonlyArray<Token>): boolean {
  for (const tok of args) {
    if (tok.kind === "word" || tok.kind === "single_string" || tok.kind === "double_string") {
      const lower = tok.value.toLowerCase();
      if (
        lower === "--pre" ||
        lower.startsWith("--pre=") ||
        lower === "--pre-glob" ||
        lower.startsWith("--pre-glob=")
      ) {
        return false;
      }
    }
  }
  return true;
}

function validateFindCommand(args: ReadonlyArray<Token>): boolean {
  for (const tok of args) {
    if (tok.kind === "word" || tok.kind === "single_string" || tok.kind === "double_string") {
      const lower = tok.value.toLowerCase();
      if (
        lower === "-exec" ||
        lower === "-execdir" ||
        lower === "-ok" ||
        lower === "-okdir" ||
        lower === "-delete" ||
        lower === "-fprint" ||
        lower === "-fprint0" ||
        lower === "-fprintf" ||
        lower === "-fls"
      ) {
        return false;
      }
    }
  }
  return true;
}

function validateControlFlowSegment(tokens: ReadonlyArray<Token>, depth: number): boolean {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.kind !== "word") return false;
    const kw = tok.value.toLowerCase();
    if (!SAFE_CONTROL_KEYWORDS.has(kw)) return false;

    if (kw === "return" || kw === "break" || kw === "continue") {
      const rest = tokens.slice(i + 1);
      return rest.length === 0 || validateArrayOrExpr(rest, depth + 1);
    }

    i += 1;
    // Clauses taking a parenthesized header: if/elseif/foreach/for/while/switch
    if (
      kw === "if" ||
      kw === "elseif" ||
      kw === "foreach" ||
      kw === "for" ||
      kw === "while" ||
      kw === "switch"
    ) {
      const open = tokens[i];
      if (open === undefined || open.kind !== "open" || open.value !== "(") return false;
      const closeIdx = findMatchingClose(tokens, i);
      if (closeIdx === undefined) return false;
      const header = tokens.slice(i + 1, closeIdx);
      if (kw === "foreach") {
        // `foreach ($item in <expr>)`
        if (
          header.length < 3 ||
          header[0]?.kind !== "word" ||
          !header[0].value.startsWith("$") ||
          header[1]?.kind !== "word" ||
          header[1].value.toLowerCase() !== "in"
        ) {
          return false;
        }
        if (!validateArrayOrExpr(header.slice(2), depth + 1)) return false;
      } else if (!validateArrayOrExpr(header, depth + 1)) {
        return false;
      }
      i = closeIdx + 1;
    }

    const bodyOpen = tokens[i];
    if (bodyOpen === undefined || bodyOpen.kind !== "open" || bodyOpen.value !== "{") {
      return false;
    }
    const bodyClose = findMatchingClose(tokens, i);
    if (bodyClose === undefined) return false;
    const body = tokens.slice(i + 1, bodyClose);
    if (body.length > 0 && !validateTokenStream(body, depth + 1)) return false;
    i = bodyClose + 1;

    // Optional `while (...)` after `do { ... }`
    const maybeWhile = tokens[i];
    if (kw === "do" && maybeWhile?.kind === "word" && maybeWhile.value.toLowerCase() === "while") {
      i += 1;
      const condOpen = tokens[i];
      if (condOpen === undefined || condOpen.kind !== "open" || condOpen.value !== "(")
        return false;
      const condClose = findMatchingClose(tokens, i);
      if (condClose === undefined) return false;
      if (!validateArrayOrExpr(tokens.slice(i + 1, condClose), depth + 1)) return false;
      i = condClose + 1;
    }
  }
  return true;
}

function validatePipelineSegment(segment: ReadonlyArray<Token>, depth: number): boolean {
  if (segment.length === 0) return false;
  if (depth > MAX_NESTING_DEPTH) return false;
  if (segment.some((token) => token.kind === "forbidden")) return false;

  const first = segment[0]!;

  // 1. Control-flow statement (`if (...) { ... }`, `foreach ($x in ...) { ... }`, etc.)
  if (first.kind === "word" && SAFE_CONTROL_KEYWORDS.has(first.value.toLowerCase())) {
    if (
      first.value.toLowerCase() === "foreach" &&
      segment[1]?.kind === "open" &&
      segment[1].value === "{"
    ) {
      // Pipeline alias `foreach { ... }` (ForEach-Object) falls through to cmdlet handling below.
    } else {
      return validateControlFlowSegment(segment, depth);
    }
  }

  // 2. Assignment (`$var = <expr>` or `[Console]::OutputEncoding = <expr>`)
  if (segment.length >= 3 && segment[1]?.kind === "assign") {
    if (!isSafeAssignmentTarget(first)) return false;
    const rhs = segment.slice(2);
    return validateArrayOrExpr(rhs, depth + 1);
  }

  // 3. Pure read-only expression (`$PSVersionTable.PSVersion.ToString()`, `$_.FullName -match 'x'`, `@(...)`)
  if (isPureExpression(segment, depth)) {
    return true;
  }

  // 4. Command invocation: head must be a plain command name (no dot-sourcing `.`, no `&`, no variable execution)
  if (first.kind !== "word") return false;
  if (first.value === ".") return false;

  const base = executableBasename(first.value);
  const args = segment.slice(1);

  // 4a. Nested PowerShell invocation: `pwsh -NoProfile -Command "..."`
  if (POWERSHELL_EXECUTABLES.has(base)) {
    const argv: Array<string> = [first.value];
    for (const arg of args) {
      if (arg.kind === "safe_redirect") continue;
      if (arg.kind === "double_string") {
        for (const sub of arg.subexpressions) {
          if (!validateReadOnlyScript(sub, depth + 1)) return false;
        }
        argv.push(arg.value);
      } else if (arg.kind === "word" || arg.kind === "single_string") {
        argv.push(arg.value);
      } else {
        return false;
      }
    }
    const innerScript = extractPowerShellCommandFromArgv(argv);
    if (typeof innerScript !== "string") return false;
    return validateReadOnlyScript(innerScript, depth + 1);
  }

  // Validate all nested blocks, double-quoted subexpressions, and static/method calls in args first.
  if (!validateNestedBlocks(args, depth + 1, { allowHashtableLiterals: true })) return false;

  // ForEach-Object (`%`) supports `-MemberName Delete` / bare method invocation shorthand;
  // allow only script-block invocation (`{ ... }`), whose body was validated above.
  if (base === "foreach-object" || base === "foreach" || base === "%") {
    let sawBlock = false;
    for (let idx = 0; idx < args.length; idx += 1) {
      const arg = args[idx]!;
      if (arg.kind === "safe_redirect") continue;
      if (arg.kind === "open" && arg.value === "{") {
        const closeIdx = findMatchingClose(args, idx);
        if (closeIdx === undefined) return false;
        sawBlock = true;
        idx = closeIdx;
        continue;
      }
      if (arg.kind === "word") {
        const lower = arg.value.toLowerCase();
        if (lower === "-begin" || lower === "-process" || lower === "-end") continue;
      }
      return false;
    }
    return sawBlock;
  }

  // 4b. Read-only PowerShell cmdlets & aliases
  if (READ_ONLY_CMDLETS.has(base)) {
    return true;
  }

  // 4c. `rg` / `ripgrep`
  if (base === "rg" || base === "rg.exe") {
    return validateRgCommand(args);
  }

  // 4d. `git`
  if (base === "git" || base === "git.exe") {
    return validateGitCommand(args);
  }

  // 4e. `find` (only without -exec/-delete)
  if (base === "find") {
    return validateFindCommand(args);
  }

  // 4f. Safe POSIX inspection binaries
  if (READ_ONLY_POSIX_BINARIES.has(base)) {
    return true;
  }

  return false;
}

function validateTokenStream(tokens: ReadonlyArray<Token>, depth: number): boolean {
  if (depth > MAX_NESTING_DEPTH) return false;
  if (tokens.some((token) => token.kind === "forbidden")) return false;

  const statements = splitTopLevel(tokens, (token) => token.kind === "sep");
  if (statements === undefined || statements.length === 0) return false;

  for (const statement of statements) {
    const pipeline = splitTopLevel(statement, (token) => token.kind === "pipe");
    if (pipeline === undefined || pipeline.length === 0) return false;
    for (const segment of pipeline) {
      if (!validatePipelineSegment(segment, depth)) return false;
    }
  }
  return true;
}

function validateReadOnlyScript(script: string, depth: number): boolean {
  if (depth > MAX_NESTING_DEPTH) return false;
  const trimmed = script.trim();
  if (trimmed.length === 0) return false;

  const tokens = tokenizePowerShell(trimmed);
  if (tokens === undefined || tokens.length === 0) return false;
  return validateTokenStream(tokens, depth);
}

/**
 * Returns `true` ONLY when `command` can be statically verified as a strictly read-only
 * inspection command with no file writes, redirections, network access, or arbitrary execution.
 */
export function isReadOnlyInspectionCommand(
  command: string | ReadonlyArray<string> | null | undefined,
): boolean {
  if (command === null || command === undefined) return false;

  if (typeof command !== "string") {
    if (command.length === 0) return false;
    const unwrapped = extractPowerShellCommandFromArgv(command);
    if (unwrapped === undefined) return false;
    if (typeof unwrapped === "string") {
      return validateReadOnlyScript(unwrapped, 0);
    }
    // Non-PowerShell argv array (e.g. ["rg", "--files", ...])
    const fakeTokens: Array<Token> = command.map((part, idx) =>
      idx === 0 ? { kind: "word", value: part } : { kind: "single_string", value: part },
    );
    return validatePipelineSegment(fakeTokens, 0);
  }

  const trimmed = command.trim();
  if (trimmed.length === 0) return false;

  // Unwrap POSIX shlex-formatted PowerShell invocations from Codex app-server
  // (e.g. `"C:\\...\\pwsh.exe" -Command '...'`).
  const shlexArgv = splitPosixShlex(trimmed);
  if (shlexArgv !== undefined && shlexArgv.length > 0) {
    const unwrapped = extractPowerShellCommandFromArgv(shlexArgv);
    if (unwrapped === undefined) return false;
    if (typeof unwrapped === "string") {
      return validateReadOnlyScript(unwrapped, 0);
    }
  }

  return validateReadOnlyScript(trimmed, 0);
}

const ACP_COMMAND_LINE_KEYS = ["CommandLine", "command_line", "commandLine", "command"] as const;

export function extractAcpCommandLine(toolCall: {
  readonly rawInput?: unknown;
  readonly title?: string | null;
}): string | undefined {
  if (typeof toolCall.rawInput !== "object" || toolCall.rawInput === null) {
    return undefined;
  }
  const record = toolCall.rawInput as Record<string, unknown>;
  for (const key of ACP_COMMAND_LINE_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
      const joined = value.join(" ").trim();
      if (joined.length > 0) return joined;
    }
  }
  return undefined;
}
