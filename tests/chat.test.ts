import {it,expect} from 'vitest';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {openDatabase,listAssets} from '../server/db.js';
import {resolvePaths,prepareStorage} from '../server/storage.js';
import {Jobs} from '../server/jobs.js';
import {Chats} from '../server/chat/service.js';
import {initializeChatPrompts,chatPromptSnapshot} from '../server/chat/prompts.js';


import {fakePool} from './fake-pool.js';
import {preserveChatLabels,validateChatReferences} from '../server/chat/references.js';
import {compactConversation,settingsOnlyMessage} from '../server/chat/context.js';

const request={prompt:'A quiet landscape',seed:'random',count:1,output:{aspect:'16:9',size:'1mp'}};
function sse(chunk:unknown){return new Response('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});}
function flatRequest(r:any){const {output,count,audio,references,...rest}=r;return {...rest,...(count!==undefined?{batch_size:count}:{}),...(output?{aspect_ratio:output.aspect,...(output.duration_seconds!==undefined?{duration_seconds:output.duration_seconds}:{})}:{}),...(audio?{audio_output:audio.output}:{})};}
async function fixture(run:(f:{chats:Chats;jobs:Jobs;db:ReturnType<typeof openDatabase>;paths:ReturnType<typeof resolvePaths>;queue:unknown[];requests:any[];titleRequests:any[];gates:{title?:Promise<void>}})=>Promise<void>){
  mkdirSync('.local/tests',{recursive:true});const root=mkdtempSync(path.resolve('.local/tests/chat-')),paths=resolvePaths(root);prepareStorage(paths);
  writeFileSync(path.join(paths.config,'credentials.json'),JSON.stringify({openrouterApiKey:'fake',vastApiKey:null,runpodApiKey:null,civitaiKey:null,huggingFaceToken:null}));
  const db=openDatabase(paths.data),queue:unknown[]=[],requests:any[]=[],titleRequests:any[]=[],gates:{title?:Promise<void>}={};

  const pool=fakePool(db,paths).pool;
  const jobs=new Jobs(db,paths,pool);
  const chats=new Chats(db,paths,jobs,async(_url,init)=>{const body=JSON.parse(String(init?.body));if(JSON.stringify(body.messages[0]).includes('Generate a concise chat title')){titleRequests.push(body);await gates.title;return sse({choices:[{index:0,delta:{content:'Quiet Mountain Landscape'},finish_reason:'stop'}]});}requests.push(body);const queued=queue.shift();if(queued instanceof Error)throw queued;
    // A function answers the request itself: an HTTP status, or a reply held until the test releases it.
    if(typeof queued==='function')return queued();
    // {say:'…'} is a text-only reply; an array may start with {operation:'say'} to write text before its tool calls.
    if(queued&&!Array.isArray(queued))return sse({id:'fake-'+requests.length,choices:[{index:0,delta:{content:(queued as any).say},finish_reason:'stop'}]});
    const said=(queued as any[]|undefined)?.find(o=>o.operation==='say')?.text,ops=(queued as any[]|undefined)?.filter(o=>o.operation!=='say');
    return sse({id:'fake-'+requests.length,choices:[{index:0,delta:ops?{...(said?{content:said}:{}),tool_calls:(ops as any[]).map((op,index)=>({index,id:'call-'+requests.length+'-'+index,type:'function',function:{name:op.operation==='tool'?op.name:op.operation==='kind'?'choose_kind':op.operation==='brief'?'update_brief':op.operation==='leave_out'?'leave_out_request':op.operation==='create'?'create_request':'edit_request',arguments:JSON.stringify(op.operation==='tool'?op.args:op.operation==='kind'?{kind:op.kind}:op.operation==='brief'?{brief:op.brief}:op.operation==='leave_out'?{request_id:op.request_id,left_out:op.left_out}:op.operation==='create'?flatRequest(op.request):{request_id:op.request_id,...flatRequest(op.changes??{})})}}))}:{reasoning:'I will prepare the requested scene.',content:'Ready for review.'},finish_reason:ops?'tool_calls':'stop'}]});});
  try{await run({chats,jobs,db,paths,queue,requests,titleRequests,gates});}finally{await chats.close();db.close();rmSync(root,{recursive:true,force:true});}
}
async function idle(chats:Chats,id:string){for(let i=0;i<200;i++){const value=chats.view(id);if(value.activity==='idle')return value;await new Promise(r=>setTimeout(r,5));}throw Error('Agent did not settle.');}
/** Decides the first plan as the owner does, in one go: every draft approved at its latest revision unless listed as denied, or at `revision`. */
function decide(chats:Chats,id:string,denied:string[]=[],revision?:number){const plan=chats.view(id).groups[0]!;return chats.decideAll(id,plan.id,plan.cards.map(c=>({card:c.id,revision:revision??c.revisions.at(-1)!.number,decision:denied.includes(c.id)?'denied' as const:'approved' as const})));}

it("lets the agent choose the kind of work, then prepare drafts with that kind's tools in the same turn",async()=>fixture(async({chats,queue,requests})=>{
  let chat=chats.create('sfw');expect(chat.workflow).toBeNull();
  queue.push([{operation:'kind',kind:'image'}],[{operation:'create',request}]);
  chats.send(chat.id,{version:chat.version,text:'One quiet landscape image, please',assets:[]});chat=await idle(chats,chat.id);
  expect(chat.messages.at(-1)?.transcript?.end).toBeUndefined();expect(chat.workflow).toBe('text-to-image');
  expect(requests[0].tools.map((t:any)=>t.function.name)).toEqual(['choose_kind','update_brief']);
  expect(requests[1].tools.map((t:any)=>t.function.name)).toEqual(['choose_kind','update_brief','create_request','edit_request','leave_out_request','order_requests','choose_take','approve_reference']);
  expect(requests[1].messages[0].content).toContain('Active workflow: text-to-image');
  expect(chat.groups).toHaveLength(1);expect(chat.groups[0]!.workflow).toBe('text-to-image');expect(chat.groups[0]!.cards).toHaveLength(1);
}));

it("marks Seed's own slips in a tool's answer, so a turn that drafted anyway shows only what it did",async()=>fixture(async({chats,queue})=>{
  let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-image'});
  queue.push([{operation:'leave_out',request_id:'no-such-draft',left_out:true},{operation:'create',request}]);
  chats.send(chat.id,{version:chat.version,text:'One scene',assets:[]});chat=await idle(chats,chat.id);
  const turn=chat.messages.at(-1)!.transcript!,slip=turn.steps.find(s=>s.name==='leave_out_request')!;
  expect(slip.state).toBe('failed');
  expect(JSON.parse((slip.result as any).content[0].text)).toMatchObject({ok:false,internal:true});
  expect(slip.failure).toMatchObject({internal:true});
  const {turnOutcome}=await import('../shared/turn.js');
  expect(turnOutcome(turn)).toEqual({done:['Drafted a draft'],unfinished:[]});
}));

it('lets the agent narrow a plan: a left-out draft stays visible and can be put back',async()=>fixture(async({chats,queue})=>{
  let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-image'});
  queue.push([{operation:'create',request},{operation:'create',request:{...request,prompt:'A stormy sea'}}]);chats.send(chat.id,{version:chat.version,text:'Two scenes',assets:[]});chat=await idle(chats,chat.id);
  const [keep,drop]=chat.groups[0]!.cards;
  queue.push([{operation:'leave_out',request_id:drop!.id,left_out:true}]);chats.send(chat.id,{version:chat.version,text:'Only the landscape',assets:[]});chat=await idle(chats,chat.id);
  expect(chat.groups[0]!.cards).toHaveLength(2);expect(chat.groups[0]!.cards.find(c=>c.id===drop!.id)?.left_out).toBe(true);expect(chat.groups[0]!.cards.find(c=>c.id===keep!.id)?.left_out).toBeUndefined();
  queue.push([{operation:'leave_out',request_id:drop!.id,left_out:false}]);chats.send(chat.id,{version:chat.version,text:'Actually both',assets:[]});chat=await idle(chats,chat.id);
  expect(chat.groups[0]!.cards.find(c=>c.id===drop!.id)?.left_out).toBeUndefined();
}));

it('says who joined the cast on every brief save, with an empty list when no one did',async()=>fixture(async({chats,queue})=>{
  let chat=chats.create('sfw');const brief='## Characters\n- Ines: braid, round spectacles';
  const added=()=>chat.messages.at(-1)!.transcript!.steps.find(s=>s.name==='update_brief')!.result as any;
  queue.push([{operation:'brief',brief}]);chats.send(chat.id,{version:chat.version,text:'Ines has a braid',assets:[]});chat=await idle(chats,chat.id);
  expect(added().details.cast_added).toEqual(['Ines']);
  queue.push([{operation:'brief',brief:brief+', green cardigan'}]);chats.send(chat.id,{version:chat.version,text:'And a green cardigan',assets:[]});chat=await idle(chats,chat.id);
  expect(added().details.cast_added).toEqual([]);
}));
it('keeps a project brief that Seed and the owner both update, and gives it to Seed every turn',async()=>fixture(async({chats,queue,requests})=>{
  let chat=chats.create('sfw');
  queue.push([{operation:'brief',brief:'## Characters\nMara: short black curly bob, scar through left eyebrow.'}]);chats.send(chat.id,{version:chat.version,text:'Mara has a curly bob and a scar',assets:[]});chat=await idle(chats,chat.id);
  expect(chat.brief).toContain('scar through left eyebrow');expect(chat.brief_updated_by).toBe('seed');
  chat=chats.settings(chat.id,chat.version,{brief:'## Rules\nNo text anywhere.'});expect(chat.brief_updated_by).toBe('you');
  chats.send(chat.id,{version:chat.version,text:'What are the rules?',assets:[]});chat=await idle(chats,chat.id);
  expect(JSON.stringify(requests.at(-1).messages)).toContain('No text anywhere.');
  expect(()=>chats.settings(chat.id,chat.version,{brief:'x'.repeat(8001)})).toThrow(/8000/);
}));

it('plans with reasoning off by default, which is faster with no measured loss in draft quality',async()=>fixture(async({chats,queue,requests})=>{
  let chat=chats.create('sfw');expect(chat.reasoning).toBe(false);
  queue.push([{operation:'kind',kind:'image'}],[{operation:'create',request}]);
  chats.send(chat.id,{version:chat.version,text:'One quiet landscape image, please',assets:[]});chat=await idle(chats,chat.id);
  expect(requests[0].reasoning).toEqual({enabled:false});
}));

it('gives Seed a verified receipt of what an edit actually changed',async()=>fixture(async({chats,queue,requests})=>{
  let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-image'});
  queue.push([{operation:'create',request}]);chats.send(chat.id,{version:chat.version,text:'A landscape',assets:[]});chat=await idle(chats,chat.id);
  const card=chat.groups[0]!.cards[0]!;
  queue.push([{operation:'edit',request_id:card.id,changes:{prompt:'A quiet landscape at dusk'}}]);chats.send(chat.id,{version:chat.version,text:'Make it dusk',assets:[]});chat=await idle(chats,chat.id);
  const sent=JSON.stringify(requests.at(-1).messages),at=sent.lastIndexOf('changed'),receipt=sent.slice(at,sent.indexOf(']',at));
  expect(at).toBeGreaterThan(0);expect(receipt).toContain('prompt');expect(receipt).not.toContain('inputs');
}));

it('keeps a reply written before the last tool call, without model control tokens',async()=>fixture(async({chats,queue})=>{
  let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-image'});
  queue.push([{operation:'say',text:'Here is the plan for your four shots.<|channel>thought <channel|>'},{operation:'create',request}],{say:''});
  chats.send(chat.id,{version:chat.version,text:'Plan it',assets:[]});chat=await idle(chats,chat.id);
  const reply=chat.messages.at(-1)!.text;
  expect(reply).toContain('Here is the plan for your four shots.');expect(reply).not.toContain('channel');
}));

it('keeps an explanation written before the drafts when a closing line follows them',async()=>fixture(async({chats,queue})=>{
  let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-image'});
  queue.push([{operation:'say',text:'To keep Mara consistent, every shot repeats her coat and scar.'},{operation:'create',request}],{say:'The drafts are ready for your review.'});
  chats.send(chat.id,{version:chat.version,text:'Plan it',assets:[]});chat=await idle(chats,chat.id);
  const reply=chat.messages.at(-1)!.text;
  expect(reply).toContain('To keep Mara consistent');expect(reply).toContain('The drafts are ready');
  expect(reply.indexOf('To keep Mara')).toBeLessThan(reply.indexOf('The drafts are ready'));
}));

it('saves a draft as the new kind when the agent changes kind and drafts in the same step',async()=>fixture(async({chats,queue,requests})=>{
  let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-image'});
  queue.push([{operation:'kind',kind:'video'},{operation:'create',request}]);
  chats.send(chat.id,{version:chat.version,text:'Now a clip',assets:[]});chat=await idle(chats,chat.id);
  const sent=JSON.stringify(requests.at(-1).messages);
  expect(sent).not.toContain('Nothing was saved');expect(sent).not.toContain('This run is no longer active');
  const cards=chat.groups.flatMap(g=>g.cards);expect(cards).toHaveLength(1);expect(cards[0]!.workflow).toBe('text-to-video');
}));

it('refuses input tokens in a draft that cannot take inputs',async()=>fixture(async({chats,queue,requests})=>{
  let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-image'});
  queue.push([{operation:'create',request:{...request,prompt:'Maren as in [[input1]], at the lighthouse'}}]);
  chats.send(chat.id,{version:chat.version,text:'Same girl as the picture',assets:[]});chat=await idle(chats,chat.id);
  expect(chat.groups.flatMap(g=>g.cards)).toHaveLength(0);
  expect(JSON.stringify(requests.at(-1).messages)).toContain('cannot use attached images');
}));

it('points the agent at editing when it creates a second draft with the same title',async()=>fixture(async({chats,queue,requests})=>{
  let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-image'});
  queue.push([{operation:'create',request:{...request,title:'Keyframe redo'}},{operation:'create',request:{...request,title:'keyframe redo',prompt:'Again'}}]);
  chats.send(chat.id,{version:chat.version,text:'Redo shot 4',assets:[]});chat=await idle(chats,chat.id);
  expect(chat.groups[0]!.cards).toHaveLength(1);
  expect(JSON.stringify(requests.at(-1).messages)).toContain('is already in this plan');
}));

it('gives a new project a distinct name when its title is already taken',async()=>fixture(async({chats,queue})=>{
  let a=chats.create('sfw');a=chats.settings(a.id,a.version,{workflow:'text-to-image'});queue.push(null as never);
  chats.send(a.id,{version:a.version,text:'A quiet landscape',assets:[]});a=await idle(chats,a.id);
  let b=chats.create('sfw');b=chats.settings(b.id,b.version,{workflow:'text-to-image'});queue.push(null as never);
  chats.send(b.id,{version:b.version,text:'Another quiet landscape',assets:[]});b=await idle(chats,b.id);
  for(let i=0;i<100&&(chats.view(a.id).title===''||chats.view(b.id).title==='');i++)await new Promise(r=>setTimeout(r,5));
  expect(chats.view(a.id).title).toBe('Quiet Mountain Landscape');expect(chats.view(b.id).title).toBe('Quiet Mountain Landscape 2');
}));

it('switches kind with a plan open and keeps the drafts already in it',async()=>fixture(async({chats,queue})=>{
  let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-image'});
  queue.push([{operation:'create',request}]);chats.send(chat.id,{version:chat.version,text:'A landscape',assets:[]});chat=await idle(chats,chat.id);
  queue.push([{operation:'kind',kind:'video'}]);chats.send(chat.id,{version:chat.version,text:'Now also a clip',assets:[]});chat=await idle(chats,chat.id);
  expect(chat.workflow).toBe('text-to-video');expect(chat.groups).toHaveLength(1);
  expect(chat.groups[0]!.cards).toHaveLength(1);expect(chat.groups[0]!.cards[0]!.workflow).toBe('text-to-image');
  const step=chat.messages.at(-1)?.transcript?.steps.find(s=>s.kind==='tool'&&s.name==='choose_kind');expect(step?.state).toBe('succeeded');
}));

it('keeps the conversation open while approved results render, and a reply-only stop keeps the jobs',async()=>fixture(async({chats,jobs,queue})=>{
  let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-image'});
  queue.push([{operation:'create',request}]);chats.send(chat.id,{version:chat.version,text:'A landscape',assets:[]});chat=await idle(chats,chat.id);
  chat=await decide(chats,chat.id);expect(jobs.all()).toHaveLength(1);
  chats.send(chat.id,{version:chat.version,text:'While that renders, what else could we try?',assets:[]});
  chat=chats.stop(chat.id,'reply');expect(jobs.all()[0]!.state).not.toBe('cancelled');
}));

it('makes a plan in one versioned decision, sets the rest aside, and ignores a repeated decision',async()=>fixture(async({chats,jobs,queue})=>{
  let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-image'});
  queue.push([{operation:'create',request:{...request,title:'Quiet lake'}},{operation:'create',request:{...request,prompt:'Another landscape',title:'Misty ridge'}}]);
  chats.send(chat.id,{version:chat.version,text:'Two ideas',assets:[]});chat=await idle(chats,chat.id);
  const group=chat.groups[0]!,[a,b]=group.cards;expect(a!.revisions[0]!.request.title).toBe('Quiet lake');
  await expect(chats.decideAll(chat.id,group.id,[{card:a!.id,revision:1,decision:'approved'}])).rejects.toThrow('Decide every draft');
  await expect(chats.decideAll(chat.id,group.id,[{card:a!.id,revision:2,decision:'approved'},{card:b!.id,revision:1,decision:'denied'}])).rejects.toThrow('Quiet lake');
  const decisions=[{card:a!.id,revision:1,decision:'approved' as const},{card:b!.id,revision:1,decision:'denied' as const}];
  chat=await chats.decideAll(chat.id,group.id,decisions);
  expect(jobs.all()).toHaveLength(1);expect(chat.groups[0]!.state).toBe('released');
  chat=await chats.decideAll(chat.id,group.id,decisions);expect(jobs.all()).toHaveLength(1);
  await expect(chats.decideAll(chat.id,group.id,decisions.map(d=>({...d,decision:'approved' as const})))).rejects.toThrow('already been decided');
}));

it('makes a direct request inside a project without disturbing an open plan',async()=>fixture(async({chats,jobs,queue})=>{
  let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-image'});
  queue.push([{operation:'create',request:{...request,title:'Quiet lake'}}]);
  chats.send(chat.id,{version:chat.version,text:'One idea',assets:[]});chat=await idle(chats,chat.id);
  const plan=chat.groups[0]!;
  chat=await chats.makeDirect(chat.id,{...request,workflow:'text-to-image',title:'Direct study'});
  expect(jobs.all()).toHaveLength(1);
  const direct=chat.groups.find(g=>g.id!==plan.id)!;
  expect(direct.state).toBe('released');expect(direct.cards[0]!.revisions[0]!.decision).toBe('approved');expect(direct.cards[0]!.revisions[0]!.request.title).toBe('Direct study');
  expect(chat.groups.find(g=>g.id===plan.id)!.state).toBe('reviewing');
  await expect(chats.makeDirect(chat.id,{prompt:'x'})).rejects.toThrow('Choose what kind');
}));

it('talks without changing an open plan when asked, and retries a direct make without making it twice',async()=>fixture(async({chats,jobs,queue,requests})=>{
  let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-image'});
  queue.push([{operation:'create',request:{...request,title:'Quiet lake'}}]);
  chats.send(chat.id,{version:chat.version,text:'One idea',assets:[]});chat=await idle(chats,chat.id);
  const before=JSON.stringify(chat.groups[0]!.cards);
  chats.send(chat.id,{version:chat.version,text:'Why a lake?',assets:[],keep_plan:true});chat=await idle(chats,chat.id);
  expect(requests.at(-1).tools ?? []).toHaveLength(0);
  expect(chat.groups[0]!.state).toBe('reviewing');expect(JSON.stringify(chat.groups[0]!.cards)).toBe(before);
  const direct={...request,workflow:'text-to-image',title:'Direct study'};
  chat=await chats.makeDirect(chat.id,direct,'retry-identity-1');chat=await chats.makeDirect(chat.id,direct,'retry-identity-1');
  expect(jobs.all()).toHaveLength(1);expect(chat.groups.filter(g=>g.direct)).toHaveLength(1);
}));

it('holds a whole group until all decisions and submits approved requests once',async()=>fixture(async({chats,jobs,queue,requests})=>{
  let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-image'});
  queue.push([{operation:'create',request},{operation:'create',request:{...request,prompt:'Another landscape'}}]);
  chats.send(chat.id,{version:chat.version,text:'Two ideas',assets:[]});chat=await idle(chats,chat.id);
  expect(chat.messages.at(-1)?.transcript?.end).toBeUndefined();expect(requests.every(r=>r.tools.map((t:any)=>t.function.name).join()==='choose_kind,update_brief,create_request,edit_request,leave_out_request,order_requests,choose_take,approve_reference')).toBe(true);
  expect(chat.groups[0]!.after_message_id).toBe(chat.messages.filter(m=>m.role==='user').at(-1)!.id);expect(chat.messages.filter(m=>m.role==='assistant').at(-1)?.reasoning_text).toContain('I will prepare the requested scene.');const cards=chat.groups[0]!.cards;expect(cards).toHaveLength(2);expect(jobs.all()).toHaveLength(0);
  await decide(chats,chat.id,[cards[1]!.id]);expect(jobs.all()).toHaveLength(1);
  await decide(chats,chat.id,[cards[1]!.id]);expect(jobs.all()).toHaveLength(1);
  chats.stop(chat.id);expect(jobs.all()[0]!.state).toBe('cancelled');
}));

it('freezes batch seeds at approval and edits a running request without cancelling it',async()=>fixture(async({chats,jobs,queue})=>{
 let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-image'});
 queue.push([{operation:'create',request:{...request,count:2}},{operation:'create',request}]);chats.send(chat.id,{version:chat.version,text:'Two requests',assets:[]});chat=await idle(chats,chat.id);
 const [first,second]=chat.groups[0]!.cards;
 chat=await decide(chats,chat.id,[second!.id]);const saved=chat.groups[0]!.cards[0]!.revisions[0]!.request.resolved_seeds!;expect(saved).toHaveLength(2);
 expect(jobs.all().map(j=>j.seed)).toEqual(saved);
 const job=jobs.all()[0]!;job.state='running';jobs.save(job);
 chat=chats.restore(chat.id,first!.id,1,{...request,prompt:'Changed scene',count:2,note:'My note'});expect(chat.groups.at(-1)!.cards[0]!.revisions.at(-1)!.request.note).toBe('My note');expect(jobs.get(job.id)!.state).toBe('running');
 chats.stop(chat.id);
}));

it("feedback on a draft uses that draft's kind, rejects stale versions, and preserves workflow after Stop",async()=>fixture(async({chats,queue})=>{
  let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});queue.push([{operation:'create',request}]);chats.send(c.id,{version:c.version,text:'Image',assets:[]});c=await idle(chats,c.id);
  const card=c.groups[0]!.cards[0]!;const oldVersion=c.version;c=chats.settings(c.id,c.version,{workflow:'text-to-video'});
  expect(()=>chats.send(c.id,{version:oldVersion,text:'Hello',assets:[]})).toThrow('This project changed in another tab.');
  queue.push([],{say:'Noted.'});chats.send(c.id,{version:c.version,text:'Change it',assets:[],card_id:card.id,revision:1});c=await idle(chats,c.id);
  expect(c.workflow).toBe('text-to-image');
  c=chats.settings(c.id,c.version,{workflow:'text-to-video'});
  c=chats.stop(c.id);expect(c.workflow).toBe('text-to-video');expect(c.groups[0]!.state).toBe('stopped');
}));

