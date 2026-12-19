// Executable cross-checks for the proposed protocol after strict JSON Schema validation.
// This module has no browser, no allocation authority and no retry path.
import {byName} from './source.mjs'
import {isDeepStrictEqual as equal} from 'node:util'
const appendCodes=new Set([
 'NOT_ATTEMPTED','OUTCOME_UNKNOWN','MOVED_ONLY','STALE_CANDIDATE','STALE_TAB','STALE_GROUP',
 'WRONG_PROFILE','DUPLICATE_MEMBER','ALREADY_GROUPED','PINNED','SPLIT','BUSY','SHARED','COLLAPSED',
 'LAST_MEMBER','LAST_WINDOW_TAB','WINDOW_MISMATCH','GROUP_REPLACED','GROUP_BUSY','LAYOUT_CHANGED',
 'USER_STOPPED','CANCELLED','HUMAN_ACTIVE','TARGET_CLOSED','STALE','BRIDGE_ERROR','DELIVERY_MISMATCH'
])
export function postconditions(name,input,result,prior){
 const check=(value,what)=>{if(!value)throw Error(what)}
 const rule=byName.get(name)
 check(rule,'NO_TOOL')
 const body=result
 const op=rule.action==='root'||rule.action==='page'
 const list=input.fields??[input]
 const batch=(value,verified,count)=>{
   check(value.verified===verified&&(count===undefined||value.results.length===count),'APPEND_BATCH')
   const completed=new Set()
   for(const row of value.results){
     if(row.state==='completed'){
       check(row.tabId!==undefined&&!completed.has(row.tabId)&&!row.code,'APPEND_COMPLETED')
       completed.add(row.tabId)
     }else{
       check(!verified&&appendCodes.has(row.code),'APPEND_FAILED')
       check((row.state==='unknown')===(row.code==='OUTCOME_UNKNOWN'),'APPEND_UNKNOWN')
     }
   }
 }
 const append=name==='group'&&input.append
 if(body.batch){
   check(append,'FOREIGN_BATCH')
   batch(body.batch,body.ok,append.length)
 }
 if(body.ok&&name==='group')check(!!append===!!body.batch,'APPEND_VARIANT')
 const prefix=(r,n)=>{
   if(n!==undefined){
     check(Number.isSafeInteger(r.completed)&&r.completed>=0&&r.completed<=n,'INVALID_PREFIX')
     if(r.total!==undefined)check(r.total===n,'INVALID_TOTAL')
   }
   if(r.failedIndex!==undefined)check(r.failedIndex===r.completed&&r.completed<r.total,'INVALID_FAILED_INDEX')
   if(r.uncertainIndex!==undefined)check(r.uncertainIndex===r.completed&&r.completed<r.total,'INVALID_UNCERTAIN_INDEX')
   if(r.failedIndex!==undefined&&r.uncertainIndex!==undefined)check(false,'TWO_FAILURES')
   if(r.effect==='none')check(!r.completed&&r.uncertainIndex===undefined,'NONE_WITH_EFFECT')
   if(r.effect==='partial'&&n!==undefined)check(r.total===n&&r.completed<n&&
       (r.uncertainIndex!==undefined||(r.completed>0&&r.failedIndex!==undefined)),'MISSING_PREFIX')
 }
 // Queries, paged history and same-intent lookup share the lifecycle invariant.
 const entry=(r,redacted=false)=>{
    const {state,effect}=r
    if(r.batch){
      check(!redacted&&r.tool==='group'&&state==='settled'&&r.scope==='root','FOREIGN_BATCH')
      batch(r.batch,effect==='done'&&!r.code)
    }
    if(['queued','sent','pending'].includes(state))check(effect!=='done','NONTERMINAL_DONE')
    if(state==='queued')check(effect==='none','QUEUED_EFFECT')
    if(['sent','pending','expired'].includes(state))check(effect==='unknown','DISPATCH_EFFECT')
    if(!redacted){
      if(state==='pending')check(r.pending?.id&&r.page,'MISSING_PROMPT')
      if(r.pending&&state!=='pending')check(state==='settled'&&effect==='done'&&r.needs==='answer'&&r.page,'MISPLACED_PROMPT')
      if(r.needs==='answer'||r.next==='answer')check(r.pending?.id&&r.page,'MISSING_PROMPT')
      if(state==='expired')check(!r.page&&!r.pending&&!r.artifact&&!r.report,'EXPIRED_DETAIL')
      if(state==='settled'&&(effect==='unknown'||r.uncertainIndex!==undefined))
         check(['reconcile','stop','handoff'].includes(r.next),'UNSAFE_NEXT')
      if(effect==='unknown'&&r.next)check(['outcome','reconcile','handoff','stop','answer','wait'].includes(r.next),'UNSAFE_NEXT')
      if(['evaluate','run_local'].includes(r.tool)&&['SCRIPT_ERROR','ENCODE_FAILED'].includes(r.code))
        check(effect!=='none','SCRIPT_HAS_RUN')
      if(r.tool==='fill'&&state==='settled'&&effect==='partial'){
         check(r.total>0,'INVALID_TOTAL')
         prefix(r,r.total)
      }
      if(effect==='none')check(!r.completed&&r.uncertainIndex===undefined,'NONE_WITH_EFFECT')
    }else{
      check(Object.keys(r).every(k=>['key','tool','receipt','state','effect'].includes(k)),'CONFLICT_DETAIL')
    }
 }
 if(!body.ok){
   if(op&&body.key)check(body.key===input.key,'WRONG_KEY')
   if(body.effect==='unknown')check(['outcome','reconcile','handoff','stop','answer'].includes(body.next),'UNSAFE_NEXT')
   if(body.next==='answer'||body.needs==='answer'||body.code==='PROMPT'||body.pending)
     check(body.next==='answer'&&body.page&&body.pending?.id&&body.code==='PROMPT'&&body.receipt&&body.effect==='unknown','UNBOUND_PROMPT')
   if(body.pending&&name==='answer')check(body.pending.id!==input.prompt,'SAME_PROMPT')
   if(body.receipt&&rule.action==='page'&&body.page)check(input.page!==body.page,'RECYCLED_PAGE')
   if(name==='fill'&&(body.effect==='partial'||body.completed!==undefined||body.uncertainIndex!==undefined))prefix(body,list.length)
   if(['evaluate','run_local'].includes(name)&&['SCRIPT_ERROR','ENCODE_FAILED'].includes(body.code))
      check(body.effect!=='none','SCRIPT_HAS_RUN')
   return true
 }
 if(op){
   check(body.key===input.key&&body.effect==='done'&&body.receipt,'WRONG_KEY')
   if(rule.action==='page')check(body.page&&body.page!==input.page,'RECYCLED_PAGE')
   if(body.replayed&&prior){
     const {replayed,...a}=body,{replayed:earlier,...b}=prior
     check(equal(a,b),'REPLAY_MUTATED')
   }
 }
 if(body.pending||body.needs==='answer')check(body.pending?.id&&body.needs==='answer','PROMPT_HINT')
 if(body.pending&&name==='answer')check(body.pending.id!==input.prompt,'SAME_PROMPT')
 if(name==='wait'){
   const n=input.delayMs!==undefined?0:input.conditions?.length??1
   const m=body.matched
   check(m.every(i=>i<n)&&new Set(m).size===m.length,'INVALID_MATCHES')
   check(input.match==='any'?m.length>0:m.length===n,'MISSING_MATCH')
 }
 if(rule.action==='read'&&input.page&&body.page)check(body.page===input.page,'READ_CONSUMED_PAGE')
 if(input.cache===true)check(body.artifact,'NOT_CACHED')
 if(name==='fill')check(list.length===body.completed,'INCOMPLETE_FILL')
 if(name==='inspect'&&!input.cursor)check(body.kind===(input.kind??'tree'),'OBSERVATION_KIND')
 if(name==='inspect'&&input.kind==='diff')check(input.base===body.base,'BASE_MISMATCH')
 if(name==='status')check(body.kind===(input.task?'task':input.key?'history':'summary')&&(!input.task||body.task===input.task),'WRONG_STATUS')
 if(name==='status'){
   for(const r of body.history??[])entry(r)
   const m=body.members??[]
   check(new Set(m.map(t=>t.item)).size===m.length,'DUPLICATE_MEMBER')
   for(const row of m)if(row.inspectPage)
      check(row.access==='control'&&row.reason==='UNRESOLVED'&&!row.page&&!row.proof&&!row.review&&!row.pending,'UNSAFE_INSPECT_PAGE')
   for(const candidate of m.filter(t=>t.access==='popup')){
      check(!candidate.page&&!candidate.review,'UNBOUND_CONTROL')
      if(candidate.reason==='ORIGIN_UNCONFIRMED')check(!candidate.originKey&&body.gaps?.includes('ORIGIN_UNCONFIRMED'),'ORIGIN_CLAIM')
   }
 }
 if(name==='deliver')check(equal([...input.expected].sort(),[...body.members].sort())&&body.sealed,'WRONG_DELIVERY')
 if(name==='verify')check((body.kind==='locator')===!!input.check.locator,'WRONG_CHECK')
 if(['trace','video','record'].includes(name)){
    const a=['start','stop','chapter','hints'].find(k=>Object.hasOwn(input.action,k))
    check(a===body.action,'WRONG_RECORDING')
 }
 if(name==='go'&&input.to?.where==='new')check(body.opened?.item&&body.opened.page!==body.page,'WRONG_NEW_PAGE')
 if(name==='open'&&input.mode)check(input.mode===body.mode,'WRONG_MODE')
 if(['open','attach','review'].includes(name)&&input.task)check(body.task===input.task,'WRONG_TASK')
 if(name==='review')check(body.item===input.item,'WRONG_ITEM')
 if(name==='request'&&input.request)check(body.entry.request===input.request||body.entry.id===input.request,'WRONG_REQUEST')
 if(name==='route')check(body.scope===(input.scope??'page'),'WRONG_RULE_SCOPE')
 if(name==='state')check(body.action===(input.action.export?'export':'restore'),'WRONG_STATE')
 if(name==='outcome'){
   const r=body.operation
   check(input.expect?body.match!=='unchecked':body.match==='unchecked','MATCH_FLAG')
   if(input.receipt)check(input.receipt===r.receipt,'WRONG_RECEIPT')
   if(input.key)check(input.key===r.key,'WRONG_KEY')
   if(r.state==='expired')check(body.match!=='same','EXPIRED_MATCH')
   if(body.match==='same'){
     const {tool,args}=input.expect
     check(r.tool===tool&&r.key===args.key,'WRONG_OPERATION')
     if(r.batch){
       check(tool==='group'&&args.append,'FOREIGN_BATCH')
       batch(r.batch,r.effect==='done'&&!r.code,args.append.length)
     }
     if(args.page&&r.page)check(args.page!==r.page,'RECYCLED_PAGE')
     if(tool==='answer'&&r.pending)check(r.pending.id!==args.prompt,'SAME_PROMPT')
     if(args.task)check(r.task===args.task,'WRONG_TASK')
     if(args.item)check(r.item===args.item,'WRONG_ITEM')
     if(tool==='fill'&&r.state==='settled'){
       const n=args.fields?.length??1
       if(r.effect==='partial'||r.completed!==undefined)prefix(r,n)
       if(r.effect==='done')check(r.completed===n,'INCOMPLETE_FILL')
     }
   }
   entry(r,body.match==='different')
 }
 return true
}
