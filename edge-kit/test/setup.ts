/**
 * test/setup.ts — pin the Fetch primitives to node-fetch.
 *
 * workerd ships its own Request/Response/Headers and native web streams.
 * Node ships undici's. The WAF and optimizer both branch on which runtime they
 * are in (readBounded() handles `getReader` and arrayBuffer-only bodies), so
 * the tests deliberately exercise the *node-fetch* path: it is the stricter of
 * the two, and code that passes here passes in workerd.
 */
import fetch, { Headers, Request, Response, FormData, Blob } from 'node-fetch';

global.fetch = fetch as unknown as typeof globalThis.fetch;
global.Headers = Headers as unknown as typeof globalThis.Headers;
global.Request = Request as unknown as typeof globalThis.Request;
global.Response = Response as unknown as typeof globalThis.Response;
global.FormData = FormData as unknown as typeof globalThis.FormData;
global.Blob = Blob as unknown as typeof globalThis.Blob;
