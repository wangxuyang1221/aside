// Policy examples for single members of a daily task. No browser is used.
import assert from 'node:assert/strict'
import {closurePlan,closureOutcome} from './closure.mjs'
import {reviewEntry} from './lifecycle.mjs'
import {fileURLToPath} from 'node:url'

const now=900,task='T',item='Item',key='close.2',proof='P.4'
const base={owner:'trusted',profile:'regular',browser:'start-4',lease:'L',task,item,document:'D',source:'temporary',
    tabId:25,window:4,index:1,group:-1,layoutRevision:2,editRevision:1,stopRevision:0,controlRevision:1,
    stopped:false,activeHuman:false,sealed:false,pinned:false,dialog:false,split:false,moved:false,
    pending:false,uncertain:false,protectedGroup:false}
const snapshot=(subject,yes)=>({now,authorized:true,leaseFenced:true,subject,observed:{...subject},
  trace:{fromCreation:true,current:true,unobserved:false,everExposed:false,foreignEdit:false,
    allFrames:true,changedSinceReview:false,savedOrDisposable:true},
  proof:{id:proof,unused:true,subject:{...subject},issued:500,expires:1200},
  approval:yes?{id:'user-action',subject:{...subject},forProof:proof,intent:key,userConfirmed:true,
      unused:true,purpose:'discard-this-page',issued:800,expires:1200}:undefined})
const request={close:{key,task,item,proof},release:{key,task,item},finish:{key,task},stop:{task}}
export function closureCheck(){
 const report={decisions:0,request:0,retain:0,closure:0,done:0,none:0,unknown:0}
 function check(t,host,expected,args=request[t]){
    const actual=closurePlan(t,args,host)
    assert.equal(actual.reason??actual.action,expected,t+' '+expected)
    assert.equal(actual.action,expected==='request-removal'?'request-removal':'retain')
    report.decisions++
    report[actual.action==='retain'?'retain':'request']++
 }
 const healthy=snapshot(base,false),approved=snapshot({...base,source:'borrowed'},true)
 for(const source of ['borrowed','result','temporary']){
   const host=snapshot({...base,source},false)
   check('stop',host,'RETURN_ONLY')
   check('release',host,'RETURN_ONLY')
   check('finish',host,source==='temporary'?'request-removal':'PRESERVE')
   check('close',host,source==='borrowed'?'PROTECTED':'request-removal')
 }
 check('close',approved,'request-removal')
 for(const [key,value] of Object.entries({fromCreation:false,everExposed:true,foreignEdit:true,unobserved:true,allFrames:false,savedOrDisposable:false})){
   const x={...healthy,trace:{...healthy.trace,[key]:value}}
   check('finish',x,'PRESERVE')
   check('close',x,'PROTECTED')
   check('finish',{...x,trace:{...x.trace,[key]:undefined}},'PRESERVE')
 }
 // Even freshly reviewed pages are not safe if the proof or intervention changed.
 for(const k of Object.keys(base)){
   const changed={...approved.subject,[k]:typeof base[k]==='number'?base[k]+1:typeof base[k]==='boolean'?!base[k]:'other'}
   check('close',{...approved,observed:changed},'STALE_PROOF')
   if(typeof base[k]==='boolean'){
     const subject={...approved.subject,[k]:true}
     check('close',snapshot(subject,true),'PROTECTED')
     check('close',snapshot({...subject,[k]:undefined},true),'PROTECTED')
   }
 }
 for(const tag of ['authorized','leaseFenced'])check('close',{...approved,[tag]:false},'STALE_PROOF')
 for(const key of ['current','changedSinceReview']){
   const trace={...approved.trace,[key]:key!=='current'}
   check('close',{...approved,trace},'PROTECTED')
 }
 for(const action of ['proof','approval']){
   for(const patch of [{issued:now+1},{expires:now},{unused:false},{expires:1e6},{subject:{...base}},{id:''}]){
     check('close',{...approved,[action]:{...approved[action],...patch}},action==='proof'?'STALE_PROOF':'PROTECTED')
   }
 }
 for(const patch of [{issued:300},{purpose:'allow-control'},{intent:'other'},{userConfirmed:false},{forProof:'past'}])
   check('close',{...approved,approval:{...approved.approval,...patch}},'PROTECTED')
 for(const k of ['task','item','proof'])check('close',approved,'STALE_PROOF',{...request.close,[k]:'stale'})
 const d={admitted:true,sent:true,id:'R1',subject:base}
 const o={replyTo:'R1',subject:{...base},absent:true,ack:true,gap:false,cancelled:false,expired:false,
     dismissed:false,intervened:false,competingClose:false,noReplacement:true}
 function outcome(dispatch,observed,expected){
   const result=closureOutcome(dispatch,observed)
   assert.equal(result.effect,expected)
   reviewEntry({tool:'close',key,receipt:'R1',...result})
   report[expected]++;report.closure++
 }
 outcome(d,o,'done')
 outcome({admitted:false,sent:false,fenced:true},null,'none')
 outcome({admitted:false,sent:false,fenced:false},null,'unknown')
 outcome(d,null,'unknown')
 outcome(d,{...o,dismissed:true,intervened:true,competingClose:true},'unknown')
 for(const [k,v] of Object.entries(o)){
    outcome(d,{...o,[k]:typeof v==='boolean'?!v:k==='subject'?{...base,tabId:42}:'R2'},'unknown')
    outcome(d,{...o,[k]:undefined},'unknown')
 }
 return report
}
if(process.argv[1]===fileURLToPath(import.meta.url))console.log(closureCheck())
