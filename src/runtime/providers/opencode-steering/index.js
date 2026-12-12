import { Socket } from 'node:net';
import { pathToFileURL } from 'node:url';
import { authorizeNativeTool } from './permissions.js';

// Loaded inside Cuppet's private OpenCode server. This uses OpenCode's own inbox
// API, so guidance reaches the active agent even when it is not calling tools.
export default {
  id: 'cuppet-steering',
  async setup(ctx) {
    const { session, options } = ctx;
    const socket = new Socket();
    socket.setEncoding('utf8');
    const requests = new Map();
    let sequence = 0;
    const nativeMasking = Boolean(options.nativeTools?.length && typeof ctx.tool?.transform === 'function' && typeof ctx.tool?.list === 'function');
    let buffer = '';
    let ready;
    let fail;
    const registered = new Promise((resolve, reject) => { ready = resolve; fail = reject; });
    let timer;
    const write = (message) => { if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`); };
    socket.on('connect', () => write({ id: 'hello', method: 'hello', token: options.token }));
    socket.on('error', fail);
    socket.on('close', () => {
      clearTimeout(timer);
      const error = new Error('Cuppet steering connection closed');
      fail(error);
      for (const request of requests.values()) request.reject(error);
      requests.clear();
    });
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > 40 * 1024 * 1024) { socket.destroy(); return; }
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message;
        try { message = JSON.parse(line); } catch { socket.destroy(); return; }
        if (message.id === 'hello') {
          if (message.error) { fail(new Error(message.error.message)); socket.destroy(); return; }
          write({ id: 'register', method: 'steering/register', params: { nativeMasking } });
        } else if (message.id === 'register') {
          clearTimeout(timer);
          if (message.error) { fail(new Error(message.error.message)); socket.destroy(); return; }
          ready();
        } else if (message.method === 'native/catalog') {
          // OpenCode can finish session/new while MCP discovery is still running.
          // A tool list read observes the same registry as the next model request.
          void waitForCatalog(ctx, message.params.name, socket).then(
            () => write({ id: message.id, result: { accepted: true } }),
            error => write({ id: message.id, error: { message: error.message } }),
          );
        } else if (requests.has(message.id)) {
          const request = requests.get(message.id);
          requests.delete(message.id);
          if (message.error) request.reject(new Error(message.error.message));
          else request.resolve(message.result);
        } else if (message.method === 'session.steer') {
          const { sessionId, text, attachments = [] } = message.params;
          const files = attachments.flatMap((attachment) => {
            const uri = attachment.dataUrl || (attachment.path ? pathToFileURL(attachment.path).href : '');
            return uri ? [{ uri, name: attachment.name }] : [];
          });
          void session.prompt({ sessionID: sessionId, text, files, delivery: 'steer' }).then(
            () => write({ id: message.id, result: { accepted: true } }),
            (error) => write({ id: message.id, error: { message: String(error?.message ?? error).slice(0, 1000) } }),
          );
        }
      }
    });
    // Advertise the capability only after installing the transformation.
    // A failed setup must never cause the host to remove the original catalog.
    if (nativeMasking) {
      await ctx.tool.transform(editor => {
        // MCP registration and refresh can race plugin setup. Replay these
        // removals on every catalog rebuild, including the cold first turn.
        for (const name of options.hiddenTools) editor.remove(`cuppet-runtime_${name}`);
        for (const name of options.nativeTools) {
          editor.update(name, tool => {
            // Keep the provider's original input schema, description and options.
            tool.execute = async (args, context) => {
              const { signal, sessionID } = context;
              signal?.throwIfAborted();
              const permission = await authorizeNativeTool(ctx, name, args, context);
              signal?.throwIfAborted();
              if (socket.destroyed) throw new Error('Cuppet native tool bridge closed.');
              const id = `native_${++sequence}`;
              const abort = () => {
                write({ id, method: 'native/cancel' });
                requests.get(id)?.reject(signal.reason);
                requests.delete(id);
              };
              try {
                const result = await new Promise((resolve, reject) => {
                  requests.set(id, { resolve, reject });
                  signal?.addEventListener('abort', abort, { once: true });
                  write({ id, method: 'native/call', params: { sessionId: sessionID, tool: name, args, permission } });
                });
                if (result?.success !== true) throw new Error(result?.output || `Cuppet ${name} failed.`);
                let output = result.nativeOutput;
                // OpenCode v2 uses class instances for the two paged read
                // variants. JSON over the socket loses their prototypes.
                if (name === 'read' && output?.type !== 'file') {
                  const members = tool.output?.members ?? [];
                  const Page = members.find(member => member.fields?.type?.ast?.literal === output.type)
                    ?? members[output.type === 'text-page' ? 1 : 2];
                  if (Page) output = new Page(output);
                }
                return { content: result.output, output, metadata: result.metadata };
              } finally {
                requests.delete(id);
                signal?.removeEventListener('abort', abort);
              }
            };
          });
        }
      });
    }
    timer = setTimeout(() => { fail(new Error('Cuppet steering connection timed out')); socket.destroy(); }, 10_000);
    socket.connect(options.endpoint);
    await registered;
    return () => socket.destroy();
  },
};

async function waitForCatalog(ctx, name, socket) {
  const deadline = Date.now() + 5_000;
  while (!socket.destroyed && Date.now() < deadline) {
    if ((await ctx.tool.list()).some(tool => tool.id === `cuppet-runtime_${name}`)) return;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error('OpenCode did not load the Cuppet tool catalog.');
}