it('the owner can turn a draft into another kind in place, keeping its place and title',async()=>fixture(async({chats,queue})=>{
  let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});queue.push([{operation:'create',request:{...request,title:'Shot 1: Causeway'}}]);chats.send(c.id,{version:c.version,text:'Image',assets:[]});c=await idle(chats,c.id);
  const card=c.groups[0]!.cards[0]!;
  c=chats.revise(c.id,card.id,1,{workflow:'text-to-video',title:'Shot 1: Causeway',prompt:'A slow push in',seed:'random',count:1,output:{aspect:'16:9',size:'768p',duration_seconds:5},audio:{output:'silent'}});
  const after=c.groups[0]!.cards[0]!;
  expect(after.id).toBe(card.id);expect(after.workflow).toBe('text-to-video');expect(after.revisions.at(-1)!.request.workflow).toBe('text-to-video');
  expect(after.revisions.at(-1)!.request.title).toBe('Shot 1: Causeway');expect(c.groups[0]!.cards).toHaveLength(1);
}));

it('creates new revisions and rejects stale edits',async()=>fixture(async({chats,queue})=>{
  let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});queue.push([{operation:'create',request},{operation:'create',request}]);chats.send(c.id,{version:c.version,text:'Two',assets:[]});c=await idle(chats,c.id);
  const [,b]=c.groups[0]!.cards;chats.revise(c.id,b!.id,1,{...request,prompt:'Changed'});
  c=chats.view(c.id);expect(c.groups[0]!.cards[1]!.revisions.at(-1)!.decision).toBe('undecided');
  expect(()=>chats.revise(c.id,b!.id,1,request)).toThrow('changed');
  expect(()=>chats.revise(c.id,b!.id,2,{...request,mode:'nsfw'})).toThrow('mode field');
}));

