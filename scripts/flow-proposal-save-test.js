import assert from 'node:assert/strict';
import http from 'node:http';
import { startKit, until, findBrowser } from './browser-kit.js';

const script = [], asked = [];
const model = http.createServer((req, res) => {
  let b = ''; req.on('data', c => { b += c; }); req.on('end', () => {
    asked.push(JSON.parse(b || '{}'));
    const n = script.shift() || { status: 500, body: {} };
    setTimeout(() => { res.writeHead(n.status || 200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(n.body)); }, 300);
  });
});
await new Promise(ok => model.listen(0, '127.0.0.1', ok));
const tool = (name, args) => ({ body: { choices: [{ message: { content: '', tool_calls: [{ id: 'a', type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }], usage: { total_tokens: 1500 } } });

const kit = await startKit('flow-proposal-save');
try {
  if (!findBrowser()) { console.log('（找不到 Chrome／Edge，略過）'); process.exit(0); }
  const call = async (who, url, method = 'GET', body, status = 200) => { const r = await kit.call(who?.token, url, method, body); assert.equal(r.status, status, url + ' ' + JSON.stringify(r.body)); return r.body; };
  const owner = await call(null, '/api/join', 'POST', { name: '昱志', role: 'PO' }, 201);
  const { id: pj, slug } = (await call(owner, '/api/projects')).items[0], project = '/api/projects/' + encodeURIComponent(pj);
  const me = owner.participant.participantId;
  await call(owner, project + '/flow-v2', 'PUT', { on: true });
  await call(owner, project + '/workflow', 'PUT', { mode: 'configured', baseRevision: 0, repositories: [], flows: [{ id: 'v2', name: '新流程', cardTypes: [], isDefault: true, emergency: false,
    steps: [{ id: 'dev', name: '開發', action: 'develop', assignee: { kind: 'role', id: 'PG' }, completion: 'manual', skipWhen: 'never', dependsOn: [], approval: { required: false, count: 1, allowAuthor: false, eligibleIds: [] }, version: 2, when: 'always', conditions: { before: [], pass: [] } }] }] });
  const { js, login } = await kit.browser(1280, 900);
  const click = sel => js(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error('沒有 ' + ${JSON.stringify(sel)}); el.click(); return true; })()`);
  const text = sel => js(`document.querySelector(${JSON.stringify(sel)})?.innerText || ''`);
  const has = sel => js(`!!document.querySelector(${JSON.stringify(sel)})`);
  const open = async () => { await login(owner.token, '/p/'+encodeURIComponent((await call(owner,'/api/projects')).items[0].slug)+'/settings/workflow'); await until(() => has('[data-settings-edit-workflow]'), 15000, '看流程'); await click('[data-settings-edit-workflow]'); await until(() => has('[data-testid="flow-ai-open"]'), 15000, '流程設定'); await click('[data-testid="flow-ai-open"]'); await until(() => has('.fai-none, .fai-in'), 5000, '討論抽屜'); };
  const say = v => js(`(() => { const f = document.querySelector('.fai-in'); const input=f.querySelector("textarea"); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(input, ${JSON.stringify(v)}); input.dispatchEvent(new Event("input",{bubbles:true})); return true; })()`);

  const ai = await call(owner, '/api/my-ais', 'POST', {name:'小程', projects:[pj], roleKey:'PG',role:'PG',duties:'d',style:'s',autonomy:'a',mustConfirm:'m',handoff:'h'},201);
  const {buildProposal}=await import('../src/flow/ai/flow-ai-proposal.ts');
  const {flowBrief}=await import('../src/flow/ai/flow-ai-brief.ts');
  const people=[{id:me,name:'昱志',kind:'human'},{id:ai.participantId,name:'小程',kind:'ai'}];
  const draft=[{name:'路線',kind:'decision',lines:['@昱志 選','@小程 直接選'],answers:['快','慢']},{name:'提交',kind:'commit',lines:['@PO 做','檢查文件','要交 版本']}];
  const steps=buildProposal({steps:draft},{people,humans:new Set([me]),roles:['PO','PG'],roleNamesIn:p=>p.kind==='ai'?['PG']:['PO'],newId:()=>crypto.randomUUID()}).steps;
  steps[0].decision.ai.waitMin=45;
  steps[1].text.lines[1].judge={mode:'human',human:[{kind:'person',id:me}]};
  const cfg=await call(owner,project+'/workflow'), base=cfg.flows[0];
  const next={flowId:'dep',join:true,title:'下一階段'};
  await call(owner,project+'/workflow','PUT',{mode:'configured',baseRevision:cfg.revision,repositories:[],flows:[{...base,steps,next},{...base,id:'dep',name:'部署流程',isDefault:false}]});
  await call(owner,project+'/model-connections','POST',{kind:'custom',name:'地端模型',url:'http://127.0.0.1:'+model.address().port+'/v1',key:'sk-fake',models:['m1']},201);
  const get=async()=>(await call(owner,project+'/workflow')).flows.find(f=>f.id===base.id);
  const before=await get(), proposed=flowBrief(before.steps,people);
  proposed[1].lines[2]='要交 測試報告';
  await open();
  script.push(tool('propose_flow',{why:'只改提交交件',steps:proposed}));
  await say('只將提交的交件改為測試報告，保留其他設定');
  await click('.fai-in button[type="submit"]');
  await until(()=>has('[data-testid="flow-ai-put-replace"]'),12000,'proposal');
  await click('[data-testid="flow-ai-put-replace"]');
  await until(async()=>!(await has('[data-testid="flow-ai-preview-bar"]')),5000,'import');
  await click('[data-testid="workflow-editor-save"]');
  await until(async()=>(await get()).steps[1].text.lines.some(l=>l.text==='要交 測試報告'),10000,'save').catch(async e=>{console.log('SAVE UI', (await text('.fb-inline')).slice(-2200),await text('.toast'), await text('.confirm-root'),JSON.stringify((await get()).steps));throw e});
  await open();
  const actual=await get();
  assert.deepEqual(actual.steps[0].decision,before.steps[0].decision);
  assert.deepEqual(actual.steps[1].text.lines.find(l=>l.text==='檢查文件').judge,before.steps[1].text.lines.find(l=>l.text==='檢查文件').judge);
  assert.deepEqual(before.after,{flowId:'dep',title:'下一階段'});
  assert.deepEqual(actual.after,before.after);
  console.log('PASS: browser import/save/reopen, human, AI direct + wait, judge, next flow and one changed line');
} finally { await kit.stop(); model.close(); }
