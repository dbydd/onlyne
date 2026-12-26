import { createTranslator } from '@onlyne/node-host/i18n';

const en = {
  'cli.usage': 'Run onlyne-mcp-server serve [config.json] or onlyne-mcp-server stdio [config.json] [role].',
  'startup.pending': 'The Onlyne board is starting.',
  'config.unreadable': 'Cannot read configuration file {path}.',
} as const;
const zh: Record<keyof typeof en, string> = {
  'cli.usage': '运行 onlyne-mcp-server serve [config.json] 或 onlyne-mcp-server stdio [config.json] [role]。',
  'startup.pending': 'Onlyne 看板正在启动。',
  'config.unreadable': '无法读取配置文件 {path}。',
};
export const t = createTranslator({ en, 'zh-CN': zh });
