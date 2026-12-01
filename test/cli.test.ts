import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startKindeTestkit, type RunningKindeTestkit } from "kinde-testkit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { AUDIENCE, ISSUER, MINI, OPUS, SONNET, policy, testkit } from "./fixtures.js";

const dir = mkdtempSync(join(tmpdir(), "kinde-ai-policy-cli-"));
const file = (name: string, content: unknown) => {
  const path = join(dir, name);
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  return path;
};
const POLICY = file("policy.json", policy);
const PRICING = { [MINI]: { input: 0.25, output: 2 }, [SONNET]: { input: 3, output: 15 }, [OPUS]: { input: 15, output: 75 } };

async function cli(argv: string[], env: Record<string, string> = {}) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, { stdout: (t) => (stdout += t), stderr: (t) => (stderr += t), env, cwd: dir });
  return { code, stdout, stderr };
}

const userToken = (plan?: string, extra: Record<string, unknown> = {}) =>
  testkit.token({ subject: "kp_alice", organizationCode: "org_acme", ...(plan ? { featureFlags: { plan: { t: "s", v: plan } } } : {}), ...extra });

describe("kinde-ai-policy check", () => {
  it("passes a valid policy and warns when USD budgets have no prices to check", async () => {
    const { code, stdout } = await cli(["check", "policy.json"]);
    expect(code).toBe(0);
    expect(stdout).toContain("policy.json is valid: 2 plans, 2 grants, M2M agents allowed.");
    expect(stdout).toContain("warning: the policy has USD budgets, so createAiPolicy() needs a price for");
  });

  it("checks prices with --pricing, and fails when a model has none", async () => {
    expect(await cli(["check", POLICY, "--pricing", file("pricing.json", PRICING)])).toMatchObject({ code: 0 });
    const { [OPUS]: _, ...missing } = PRICING;
    const { code, stdout } = await cli(["check", POLICY, `--pricing=${file("missing.json", missing)}`]);
    expect(code).toBe(1);
    expect(stdout).toContain(`error: pricing has no price for "${OPUS}"`);
  });

  it("lists every problem in an invalid policy and exits 1", async () => {
    const broken = file("broken.json", { plan: { fallback: "gold" }, plans: { free: { models: [], maxOutputTokens: 0 } } });
    const { code, stdout } = await cli(["check", broken]);
    expect(code).toBe(1);
    expect(stdout).toContain("error: plan.fallback must name a plan in plans");
    expect(stdout).toMatch(/has \d+ problems\./);
  });

  it("prints JSON with --json", async () => {
    const { code, stdout } = await cli(["check", POLICY, "--json"]);
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ ok: true, errors: [] });
  });

  it("warns about a plan with no budget and an agent model no plan allows", async () => {
    const path = file("loose.json", {
      plan: { fallback: "free" },
      plans: { free: { models: [MINI], maxOutputTokens: 1024 } },
      agents: { default: { models: [SONNET] } },
    });
    const { code, stdout } = await cli(["check", path]);
    expect(code).toBe(0);
    expect(stdout).toContain('warning: plan "free" has no budget');
    expect(stdout).toContain(`warning: agents.default allows ${SONNET}, which no plan or grant allows`);
  });

  it("loads a policy from a JavaScript module", async () => {
    const path = file("policy.mjs", `export default ${JSON.stringify(policy)};`);
    expect((await cli(["check", path])).code).toBe(0);
  });
});

