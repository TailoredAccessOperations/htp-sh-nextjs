console.log('[setup] Loading node-fetch...');
import fetch, { Headers, Request, Response } from 'node-fetch';
console.log('[setup] node-fetch imported, setting global fetch');
global.fetch = fetch;
global.Headers = Headers;
global.Request = Request;
global.Response = Response;
