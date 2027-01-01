import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { registerObserver } from 'pi-factory/observer';
import { PI_EVENTS } from 'pi-protocol';

export default function register(pi: ExtensionAPI) {
  registerObserver(pi.events);
  let phase: string | undefined;
  pi.events.on(PI_EVENTS.FACTORY_SNAPSHOT, (snapshot) => {
    if (phase)
      Object.assign(snapshot as object, {
        available: true,
        active: phase === '等待批准',
        task: { id: 'fixture', kind: 'task', phase },
      });
  });
  pi.registerCommand('ctl-fixture', {
    async handler(_, ctx) {
      phase = '等待批准';
      const approved = await ctx.ui.confirm('执行测试？', '仅在临时目录运行');
      phase = approved ? '测试完成' : '未执行';
      pi.appendEntry('factory-milestone', phase);
    },
  });
}
