import { readFile } from "node:fs/promises";
import { isAbsolute, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import { decodeJwt } from "jose";
import { createAiPolicy, type DecideInput, type Explanation } from "./engine.js";
import { kindeManagementApi, type Entitlements, type EntitlementsSource } from "./entitlements.js";
import { PolicyConfigError } from "./errors.js";
import { policyModels, policyNeedsPricing, policyUsesEntitlements, validatePolicy, validatePricing } from "./policy.js";
import type { AiPolicy, Decision, Pricing } from "./types.js";

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  env: Record<string, string | undefined>;
  cwd: string;
  fetch?: typeof fetch;
}

const HELP = `kinde-ai-policy: check an AI policy and see what a Kinde token gets from it.

Usage:
  kinde-ai-policy check <policy> [--pricing <file>] [--json]
  kinde-ai-policy explain <policy> (--token <jwt> | --claims <file|json>) [options]

check
  Finds every problem in a policy file. Exits 1 when there is one, so it can run in CI.
  --pricing <file>        Also checks that every model the policy allows has a price.

explain
  Shows each step of the decision for one token, and what the caller may use.
  Exits 0 when the call is allowed and 1 when it is denied.
  --token <jwt>           A Kinde access token. Without --issuer it is decoded, not verified.
  --claims <file|json>    Token claims, as a JSON file or inline JSON.
  --acting-for-token <jwt>, --acting-for-claims <file|json>
                          The user an M2M agent acts for. Pass the agent with --token or --claims.
  --model <id>            The model the caller asks for. Defaults to the plan's first model.
  --max-output-tokens <n> The output limit the caller asks for.
  --issuer <url>          Your Kinde domain. With --audience, tokens are verified against its keys.
  --audience <aud>        The API audience registered in Kinde.
  --billing-plan <code>   A Kinde billing plan the caller subscribes to. Repeat for more.
  --entitlement <feature=max>
                          A Kinde billing entitlement limit. Repeat for more.
  Without --billing-plan or --entitlement, a policy that reads Kinde billing calls the
  Management API with KINDE_MANAGEMENT_CLIENT_ID and KINDE_MANAGEMENT_CLIENT_SECRET.

Both commands
  <policy>                A JSON file, or a JavaScript module whose default export is the policy.
  --json                  Prints JSON instead of text.

Environment: KINDE_ISSUER_URL and KINDE_AUDIENCE are used when --issuer and --audience are not passed.
`;

const REPEATABLE = new Set(["billing-plan", "entitlement"]);
const BOOLEAN = new Set(["json", "help"]);
const VALUE = new Set([
  "pricing",
  "token",
  "claims",
  "acting-for-token",
  "acting-for-claims",
  "model",
  "max-output-tokens",
  "issuer",
  "audience",
  "billing-plan",
  "entitlement",
]);

class UsageError extends Error {}

interface Parsed {
  positional: string[];
  flags: Record<string, string | undefined>;
  lists: Record<string, string[]>;
  booleans: Set<string>;
}

