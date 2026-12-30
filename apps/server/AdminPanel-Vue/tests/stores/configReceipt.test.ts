import { beforeEach, expect, it, vi } from 'vitest';
import { pluginApi } from '@/api/plugin';
const request = vi.hoisted(() => vi.fn());
vi.mock('@/api/requestWithUi', () => ({requestWithUi: request}));
beforeEach(() => { request.mockReset(); });

for (const scenario of ['loaded', 'pending', 'staleScope', 'other', 'offline', 'rejected', 'unverified400', 'stale400', 'legacy404', 'ordinary']) {
  it('002 reconciles without re-posting: '+scenario, async () => {
    let id: string;
    request.mockImplementation(async (req, ui) => {
      expect(ui.suppressErrorMessage).toBe(true);
      if (req.method === 'POST') {
        id = req.body.configRevision;
        if (scenario === 'unverified400') throw Object.assign(new Error('gateway'), {status:400});
        if (scenario === 'rejected' || scenario === 'stale400') throw Object.assign(new Error('invalid'),
          {status:400, details:{code:'PLUGIN_CONFIG_NOT_ACCEPTED',configRevision:scenario==='rejected'?id:'old'}});
        if (scenario === 'ordinary') return {message:'saved'};
        if (scenario === 'pending') return {message:'saved'};
        throw Object.assign(new Error('<html>502</html>'), {status:502});
      }
      if (scenario === 'legacy404') throw Object.assign(new Error('unsupported'), {status:404});
      if (scenario === 'offline' || scenario.endsWith('400')) throw new Error('unavailable');
      return {savedRevision:scenario==='other'?'other':id,loadedRevision:['loaded','staleScope','ordinary'].includes(scenario)?id:null,
        scope:scenario==='staleScope'?{savedCount:1,activeCount:2,matches:false}:undefined};
    });
    const result = await pluginApi.savePluginConfig('Fixture','key=value');
    const expected = scenario === 'ordinary' ? 'loaded' : scenario === 'staleScope' ? 'pending' : scenario;
    expect(result.state).toBe(['loaded','pending','rejected'].includes(expected) ? expected : 'unknown');
    expect(request.mock.calls.filter(([req])=>req.method==='POST')).toHaveLength(1);
    expect(request).toHaveBeenCalledTimes(scenario==='rejected'?1:2);
    if (scenario!=='rejected') expect(request.mock.calls[1][0].url).toBe('/admin_api/plugins/Fixture/config-status');
  });
}

it('002 reconciles interleaved versions without treating a later save as the first', async () => {
  const ids:string[]=[];
  let release!:()=>void;
  const delayed=new Promise<void>(resolve=>{release=resolve});
  request.mockImplementation(async req=>{
    if(req.method==='POST'){
      ids.push(req.body.configRevision);
      if(ids.length===1) await delayed;
      return {};
    }
    return {savedRevision:ids[1],loadedRevision:ids[1]};
  });
  const first=pluginApi.savePluginConfig('Fixture','key=first');
  const second=await pluginApi.savePluginConfig('Fixture','key=second');
  release();
  expect((await first).state).toBe('unknown');
  expect(second.state).toBe('loaded');
  expect(new Set(ids).size).toBe(2);
  expect(ids).toHaveLength(2);
  expect(request).toHaveBeenCalledTimes(4);
});