it('failed later preparation admits zero jobs',async()=>fixture(async({chats,jobs,queue})=>{
  let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});queue.push([{operation:'create',request},{operation:'create',request}]);chats.send(c.id,{version:c.version,text:'Two',assets:[]});c=await idle(chats,c.id);
  const prepare=jobs.prepareSubmission.bind(jobs);let attempts=0;jobs.prepareSubmission=async(...args)=>{if(++attempts===2)throw Error('Preparation failed');return prepare(...args);};
  await decide(chats,c.id);expect(jobs.all()).toHaveLength(0);
  const failed=chats.view(c.id),savedSeeds=failed.groups[0]!.cards.flatMap(card=>card.revisions.at(-1)!.request.resolved_seeds!);
  expect(failed.groups[0]!.submission_error).toBe('Preparation failed');expect(failed.messages.at(-1)?.transcript?.end).toBeUndefined();expect(failed.activity).toBe('idle');
  const retried=await decide(chats,c.id);
  expect(retried.groups[0]!.submission_error).toBeUndefined();expect(retried.groups[0]!.state).toBe('released');
  expect(jobs.all().map(job=>job.seed)).toEqual(savedSeeds);
  await decide(chats,c.id);expect(jobs.all()).toHaveLength(2);
}));

it.each(['resolve','reject'])('Stop fences %s of delayed preparation without a late error',async outcome=>fixture(async({chats,jobs,queue,db})=>{
  let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});queue.push([{operation:'create',request}]);chats.send(c.id,{version:c.version,text:'Image',assets:[]});c=await idle(chats,c.id);
  let entered!:()=>void,finish!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;}),gate=new Promise<void>(resolve=>{finish=resolve;});
  const prepare=jobs.prepareSubmission.bind(jobs);jobs.prepareSubmission=async(...args)=>{const result=await prepare(...args);entered();await gate;if(outcome==='reject')throw Error('Late preparation failure');return result;};
  const approval=decide(chats,c.id);await started;
  const stopped=chats.stop(c.id);expect(stopped.groups[0]!.state).toBe('stopped');
  await decide(chats,c.id);
  finish();await approval;
  const after=chats.view(c.id);expect(jobs.all()).toHaveLength(0);expect(after.groups[0]!.state).toBe('stopped');expect(after.groups[0]!.submission_error).toBeUndefined();expect(after.messages.at(-1)?.transcript?.end).toBeUndefined();expect(after.activity).toBe('idle');
  expect(JSON.parse((db.prepare('SELECT body_json FROM chats WHERE id=?').get(c.id) as any).body_json).activity).toBe('idle');
}));

