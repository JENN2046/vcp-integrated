import { beforeEach, expect, it, vi } from 'vitest';
import { pluginApi } from '@/api/plugin';
const request = vi.hoisted(() => vi.fn());
vi.mock('@/api/requestWithUi', () => ({requestWithUi: request}));
beforeEach(() => { request.mockReset(); });

for (const scenario of ['loaded', 'pending', 'other', 'offline', 'rejected']) {
  it('002 reconciles without re-posting: '+scenario, async () => {
    let id: string;
    request.mockImplementation(async (req, ui) => {
      expect(ui.suppressErrorMessage).toBe(true);
      if (req.method === 'POST') {
        id = req.body.configRevision;
        if (scenario === 'rejected') throw Object.assign(new Error('invalid'), {status:400});
        if (scenario === 'pending') return {message:'saved'};
        throw Object.assign(new Error('<html>502</html>'), {status:502});
      }
      if (scenario === 'offline') throw new Error('unavailable');
      return {savedRevision:scenario==='other'?'other':id,loadedRevision:scenario==='loaded'?id:null};
    });
    const result = await pluginApi.savePluginConfig('Fixture','key=value');
    expect(result.state).toBe(['loaded','pending','rejected'].includes(scenario) ? scenario : 'unknown');
    expect(request.mock.calls.filter(([req])=>req.method==='POST')).toHaveLength(1);
    expect(request).toHaveBeenCalledTimes(scenario==='rejected'?1:2);
    if (scenario!=='rejected') expect(request.mock.calls[1][0].url).toBe('/admin_api/plugins/Fixture/config-status');
  });
}
