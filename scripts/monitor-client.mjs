import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const server = {
  command: process.execPath,
  args: ['--import', new URL('./monitor-env.mjs', import.meta.url).href,
    join(root, 'marketing-engine/mcp/backlinks-mcp.mjs'), '--monitor-only'],
};

export class MonitorClient {
  #id = 0;
  #child;
  #pending = new Map();
  #request(method, params = {}) {
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.close(); }, 85000);
      this.#pending.set(id, packet => {
        clearTimeout(timer);
        if (!packet?.result) return reject(Error('offline'));
        resolve(packet.result);
      });
      this.#child.stdin.write(JSON.stringify({ jsonrpc:'2.0', id, method, params }) + '\n');
    });
  }
  async status() {
    if (!this.#child) {
      const child = this.#child = spawn(server.command, server.args, {
        cwd: root, windowsHide: true, stdio:['pipe','pipe','ignore'],
      });
      const lost = () => { if (child === this.#child) this.close(); };
      child.on('error', lost).once('exit', lost);
      child.stdin.on('error', lost);
      createInterface({input:child.stdout}).on('line', line => {
        try {
          const msg = JSON.parse(line);
          this.#pending.get(msg.id)?.(msg);
          this.#pending.delete(msg.id);
        } catch { lost(); }
      });
      const hello = await this.#request('initialize', {protocolVersion:'2025-06-18',
        capabilities:{},clientInfo:{name:'backlink-watch',version:'1.0'}});
      if (hello.serverInfo.name !== 'backlink-monitor') throw Error('invalid_response');
      child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
      const { tools } = await this.#request('tools/list');
      if (tools.length !== 1 || tools[0].name !== 'backlinks_monitor' || !tools[0].annotations.readOnlyHint)
        throw Error('invalid_response');
    }
    const r = await this.#request('tools/call',{name:'backlinks_monitor',arguments:{}});
    if (r.isError) throw Error(r.content[0].text);
    if (!r.structuredContent?.engine) throw Error('invalid_response');
    return r.structuredContent;
  }
  close() {
    const child = this.#child;
    this.#child = undefined;
    for (const cb of this.#pending.values()) cb(null);
    this.#pending.clear();
    if (!child) return;
    child.stdin.end();
    const kill = setTimeout(() => child.kill(), 3000);
    kill.unref();
    child.once('exit', () => clearTimeout(kill));
  }
}