it('keeps a choice made while a plan prepares, and still starts the plan',async()=>fixture(async({chats,jobs,queue})=>{
  let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});queue.push([{operation:'create',request}]);chats.send(c.id,{version:c.version,text:'Image',assets:[]});c=await idle(chats,c.id);
  let entered!:()=>void,finish!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;}),gate=new Promise<void>(resolve=>{finish=resolve;});
  const prepare=jobs.prepareSubmission.bind(jobs);jobs.prepareSubmission=async(...args)=>{const result=await prepare(...args);entered();await gate;return result;};
  const approval=decide(chats,c.id);await started;
  chats.choose(c.id,{reference:'Mara',asset:'skip'});finish();const after=await approval;
  expect(jobs.all()).toHaveLength(1);expect(after.groups[0]!.state).toBe('released');expect(after.groups[0]!.submission_error).toBeUndefined();
  expect(after.choices?.references.Mara).toBe('skip');
}));
/** Holds the plan's preparation after it staged its jobs, until the test lets it commit. */
function holdPreparation(jobs:Jobs){
  let entered!:()=>void,finish!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;}),gate=new Promise<void>(resolve=>{finish=resolve;});
  const prepare=jobs.prepareSubmission.bind(jobs);jobs.prepareSubmission=async(...args)=>{const result=await prepare(...args);entered();await gate;return result;};
  return {started,finish};
}
it('keeps a cast edit made while a plan prepares, and still starts the plan',async()=>fixture(async({chats,jobs,queue})=>{
  let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});queue.push([{operation:'create',request}]);chats.send(c.id,{version:c.version,text:'Image',assets:[]});c=await idle(chats,c.id);
  const held=holdPreparation(jobs),approval=decide(chats,c.id);await held.started;
  chats.editCast(c.id,null,{kind:'character',name:'Mara',look:'red wool coat'});held.finish();const after=await approval;
  expect(jobs.all()).toHaveLength(1);expect(after.groups[0]!.state).toBe('released');
  expect(after.cast?.map(e=>e.name)).toEqual(['Mara']);expect(after.brief).toContain('red wool coat');
}));
it('keeps a title saved while a plan prepares, and still starts the plan',async()=>fixture(async({chats,jobs,queue,gates})=>{
  let titled!:()=>void;gates.title=new Promise<void>(resolve=>{titled=resolve;});
  let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});queue.push([{operation:'create',request}]);chats.send(c.id,{version:c.version,text:'Image',assets:[]});c=await idle(chats,c.id);
  expect(c.title).toBe('');
  const held=holdPreparation(jobs),approval=decide(chats,c.id);await held.started;
  titled();for(let i=0;i<200&&chats.view(c.id).title==='';i++)await new Promise(r=>setTimeout(r,5));
  held.finish();const after=await approval;
  expect(jobs.all()).toHaveLength(1);expect(after.groups[0]!.state).toBe('released');expect(after.title).toBe('Quiet Mountain Landscape');
}));
it('a reply-only Stop during preparation makes nothing and leaves the plan up for review, ready to make again',async()=>fixture(async({chats,jobs,queue})=>{
  let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});queue.push([{operation:'create',request}]);chats.send(c.id,{version:c.version,text:'Image',assets:[]});c=await idle(chats,c.id);
  const held=holdPreparation(jobs),approval=decide(chats,c.id);await held.started;
  chats.stop(c.id,'reply');held.finish();await approval;
  const after=chats.view(c.id);expect(jobs.all()).toHaveLength(0);expect(after.activity).toBe('idle');
  expect(after.groups[0]!.state).toBe('reviewing');expect(after.groups[0]!.submission_error).toBeUndefined();
  expect((await decide(chats,c.id)).groups[0]!.state).toBe('released');expect(jobs.all()).toHaveLength(1);
}));
it('lists each project as its own view reads it, after every save',async()=>fixture(async({chats,jobs,queue})=>{
  const summary=(id:string)=>{const p=chats.list('sfw').find(p=>p.id===id)!,v=chats.view(id);expect(p.activity).toBe(v.activity);expect(p.title).toBe(v.title);expect(p.updated_at).toBe(v.updated_at);return p;};
  let a=chats.create('sfw');a=chats.settings(a.id,a.version,{workflow:'text-to-image',title:'Lighthouse'});const b=chats.create('sfw');
  expect(summary(a.id)).toMatchObject({title:'Lighthouse',activity:'idle',ready_to_review:false,failed:false});
  queue.push([{operation:'create',request}]);chats.send(a.id,{version:a.version,text:'Image',assets:[]});a=await idle(chats,a.id);
  expect(summary(a.id)).toMatchObject({activity:'idle',ready_to_review:true,failed:false});
  await decide(chats,a.id);
  expect(summary(a.id)).toMatchObject({activity:'generating',ready_to_review:false,failed:false});
  const job=jobs.all()[0]!;job.state='failed';jobs.save(job);
  expect(summary(a.id)).toMatchObject({activity:'idle',ready_to_review:false,failed:true});
  expect(summary(b.id)).toMatchObject({title:'',activity:'idle',ready_to_review:false,failed:false});
  expect(chats.list('sfw').map(p=>p.id)).toEqual([a.id,b.id]);expect(chats.list('nsfw')).toEqual([]);
}));

it('lets the owner decide a plan whose revision was cut off by a restart',async()=>fixture(async({chats,jobs,queue,db,paths})=>{
  let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});queue.push([{operation:'create',request}]);chats.send(c.id,{version:c.version,text:'Image',assets:[]});c=await idle(chats,c.id);
  const stored=JSON.parse((db.prepare('SELECT body_json FROM chats WHERE id=?').get(c.id) as any).body_json);
  stored.groups[0].state='revising';stored.activity='thinking';db.prepare('UPDATE chats SET body_json=? WHERE id=?').run(JSON.stringify(stored),c.id);
  const restarted=new Chats(db,paths,jobs);try{
    expect(restarted.view(c.id).groups[0]!.state).toBe('reviewing');
    await decide(restarted,c.id);expect(jobs.all()).toHaveLength(1);
  }finally{await restarted.close();}
}));

it('persists the preparing handoff and recovers it without automatically admitting jobs',async()=>fixture(async({chats,jobs,queue,db,paths})=>{
  let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});queue.push([{operation:'create',request:{...request,count:2}}]);chats.send(c.id,{version:c.version,text:'Two images',assets:[]});c=await idle(chats,c.id);
  let entered!:()=>void,finish!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;}),gate=new Promise<void>(resolve=>{finish=resolve;});
  const prepare=jobs.prepareSubmission.bind(jobs);jobs.prepareSubmission=async(...args)=>{entered();await gate;return prepare(...args);};
  const approval=decide(chats,c.id);await started;
  const snapshot=(db.prepare('SELECT body_json FROM chats WHERE id=?').get(c.id) as {body_json:string}).body_json,stored=JSON.parse(snapshot);
  expect(stored.activity).toBe('preparing');expect(stored.groups[0].cards[0].revisions[0].decision).toBe('approved');expect(chats.view(c.id).activity).toBe('preparing');expect(jobs.all()).toHaveLength(0);
  await expect(decide(chats,c.id)).rejects.toThrow('Wait');
  // Drain the old instance, then restore the exact pre-commit bytes a new process would read.
  chats.stop(c.id);finish();await approval;jobs.prepareSubmission=prepare;
  db.prepare('UPDATE chats SET body_json=? WHERE id=?').run(snapshot,c.id);
  const restarted=new Chats(db,paths,jobs);
  try{
    const recovered=restarted.view(c.id);expect(recovered.activity).toBe('idle');expect(recovered.groups[0]!.submission_error).toContain('Seed restarted while this plan was getting ready');expect(jobs.all()).toHaveLength(0);
    await decide(restarted,c.id);expect(jobs.all().map(job=>job.seed)).toEqual(stored.groups[0].cards[0].revisions[0].request.resolved_seeds);
    const afterCommit=new Chats(db,paths,jobs);try{expect(afterCommit.view(c.id).groups[0]!.cards[0]!.revisions[0]!.job_ids).toEqual(jobs.all().map(job=>job.id));await decide(afterCommit,c.id);expect(jobs.all()).toHaveLength(2);}finally{await afterCommit.close();}
  }finally{await restarted.close();}
}));

it.each(['legacy','failed','all-denied','undecided'])('recovers %s review records conservatively',async state=>fixture(async({chats,jobs,queue,db,paths})=>{
  let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});queue.push([{operation:'create',request}]);chats.send(c.id,{version:c.version,text:'Image',assets:[]});c=await idle(chats,c.id);
  const stored=JSON.parse((db.prepare('SELECT body_json FROM chats WHERE id=?').get(c.id) as any).body_json),group=stored.groups[0];
  group.cards[0].revisions[0].decision=state==='all-denied'?'denied':state==='undecided'?'undecided':'approved';
  if(state==='failed')group.submission_error='The selected input could not be prepared.';
  db.prepare('UPDATE chats SET body_json=? WHERE id=?').run(JSON.stringify(stored),c.id);
  const restarted=new Chats(db,paths,jobs);try{
    const recovered=restarted.view(c.id),saved=recovered.groups[0]!;expect(jobs.all()).toHaveLength(0);
    if(state==='legacy'){expect(saved.submission_error).toBe('These drafts were approved but did not start. Choose Make to try again.');expect(saved.submission_error).not.toContain('restart');}
    else if(state==='failed')expect(saved.submission_error).toBe(group.submission_error);
    else expect(saved.submission_error).toBeUndefined();
    expect(saved.state).toBe(state==='all-denied'?'stopped':'reviewing');
  }finally{await restarted.close();}
}));

