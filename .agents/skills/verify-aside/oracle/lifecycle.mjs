// Proposed additional checks. Apply after JSON Schema, policy and postconditions.
// This is a fail-closed model of the coordinator, not a network or browser client.
import {isDeepStrictEqual as equal} from 'node:util'
import {byName} from './source.mjs'

const ensure=(condition,code)=>{if(!condition)throw Error(code)}
const contains=(object,keys)=>keys.some(k=>Object.hasOwn(object,k))
const optional=(value,allowed)=>value===undefined||allowed.includes(value)
const prefixFields=['completed','total','failedIndex','uncertainIndex']
const operation=tool=>['root','page'].includes(byName.get(tool)?.action)
const observation=['outcome','status','wait','stop']
const checkOnly=[...observation,'reconcile','handoff']
const allowedEffect={queued:['none'],sent:['unknown'],pending:['unknown'],settled:['done','partial','unknown','none'],expired:['unknown']}
const tombstone=['key','receipt','tool','state','effect','expiresAt','next','code','needs']
function fields(tool,r,expected){
 const any=contains(r,prefixFields)
 if(!any)return
 ensure(tool==='fill','FOREIGN_PREFIX')
 const n=r.total??expected
 ensure(Number.isSafeInteger(r.completed)&&Number.isSafeInteger(n)&&n>0&&
    (expected===undefined||n===expected)&&r.completed>=0&&r.completed<=n,'INVALID_PREFIX')
 ensure(r.uncertainIndex===undefined||r.failedIndex===undefined,'TWO_FAILURES')
 for(const k of ['failedIndex','uncertainIndex'])if(r[k]!==undefined)
    ensure(r[k]===r.completed&&r.completed<n&&r.total===n,'INVALID_INDEX')
 if(r.effect==='done')ensure(r.completed===n,'SHORT_SUCCESS')
 else if(r.effect==='none')ensure(!r.completed&&r.uncertainIndex===undefined,'NONE_WITH_EFFECT')
 else if(r.effect==='partial')
    ensure(r.completed<n&&(r.uncertainIndex!==undefined||(r.completed>0&&r.failedIndex!==undefined)),'BAD_PARTIAL')
}

export function reviewEntry(r,{redacted=false,count}={}){
 ensure(operation(r.tool),'NOT_AN_OPERATION')
 ensure(allowedEffect[r.state]?.includes(r.effect),'STATE_EFFECT')
 if(r.batch)ensure(!redacted&&r.tool==='group'&&r.state==='settled'&&r.scope==='root','FOREIGN_BATCH')
 if(redacted)return // The preceding layer restricts conflicts to five fields.
 if(r.state==='expired'){
   ensure(Object.keys(r).every(k=>tombstone.includes(k))&&optional(r.code,['EXPIRED'])&&
       optional(r.next,['reconcile','handoff','stop'])&&optional(r.needs,['reconcile','handoff']),'TOMBSTONE')
   return
 }
 if(r.state==='queued'){
   ensure(optional(r.next,observation)&&optional(r.needs,['status'])&&
     !contains(r,[...prefixFields,'page','pending','artifact','report','events','after']),'QUEUE_HINT')
 }
 if(r.state==='sent'||r.state==='pending'){
   const bound=r.state==='pending'
   ensure(optional(r.next,bound?[...checkOnly,'answer']:checkOnly)&&
     optional(r.needs,bound?['answer','status','reconcile','handoff']:['status','reconcile','handoff']),'CHANNEL_HINT')
 }
 if(r.state==='settled'&&(r.effect==='unknown'||r.uncertainIndex!==undefined))
    ensure(['reconcile','stop','handoff'].includes(r.next)&&optional(r.needs,['status','reconcile','handoff']),'UNKNOWN_HINT')
 if(r.state==='settled'&&r.effect==='done')
    ensure(optional(r.next,[...checkOnly,'inspect','review','export','answer']),'SUCCESS_HINT')
 if(r.state==='settled'&&r.effect==='partial')
    ensure(optional(r.next,[...checkOnly,'inspect','review']),'PARTIAL_HINT')
 fields(r.tool,r,count)
}

// A second delivery cannot rewrite the business result of an *identified*, retained,
// finalized operation. No reliance on the optional replayed flag. Call this only for
// the same authenticated input and the same retained response representation.
export function sameResponse(original,now){
 const omit=({replayed,...reply})=>reply
 ensure(equal(omit(original),omit(now)),'RESULT_CHANGED')
 return true
}

export function reviewResponse(name,input,r){
 if(!r.ok){
   if(byName.get(name).action==='read')ensure(!r.receipt&&!r.key&&!r.pending,'OPERATION_ON_READ')
   if(operation(name)&&r.receipt)ensure(r.key===input.key,'MISSING_ORIGINAL_KEY')
   fields(name,r,name==='fill'?input.fields?.length??1:undefined)
   if(r.effect==='partial')ensure([...checkOnly,'inspect','review'].includes(r.next),'PARTIAL_HINT')
   return true
 }
 if(name==='outcome'){
    const same=r.match==='same',args=input.expect?.args
    reviewEntry(r.operation,{redacted:r.match==='different',count:same&&r.operation.tool==='fill'?args.fields?.length??1:undefined})
 }
 if(name==='status'){
    const entries=r.history??[]
    // Keys alone are not unique outside their scope.
    ensure(new Set(entries.map(t=>t.receipt)).size===entries.length,'DUPLICATE_RECEIPT')
    for(const entry of entries)reviewEntry(entry)
 }
 return true
}

// One original operation, one owner, *contiguous committed revisions* in order.
// Do not use with polling responses, partial projections or independently ordered RPCs.
// The evidence for answerTo comes from the coordinator, never from page text.
export function logStep(prior,r,answerTo){
 reviewEntry(r)
 const old=prior?.last
 const prompts=new Set(prior?.used??[])
 if(!old)ensure(r.state==='queued','INITIAL_STATE')
 else{
   for(const k of ['receipt','key','tool'])ensure(old[k]===r[k],'OPERATION_CHANGED')
   for(const k of ['task','item','profile','scope'])
      if(r.state!=='expired'&&old[k]!==undefined)ensure(old[k]===r[k],'OWNER_CHANGED')
   if(equal(old,r)){
     ensure(!answerTo,'ANSWER_REUSED')
     return prior
   }
   const edge=old.state+'>'+r.state
   ensure(['queued>sent','queued>settled','sent>pending','pending>sent','pending>settled','sent>settled','settled>expired'].includes(edge),'ILLEGAL_EDGE')
   if(old.state==='queued'&&r.state==='settled')ensure(r.effect==='none','SKIPPED_DISPATCH')
   if((old.state==='sent'||old.state==='pending')&&r.state==='settled')ensure(r.effect!=='none','ERASED_DISPATCH')
 }
 if(r.state==='pending'){
    ensure(r.pending?.id&&r.page,'PROMPT_REQUIRED')
    ensure(!prompts.has(r.pending.id),'PROMPT_REUSED')
    prompts.add(r.pending.id)
 }
 if(old?.state==='pending'&&r.state==='sent')
    ensure(answerTo===old.pending.id,'WRONG_ANSWER')
 else ensure(answerTo===undefined,'UNSOLICITED_ANSWER')
 if(r.state==='settled'&&r.pending)ensure(!prompts.has(r.pending.id),'PROMPT_REUSED')
 return {last:structuredClone(r),used:[...prompts]}
}
