import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { registerControlCommands } from './src/control-commands.ts';
import { registerControlServer } from './src/control-server.ts';
import { registerControlTool } from './src/control-tool.ts';
export default function register(pi: ExtensionAPI) {
  registerControlServer(pi);
  const monitor = registerControlTool(pi);
  registerControlCommands(pi, monitor);
}
