import { once } from 'node:events';
import { createServer } from 'node:http';

export function releaseTransport(origin) {
  return (url, { signal }) => {
    const target = new URL(url);
    return fetch(origin + '/' + target.hostname + target.pathname + target.search, { signal, redirect: 'error' });
  };
}

export async function startReleaseService(t) {
  const routes = new Map();
  const requests = [];
  const server = createServer((request, response) => {
    const url = 'https://' + request.url.slice(1);
    requests.push(url);
    const route = routes.get(url);
    if (!route) return response.writeHead(404).end();
    if (typeof route === 'function') return route(response);
    response.writeHead(route.status ?? 200, route.headers);
    response.end(route.body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const origin = 'http://127.0.0.1:' + server.address().port;
  return { routes, requests, origin, fetchImpl: releaseTransport(origin) };
}
