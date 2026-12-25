import { appendFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import { setViewHost } from '../src/views.js';
import { endpoint, JsonPeer, operatorPath } from '../src/ipc.js';
import { protocol } from '../src/protocol.js';

function hwndFor(windowId) {
  let hash = 1000;
  for (let i = 0; i < windowId.length; i++) hash = ((hash * 31) + windowId.charCodeAt(i)) & 0x7fffffff;
  return hash || 1001;
}

if (process.argv[1]?.endsWith('broker.js')) {
  let launches = 0;
  const mode = process.env.VTB_TEST_VIEW_MODE || 'attach';
  const logPath = process.env.VTB_TEST_VIEW_LOG;

  setViewHost({
    launch(view, fail) {
      launches += 1;
      if (logPath) {
        appendFileSync(logPath, JSON.stringify({
          launch: launches,
          sessionId: view.session.id,
          viewId: view.viewId,
          kind: view.kind,
          readOnly: view.readOnly,
          requestId: view.requestId,
          autoTakeover: view.autoTakeover,
          windowId: view.windowId,
        }) + '\n');
      }
      if (mode === 'fail-resolved') {
        setImmediate(() => fail('LAUNCH_FAILED'));
        return;
      }
      if (mode === 'fail-timeout') {
        setImmediate(() => fail('ATTACH_TIMEOUT'));
        return;
      }
      if (mode === 'fail-once-then-attach' && launches === 1) {
        setImmediate(() => fail('LAUNCH_FAILED'));
        return;
      }
      setImmediate(async () => {
        try {
          const cred = JSON.parse(await fs.readFile(operatorPath, 'utf8'));
          const socket = net.createConnection(endpoint);
          socket.unref();
          const peer = new JsonPeer(socket);
          const pending = new Map();
          let nextId = 0;
          const send = (method, params) => new Promise((resolve, reject) => {
            const id = ++nextId;
            pending.set(id, { resolve, reject });
            if (!peer.send({ id, method, params })) {
              pending.delete(id);
              reject(new Error('DISCONNECTED'));
            }
          });
          peer.on('message', message => {
            if (message.event === 'detach') {
              peer.close();
              return;
            }
            if (message.event) return;
            const entry = pending.get(message.id);
            if (!entry) return;
            pending.delete(message.id);
            if (message.error) entry.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
            else entry.resolve(message.result);
          });
          peer.on('closed', () => {
            for (const entry of pending.values()) entry.reject(new Error('CLOSED'));
            pending.clear();
          });
          await new Promise((resolve, reject) => {
            socket.once('connect', resolve);
            socket.once('error', reject);
          });
          await send('hello', {
            minProtocol: protocol,
            maxProtocol: protocol,
            principalId: cred.principalId,
            token: cred.token,
            role: view.readOnly ? 'observer' : 'human',
          });
          await send('attach', {
            session: view.session.id,
            viewId: view.viewId,
            viewerPid: process.pid,
            cols: 80,
            rows: 24,
          });
          await send('view-ready', { viewId: view.viewId });
        } catch {
          fail('LAUNCH_FAILED');
        }
      });
    },
    async windowOperation(view, focus = false) {
      if (focus) return { focused: true, reason: 'focused' };
      return { hwnd: hwndFor(view.windowId), pid: process.pid, tabId: 'mock-' + view.viewId };
    },
  });
}
