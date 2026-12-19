// Positive layout claims only. Apply *after* schemas, policy and request/result checks.
// The coordinator owns these observations. Never accept a manifest supplied by a page or an agent.
const requireProof=(yes,code)=>{if(!yes)throw Error(code)}
const natural=v=>Number.isSafeInteger(v)&&v>=0
const distinct=values=>values.length===new Set(values).size
const same=(a,b)=>distinct(a)&&distinct(b)&&a.length===b.length&&a.every(v=>b.includes(v))
const at=p=>[p.tabId,p.window,p.group]
const valid=p=>at(p).every(natural)
const samePlace=(a,b)=>!!(a&&b&&valid(a)&&valid(b)&&at(a).every((v,j)=>at(b)[j]===v))
const sameSet=(a,b)=>Array.isArray(a)&&Array.isArray(b)&&a.every(valid)&&b.every(valid)&&
 distinct(a.map(t=>t.tabId))&&distinct(b.map(t=>t.tabId))&&same(a.map(p=>at(p).join('/')),b.map(p=>at(p).join('/')))
const row=p=>({item:p.item,tabId:p.tabId,window:p.window,group:p.group,borrowed:p.source==='borrowed'})
function snapshot(obs,task){
 requireProof(obs.complete===true&&obs.fenced===true&&obs.allowed===true&&obs.gap===false&&obs.takeover===false,'INCOMPLETE_LAYOUT')
 requireProof(obs.task===task&&task&&obs.profile&&obs.browser&&obs.lease&&natural(obs.revision),'WRONG_SCOPE')
 // All live, managed daily results to hand over in the task, including any outside a requested group.
 const d=obs.managed
 requireProof(Array.isArray(d)&&d.length>0&&d.every(t=>t.item&&valid(t)&&['borrowed','result','temporary'].includes(t.source))
     &&distinct(d.map(t=>t.item))&&distinct(d.map(t=>t.tabId)),'INVALID_MEMBERS')
 const groups=new Map()
 for(const p of d){
    requireProof(!groups.has(p.group)||groups.get(p.group)===p.window,'WRONG_WINDOW')
    groups.set(p.group,p.window)
 }
 // Other live tabs sharing a selected group, even if a different task owns them.
 requireProof(Array.isArray(obs.others)&&obs.others.every(t=>valid(t)&&groups.get(t.group)===t.window&&!d.some(p=>p.tabId===t.tabId)),'OVERLAP')
 return {d,groups:[...groups.keys()]}
}
export function sealedLayout(a,r,obs){
 requireProof(r.replayed!==true,'HISTORICAL_REPLY')
 const {d,groups}=snapshot(obs,a.task)
 requireProof(r.ok&&r.key===a.key&&r.sealed&&same(a.expected,r.members)&&same(a.expected,d.map(t=>t.item)),'UNEXPECTED_MEMBER')
 requireProof(a.includeBorrowed===true||!d.some(t=>t.source==='borrowed'),'BORROWED_MEMBER')
 requireProof(same(groups,r.groups),'UNPROVEN_GROUP')
 requireProof(sameSet(r.unmanaged,obs.others),'UNREPORTED_GUEST')
 return Object.freeze({task:a.task,profile:obs.profile,browser:obs.browser,lease:obs.lease,
    key:a.key,receipt:r.receipt,revision:obs.revision,pages:Object.freeze(d.map(t=>Object.freeze(row(t))))})
}
export function deliveredLayout(seal,a,r,obs){
 requireProof(seal&&a.task===seal.task&&a.key!==seal.key&&r.key===a.key&&r.receipt!==seal.receipt,'NOT_SEALED')
 requireProof(r.replayed!==true,'HISTORICAL_REPLY')
 const {d}=snapshot(obs,a.task)
 requireProof(['browser','profile','lease'].every(k=>obs[k]===seal[k])&&obs.revision>seal.revision,'STALE_OBSERVATION')
 requireProof(r.ok&&r.report.delivered===true&&!r.report.pending?.length,'NOT_SETTLED')
 const {pages,unmanaged}=r.report
 requireProof(same(seal.pages.map(p=>p.item),d.map(p=>p.item))&&distinct(pages.map(p=>p.item)),'MEMBER_CHANGED')
 // The task report can include separately disposed temporary or isolated pages.
 const actual=pages.filter(p=>p.retained&&p.tabId!==undefined)
 requireProof(distinct(actual.map(p=>p.tabId)),'AMBIGUOUS_HISTORY')
 for(const p of seal.pages){
    const now=d.find(t=>t.item===p.item),proof=pages.find(t=>t.item===p.item)
    requireProof(samePlace(p,now)&&now.detached===true&&(now.source==='borrowed')===p.borrowed,'LAYOUT_CHANGED')
    requireProof(samePlace(p,proof)&&proof.retained&&proof.detached===true,'INCOMPLETE_RELEASE')
 }
 requireProof(sameSet(unmanaged,obs.others),'UNREPORTED_GUEST')
 for(const p of actual)if(seal.pages.some(t=>p.group===t.group)&&!seal.pages.some(t=>p.item===t.item))
    requireProof(obs.others.some(t=>samePlace(p,t)),'EXTRA_RETAINED')
 return Object.freeze({task:seal.task,asOf:obs.revision,layout:true,count:d.length,unmanaged:obs.others.length})
}
