// Independent negative and positive controls for two related public replies and a private manifest.
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'
import {byName} from './source.mjs'
import {policy} from './invariants.mjs'
import {postconditions} from './postconditions.mjs'
import {reviewResponse} from './lifecycle.mjs'
import {sealedLayout,deliveredLayout} from './delivery.mjs'
const Ajv=createRequire(import.meta.url)('ajv/dist/2020').default
const task='T',expected=['A','B']
const member=(item,tabId,window=11,group=5)=>({item,tabId,window,group})
const others=[{tabId:40,window:11,group:5}]
const success=(key,receipt)=>({key,receipt,ok:true,effect:'done'})
const scope={task,browser:'Session',lease:'L',profile:'D',revision:42,complete:true,fenced:true,allowed:true,takeover:false,gap:false}
const original=[member('A',1),member('B',2)]
const start={
  a:{task,key:'K1',expected},
  r:{...success('K1','R1'),members:expected.slice(),groups:[5],unmanaged:structuredClone(others),sealed:true},
  s:{...scope,managed:original.map(p=>({...p,source:'temporary'})),others:structuredClone(others)},
  b:{task,key:'K2'},
  u:{...success('K2','R2'),report:{pages:original.map(p=>({...p,retained:true,detached:true})),delivered:true,unmanaged:structuredClone(others)}},
  t:{...scope,revision:43,managed:original.map(p=>({...p,source:'result',detached:true})),others:structuredClone(others)}
}
const cases=[
 ['valid',x=>{}],['reordered',({r,t,u})=>{r.members.reverse();t.managed.reverse();u.report.pages.reverse()}],
 ['guest-left',({t,u})=>{t.others=[];u.report.unmanaged=[]}],
 ['another-guest',({t,u})=>{t.others[0].tabId=500;u.report.unmanaged[0].tabId=500}],
 ['two-groups',({r,s,t,u})=>{r.groups.push(9);for(const v of [s.managed,t.managed,u.report.pages])Object.assign(v[1],{window:27,group:9})}],
 ['mixed-history',({u})=>{u.report.pages.push({item:'Archive',retained:false},{item:'Else',retained:true,tabId:33,window:2,group:19})}],
 ['borrow-accepted',({a,s,t})=>{a.includeBorrowed=true;s.managed[0].source=t.managed[0].source='borrowed'}],
 ['replayed-seal',({r})=>r.replayed=true,'HISTORICAL_REPLY'],
 ['replayed-finish',({u})=>u.replayed=true,'HISTORICAL_REPLY'],
 ['wrong-members',({r})=>r.members[1]='C','WRONG_DELIVERY'],
 ['duplicate-seal-member',({s})=>s.managed[1].item='A','INVALID_MEMBERS'],
 ['unknown-group',({s})=>s.managed[1].group=-1,'INVALID_MEMBERS'],
 ['same-native-tab',({s})=>s.managed[1].tabId=1,'INVALID_MEMBERS'],
 ['same-group-in-two-windows',({s})=>s.managed[1].window=12,'WRONG_WINDOW'],
 ['one-more',({s})=>s.managed.push({...member('C',4),source:'temporary'}),'UNEXPECTED_MEMBER'],
 ['empty-group-list',({r})=>r.groups=[],'UNPROVEN_GROUP'],
 ['another-group',({r})=>r.groups=[9],'UNPROVEN_GROUP'],
 ['repeated-group',({r})=>r.groups=[5,5],'UNPROVEN_GROUP'],
 ['no-borrowing',({s})=>s.managed[0].source='borrowed','BORROWED_MEMBER'],
 ['unlisted-guest',({r})=>r.unmanaged=[],'UNREPORTED_GUEST'],
 ['guest-in-another-window',({s})=>s.others[0].window=12,'OVERLAP'],
 ['duplicate-guest',({s,r})=>{s.others.push(s.others[0]);r.unmanaged.push(r.unmanaged[0])},'UNREPORTED_GUEST'],
 ['seal-guest-is-managed',({s})=>s.others[0].tabId=2,'OVERLAP'],
 ['old-observation',({t})=>t.revision=42,'STALE_OBSERVATION'],
 ['new-session',({t})=>t.browser='Restarted','STALE_OBSERVATION'],
 ['other-profile',({t})=>t.profile='Other','STALE_OBSERVATION'],
 ['new-lease',({t})=>t.lease='Next','STALE_OBSERVATION'],
 ['different-task',({b})=>b.task='Later','NOT_SEALED'],
 ['same-key',({b,u})=>b.key=u.key='K1','NOT_SEALED'],
 ['same-receipt',({u})=>u.receipt='R1','NOT_SEALED'],
 ['expired-identity',({t})=>t.task='Expired','WRONG_SCOPE'],
 ['silent',({u})=>delete u.report.delivered,'NOT_SETTLED'],
 ['negative',({u})=>u.report.delivered=false,'NOT_SETTLED'],
 ['pending-operation',({u})=>u.report.pending=['R3'],'NOT_SETTLED'],
 ['missing-record',({u})=>u.report.pages.pop(),'INCOMPLETE_RELEASE'],
 ['same-item-twice',({u})=>u.report.pages.push(u.report.pages[1]),'MEMBER_CHANGED'],
 ['wrong-record',({u})=>u.report.pages[0].tabId=4,'INCOMPLETE_RELEASE'],
 ['extra-claim',({u})=>u.report.pages.push({...member('Ghost',44),retained:true,detached:true}),'EXTRA_RETAINED'],
 ['another-tab-same-item',({t,u})=>t.managed[0].tabId=u.report.pages[0].tabId=4,'LAYOUT_CHANGED'],
 ['other-group',({t,u})=>t.managed[0].group=u.report.pages[0].group=9,'LAYOUT_CHANGED'],
 ['claimed-retention',({u})=>u.report.pages[0].retained=false,'INCOMPLETE_RELEASE'],
 ['ambiguous-end',({u})=>u.report.pages[0].tabId=2,'AMBIGUOUS_HISTORY'],
 ['not-detached',({t})=>t.managed[0].detached=false,'LAYOUT_CHANGED'],
 ['new-borrow',({t})=>t.managed[1].source='borrowed','LAYOUT_CHANGED'],
 ['no-detach-proof',({u})=>delete u.report.pages[1].detached,'INCOMPLETE_RELEASE'],
 ['guest-disappears',({u})=>u.report.unmanaged=[],'UNREPORTED_GUEST'],
 ['new-guest-unreported',({t})=>t.others.push({tabId:41,window:11,group:5}),'UNREPORTED_GUEST'],
 ['missing-guest-list',({u})=>delete u.report.unmanaged,'UNREPORTED_GUEST'],
 ['end-guest-is-managed',({t})=>t.others[0].tabId=1,'OVERLAP']
]
for(const key of ['s','t'])for(const [field,value] of Object.entries({complete:false,fenced:false,allowed:false,takeover:true,gap:true}))
 cases.push([key+'-'+field,x=>x[key][field]=value,'INCOMPLETE_LAYOUT'])
