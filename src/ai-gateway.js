/**
 * AI Gateway Handler — Proxies /ai/* routes to MCP API Gateway
 * Provides: models, chat, tools, compose, route, capabilities, health, metrics, osint, waf
 * When MCP_API_GATEWAY_URL is not configured, returns local endpoint catalog
 */
import { applyResponseSecurity } from './security.js';
import { setVaryEncoding } from './http-cache.js';
import { error as apiError, readBounded } from './api-util.js';
import { handleAbilities } from './abilities.js';

/** Proxied AI bodies stay under this cap. The WAF inspects a smaller prefix. */
const AI_PROXY_BODY_CAP = 1024 * 1024;

/** @param {Request} request */
/** @param {object} env */
export async function handleAiGateway(request, env) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  
  // API Gateway URL (configured via MCP_API_GATEWAY_URL env var)
  const gatewayUrl = env.MCP_API_GATEWAY_URL || "";
  const apiKey = env.HTP_AI_API_KEY || "";
  
  // If no gateway URL configured, return local endpoint catalog immediately.
  // /ai/capabilities and /ai/health answer from the Worker ability catalog.
  if (!gatewayUrl) {
    const sub = url.pathname.replace(/^\/ai\/?/, "").replace(/\/+$/, "");
    if (method === "GET" && (sub === "capabilities" || sub === "health")) {
      const internalPath = sub === "health" ? "/api/abilities/health" : "/api/abilities";
      const internal = new Request(new URL(internalPath, url.origin), { method: "GET" });
      return applyResponseSecurity(handleAbilities(internal, env), request, env);
    }
    return applyResponseSecurity(
      new Response(JSON.stringify({
        status: "local",
        gateway: "htp.sh/ai",
        message: "MCP API Gateway not configured — running in local mode",
        endpoints: {
          models: "/ai/models",
          chat: "/chat/api/ask",
          tools: "/ai/tools",
          compose: "/ai/compose",
          route: "/ai/route",
          capabilities: "/ai/capabilities",
          abilities: "/api/abilities",
          health: "/ai/health",
          metrics: "/ai/metrics",
          vitals: "/api/vitals",
          mcp_resources: "/ai/mcp/resources",
          mcp_read: "/ai/mcp/resources/read"
        },
        note: "Set MCP_API_GATEWAY_URL to enable proxy to MCP stack"
      }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "X-AI-Gateway": "htp.sh/ai",
          "X-Gateway-Source": "local-catalog"
        }
      }),
      request,
      env
    );
  }
  
  // Map /ai/* to API Gateway endpoints
  const path = url.pathname.replace(/^\/ai/, "") || "/";
  const gatewayPath = `/api${path}`;
  
  // Build target URL
  const targetUrl = new URL(gatewayPath, gatewayUrl);
  targetUrl.search = url.search;
  
  // Prepare headers
  const headers = new Headers(request.headers);
  headers.set("Host", new URL(gatewayUrl).host);
  if (apiKey) {
    headers.set("Authorization", `Bearer ${apiKey}`);
  }
  // Remove hop-by-hop headers
  headers.delete("connection");
  headers.delete("upgrade");
  headers.delete("cookie");
  headers.delete("cookie2");
  
  // Clone request for proxying
  let body = null;
  if (method !== "GET" && method !== "HEAD" && request.body) {
    body = await readBounded(request, AI_PROXY_BODY_CAP);
    if (body == null) {
      return applyResponseSecurity(
        apiError(413, "body_too_large", "AI gateway body exceeds 1 MiB"),
        request,
        env,
      );
    }
  }
  
  const proxyRequest = new Request(targetUrl, {
    method,
    headers,
    body,
    redirect: "manual",
  });
  
  try {
    const response = await fetch(proxyRequest);
    
    // Clone response to modify headers
    const responseHeaders = new Headers(response.headers);
    responseHeaders.set("X-AI-Gateway", "htp.sh/ai");
    responseHeaders.set("X-Gateway-Source", "mcp-proxy");
    setVaryEncoding(responseHeaders);
    
    // Apply security headers
    const secured = applyResponseSecurity(
      new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
      }),
      request,
      env
    );
    
    return secured;
    
  } catch (error) {
    console.error("[AI Gateway] Proxy error:", error);
    
    // Return fallback response with local status
    const fallback = new Response(JSON.stringify({
      error: "AI Gateway unavailable",
      message: "Could not connect to MCP API Gateway",
      fallback: true,
      endpoints: {
        models: "/ai/models",
        chat: "/ai/chat",
        tools: "/ai/tools",
        compose: "/ai/compose",
        route: "/ai/route",
        capabilities: "/ai/capabilities",
        health: "/ai/health",
        metrics: "/ai/metrics",
        mcp_resources: "/ai/mcp/resources",
        mcp_read: "/ai/mcp/resources/read"
      },
      configured_gateway: gatewayUrl
    }), {
      status: 503,
      headers: {
        "Content-Type": "application/json",
        "X-AI-Gateway": "htp.sh/ai",
        "X-Gateway-Source": "fallback"
      }
    });
    
    return applyResponseSecurity(fallback, request, env);
  }
}

/** Health check for AI Gateway itself */
export async function handleAiGatewayHealth(request, env) {
  const gatewayUrl = env.MCP_API_GATEWAY_URL || "";
  
  if (!gatewayUrl) {
    return new Response(JSON.stringify({
      status: "local",
      gateway: "htp.sh/ai",
      proxy: "not configured",
      message: "MCP_API_GATEWAY_URL not set — running in local mode"
    }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }
  
  try {
    const resp = await fetch(`${gatewayUrl}/health`, { 
      method: "GET",
      headers: { "Accept": "application/json" }
    });
    
    if (resp.ok) {
      const data = await resp.json();
      return new Response(JSON.stringify({
        ...data,
        gateway: "htp.sh/ai",
        proxy: "connected"
      }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
  } catch (e) {
    // Fallback
  }
  
  return new Response(JSON.stringify({
    status: "degraded",
    gateway: "htp.sh/ai",
    proxy: "disconnected",
    message: "MCP API Gateway not reachable"
  }), {
    status: 503,
    headers: { "Content-Type": "application/json" }
  });
}