function parse(argv: string[]): Parsed {
  const out: Parsed = { positional: [], flags: {}, lists: {}, booleans: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h") {
      out.booleans.add("help");
      continue;
    }
    if (!arg.startsWith("--")) {
      out.positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (BOOLEAN.has(name)) {
      if (eq !== -1) throw new UsageError(`--${name} takes no value`);
      out.booleans.add(name);
      continue;
    }
    if (!VALUE.has(name)) throw new UsageError(`Unknown option --${name}`);
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (value === undefined || (eq === -1 && value.startsWith("--"))) throw new UsageError(`--${name} needs a value`);
    if (REPEATABLE.has(name)) (out.lists[name] ??= []).push(value);
    else if (out.flags[name] !== undefined) throw new UsageError(`--${name} was passed twice`);
    else out.flags[name] = value;
  }
  return out;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

async function loadModule(path: string, cwd: string): Promise<unknown> {
  const full = isAbsolute(path) ? path : resolvePath(cwd, path);
  if (/\.json$/i.test(full)) {
    let text: string;
    try {
      text = await readFile(full, "utf8");
    } catch {
      throw new UsageError(`Cannot read ${path}`);
    }
    try {
      return JSON.parse(text);
    } catch (error) {
      throw new UsageError(`${path} is not valid JSON: ${(error as Error).message}`);
    }
  }
  if (!/\.(c|m)?js$/i.test(full)) throw new UsageError(`${path} must be a .json, .js, .mjs or .cjs file`);
  let mod: Record<string, unknown>;
  try {
    mod = (await import(pathToFileURL(full).href)) as Record<string, unknown>;
  } catch (error) {
    throw new UsageError(`Cannot load ${path}: ${(error as Error).message}`);
  }
  const value = mod.default ?? mod.policy;
  return isRecord(value) && "default" in value && Object.keys(value).length === 1 ? value.default : value;
}

/** A JSON file, or inline JSON when the value starts with `{`. */
async function loadJson(value: string, cwd: string, flag: string): Promise<Record<string, unknown>> {
  const parsed = value.trimStart().startsWith("{")
    ? (() => {
        try {
          return JSON.parse(value) as unknown;
        } catch (error) {
          throw new UsageError(`--${flag} is not valid JSON: ${(error as Error).message}`);
        }
      })()
    : await loadModule(value, cwd);
  if (!isRecord(parsed)) throw new UsageError(`--${flag} must be a JSON object`);
  return parsed;
}

interface CheckResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

function lint(policy: unknown, pricing: unknown | undefined): CheckResult {
  const errors = validatePolicy(policy);
  const warnings: string[] = [];
  if (errors.length === 0) {
    const p = policy as AiPolicy;
    for (const [name, plan] of Object.entries(p.plans)) {
      if (!plan.budgets || plan.budgets.length === 0) warnings.push(`plan "${name}" has no budget, so its callers can spend without a limit`);
    }
    if (p.agents) {
      const agents = { default: p.agents.default, ...p.agents.clients };
      for (const [name, agent] of Object.entries(agents)) {
        if (agent && agent.models) {
          const known = new Set(policyModels(p));
          for (const m of agent.models) if (!known.has(m)) warnings.push(`agents.${name === "default" ? "default" : `clients.${name}`} allows ${m}, which no plan or grant allows, so no agent can use it`);
        }
      }
    }
    if (pricing !== undefined) {
      const models = policyNeedsPricing(p) ? policyModels(p) : [];
      errors.push(...validatePricing(pricing, models));
    } else if (policyNeedsPricing(p)) {
      warnings.push(`the policy has USD budgets, so createAiPolicy() needs a price for ${policyModels(p).join(", ")}. Pass --pricing to check them`);
    }
  }
  return { ok: errors.length === 0, errors, warnings };
}

async function check(args: Parsed, io: CliIo): Promise<number> {
  const [file, extra] = args.positional;
  if (!file || extra) throw new UsageError("check takes one policy file");
  const policy = await loadModule(file, io.cwd);
  const pricing = args.flags.pricing !== undefined ? await loadJson(args.flags.pricing, io.cwd, "pricing") : undefined;
  const result = lint(policy, pricing);
  if (args.booleans.has("json")) io.stdout(JSON.stringify(result, null, 2) + "\n");
  else {
    for (const e of result.errors) io.stdout(`error: ${e}\n`);
    for (const w of result.warnings) io.stdout(`warning: ${w}\n`);
    if (result.ok) {
      const p = policy as AiPolicy;
      const plans = Object.keys(p.plans).length;
      const grants = p.grants?.length ?? 0;
      io.stdout(`${file} is valid: ${plans} plan${plans === 1 ? "" : "s"}, ${grants} grant${grants === 1 ? "" : "s"}, ${p.agents ? "M2M agents allowed" : "M2M tokens refused"}.\n`);
    } else io.stdout(`${file} has ${result.errors.length} problem${result.errors.length === 1 ? "" : "s"}.\n`);
  }
  return result.ok ? 0 : 1;
}

/** Billing from the command line, so a policy that reads Kinde billing can be explained without calling Kinde. */
function staticEntitlements(plans: string[], entries: string[]): EntitlementsSource {
  const limits: Record<string, number | null> = {};
  for (const entry of entries) {
    const eq = entry.indexOf("=");
    const feature = eq === -1 ? "" : entry.slice(0, eq).trim();
    const raw = eq === -1 ? "" : entry.slice(eq + 1).trim();
    if (!feature) throw new UsageError(`--entitlement must be feature=max, got "${entry}"`);
    if (raw === "" || raw === "null") limits[feature] = null;
    else if (Number.isFinite(Number(raw))) limits[feature] = Number(raw);
    else throw new UsageError(`--entitlement ${feature} needs a number, got "${raw}"`);
  }
  return async ({ principal }): Promise<Entitlements> => ({ orgCode: principal.orgCode, plans, limits });
}

type Source = "token" | "claims";

async function explain(args: Parsed, io: CliIo): Promise<number> {
  const [file, extra] = args.positional;
  if (!file || extra) throw new UsageError("explain takes one policy file");
  const f = args.flags;
  if ((f.token === undefined) === (f.claims === undefined)) throw new UsageError("explain needs --token or --claims, and not both");
  if (f["acting-for-token"] !== undefined && f["acting-for-claims"] !== undefined) throw new UsageError("pass --acting-for-token or --acting-for-claims, not both");
  const maxOutput = f["max-output-tokens"];
  if (maxOutput !== undefined && !(Number.isInteger(Number(maxOutput)) && Number(maxOutput) > 0))
    throw new UsageError("--max-output-tokens must be a positive whole number");

  const loaded = await loadModule(file, io.cwd);
  const problems = validatePolicy(loaded);
  if (problems.length > 0) throw new PolicyConfigError(problems);
  const policy = loaded as AiPolicy;

  const issuer = f.issuer ?? io.env.KINDE_ISSUER_URL;
  const audienceRaw = f.audience ?? io.env.KINDE_AUDIENCE;
  if (f.issuer !== undefined && audienceRaw === undefined) throw new UsageError("--issuer needs --audience, so the token's audience is checked");
  const verifying = issuer !== undefined && audienceRaw !== undefined;
  const audience = audienceRaw?.includes(",") ? audienceRaw.split(",").map((a) => a.trim()) : audienceRaw;

  const plans = args.lists["billing-plan"] ?? [];
  const entries = args.lists.entitlement ?? [];
  let entitlements: EntitlementsSource | undefined;
  if (plans.length > 0 || entries.length > 0) entitlements = staticEntitlements(plans, entries);
  else if (policyUsesEntitlements(policy)) {
    const clientId = io.env.KINDE_MANAGEMENT_CLIENT_ID;
    const clientSecret = io.env.KINDE_MANAGEMENT_CLIENT_SECRET;
    if (!issuer || !clientId || !clientSecret)
      throw new UsageError(
        "The policy reads Kinde billing. Pass --billing-plan and --entitlement to try values, or set KINDE_ISSUER_URL, KINDE_MANAGEMENT_CLIENT_ID and KINDE_MANAGEMENT_CLIENT_SECRET to read them from Kinde",
      );
    entitlements = kindeManagementApi({ issuer, clientId, clientSecret, ...(io.fetch ? { fetch: io.fetch } : {}) });
  }

  // explain never reserves budget, so prices only have to satisfy the config check.
  const pricing: Pricing | undefined = policyNeedsPricing(policy) ? Object.fromEntries(policyModels(policy).map((m) => [m, { input: 0, output: 0 }])) : undefined;
  const ai = createAiPolicy({
    policy,
    ...(verifying ? { issuer: issuer!, audience: audience! } : {}),
    ...(pricing ? { pricing } : {}),
    ...(entitlements ? { entitlements } : {}),
  });

  const caller = async (token: string | undefined, claims: string | undefined, flag: string) => {
    if (claims !== undefined) return { input: { claims: await loadJson(claims, io.cwd, flag) }, source: "claims" as Source };
    if (verifying) return { input: { token: token! }, source: "token" as Source };
    let decoded: Record<string, unknown>;
    try {
      decoded = decodeJwt(token!) as Record<string, unknown>;
    } catch (error) {
      throw new UsageError(`--${flag} is not a JWT: ${(error as Error).message}`);
    }
    // The token stays in the input, so a policy that reads Kinde billing can use it.
    return { input: { claims: decoded, token: token! }, source: "token" as Source };
  };
  const main = await caller(f.token, f.claims, f.claims !== undefined ? "claims" : "token");
  const delegated =
    f["acting-for-token"] !== undefined || f["acting-for-claims"] !== undefined
      ? await caller(f["acting-for-token"], f["acting-for-claims"], f["acting-for-claims"] !== undefined ? "acting-for-claims" : "acting-for-token")
      : undefined;

  const input: DecideInput = { ...main.input, ...(delegated ? { actingFor: delegated.input } : {}) };
  const request = { ...(f.model !== undefined ? { model: f.model } : {}), ...(maxOutput !== undefined ? { maxOutputTokens: Number(maxOutput) } : {}) };
  const result = await ai.explain(input, request);

  const unverified = (source: Source) => (source === "token" ? "Decoded the token without verifying it. Pass --issuer and --audience to verify it." : "Used the claims passed on the command line.");
  const steps = result.steps.map((step) => {
    if (!step.endsWith("Used claims that the caller verified.")) return step;
    const source = step.startsWith("User: ") ? (delegated?.source ?? main.source) : main.source;
    return step.replace("Used claims that the caller verified.", unverified(source));
  });
  const explanation: Explanation = { decision: result.decision, steps };

  if (args.booleans.has("json")) io.stdout(JSON.stringify(explanation, null, 2) + "\n");
  else io.stdout(render(explanation));
  return result.decision.allowed ? 0 : 1;
}

function render({ decision, steps }: { decision: Decision; steps: string[] }): string {
  const lines: string[] = [];
  if (decision.allowed) {
    const who = `${decision.principal.type === "machine" ? "M2M client" : "user"} ${decision.principal.subject}`;
    lines.push(`Allowed ${decision.model} for ${who}${decision.actingFor ? ` acting for ${decision.actingFor.subject}` : ""}${decision.principal.orgCode ? ` in ${decision.principal.orgCode}` : ""}.`);
  } else lines.push(`Denied with ${decision.status} (${decision.reason}): ${decision.detail}`);
  lines.push("", "Steps:");
  steps.forEach((s, i) => lines.push(`  ${i + 1}. ${s}`));
  if (decision.allowed) {
    lines.push("", `Plan:              ${decision.plan}`);
    lines.push(`Models:            ${decision.models.join(", ")}`);
    lines.push(`Fallbacks:         ${decision.fallbacks.length > 0 ? decision.fallbacks.join(", ") : "none"}`);
    lines.push(`Max output tokens: ${decision.maxOutputTokens}`);
    if (decision.budgets.length === 0) lines.push("Budgets:           none");
    else {
      lines.push("Budgets:");
      for (const b of decision.budgets) {
        const limit = b.unit === "usd" ? `$${b.limit}` : `${b.limit} tokens`;
        lines.push(`  ${b.scope} ${b.id}: ${limit} a ${b.period}, resets ${b.resetsAt}`);
      }
    }
  }
  return lines.join("\n") + "\n";
}

/** Runs the CLI and returns its exit code: 0 for success, 1 for a problem or a denial, 2 for bad usage. */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  try {
    const [command, ...rest] = argv;
    if (!command || command === "help" || command === "--help" || command === "-h") {
      io.stdout(HELP);
      return command ? 0 : 2;
    }
    const args = parse(rest);
    if (args.booleans.has("help")) {
      io.stdout(HELP);
      return 0;
    }
    if (command === "check") return await check(args, io);
    if (command === "explain") return await explain(args, io);
    throw new UsageError(`Unknown command "${command}". Use check or explain`);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`kinde-ai-policy: ${error.message}\nRun kinde-ai-policy --help for usage.\n`);
      return 2;
    }
    if (error instanceof PolicyConfigError) {
      io.stderr(`${error.message}\n`);
      return 1;
    }
    io.stderr(`kinde-ai-policy: ${(error as Error).message ?? String(error)}\n`);
    return 1;
  }
}