export function deliveryCheck(){
 const schema=new Ajv({strict:false,validateFormats:false})
 const ip=new Map(),op=new Map()
 for(const name of ['deliver','finish']){
   const spec=byName.get(name).tool
   ip.set(name,schema.compile(spec.inputSchema));op.set(name,schema.compile(spec.outputSchema))
 }
 const results=[]
 for(const [id,modify,expected] of cases){
   const args=structuredClone(start)
   modify(args)
   const {a,r,s,b,u,t}=args
   for(const [tool,input,reply] of [['deliver',a,r],['finish',b,u]]){
     assert(ip.get(tool)(input),id+' request')
     assert(op.get(tool)(reply),id+' response')
   }
   let stage='ordinary',code='accepted'
   try{
     for(const [tool,input,reply] of [['deliver',a,r],['finish',b,u]]){policy(tool,input,ip);postconditions(tool,input,reply);reviewResponse(tool,input,reply)}
     stage='seal'
     const token=sealedLayout(a,r,s)
     stage='finish'
     const result=deliveredLayout(token,b,u,t)
     assert(result.layout&&result.asOf===t.revision&&result.count===a.expected.length&&!('business' in result))
   }catch(err){code=err.message}
   assert.equal(code,expected??'accepted',id)
   results.push({id,stage,code})
 }
 const count=(stage)=>results.filter(r=>r.stage===stage&&r.code!=='accepted').length
 return {report:{pairs:results.length,accepted:results.filter(r=>r.code==='accepted').length,ordinary:count('ordinary'),seal:count('seal'),finish:count('finish')},results}
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1])console.log(JSON.stringify(deliveryCheck(),null,2))
