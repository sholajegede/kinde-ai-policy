import type { GatewayAdapter } from "./adapter.js";
import { attributionId, chatCompletionsAdapter, readOpenAIUsage, type ChatCompletionsOptions } from "./chat-completions.js";

export interface CloudflareOptions extends Omit<ChatCompletionsOptions, "baseUrl" | "apiKey" | "sendUser"> {
  accountId: string;
  /** A Cloudflare API token with Workers AI Read, for Cloudflare's REST API, and for an authenticated gateway. */
  apiToken: string;
  /** The AI Gateway to route through. Defaults to `default`. */
  gatewayId?: string;
  /**
   * A provider's own API key, for third-party models through the `/compat` endpoint without unified billing.
   * Not needed for Workers AI models or with unified billing.
   */
  providerKey?: string;
  /** Sends `plan`, `org` and `user` (or `agent`) in `cf-aig-metadata`, for dynamic routes, spend limits and logs. Defaults to true. */
  sendMetadata?: boolean;
}

/**
 * Cloudflare AI Gateway. Most models go to Cloudflare's OpenAI-compatible REST endpoint, routed through your gateway
 * with `cf-aig-gateway-id`. A `dynamic/<route>` model goes to the gateway's `/compat` endpoint, where dynamic routes run.
 * Dynamic routes are experimental: tested offline, not yet through a real route.
 * Cloudflare has no per-request fallback field: fallbacks and plan-based routing belong in a dynamic route, which
 * can read the metadata this adapter sends.
 */
export function cloudflare(options: CloudflareOptions): GatewayAdapter {
  const gatewayId = options.gatewayId ?? "default";
  const base = chatCompletionsAdapter("cloudflare", options);
  return {
    name: "cloudflare",
    render(input) {
      const rendered = base.render(input);
      const headers: Record<string, string> = { ...rendered.headers };
      const dynamic = input.model.startsWith("dynamic/");
      let url: string;
      if (dynamic) {
        url = `https://gateway.ai.cloudflare.com/v1/${options.accountId}/${gatewayId}/compat/chat/completions`;
        headers["cf-aig-authorization"] = `Bearer ${options.apiToken}`;
        if (options.providerKey) headers.authorization = `Bearer ${options.providerKey}`;
      } else {
        url = `https://api.cloudflare.com/client/v4/accounts/${options.accountId}/ai/v1/chat/completions`;
        headers.authorization = `Bearer ${options.apiToken}`;
        headers["cf-aig-gateway-id"] = gatewayId;
      }
      if (options.sendMetadata !== false) {
        // Cloudflare keeps the first five flat entries, and reserves keys that start with "cf.".
        const a = input.decision.attribution;
        const id = attributionId(input);
        headers["cf-aig-metadata"] = JSON.stringify({
          plan: a.plan,
          ...(a.org ? { org: a.org } : {}),
          ...(a.user ? { user: a.user } : {}),
          ...(a.agent ? { agent: a.agent } : {}),
          ...(id && !a.user && !a.agent ? { user: id } : {}),
        });
      }
      return { ...rendered, url, headers };
    },
    // Cloudflare's response carries token counts, and Workers AI neurons, but no USD cost, so USD budgets use your pricing.
    readUsage: (response) => readOpenAIUsage(response),
  };
}
