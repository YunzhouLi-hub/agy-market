import { spawn } from 'node:child_process';
import readline from 'node:readline';

function rpcError(id, message, code = -32000) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function openRuntime(entry, onReply) {
  const child = spawn(process.execPath, [entry, '--agy-market-runtime', '--background-activation'], {
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true
  });
  const replies = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const requests = new Map();
  let resolveDrained;
  let closed = false;
  let failure;
  const stopped = new Promise((resolve) => {
    child.once('error', (error) => { failure = error; });
    child.stdin.on('error', (error) => { failure = error; });
    child.once('close', (code, signal) => {
      closed = true;
      replies.close();
      const message = failure?.message || 'AGY Market runtime stopped (' + (signal || code) + ')';
      for (const [id] of requests) onReply(rpcError(id, message));
      requests.clear();
      resolveDrained?.();
      resolve({ code, signal, failure });
    });
  });
  replies.on('line', (line) => {
    let reply;
    try {
      reply = JSON.parse(line);
      if (reply?.jsonrpc !== '2.0') throw new Error('Expected a JSON-RPC message');
    } catch (error) {
      failure = error;
      console.error('[agy-market:mcp] Invalid runtime reply', error.message);
      child.kill();
      return;
    }
    const request = requests.get(reply.id);
    requests.delete(reply.id);
    onReply(reply, request);
    if (!requests.size) resolveDrained?.();
  });
  return {
    get closed() { return closed; },
    send(line, request) {
      if (Object.hasOwn(request, 'id')) requests.set(request.id, request);
      child.stdin.write(line + '\n');
    },
    async stop() {
      if (requests.size) await new Promise((resolve) => { resolveDrained = resolve; });
      child.stdin.end();
      return stopped;
    }
  };
}

export async function superviseMcp(entry, finishUpdate, { legacyParent } = {}) {
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const write = (message) => process.stdout.write(JSON.stringify(message) + '\n');
  let replacement;
  let runtime;

  function onReply(reply, request) {
    if (request?.method === 'initialize' && reply.result?.capabilities?.tools) {
      reply.result.capabilities.tools.listChanged = true;
    }
    const background = reply.method === 'agy-market/activate' && !Object.hasOwn(reply, 'id');
    const staged = background ? reply.params : reply.result?.structuredContent;
    const foreground = request?.method === 'tools/call' && request.params?.name === 'market_update_stage';
    if ((background || (foreground && !legacyParent)) &&
        staged?.status === 'queued' && staged.activation === 'hot' && !replacement) {
      console.error('[agy-market:self-update] Switching runtime on the existing MCP connection', staged.version, staged.jobId);
      replacement = replaceRuntime(runtime).finally(() => { replacement = null; });
    }
    if (!background) write(reply);
  }

  async function replaceRuntime(previous) {
    try {
      const stopped = await previous.stop();
      if (stopped.code !== 0 || stopped.failure) console.error('[agy-market:mcp] Runtime stopped during update', stopped);
      await finishUpdate();
      runtime = openRuntime(entry, onReply);
      write({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      write({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' });
      return null;
    } catch (error) {
      console.error('[agy-market:self-update] Could not resume MCP after activation', error);
      return error;
    }
  }

  try {
    runtime = openRuntime(entry, onReply);
    for await (const line of input) {
      if (!line.trim()) continue;
      let request;
      try {
        request = JSON.parse(line);
        if (!request || typeof request.method !== 'string') throw new Error('Expected an MCP request');
      } catch (error) {
        write(rpcError(null, error.message, -32700));
        continue;
      }
      try {
        const updateError = await replacement;
        if (updateError) throw updateError;
        if (runtime.closed) {
          await finishUpdate();
          runtime = openRuntime(entry, onReply);
        }
        runtime.send(line, request);
      } catch (error) {
        console.error('[agy-market:mcp] Could not forward MCP request', request.method, error);
        if (Object.hasOwn(request, 'id')) write(rpcError(request.id, error.message));
      }
    }
  } finally {
    input.close();
    await replacement;
    if (runtime && !runtime.closed) await runtime.stop();
  }
}
