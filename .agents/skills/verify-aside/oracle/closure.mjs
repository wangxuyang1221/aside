// Coordinator-only proposal for DAILY tabs. Run after authentication, lease fencing,
// operation reservation, explicit layout permission and wire checks. These inputs
// come from the host ledger and paired extension, never from page JS or an LLM.
import {isDeepStrictEqual as same} from 'node:util'

const text=v=>typeof v==='string'&&v.length>0
const nat=v=>Number.isSafeInteger(v)&&v>=0
const categorical=['owner','profile','browser','lease','task','item','document','source']
const counters=['tabId','window','index','layoutRevision','editRevision','stopRevision','controlRevision']
const valid=s=>!!s&&categorical.every(k=>text(s[k]))&&counters.every(k=>nat(s[k]))&&
  (nat(s.group)||s.group===-1)&&['borrowed','temporary','result'].includes(s.source)
const clear=s=>['stopped','activeHuman','sealed','pinned','dialog','split','moved','pending','uncertain','protectedGroup'].every(k=>s[k]===false)
const held=reason=>({action:'retain',reason})
const permitted=()=>({action:'request-removal'})
const live=(token,ticket,now,s)=>text(token?.id)&&token.id===ticket&&token.unused===true&&same(token.subject,s)&&
  nat(token.issued)&&nat(token.expires)&&nat(now)&&token.issued<=now&&now<token.expires&&token.expires-token.issued<=30000

export function closurePlan(tool,args,host){
  const {now,subject:s,observed,proof,approval,trace}=host
  if(tool==='stop'||tool==='release')return held('RETURN_ONLY')
  if(tool!=='finish'&&tool!=='close')return held('UNSUPPORTED')
  if(!valid(s)||args.task!==s.task||!same(s,observed)||host.leaseFenced!==true||host.authorized!==true)
    return held('STALE_PROOF')
  if(tool==='close'&&(args.item!==s.item||!live(proof,args.proof,now,s)))
    return held('STALE_PROOF')
  if(!clear(s)||!trace||trace.current!==true||trace.changedSinceReview!==false)return held('PROTECTED')
  // Only automation-owned pages whose whole exposure history is known can use the automatic path.
  const clean=s.source!=='borrowed'&&trace.fromCreation===true&&trace.unobserved===false&&
    trace.everExposed===false&&trace.foreignEdit===false&&trace.allFrames===true&&trace.savedOrDisposable===true
  if(tool==='finish')return s.source==='temporary'&&clean?permitted():held('PRESERVE')
  if(clean)return permitted()
  // A human can independently approve discarding this exact page after review. This never
  // grants generic closing authority, answers a browser dialog or bypasses a takeover.
  if(!live(approval,approval?.id,now,s)||approval.issued<proof.issued||approval.forProof!==args.proof||
     approval.intent!==args.key||approval.purpose!=='discard-this-page'||approval.userConfirmed!==true)
    return held('PROTECTED')
  return permitted()
}

// One member only. "done" confirms the requested disappearance, never the absence of site effects.
// If an observer cannot rule out a conflict, keep disposition and causal attribution separate.
export function closureOutcome(dispatch,observation){
  if(dispatch?.admitted===false&&dispatch.sent===false&&dispatch.fenced===true)return {state:'settled',effect:'none'}
  const o=observation
  if(dispatch?.sent===true&&dispatch.admitted===true&&text(dispatch.id)&&o?.replyTo===dispatch.id&&
     valid(dispatch.subject)&&same(dispatch.subject,o.subject)&&o.ack===true&&o.absent===true&&
     o.noReplacement===true&&o.gap===false&&o.cancelled===false&&o.expired===false&&
     o.dismissed===false&&o.intervened===false&&o.competingClose===false)
    return {state:'settled',effect:'done'}
  return {state:'settled',effect:'unknown',next:'reconcile'}
}
