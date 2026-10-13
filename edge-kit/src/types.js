/**
 * Shared type aliases for the edge kit, as JSDoc typedefs so the runtime
 * stays plain JavaScript and no build step is required.
 *
 * @module edge-kit/types
 */

export {};

/**
 * A Workers binding — Cloudflare's static-assets `ASSETS` binding, KV, R2, a
 * Durable Object stub, or any service binding. Only the part this kit actually
 * touches is declared, so a real binding satisfies it structurally.
 *
 * @typedef {{ fetch: (input: RequestInfo|URL, init?: RequestInit) => Promise<Response> }} EdgeFetcher
 */

/**
 * The Worker `env` object.
 *
 * This is deliberately NOT `Record<string,string>`: wrangler vars and secrets
 * are strings, but the same object also carries bindings, and the optimizer
 * reads `env.ASSETS` to inline stylesheets, scripts and images. Typing env as
 * `Record<string,string>` would both be a lie and force every caller with a
 * binding to cast.
 *
 * @typedef {{ ASSETS?: EdgeFetcher, [binding: string]: any }} Env
 */

/**
 * The object a handler is expected to export, with the kit's middleware
 * already wrapped around it. See docs/INTEGRATION.md.
 *
 * @callback EdgeHandler
 * @param {Request} request
 * @param {Env} env
 * @param {{ ASSETS?: EdgeFetcher }} [ctx]
 * @returns {Promise<Response>|Response}
 */
