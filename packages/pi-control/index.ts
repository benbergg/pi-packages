import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { registerControlCommands } from './src/ui/commands.ts';
import { registerControlServer } from './src/core/server.ts';
import { registerControlTool } from './src/tool/control-tool.ts';
export default function register(pi: ExtensionAPI) {
  registerControlServer(pi);
  const monitor = registerControlTool(pi);
  registerControlCommands(pi, monitor);
}
