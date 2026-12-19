// Independent decision tables and minimal witnesses. This never issues an action.
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'
import {tools} from './source.mjs'
import {policy} from './invariants.mjs'
import {postconditions} from './postconditions.mjs'
import {reviewResponse,logStep,sameResponse} from './lifecycle.mjs'
const Ajv=createRequire(import.meta.url)('ajv/dist/2020').default
const op={key:'K',receipt:'R',tool:'fill'}
const fill={key:'K',page:'P',fields:[{target:'#a',value:'a'},{target:'#b',value:'b'}]}
const service={ok:true,kind:'history',protocol:6,recovery:'durable',coverage:[],tasks:['T']}
const prompt={id:'dialog1',kind:'dialog'}
const atoms={
 Q:{state:'queued',effect:'none'},
 S:{state:'sent',effect:'unknown'},
 P:{state:'pending',effect:'unknown',page:'PX',pending:prompt},
 N:{state:'settled',effect:'none'},
 D:{state:'settled',effect:'done',completed:2,total:2,page:'PD'},
 X:{state:'settled',effect:'partial',completed:1,total:2,failedIndex:1,page:'PX'},
 U:{state:'settled',effect:'unknown'},
 E:{state:'expired',effect:'unknown'}
}
const record=(tag,changes={})=>({...op,...atoms[tag],...(tag==='U'?{next:'reconcile'}:{}),...changes})
const next=['fix','inspect','status','outcome','allow','choose','wait','reconcile','stop','review','handoff','answer','export']
const decisions={
 Q:'status outcome wait stop',S:'outcome wait reconcile stop handoff',P:'outcome wait reconcile stop handoff answer',
 N:'fix inspect status outcome allow choose wait reconcile stop review handoff export',
 D:'inspect status outcome wait reconcile stop review handoff export',
 X:'inspect status outcome wait reconcile stop review handoff',
 U:'reconcile stop handoff',E:'reconcile stop handoff'
}
const query=(r)=>['outcome',{key:'K'},{ok:true,operation:r,match:'unchecked'}]
const history=(...history)=>['status',{key:'K'},{...service,history}]
const issue={ok:false,code:'FAILED',stage:'locate',effect:'none',next:'inspect'}
const args={key:'K',expect:{tool:'fill',args:fill}}
const partial={...issue,key:'K',receipt:'R',effect:'partial',completed:1,failedIndex:1,total:2,page:'P2'}
const positive={ok:true,key:'K',receipt:'R',page:'P2',effect:'done',completed:2}
const reject=f=>{try{f();return ''}catch(e){return e.message}}
export function lifecycleCheck(){
 const ajv=new Ajv({strict:false,validateSchema:true,validateFormats:false})
 const inputs=new Map(tools.map(t=>[t.name,ajv.compile(t.inputSchema)]))
 const outputs=new Map(tools.filter(t=>['fill','click','inspect','status','outcome'].includes(t.name)).map(t=>[t.name,ajv.compile(t.outputSchema)]))
 const trials=[]
 const test=(kind,label,expect,[name,input,reply])=>{
    policy(name,input,inputs)
    const valid=outputs.get(name)
    assert(valid(reply),label+' '+JSON.stringify(valid.errors))
    const old=reject(()=>postconditions(name,input,reply))
    const reason=old||reject(()=>reviewResponse(name,input,reply))
    assert.equal(!reason,expect,[label,name,reason].join('/'))
    trials.push({kind,label,name,accept:expect,old:!old,reason,input,reply})
 }
 for(const tag of Object.keys(atoms))for(const hint of [null,...next]){
   const r=record(tag)
   if(hint)r.next=hint
   else delete r.next
   const valid=hint===null?tag!=='U':decisions[tag].split(' ').includes(hint)
   for(const view of [query,history])test('direction',tag+'/'+(hint??'-'),valid,view(r))
 }
 for(const [label,r,ok=false] of [
   ['two prompts',record('D',{pending:prompt,next:'answer',needs:'answer'}),true],
   ['queue already produced a successor',record('Q',{page:'P2'})],
   ['queue with a completed prefix',record('Q',{completed:0,total:2})],
   ['archive still carries event URL',record('E',{events:[{seq:1,kind:'popup',url:'https://example.org/'}]})],
   ['archive still carries a cursor',record('E',{after:'F'})],
   ['archive reveals length',record('E',{completed:2,total:2})],
   ['archive directs inspection',record('E',{needs:'inspect'})],
   ['unknown origin',record('S',{tool:'inspect'})],
   ['partial on first field',record('X',{completed:0,uncertainIndex:0,failedIndex:undefined,next:'reconcile'}),true],
   ['done on short prefix',record('D',{completed:1})],
   ['unknown with index only',record('U',{uncertainIndex:1})],
   ['non-field action',record('D',{tool:'click'})],
   ['dispatched observation directs edit',record('S',{needs:'inspect'})]
 ])for(const view of [query,history])test('detail',label,ok,view(JSON.parse(JSON.stringify(r))))
 const failure={...issue,key:'K',receipt:'R'}
 for(const [label,ok,pair] of [
   ['orphan index',false,['fill',fill,{...issue,failedIndex:0}]],
   ['unknown with orphan total',false,['fill',fill,{...failure,effect:'unknown',next:'outcome',total:2}]],
   ['first field untouched',true,['fill',fill,{...failure,completed:0,failedIndex:0,total:2}]],
   ['prefix belongs to another tool',false,['click',{key:'K',page:'P',target:'#a'},partial]],
   ['success encoded as an error',true,['fill',fill,{...failure,stage:'encode',effect:'done',completed:2,total:2,next:'outcome'}]],
   ['receipt missing its original key',false,['fill',fill,{...issue,receipt:'R'}]],
   ['read claims a write',false,['inspect',{page:'P'},failure]],
   ['ordinary read error',true,['inspect',{page:'P'},issue]],
   ['duplicate receipts in one page',false,history(record('Q'),record('D',{key:'Y'}))],
   ['same key in two scopes',true,history(record('Q',{task:'T'}),record('D',{task:'TT',receipt:'RR'}))],
   ['redacted mismatch',true,['outcome',args,{ok:true,match:'different',operation:record('S')}]],
   ['confirmed prefix',true,['outcome',args,{ok:true,match:'same',operation:record('X')}]],
   ['full response',true,['fill',fill,positive]],
   ['partial response',true,['fill',fill,partial]]
 ])test('pair',label,ok,pair)
 const entries=Object.keys(atoms)
 const prior={Q:'Q',S:'QS',P:'QSP',E:'QSDE',U:'QSU',D:'QSD',X:'QSX',N:'QN'}
 const permitted={Q:'QSN',S:'SPDXU',P:'PSDXU',E:'E',U:'UE',D:'DE',X:'XE',N:'NE'}
 const changes=[]
 const walk=s=>[...s].reduce((last,k)=>logStep(last,record(k)),undefined)
 function edge(label,expect,f){
    const reason=reject(f)
    assert.equal(!reason,expect,label+'/'+reason)
    changes.push({label,accept:expect,reason})
 }
 for(const a of entries)for(const b of entries){
    const before=walk(prior[a])
    edge(a+'>'+b,permitted[a].includes(b),()=>logStep(before,record(b),a==='P'&&b==='S'?prompt.id:undefined))
 }
 const pending=walk('QSP')
 const advanced=logStep(pending,record('S'),prompt.id)
 const newPrompt={pending:{...prompt,id:'dialog2'},page:'PY'}
 const bound=logStep(undefined,record('Q',{task:'T',item:'I'}))
 for(const [label,f] of [
   ['start sent',()=>logStep(undefined,record('S'))],
   ['unsolicited',()=>logStep(walk('QS'),record('D'),'nothing')],
   ['wrong dialog',()=>logStep(pending,record('S'),'dialog2')],
   ['double consumption',()=>logStep(advanced,record('S'),prompt.id)],
   ['old prompt after answer',()=>logStep(advanced,record('P'))],
   ['old prompt in success',()=>logStep(advanced,record('D',{pending:prompt,needs:'answer'}))],
   ['owner',()=>logStep(bound,record('S',{task:'T',item:'J'}))],
   ['disappearing owner',()=>logStep(bound,record('S'))],
   ['key',()=>logStep(walk('QS'),record('D',{key:'K2'}))],
   ['receipt',()=>logStep(walk('QS'),record('D',{receipt:'R2'}))],
   ['tool',()=>logStep(walk('Q'),record('S',{tool:'click'}))],
   ['different original suffix',()=>logStep(walk('QSX'),record('X',{page:'P3'}))],
   ['mutated without replay flag',()=>sameResponse(positive,{...positive,page:'P3'})],
   ['failure lost prefix',()=>sameResponse(partial,{...issue,key:'K',receipt:'R'})]
 ])edge(label,false,f)
 edge('new dialog',true,()=>logStep(advanced,record('P',newPrompt)))
 edge('new dialog in success',true,()=>logStep(advanced,record('D',{...newPrompt,needs:'answer'})))
 edge('retained failure',true,()=>sameResponse(partial,{...partial}))
 edge('retained success',true,()=>sameResponse(positive,{...positive,replayed:true}))
 const report={pairs:trials.length,positive:trials.filter(t=>t.accept).length,
      alreadyRejected:trials.filter(t=>!t.old).length,newRejections:trials.filter(t=>t.old&&!t.accept).length,
      ordered:changes.length,allowed:changes.filter(t=>t.accept).length}
 return {trials,changes,report}
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
 const study=lifecycleCheck()
 if(process.argv.includes('--json'))console.log(JSON.stringify(study,null,2))
 else console.log(study.report)
}
