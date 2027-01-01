import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { startKit, until } from './browser-kit.js';
import { selectWorkflow } from '../src/flow/flow-select.ts';
const kit = await startKit('workflow');
try {
  const pj = '預設專案';
  const url = '/api/projects/' + encodeURIComponent(pj) + '/workflow';
  const join = async (name,role) => (await kit.call(null,'/api/join','POST',{name,role})).body;
  const owner = await join('管理員','PO'), other = await join('設計','UX');
  await kit.call(owner.token,'/api/participants/'+other.participant.participantId+'/projects','PUT',{projects:[pj]});
  const get=async()=> (await kit.call(owner.token,url)).body;
  const save=(body,token=owner.token)=>kit.call(token,url,'PUT',body);
  assert.equal((await get()).mode,'auto');
  const step={id:'check',name:'Review',action:'ux',assignee:{kind:'person',id:other.participant.participantId},dependsOn:[],completion:'reviewPassed',skipWhen:'never',approval:{required:false,count:1,allowAuthor:false,eligibleIds:[]}};
  const flow={id:'delivery',name:'Delivery',cardTypes:['工作'],isDefault:true,emergency:false,steps:[step]};
  const input={mode:'configured',confirmProjectName:pj,baseRevision:0,flows:[flow],repositories:[]};
  assert.equal((await save(input,other.token)).status,403);
  const changed=await save(input);
  assert.equal(changed.status,200,JSON.stringify(changed.body));
  assert.equal(changed.body.revision,1);
  assert.equal(selectWorkflow(changed.body,'工作').id,'delivery');
  assert.equal(selectWorkflow(changed.body,'其他',true),null);
  assert.equal((await save(input)).status,409);
  const edit=async steps=> save({...input,baseRevision:1,flows:[{...flow,steps}]});
  assert.equal((await edit([{...step,dependsOn:['check']}])).status,400);
  assert.equal((await edit([{...step,pass:{count:99,minHumans:0,eligibleIds:[]}}])).status,400);
  assert.equal((await edit([{...step,approval:{...step.approval,required:true,count:99}}])).status,400);
  assert.equal((await edit([])).status,200);
  assert.equal((await save({...input,baseRevision:2})).status,400);
  const sample = {...step,id:'new-check'};
  const repository={url:'https://github.com/example/workflow-demo',branch:'main',name:'Demo',primary:true};
  assert.equal((await kit.call(owner.token,url.replace('/workflow','/repo'),'PUT',{items:[repository]})).status,200);
  assert.equal((await save({...input,baseRevision:2,flows:[{...flow,cardTypes:['阻塞'],steps:[
    {...sample,id:'draft',name:'Code',action:'develop',completion:'manual'},
    {...sample,id:'submit',name:'Commit',approval:{...step.approval,required:true,eligibleIds:[owner.participant.participantId]},action:'commit',completion:'shaReported',dependsOn:['draft']},
    {...sample,dependsOn:['submit']},
    {...sample,id:'int',name:'Integration tests',action:'integrate',completion:'testsPassed',dependsOn:['new-check','accept']},
    {...sample,id:'accept',name:'UX check',action:'ux',completion:'acceptancePassed',dependsOn:['submit']}
  ]}]})).status,200);
  const agent = await kit.call(owner.token,'/api/my-ais','POST',{name:'WorkflowQA',projects:[pj],roleKey:'QA',role:'QA',duties:'d',style:'s',autonomy:'a',mustConfirm:'m',handoff:'h'});
  const aid=agent.body.participantId;
  assert.ok(aid,JSON.stringify(agent.body));
  const onboarding=await kit.call(owner.token,'/api/my-ais/'+aid+'/onboarding');
  assert.equal(onboarding.status,200);
  assert.ok(onboarding.body.text.includes('流程 v3：照 card_get 的 workflow.next 做'), '接入設定只寫照 card_get 的下一步做');
  const me=await kit.call(await kit.aiToken(aid),'/api/me');
  assert.equal(me.body.projectWorkflows[pj].revision,3);
  const candidate=(await get()).flows[0];
  const contradictory={...sample,approval:{required:true,count:1,allowAuthor:false,eligibleIds:[aid]}};
  assert.equal((await save({...input,baseRevision:3,flows:[{...candidate,steps:[contradictory]}]})).status,400);
  assert.equal((await save({...input,confirmProjectName:undefined,baseRevision:3,flows:[{...candidate,steps:[{...sample,action:'deploy'}]}]})).status,400);
  assert.equal((await save({...input,baseRevision:3,confirmProjectName:pj,flows:[{...candidate,emergency:true,steps:[{...sample,action:'deploy'}]}]})).status,400);
  const {login,js,cdp}=await kit.browser(1280,900);
  await cdp('Page.addScriptToEvaluateOnNewDocument',{source:"try { localStorage.setItem('aigile-lang','en'); } catch {}"});
  await login(owner.token,'/p/main/settings/workflow');
  await until(()=>js("!!document.querySelector('[data-settings-edit-workflow]')"));
  await js("document.querySelector('[data-settings-edit-workflow]').click();true");
  await until(()=>js("!!document.querySelector('[data-testid=workflow-editor-modal]')"));
  assert.equal(await js("document.querySelector('.workflow-form').dataset.readonly === 'true'"),false);
  const snapshot = async name => {
    if (!process.env.WORKFLOW_SHOTS) return;
    fs.mkdirSync(process.env.WORKFLOW_SHOTS,{recursive:true});
    const shot=await cdp('Page.captureScreenshot',{format:'png'});
    fs.writeFileSync(path.join(process.env.WORKFLOW_SHOTS,name+'.png'),Buffer.from(shot.result.data,'base64'));
  };
  const click = async selector => {
    await until(() => js('!!document.querySelector(' + JSON.stringify(selector) + ')'), 8000, selector);
    await js('document.querySelector(' + JSON.stringify(selector) + ').click(); true');
  };
  const nodes = () => js("[...document.querySelectorAll('.wf-node[data-step-id]')].map(node => node.dataset.stepId)");
  assert.deepEqual((await nodes()).sort(), ['accept', 'draft', 'int', 'new-check', 'submit']);
  await snapshot('desktop');
  await cdp('Emulation.setDeviceMetricsOverride',{width:375,height:812,deviceScaleFactor:1,mobile:true});
  assert.ok(await js('document.documentElement.scrollWidth <= innerWidth + 1'));
  await snapshot('mobile');
  await cdp('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});
  await click('[data-testid=wf-map-node-new-check]');
  await click('[data-wf-remove-step]');
  await click('.confirm-root [data-ok]');
  await until(async () => !(await nodes()).includes('new-check'), 8000, 'removed step');
  await click('details.wf-template-fold summary');
  await snapshot('templates');
  await js("[...document.querySelectorAll('[data-testid=workflow-editor-modal] button')].find(button => button.textContent.trim() === '+ Add flow').click(); true");
  await until(() => js('!!document.querySelector("[data-testid=workflow-map-empty]")'), 8000, 'blank flow');
  await click('[data-testid=workflow-editor-save]');
  const saveResult = await until(() => js('!document.querySelector("[data-testid=workflow-editor-modal]") ? "saved" : document.querySelector("[data-testid=workflow-editor-modal] [role=alert]")?.textContent'), 8000, 'saved');
  assert.equal(saveResult, 'saved');
  const persisted=await get();
  assert.deepEqual(persisted.flows.map(flow=>flow.steps.length),[4,0]);
  assert.equal(new Set(persisted.flows.flatMap(flow=>flow.steps.map(step=>step.id))).size,4);
  console.log('Project workflow revision, access, validation, routing and responsive editor passed');
} finally { await kit.stop(); }
