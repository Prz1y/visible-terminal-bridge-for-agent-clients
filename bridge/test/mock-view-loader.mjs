import { register } from 'node:module';
import { isMainThread } from 'node:worker_threads';

// Test-only loader: the isolated broker still negotiates, starts its PTY and
// handles real clients. No production override or desktop process is needed.
if (isMainThread && process.argv[1]?.endsWith('broker.js')) register(import.meta.url);

export function resolve(specifier, context, nextResolve) {
  if (specifier === './windows-terminal.js' && context.parentURL?.endsWith('/src/views.js')) {
    return nextResolve(new URL('./mock-view-host.mjs', import.meta.url).href, context);
  }
  if (specifier === './session.js' && context.parentURL?.endsWith('/src/broker.js')) {
    return nextResolve(new URL('./view-session-fixture.mjs', import.meta.url).href, context);
  }
  if (specifier === './pty.js' && context.parentURL?.endsWith('/src/session.js')) {
    return nextResolve(new URL('./view-pty-fixture.mjs', import.meta.url).href, context);
  }
  return nextResolve(specifier, context);
}
