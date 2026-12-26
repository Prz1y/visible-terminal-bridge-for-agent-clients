import { TerminalSession as NativeSession } from '../src/session.js';

export { validateSize } from '../src/session.js';

export class TerminalSession extends NativeSession {
  async start(options) {
    if (options.args.includes('VTB_SLOW_FINAL_FLUSH')) {
      const write = this.terminal.write.bind(this.terminal);
      this.terminal.write = (data, callback) => write(data, () => setTimeout(callback, 1500));
    }
    return super.start(options);
  }
}