it('clears preparation errors on new revisions and closes all-denied reviews without preparation',async()=>fixture(async({chats,jobs,queue})=>{
  let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});queue.push([{operation:'create',request}]);chats.send(c.id,{version:c.version,text:'Image',assets:[]});c=await idle(chats,c.id);
  let attempts=0;jobs.prepareSubmission=async()=>{attempts++;throw Error('Input preparation failed');};
  const card=c.groups[0]!.cards[0]!;await decide(chats,c.id);expect(chats.view(c.id).groups[0]!.submission_error).toBeTruthy();
  c=chats.revise(c.id,card.id,1,{...request,prompt:'Changed landscape'});expect(c.groups[0]!.submission_error).toBeUndefined();
  await expect(decide(chats,c.id,[],1)).rejects.toThrow('changed');expect(attempts).toBe(1);
  await decide(chats,c.id);expect(chats.view(c.id).groups[0]!.submission_error).toBeTruthy();
  c=await decide(chats,c.id,[card.id]);expect(c.groups[0]!.state).toBe('stopped');expect(c.groups[0]!.submission_error).toBeUndefined();expect(c.activity).toBe('idle');expect(attempts).toBe(2);expect(jobs.all()).toHaveLength(0);
}));

it('shipped prompt copies are editable, preserved and loaded next run',async()=>fixture(async({paths})=>{
  const directory=initializeChatPrompts(paths),file=path.join(directory,'chat/standard.md');
  const first=chatPromptSnapshot(paths,'sfw','text-to-image');writeFileSync(file,'My custom instructions');initializeChatPrompts(paths);
  const next=chatPromptSnapshot(paths,'sfw','text-to-image');expect(readFileSync(file,'utf8')).toBe('My custom instructions');expect(next.hash).not.toBe(first.hash);expect(next.system).toContain('My custom instructions');expect(first.system).not.toContain('My custom instructions');
}));

it('filters exact modes before pagination and preserves media when deleting chat',async()=>fixture(async({chats,db})=>{
  for(let i=0;i<70;i++)db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run('asset-'+i,'image','Image','media/originals/'+i,JSON.stringify({mode:i<60?'nsfw':'sfw'}),String(i).padStart(4,'0'));
  expect(listAssets(db,'',50,'sfw')).toHaveLength(10);expect(listAssets(db,'',50,'nsfw')).toHaveLength(50);
  const c=chats.create('sfw');chats.delete(c.id);expect(listAssets(db,'',100)).toHaveLength(70);
}));

it('restoring an old revision keeps prior copies and requires new approval',async()=>fixture(async({chats,queue})=>{
  let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});queue.push([{operation:'create',request}]);chats.send(c.id,{version:c.version,text:'Image',assets:[]});c=await idle(chats,c.id);
  const card=c.groups[0]!.cards[0]!;chats.revise(c.id,card.id,1,{...request,prompt:'Second revision'});chats.stop(c.id);
  c=chats.restore(c.id,card.id,1,request);const restored=c.groups.at(-1)!.cards[0]!;expect(c.groups.at(-1)!.after_message_id).toBe(c.messages.at(-1)!.id);
  expect(restored.revisions).toHaveLength(3);expect(restored.revisions.at(-1)).toMatchObject({number:3,decision:'undecided',request:{prompt:request.prompt}});
  expect(c.groups[0]!.cards[0]!.revisions).toHaveLength(2);
}));

it('late job saves cannot erase a chat cancellation fence',async()=>fixture(async({jobs})=>{
  const result=await jobs.submit({...request,workflow:'text-to-image',mode:'sfw',},'fixture-submission-123');
  const stale=jobs.get(result.jobs[0]!.id)!;jobs.stopJobs([stale.id]);stale.error='Late transfer response';jobs.save(stale);
  expect(jobs.get(stale.id)!.state).toBe('cancelled');
}));

it('reference reordering preserves meaning and removal needs prompt correction',()=>{
  const previous:any={prompt:'<Picture 1> beside <Picture 2>',references:['a','b'].map(id=>({id,asset_id:id,kind:'image',role:'reference'}))};
  expect(preserveChatLabels(previous,{...previous,references:[...previous.references].reverse()}).prompt).toBe('<Picture 2> beside <Picture 1>');
  const removed=preserveChatLabels(previous,{...previous,references:previous.references.slice(1)});
  expect(()=>validateChatReferences(removed)).toThrow('missing reference');
});

it('Stop allows discussion while remote cancellation remains pending',async()=>fixture(async({chats,jobs,queue})=>{
  let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});queue.push([{operation:'create',request}]);chats.send(c.id,{version:c.version,text:'Image',assets:[]});c=await idle(chats,c.id);
  await decide(chats,c.id);const job=jobs.all()[0]!;job.state='running';jobs.save(job);
  c=chats.stop(c.id);expect(c.activity).toBe('idle');expect(jobs.get(job.id)!.state).toBe('cancel_requested');
  chats.send(c.id,{version:c.version,text:'Let us discuss the next shot',assets:[]});c=await idle(chats,c.id);expect(c.messages.at(-1)?.transcript?.end).toBeUndefined();
  expect(()=>chats.delete(c.id)).toThrow("A GPU is still stopping or saving this project's takes.");
}));

it('compacts older dialogue while retaining recent turns and the original history',async()=>{
  const history=Array.from({length:20},(_,i)=>({role:i%2?'assistant':'user',text:String(i)+': '+'x'.repeat(4000)}));
  let calls=0;const result=await compactConversation(history,undefined,async input=>{calls++;expect(input).toContain('earlier_messages');return 'Owner wants a blue landscape; approval must come from application state.';});
  expect(calls).toBe(1);expect(result.summary?.through).toBe(12);expect(result.recent).toEqual(history.slice(12));expect(history).toHaveLength(20);
  await compactConversation(history,result.summary,async()=>{throw Error('Should reuse summary');});
});

it('surfaces rejected tool calls even when the model falsely claims success',async()=>fixture(async({chats,jobs,queue,requests})=>{
  let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});
  queue.push([{operation:'create',request:{...request,seed:'puppy_snapshot_01'}}]);
  chats.send(c.id,{version:c.version,text:'A candid puppy photo',assets:[]});c=await idle(chats,c.id);
  expect(c.groups).toHaveLength(0);expect(jobs.all()).toHaveLength(0);
  expect(c.messages.at(-1)?.transcript?.end).toBeUndefined();expect(c.messages.at(-1)?.transcript?.state).toBe('failed');expect(c.messages.at(-1)?.transcript?.steps.some(s=>s.kind==='tool'&&s.state==='failed')).toBe(true);
  expect(c.messages.some(m=>m.role==='event'&&m.text.includes('tool failed'))).toBe(false);
  const schema=requests[0].tools.find((t:any)=>t.function.name==='create_request').function.parameters;
  for(const tool of requests[0].tools)expect(tool.function.parameters.properties).not.toHaveProperty('size');
  expect(schema.properties).not.toHaveProperty('duration_seconds');
  expect(schema.properties.seed.pattern).toContain('random');
}));

it('publishes incremental assistant text before the completed chat snapshot',async()=>fixture(async({chats})=>{
 const c=chats.create('sfw');const updates:any[]=[];const off=chats.subscribe(c.id,value=>updates.push(value));
 chats.send(c.id,{version:c.version,text:'Hello',assets:[]});await idle(chats,c.id);off();
 expect(updates.some(v=>v.activity==='thinking'&&v.stream_message?.text==='Ready for review.')).toBe(true);
 expect(updates.at(-1)).toMatchObject({activity:'idle'});
}));

it('gives every copy of a project a larger revision after any save of the project or of one of its jobs',async()=>fixture(async({chats,jobs})=>{
 const c=chats.create('sfw'),first=chats.view(c.id).revision!;
 expect(chats.view(c.id).revision).toBe(first);
 jobs.onSaved({source:{chat_id:c.id}} as any);const afterJob=chats.view(c.id).revision!;expect(afterJob).toBeGreaterThan(first);
 chats.stop(c.id,'reply');expect(chats.view(c.id).revision!).toBeGreaterThan(afterJob);
}));

it("tells a project's watchers once when its jobs save in a burst, and nobody else",async()=>fixture(async({chats,jobs})=>{
 const a=chats.create('sfw'),b=chats.create('sfw'),heard:unknown[]=[],other:unknown[]=[];
 const offA=chats.subscribe(a.id,v=>heard.push(v)),offB=chats.subscribe(b.id,v=>other.push(v));
 for(let i=0;i<5;i++)jobs.onSaved({source:{chat_id:a.id}} as any);
 jobs.onSaved({source:undefined} as any);
 await new Promise(r=>setTimeout(r,450));offA();offB();
 expect(heard).toEqual([{jobs:true}]);expect(other).toEqual([]);
}));

it('filters Library media type before pagination',async()=>fixture(async({db})=>{
 for(let i=0;i<60;i++)db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run('kind-'+i,i===0?'video':'image','Media','media/originals/'+i,'{}',String(i).padStart(4,'0'));
 expect(listAssets(db,'',50,'sfw','video').map(a=>a.id)).toEqual(['kind-0']);
 expect(listAssets(db,'',50,'sfw','image')).toHaveLength(50);
}));

