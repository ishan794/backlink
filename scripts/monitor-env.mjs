// Loaded before the stdio MCP server. Keep local API credentials out of argv/config.
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
if (process.env.BACKLINK_MONITOR_LOCAL === '1' || process.argv.includes('--monitor-local')) {
  const file = new URL('../marketing-engine/.env', import.meta.url);
  const local = existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {};
  process.env.BACKLINK_ENGINE_URL = 'http://127.0.0.1:' + Number(process.env.PORT || local.PORT || 4000);
  process.env.MARKETING_API_KEY = process.env.MARKETING_API_KEY || local.MARKETING_API_KEY || '';
}
process.env.BACKLINK_MCP_TIMEOUT_MS = '15000';
process.env.BACKLINK_MCP_ACTOR = 'agent-monitor';
