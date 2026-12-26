import { setTimeout as delay } from 'node:timers/promises';
import { connectBridge } from '../src/ipc.js';

function hwndFor(windowId) {
  let hash = 1000;
  for (const character of windowId) hash = ((hash * 31) + character.charCodeAt(0)) & 0x7fffffff;
  return hash || 1001;
}

export function launch(view, fail) {
  if (view.requestId === 'fail-resolved') return setImmediate(() => fail('LAUNCH_FAILED'));
  if (view.requestId === 'fail-throw') throw Error('synthetic launch failure');
  if (['silent', 'manual-probe'].includes(view.requestId)) return;
  setImmediate(async () => {
    let client;
    try {
      if (view.state !== 'opening') return;
      client = await connectBridge({ role: view.observer ? 'observer' : undefined });
      client.on('event', event => {
        if (event.viewId === view.viewId && event.event === 'detach') client.close();
      });
      await client.request('attach', { session: view.session.id, viewId: view.viewId,
        viewerPid: process.pid, cols: 80, rows: 24 });
      const result = await client.request('view-ready', { viewId: view.viewId });
      if (result.state !== 'attached') client.close();
    } catch (error) {
      client?.close();
      fail(error.code || 'LAUNCH_FAILED');
    }
  });
}

export async function windowOperation(view, focus = false) {
  if (focus) return { focused: true, reason: 'focused' };
  if (view.requestId === 'slow-focus') await delay(13000);
  return { hwnd: hwndFor(view.windowId), pid: process.pid, tabId: 'fixture-' + view.viewId };
}