it('generates a title in a separate tool-free call from only the first message',async()=>fixture(async({chats,titleRequests})=>{
 let chat=chats.create('sfw');chats.send(chat.id,{version:chat.version,text:'Create a quiet mountain landscape',assets:[]});chat=await idle(chats,chat.id);
 expect(titleRequests).toHaveLength(1);expect(titleRequests[0].max_tokens).toBe(128);expect(titleRequests[0].reasoning).toEqual({enabled:false});expect(titleRequests[0].tools??[]).toHaveLength(0);
 expect(titleRequests[0].messages).toHaveLength(2);expect(JSON.stringify(titleRequests[0].messages[1])).toContain('Create a quiet mountain landscape');expect(chat.title).toBe('Quiet Mountain Landscape');
 chats.send(chat.id,{version:chat.version,text:'Now add mist',assets:[]});await idle(chats,chat.id);expect(titleRequests).toHaveLength(1);
}));
it('preserves a manual title set before the first message',async()=>fixture(async({chats,titleRequests})=>{
 let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{title:'My project'});chats.send(chat.id,{version:chat.version,text:'Create a mountain',assets:[]});chat=await idle(chats,chat.id);expect(chat.title).toBe('My project');expect(titleRequests).toHaveLength(0);
}));

it('a delayed title never overwrites a manual rename',async()=>fixture(async({db,paths,jobs})=>{
 let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
 const service=new Chats(db,paths,jobs,async(_url,init)=>{const title=String(init?.body).includes('Generate a concise chat title');if(title)await gate;return sse({choices:[{index:0,delta:{content:title?'Automatic title':'Answer'},finish_reason:'stop'}]});});
 try{let chat=service.create('sfw');service.send(chat.id,{version:chat.version,text:'First message',assets:[]});chat=await idle(service,chat.id);chat=service.settings(chat.id,chat.version,{title:'Keep this name'});release();await new Promise(resolve=>setTimeout(resolve,30));expect(service.view(chat.id).title).toBe('Keep this name');}finally{release();await service.close();}
}));

it('puts a made draft back up for review with the same seeds, or fresh ones',async()=>fixture(async({chats,jobs,queue})=>{
 let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});
 queue.push([{operation:'create',request:{...request,count:2}}]);chats.send(c.id,{version:c.version,text:'Two images',assets:[]});c=await idle(chats,c.id);
 const card=c.groups[0]!.cards[0]!;await decide(chats,c.id);
 c=chats.repeat(c.id,card.id,1,false);
 const revision=c.groups.at(-1)!.cards[0]!.revisions[0]!;
 expect(revision.request.count).toBe(2);expect(revision.request.resolved_seeds).toEqual(jobs.all().map(j=>j.seed));
 expect(revision.decision).toBe('undecided');expect(revision.job_ids).toEqual([]);expect(jobs.all()).toHaveLength(2);
 expect(()=>chats.repeat(c.id,card.id,1,true)).toThrow('Make or stop the open plan first.');
 c=chats.stop(c.id);c=chats.repeat(c.id,card.id,1,true);
 expect(c.groups.at(-1)!.cards[0]!.revisions[0]!.request.seed).toBe('random');
 expect(jobs.all()).toHaveLength(2);
}));

it('anchors replacements below replies and keeps only the latest revision approvable',async()=>fixture(async({chats,queue,jobs})=>{
 let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});
 queue.push([{operation:'create',request},{operation:'create',request:{...request,prompt:'Sibling'}}]);
 chats.send(c.id,{version:c.version,text:'Two scenes',assets:[]});c=await idle(chats,c.id);
 const [a,b]=c.groups[0]!.cards;const originalAnchor=a!.revisions[0]!.after_message_id;
 expect(originalAnchor).toBe(c.messages.at(-1)!.id);
 queue.push([{operation:'create',request:{...request,prompt:'Updated scene'}}]);
 chats.send(c.id,{version:c.version,text:'Change this scene',assets:[],card_id:a!.id,revision:1});c=await idle(chats,c.id);
 expect(c.groups[0]!.cards).toHaveLength(2);
 const revised=c.groups[0]!.cards[0]!;expect(revised.revisions).toHaveLength(2);
 expect(revised.revisions[0]!.after_message_id).toBe(originalAnchor);
 expect(revised.revisions[1]!.after_message_id).toBe(c.messages.at(-1)!.id);
 await expect(decide(chats,c.id,[],1)).rejects.toThrow('changed');
 expect(jobs.all()).toHaveLength(0);
 c=chats.revise(c.id,a!.id,2,{...request,prompt:'Manual change'});
 expect(c.groups[0]!.cards[0]!.revisions[2]!.after_message_id).toBe(c.messages.at(-1)!.id);
 await decide(chats,c.id);expect(jobs.all()).toHaveLength(2);chats.stop(c.id);
}));

it('only skips images for unambiguous settings changes',()=>{
 for(const text of ['Set seed to 42','Please change the output count to 3.','Generate 2 variations','Change aspect ratio to 9:16'])expect(settingsOnlyMessage(text)).toBe(true);
 for(const text of ['Set seed to 42 and add fog','Make it brighter','What was in that picture?','Generate 2 variations of the face'])expect(settingsOnlyMessage(text)).toBe(false);
});
it('reattaches request images on follow-ups, deduplicates them, and retains settings without images',async()=>fixture(async({chats,db,paths,requests})=>{
 const sharp=(await import('sharp')).default;
 const relative='media/originals/reference.png';mkdirSync(path.dirname(path.join(paths.data,relative)),{recursive:true});
 await sharp({create:{width:4,height:4,channels:3,background:'green'}}).png().toFile(path.join(paths.data,relative));
 db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run('reference','image','Reference',relative,JSON.stringify({mode:'sfw'}),'2026-01-01');
 let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'reference-to-video'});
 const stored=JSON.parse((db.prepare('SELECT body_json FROM chats WHERE id=?').get(c.id) as any).body_json);
 stored.assets=['reference'];stored.groups=[{id:'prior',state:'released',workflow:'reference-to-video',cards:[{id:'card',workflow:'reference-to-video',revisions:[{number:1,decision:'approved',job_ids:[],notes:{reference:'Green scene'},request:{...request,workflow:'reference-to-video',references:[{id:'ref',asset_id:'reference',kind:'image',role:'first_frame'}]}}]}]}];
 db.prepare('UPDATE chats SET body_json=? WHERE id=?').run(JSON.stringify(stored),c.id);
 const payload=()=>{const parts=requests.at(-1).messages.flatMap((m:any)=>Array.isArray(m.content)?m.content:[]);const text=parts.filter((p:any)=>p.type==='text').map((p:any)=>p.text).join('');return{images:parts.filter((p:any)=>p.type==='image_url'),text};};
 chats.send(c.id,{version:c.version,text:'Add mist to the scene',assets:['reference']});c=await idle(chats,c.id);
 expect(c.messages.at(-1)?.transcript?.end).toBeUndefined();expect(payload().images).toHaveLength(1);expect(payload().text).toContain('Green scene');expect(payload().text).toContain('first_frame');
 chats.send(c.id,{version:c.version,text:'Make the background darker',assets:[]});c=await idle(chats,c.id);expect(payload().images).toHaveLength(1);
 chats.send(c.id,{version:c.version,text:'Set seed to 42',assets:[]});c=await idle(chats,c.id);expect(payload().images).toHaveLength(0);expect(payload().text).toContain('Green scene');expect(payload().text).toContain('A quiet landscape');
}));

