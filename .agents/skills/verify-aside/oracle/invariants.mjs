// Independent of the laboratory facade. This is an executable subset of policy,
// after structural validation and BEFORE checking approvals or touching the browser.
import {byName} from './source.mjs'
export function policy(name,a,parsers){
 const reject=code=>{throw Error(code)}
 if(!parsers.get(name)?.(a))reject('INVALID_ARGUMENT')
 if(name==='outcome'&&a.expect){
   const {tool,args}=a.expect
   if(!['root','page'].includes(byName.get(tool)?.action))reject('INVALID_EXPECT')
   // A structurally valid operation can still contain a forbidden field combination.
   try{policy(tool,args,parsers)}catch{reject('INVALID_EXPECT')}
   if(a.key&&args.key!==a.key)reject('KEY_MISMATCH')
 }
 if(name==='fill'){
   const list=a.fields??[a]
   for(const [index,f] of list.entries()){
     const v=f.value
     if(f.submit&&(index!==list.length-1||!(typeof v==='string'||'type' in v||'grant' in v)))reject('INVALID_SUBMIT')
   }
 }
 if(name==='drop'&&a.data){
   const types=a.data.map(d=>d.mime.trim().toLowerCase())
   if(types.some(t=>!t)||new Set(types).size!==types.length)reject('INVALID_MIME')
 }
 if(name==='pointer'&&a.gesture.path){
   let paused=0
   const held=new Set()
   for(const s of a.gesture.path){
     if(s.down){
       if(held.has(s.down))reject('UNBALANCED')
       held.add(s.down)
     }
     if(s.up&&!held.delete(s.up))reject('UNBALANCED')
     paused+=s.pause??0
   }
   if(held.size)reject('UNBALANCED')
   if(paused>2000)reject('OVER_BUDGET')
 }
 if(name==='click'&&a.modifiers?.includes('ControlOrMeta')&&a.modifiers.includes('Meta'))reject('DUPLICATE_MODIFIER')
 if(name==='set_cookies'&&a.change.set?.path!==undefined&&!a.change.set.path.startsWith('/'))reject('INVALID_PATH')
 return true
}

// A same-intent match alone does not authorize a retry. This decision function
// checks an already authenticated outcome. It never emits a write or a new key.
export function classify(request,reply){
 if(!reply?.ok||reply.match!=='same')return 'reconcile'
 const r=reply.operation
 if(!r||!r.receipt||r.key!==request.args.key||r.tool!==request.tool||
    (request.args.task&&r.task!==request.args.task)||(request.args.item&&r.item!==request.args.item)||
    (r.page&&r.page===request.args.page)||
    (request.task&&r.task!==request.task)||(request.item&&r.item!==request.item))return 'reconcile'
 if(r.state==='expired'||r.effect==='unknown'||r.uncertainIndex!==undefined||r.pending||r.needs)return 'reconcile'
 if(r.state!=='settled')return 'wait'
 if(r.code&&['STOPPED','HUMAN_ACTIVE','USER_EDITED','REVOKED'].includes(r.code))return 'handoff'
 if(r.effect==='done')return 'verify'
 if(r.effect==='none')return 'reobserve'
 const list=request.tool==='fill'?request.args.fields:null
 if(!list||r.effect!=='partial'||!r.page||!r.completed||r.completed!==r.failedIndex||
    r.total!==list.length||r.completed>=list.length||r.uncertainIndex!==undefined)return 'reconcile'
 return 'inspect-prefix'
}