describe("kinde-ai-policy explain", () => {
  let running: RunningKindeTestkit;
  beforeAll(async () => {
    running = await startKindeTestkit({ audience: AUDIENCE, port: 0 });
  });
  afterAll(() => running?.close());

  it("decodes a token without --issuer and says it was not verified", async () => {
    const { code, stdout } = await cli(["explain", POLICY, "--token", await userToken("pro")]);
    expect(code).toBe(0);
    expect(stdout).toContain(`Allowed ${SONNET} for user kp_alice in org_acme.`);
    expect(stdout).toContain("1. Decoded the token without verifying it. Pass --issuer and --audience to verify it.");
    expect(stdout).toContain('Plan "pro" comes from feature flag "plan".');
    expect(stdout).toContain(`Fallbacks:         ${MINI}`);
    expect(stdout).toContain("org org_acme: $100 a month");
  });

  it("verifies the token against the issuer's keys with --issuer and --audience", async () => {
    const token = await running.testkit.token({ subject: "kp_bob", organizationCode: "org_acme" });
    const ok = await cli(["explain", POLICY, "--token", token, "--issuer", running.issuer, "--audience", AUDIENCE]);
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain("1. Verified the access token.");

    // The fixture token is signed by a different testkit, so this issuer's keys reject it.
    const other = await cli(["explain", POLICY, "--token", await userToken("pro")], { KINDE_ISSUER_URL: running.issuer, KINDE_AUDIENCE: AUDIENCE });
    expect(other.code).toBe(1);
    expect(other.stdout).toContain("Denied with 401 (unauthenticated): The access token is not valid");
  });

  it("explains a denial and exits 1", async () => {
    const { code, stdout } = await cli(["explain", POLICY, "--token", await userToken(), "--model", SONNET]);
    expect(code).toBe(1);
    expect(stdout).toContain(`Denied with 403 (model_not_allowed): ${SONNET} is not allowed on plan "free".`);
  });

  it("takes claims as inline JSON or a file, and prints JSON with --json", async () => {
    const claims = { sub: "kp_carol", org_code: "org_acme", permissions: ["ai:premium-models"] };
    const inline = await cli(["explain", POLICY, "--claims", JSON.stringify(claims), "--model", OPUS, "--max-output-tokens", "500", "--json"]);
    expect(inline.code).toBe(0);
    const parsed = JSON.parse(inline.stdout);
    expect(parsed.decision).toMatchObject({ allowed: true, model: OPUS, maxOutputTokens: 500 });
    expect(parsed.steps[0]).toBe("Used the claims passed on the command line.");
    expect((await cli(["explain", POLICY, "--claims", file("claims.json", claims)])).code).toBe(0);
  });

  it("explains an agent acting for a user", async () => {
    const agent = await testkit.m2mToken({ clientId: "support_agent", organizationCode: "org_acme" });
    const { code, stdout } = await cli(["explain", POLICY, "--token", agent, "--acting-for-token", await userToken("pro")]);
    expect(code).toBe(0);
    expect(stdout).toContain("Allowed");
    expect(stdout).toContain("for M2M client support_agent acting for kp_alice in org_acme.");
    expect(stdout).toContain("User: Decoded the token without verifying it.");
  });

  it("takes Kinde billing from --billing-plan and --entitlement", async () => {
    const billed = file("billed.json", {
      plan: { from: [{ billing: true }], fallback: "free" },
      plans: { free: { models: [MINI], maxOutputTokens: 1024 }, pro: { models: [SONNET, MINI], maxOutputTokens: 4096 } },
      entitlements: { "ai-output": "maxOutputTokens" },
    });
    const { code, stdout } = await cli(["explain", billed, "--token", await userToken(), "--billing-plan", "pro", "--entitlement", "ai-output=2048"]);
    expect(code).toBe(0);
    expect(stdout).toContain('Plan "pro" comes from Kinde billing.');
    expect(stdout).toContain("Max output tokens: 2048");

    const none = await cli(["explain", billed, "--token", await userToken()]);
    expect(none.code).toBe(2);
    expect(none.stderr).toContain("The policy reads Kinde billing. Pass --billing-plan and --entitlement");
  });

  it("exits 2 with a usage message for bad arguments", async () => {
    expect(await cli(["explain", POLICY])).toMatchObject({ code: 2, stderr: expect.stringContaining("explain needs --token or --claims") });
    expect(await cli(["check", POLICY, "--nope"])).toMatchObject({ code: 2, stderr: expect.stringContaining("Unknown option --nope") });
    expect(await cli(["lint", POLICY])).toMatchObject({ code: 2, stderr: expect.stringContaining('Unknown command "lint"') });
    expect(await cli(["explain", POLICY, "--token", "not-a-jwt"])).toMatchObject({ code: 2, stderr: expect.stringContaining("--token is not a JWT") });
    expect(await cli(["check", "absent.json"])).toMatchObject({ code: 2, stderr: expect.stringContaining("Cannot read absent.json") });
    expect(await cli(["explain", POLICY, "--claims", "{}", "--issuer", ISSUER])).toMatchObject({ code: 2, stderr: expect.stringContaining("--issuer needs --audience") });
    expect(await cli([])).toMatchObject({ code: 2, stdout: expect.stringContaining("Usage:") });
    expect(await cli(["--help"])).toMatchObject({ code: 0 });
  });
});