const failure=(status:number)=>()=>new Response(JSON.stringify({error:{message:'Synthetic provider failure '+status,code:status}}),{status,headers:{'content-type':'application/json'}});
it.each([
 ['a connection failure','provider',new Error('Upstream 502 from provider')],
 ['a rate limit','busy',failure(429)],
 ['an account out of credit','credit',failure(402)],
 ['a server error','provider',failure(500)],
])('stores why a turn stopped as a value after %s, and keeps what the service said out of the project',async(_,end,answer)=>fixture(async({chats,queue})=>{
 let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});
 queue.push(answer);
 chats.send(c.id,{version:c.version,text:'Create a scene',assets:[]});c=await idle(chats,c.id);
 const turn=c.messages.at(-1)!.transcript!;expect(turn).toMatchObject({state:'failed',end});expect(turn).not.toHaveProperty('error');
 expect(c).not.toHaveProperty('error');expect(JSON.stringify(c.messages)).not.toMatch(/Synthetic provider failure|Connection error/);
}));
it('ends a turn that fails for an unexpected reason as an error, without the exception text',async()=>fixture(async({chats,queue})=>{
 let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});queue.push({say:'Never sent'});
 (chats as any).toolSession=()=>{throw Error('ENOENT: no such file or directory, open C:/synthetic/missing.png');};
 chats.send(c.id,{version:c.version,text:'Create a scene',assets:[]});c=await idle(chats,c.id);
 expect(c.messages.at(-1)!.transcript).toMatchObject({state:'failed',end:'error'});expect(c).not.toHaveProperty('error');
 expect(JSON.stringify(c)).not.toContain('ENOENT');
}));
it('ends a turn that runs out of steps at the 16th model request as turn_limit',async()=>fixture(async({chats,queue,requests})=>{
 let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});
 for(let i=0;i<16;i++)queue.push([{operation:'kind',kind:'image'}]);
 chats.send(c.id,{version:c.version,text:'Create a scene',assets:[]});c=await idle(chats,c.id);
 expect(requests).toHaveLength(16);expect(c.messages.at(-1)!.transcript).toMatchObject({state:'failed',end:'turn_limit'});expect(c).not.toHaveProperty('error');
}));
it('ends a reply cut off by a restart as restart, and the project is idle again',async()=>fixture(async({chats,queue,requests,db,paths,jobs})=>{
 let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});
 let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});
 queue.push(async()=>{await held;return sse({choices:[{index:0,delta:{content:'Late reply.'},finish_reason:'stop'}]});});
 chats.send(c.id,{version:c.version,text:'Create a scene',assets:[]});
 for(let i=0;i<200&&!requests.length;i++)await new Promise(r=>setTimeout(r,5));
 const restarted=new Chats(db,paths,jobs);
 try{
  const after=restarted.view(c.id);
  expect(after.activity).toBe('idle');expect(after.messages.at(-1)!.transcript).toMatchObject({state:'failed',end:'restart'});expect(after).not.toHaveProperty('error');
 }finally{release();await restarted.close();}
}));
it('lists projects from one read, keeps an untitled one untitled, and keeps a project the owner named “New chat”',async()=>fixture(async({chats,db,paths,jobs})=>{
 const untitled=chats.create('sfw');expect(untitled.title).toBe('');
 let named=chats.create('sfw');named=chats.settings(named.id,named.version,{title:'New chat'});
 // Saved when an untitled project was stored as "New chat".
 const old=chats.create('sfw');db.prepare(`UPDATE chats SET body_json=json_set(body_json,'$.title','New chat') WHERE id=?`).run(old.id);
 const restarted=new Chats(db,paths,jobs);
 try{
  const list=restarted.list('sfw');
  expect(Object.fromEntries(list.map(p=>[p.id,p.title]))).toEqual({[untitled.id]:'',[named.id]:'New chat',[old.id]:''});
  expect(list.every(p=>p.failed===false&&p.created_at)).toBe(true);expect(list[0]).not.toHaveProperty('error');
 }finally{await restarted.close();}
}));
it('keeps a saved proposal reviewable when the model response times out',async()=>fixture(async({chats,queue})=>{
 let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});
 queue.push([{operation:'create',request}],new Error('Request timed out.'));
 chats.send(c.id,{version:c.version,text:'Create a scene',assets:[]});c=await idle(chats,c.id);
 expect(c.messages.at(-1)!.transcript!.end).toBe('timeout');expect(c.groups[0]!.state).toBe('reviewing');expect(c.groups[0]!.cards[0]!.revisions).toHaveLength(1);
}));
it('explains reference labels and ids instead of leaving the model to guess',async()=>fixture(async({chats,queue})=>{
 let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'reference-to-video'});
 // The fixture emits prepare_image, so exercise request validation directly without a paid provider call.
 expect(()=> (chats as any).request((chats as any).get(c.id),'reference-to-video',{...request,prompt:'Use <Picture 1>',output:{aspect:'16:9',size:'768p',duration_seconds:5},references:[{id:'image1',asset_id:'i',kind:'image',role:'first_frame'},{id:'video1',asset_id:'v',kind:'video',role:'reference',range:{start_seconds:0,duration_seconds:3}}]})).toThrow('input mapping');
}));

it('edits prompts with a full replacement while preserving other settings',async()=>fixture(async({chats,queue})=>{
 let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});queue.push([{operation:'create',request}]);chats.send(c.id,{version:c.version,text:'A scene',assets:[]});c=await idle(chats,c.id);
 const card=c.groups[0]!.cards[0]!;
 queue.push([{operation:'revise',request_id:card.id,changes:{prompt:'A softly lit landscape'}}]);
 chats.send(c.id,{version:c.version,text:'Soften the lighting',assets:[],card_id:card.id,revision:1});c=await idle(chats,c.id);
 expect(c.groups[0]!.cards[0]!.revisions.at(-1)!.request).toMatchObject({...request,output:{aspect:'16:9',size:'image-768'},prompt:'A softly lit landscape'});
}));

it('persists the sent request snapshot independently of later revisions',async()=>fixture(async({chats,queue})=>{
 let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});queue.push([{operation:'create',request}]);chats.send(c.id,{version:c.version,text:'Create a scene',assets:[]});c=await idle(chats,c.id);const card=c.groups[0]!.cards[0]!;
 queue.push([{operation:'revise',request_id:card.id,expected_revision:1,changes:{prompt:'A misty landscape'}}]);chats.send(c.id,{version:c.version,text:'Add mist',assets:[],card_id:card.id,revision:1,attach_request:true});c=await idle(chats,c.id);
 const message=c.messages.filter(m=>m.role==='user').at(-1)!;expect(message.request_attachment).toMatchObject({card_id:card.id,revision:1,request:{prompt:request.prompt}});expect(c.groups[0]!.cards[0]!.revisions.at(-1)!.request.prompt).toBe('A misty landscape');
 c=chats.revise(c.id,card.id,2,{...request,prompt:'Another edit'});expect(c.messages.find(m=>m.id===message.id)!.request_attachment!.request.prompt).toBe(request.prompt);
 expect(()=>chats.send(c.id,{version:c.version,text:'Missing target',assets:[],attach_request:true})).toThrow('Choose the draft to attach.');
}));

it('records rejected and successful attempts separately with exact arguments and timings',async()=>fixture(async({chats,queue,db})=>{
 let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});
 const invalid={...request,seed:'invalid'};
 queue.push([{operation:'create',request:invalid}],[{operation:'create',request}]);
 chats.send(c.id,{version:c.version,text:'Prepare a landscape',assets:[]});c=await idle(chats,c.id);
 const message=c.messages.at(-1)!,turn=message.transcript!,tools=turn.steps.filter(s=>s.kind==='tool');
 expect(turn.state).toBe('completed');expect(Date.parse(turn.ended_at!)).toBeGreaterThanOrEqual(Date.parse(turn.started_at));
 expect(tools.map(s=>s.state)).toEqual(['failed','succeeded']);expect(tools[0]!.input).toEqual(flatRequest(invalid));expect(tools[1]!.input).toEqual(flatRequest(request));expect(tools.every(s=>s.ended_at&&s.result)).toBe(true);
 expect(c.messages.filter(m=>m.role==='assistant')).toHaveLength(1);expect(c.messages.some(m=>m.text.includes('A request tool failed'))).toBe(false);expect(c.messages.at(-1)?.transcript?.end).toBeUndefined();
 const stored=JSON.parse((db.prepare('select body_json from chats where id=?').get(c.id) as any).body_json);expect(stored.messages.at(-1).transcript).toEqual(turn);
}));

it('Chat supplies owner LoRA guidance and approves without a pricing service',async()=>fixture(async({chats,jobs,queue,requests,paths})=>{
  writeFileSync(path.join(paths.config,'loras.json'),JSON.stringify([{id:'watercolor',revision:'v1',name:'Watercolor',route:'image',availability:'all',description:'Soft landscapes. Use 0.8 to preserve detail.',default_scale:.8,trigger_words:['watercolor'],source:{provider:'civitai',model_id:5,version_id:10,file_id:20,url:'https://civitai.com/api/download/models/10',sha256:'a'.repeat(64),size_bytes:1000}},{id:'hidden',revision:'v2',name:'Private adapter',route:'image',availability:'spicy'}]));
  let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-image'});
  queue.push([{operation:'create',request:{...request,loras:[{id:'watercolor',revision:'v1',scale:.8}]}}]);chats.send(chat.id,{version:chat.version,text:'A watercolor landscape',assets:[]});chat=await idle(chats,chat.id);
  const context=JSON.stringify(requests[0]);expect(context).toContain('Soft landscapes. Use 0.8');expect(context).toContain('default_scale');expect(context).not.toContain('Private adapter');
  expect(chat.messages.at(-1)?.transcript?.end).toBeUndefined();const card=chat.groups[0]!.cards[0]!,proposal=card.revisions[0]!.request;expect(proposal.loras).toEqual([{id:'watercolor',revision:'v1',scale:.8}]);
  expect(jobs.all()).toHaveLength(0);
  await decide(chats,chat.id);
  expect(jobs.all()[0]).toMatchObject({request:{loras:proposal.loras}});expect(jobs.all()[0]).not.toHaveProperty('estimate');
}));

it('keeps a restated summary once, in its fuller form',async()=>fixture(async({chats,queue})=>{
  let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-image'});
  queue.push([{operation:'say',text:'I prepared Shot 1 and Shot 2 with Mara in her yellow coat at the lighthouse.'},{operation:'create',request}],{say:'I prepared Shot 1 and Shot 2 with Mara in her yellow coat at the old lighthouse.'});
  chats.send(chat.id,{version:chat.version,text:'Plan it',assets:[]});chat=await idle(chats,chat.id);
  const reply=chat.messages.at(-1)!.text;
  expect(reply).toBe('I prepared Shot 1 and Shot 2 with Mara in her yellow coat at the old lighthouse.');
}));

it('a full final answer stands alone, so text written before the tools ran cannot contradict it',async()=>fixture(async({chats,queue})=>{
  let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-image'});
  const final="I made three poster drafts from words only, so they do not use the attached reference. Each one names Maren's red wool hat, freckles and the brass lamp; check every result for her look before animating.";
  queue.push([{operation:'say',text:'I will prepare the posters as edits of your reference image.'},{operation:'create',request}],{say:final});
  chats.send(chat.id,{version:chat.version,text:'Plan the posters',assets:[]});chat=await idle(chats,chat.id);
  expect(chat.messages.at(-1)!.text).toBe(final);
}));

it('saves a new clip silent when nobody asked for sound, and tells the agent',async()=>fixture(async({chats,queue,requests})=>{
  let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-video'});
  queue.push([{operation:'create',request:{prompt:'Fog drifts over the pier',seed:'random',count:1,output:{aspect:'16:9',duration_seconds:5},audio:{output:'generated'}}}]);
  chats.send(chat.id,{version:chat.version,text:'A five-second clip of fog drifting over the pier',assets:[]});chat=await idle(chats,chat.id);
  const card=chat.groups[0]!.cards[0]!;expect(card.revisions.at(-1)!.request.audio?.output).toBe('silent');
  expect(JSON.stringify(requests.at(-1).messages)).toContain('Saved silent');
}));

it('keeps sound the owner asked for in words, and the plan does not call it added',async()=>fixture(async({chats,queue})=>{
  let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-video'});
  queue.push([{operation:'create',request:{prompt:'Noor walks the pier at dusk, footsteps on the boards',seed:'random',count:1,output:{aspect:'16:9',duration_seconds:5},audio:{output:'generated'}}}]);
  chats.send(chat.id,{version:chat.version,text:'Animate shot 2, we hear footsteps on the pier',assets:[]});chat=await idle(chats,chat.id);
  const card=chat.groups[0]!.cards[0]!;expect(card.revisions.at(-1)!.request.audio?.output).toBe('generated');
  const {checkDraft}=await import('../web/app/project/checks.js');
  expect(checkDraft(card as any,chat as any).map(c=>c.code)).not.toContain('added-sound');
}));

it('keeps the last selected draft in the plan and lets the agent reorder drafts',async()=>fixture(async({chats,queue,requests})=>{
  let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-image'});
  queue.push([{operation:'create',request:{...request,title:'Page 2'}},{operation:'create',request:{...request,title:'Page 1'}}]);
  chats.send(chat.id,{version:chat.version,text:'Two pages',assets:[]});chat=await idle(chats,chat.id);
  const [a,b]=chat.groups[0]!.cards;
  queue.push([{operation:'leave_out',request_id:a!.id,left_out:true},{operation:'leave_out',request_id:b!.id,left_out:true}]);
  chats.send(chat.id,{version:chat.version,text:'Drop both',assets:[]});chat=await idle(chats,chat.id);
  expect(chat.groups[0]!.cards.filter(c=>!c.left_out)).toHaveLength(1);
  expect(JSON.stringify(requests.at(-1).messages)).toContain('last selected draft');
}));

it('a silent clip does not keep describing sound in its prompt',async()=>fixture(async({chats,queue})=>{
  let chat=chats.create('sfw');chat=chats.settings(chat.id,chat.version,{workflow:'text-to-video'});
  queue.push([{operation:'create',request:{prompt:'integrated_multimodal_description: Fog over the pier.\noverall_soundscape: Low rumble of the ocean, wind whistling.\nnon_diegetic_music: N/A',seed:'random',count:1,output:{aspect:'16:9',duration_seconds:5},audio:{output:'silent'}}}]);
  chats.send(chat.id,{version:chat.version,text:'A quiet five-second clip of fog, silent',assets:[]});chat=await idle(chats,chat.id);
  const p=chat.groups[0]!.cards[0]!.revisions.at(-1)!.request.prompt;
  expect(p).toContain('overall_soundscape: Silence.');expect(p).not.toContain('rumble');
}));

it('approves a reference for a cast name when the owner asks, and refuses names outside the brief',async()=>fixture(async({chats,db,paths,queue,requests})=>{
 const sharp=(await import('sharp')).default;
 const relative='media/originals/ines.png';mkdirSync(path.dirname(path.join(paths.data,relative)),{recursive:true});
 await sharp({create:{width:4,height:4,channels:3,background:'blue'}}).png().toFile(path.join(paths.data,relative));
 db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run('ines','image','Reference: Ines',relative,JSON.stringify({mode:'sfw'}),'2026-01-01');
 let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});
 queue.push([{operation:'brief',brief:'## Characters\n- Ines: braid, round spectacles, green cardigan'}]);
 chats.send(c.id,{version:c.version,text:'Ines has a braid, round spectacles and a green cardigan.',assets:[]});c=await idle(chats,c.id);
 queue.push([{operation:'tool',name:'approve_reference',args:{name:'Kai',input:'input1'}},{operation:'tool',name:'approve_reference',args:{name:'ines',input:'input1'}}]);
 chats.send(c.id,{version:c.version,text:"Approve this as Ines's reference",assets:['ines']});c=await idle(chats,c.id);
 expect(c.messages.at(-1)?.transcript?.end).toBeUndefined();
 expect(c.choices?.references.Ines).toBe('ines');expect(c.choices?.references.Kai).toBeUndefined();
 const sent=JSON.stringify(requests.at(-1).messages);
 expect(sent).toContain('not in cast_and_places');expect(sent).toContain('approved');
}));

it('approves a reference from another project of the same mode by attaching it',async()=>fixture(async({chats,db,paths})=>{
 const sharp=(await import('sharp')).default;
 const relative='media/originals/elsewhere.png';mkdirSync(path.dirname(path.join(paths.data,relative)),{recursive:true});
 await sharp({create:{width:4,height:4,channels:3,background:'red'}}).png().toFile(path.join(paths.data,relative));
 db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run('elsewhere','image','Reference: Ines',relative,JSON.stringify({mode:'sfw'}),'2026-01-01');
 const c=chats.create('sfw');
 expect(()=>chats.choose(c.id,{shot:'#1',kind:'image',asset:'elsewhere'})).toThrow('Choose a result from this project.');
 const v=chats.choose(c.id,{reference:'Ines',asset:'elsewhere'});
 expect(v.choices?.references.Ines).toBe('elsewhere');
 const n=chats.create('nsfw');expect(()=>chats.choose(n.id,{reference:'Ines',asset:'elsewhere'})).toThrow();
}));

it('marks a cast entry Not needed without a picture, and undoes it',async()=>fixture(async({chats})=>{
 const c=chats.create('sfw');
 expect(chats.choose(c.id,{reference:'Blue Lantern',asset:'skip'}).choices?.references['Blue Lantern']).toBe('skip');
 expect(chats.choose(c.id,{reference:'Blue Lantern',asset:null}).choices?.references['Blue Lantern']).toBeUndefined();
}));

it('bringing back several drafts joins them into one plan',async()=>fixture(async({chats,queue})=>{
  let c=chats.create('sfw');c=chats.settings(c.id,c.version,{workflow:'text-to-image'});queue.push([{operation:'create',request}]);chats.send(c.id,{version:c.version,text:'Image',assets:[]});c=await idle(chats,c.id);
  const card=c.groups[0]!.cards[0]!;chats.stop(c.id);
  c=chats.restore(c.id,card.id,1,request);const groups=c.groups.length;
  expect(()=>chats.restore(c.id,card.id,1,request)).toThrow('Make or stop the open plan first.');
  c=chats.restore(c.id,card.id,1,{...request,prompt:'Another'},true);
  expect(c.groups).toHaveLength(groups);expect(c.groups.at(-1)!.cards).toHaveLength(2);
}));

it('edits the cast on purpose: a rename carries its approved picture and the brief follows',async()=>fixture(async({chats,db})=>{
  db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run('ref-noor','image','Noor','media/originals/n',JSON.stringify({mode:'sfw'}),'0001');
  let c=chats.create('sfw');
  c=chats.settings(c.id,c.version,{brief:'## Characters\n- Noor Haddad: deckhand, red scarf\n## Places\n- The Pier: long pier'});
  expect(c.cast!.map(e=>e.name)).toEqual(['Noor Haddad','The Pier']);
  c=chats.choose(c.id,{reference:'Noor Haddad',asset:'ref-noor'});
  c=chats.editCast(c.id,'Noor Haddad',{kind:'character',name:'Noor',look:'deckhand, red scarf, oilskin'});
  expect(c.choices!.references.Noor).toBe('ref-noor');expect(c.choices!.references['Noor Haddad']).toBeUndefined();
  expect(c.brief).toContain('- Noor: deckhand, red scarf, oilskin');expect(c.brief).not.toContain('Noor Haddad');
  c=chats.editCast(c.id,null,{kind:'prop',name:'The Lantern',look:'tin lantern'});
  expect(c.brief).toContain('## Props\n- The Lantern: tin lantern');
  c=chats.editCast(c.id,'The Pier',null);
  expect(c.cast!.map(e=>e.name)).toEqual(['Noor','The Lantern']);expect(c.brief).not.toContain('The Pier');
  // The owner rewording a line that no longer parses keeps the entry; deleting a name altogether removes it.
  c=chats.settings(c.id,c.version,{brief:'## Characters\n* NOOR — deckhand\n## Props\n- The Lantern: tin lantern'});
  expect(c.cast!.map(e=>e.name)).toEqual(['Noor','The Lantern']);
  c=chats.settings(c.id,c.version,{brief:'## Characters\n- Noor: deckhand'});
  expect(c.cast!.map(e=>e.name)).toEqual(['Noor']);
}));
