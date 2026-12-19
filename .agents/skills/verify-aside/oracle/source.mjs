// Standalone specification, not a runtime dependency of Aside.
// JSON Schema draft 2020-12. A trailing ? denotes an optional field, never a nullable one.
const c=val=>({const:val}), e=(...values)=>({enum:values}), one=(...oneOf)=>({oneOf})
const o=(fields,rules={})=>{
 const properties={},required=[]
 for(const [field,schema] of Object.entries(fields)){
   const name=field.replace(/\?$/,'')
   if(!schema||properties[name])throw Error('Invalid property '+field)
   properties[name]=schema
   if(name===field)required.push(name)
 }
 return {type:'object',properties,...required.length?{required}:{},additionalProperties:false,...rules}
}
const union=(...variants)=>({type:'object',oneOf:variants.map(f=>f.type==='object'?f:o(f))})
const arr=(items,maxItems=4096,minItems=0)=>({type:'array',items,maxItems,minItems})
const i=(minimum=0,maximum=Number.MAX_SAFE_INTEGER)=>({type:'integer',minimum,maximum})
const s={type:'string'},b={type:'boolean'},n={type:'number'},nil=c(null),uint=i(),piece={...s,maxLength:65536}
const id={...s,minLength:1,maxLength:256},key={...id,pattern:'^[a-zA-Z0-9_.:-]{1,100}$'}
const file={...s,minLength:1,maxLength:4096},url={...s,pattern:'^[Hh][Tt][Tt][Pp][Ss]?://[^\\s]+$',maxLength:16384}
const ref={$ref:'#/$defs/target'},defs=(schema,d)=>({...schema,$defs:d})
const duration=i(1,30000),timeout={'timeoutMs?':duration},cursor={'cursor?':id},limit={'limit?':i(1,200)}
const names={...arr(id,64,1),uniqueItems:true}
const modes=e('daily','isolated'),color=e('grey','blue','red','yellow','green','pink','purple','cyan','orange')
const optFrame={'frame?':id}
const nodeTarget=one(file,o({ref:id}),o({css:file,...optFrame,'hint?':id}),o({role:id,'name?':s,...optFrame}),o({text:file,...optFrame}),o({label:file,...optFrame}),o({testId:id,...optFrame}))
const positive={...n,exclusiveMinimum:0},nonnegative={...n,minimum:0}
const rect=o({x:nonnegative,y:nonnegative,w:positive,h:positive})
const point=o({image:id,x:uint,y:uint,'region?':rect})
const anyTarget=one(...nodeTarget.oneOf,point)
const size=o({width:i(1,16384),height:i(1,16384)})
const scope={page:id},root={key},write={key,page:id},task={key,task:id},member={...task,item:id}
const grant=o({grant:id})
const destination=one(url,grant)
const coverage=arr(o({profile:id,online:b,'incognito?':b,'unstable?':b,'reason?':s}))
const lease={task:id,item:id,mode:modes,'context?':id,'tabId?':uint,'group?':i(-1),'window?':uint,'placement?':s,'reason?':s}
const meta={'title?':s,'url?':s,'document?':id}
const prompt=o({id,kind:e('dialog','chooser'),'type?':e('alert','confirm','prompt','beforeunload'),'message?':s,'defaultValue?':s,'multiple?':b})
const event=o({seq:uint,kind:e('navigation','dialog','chooser','download','popup','blocked','closed','detached','crash','human','request','redirect'),'prompt?':prompt,'tab?':id,'download?':id,'url?':s,'receipt?':id,'state?':s})
const actionEvents={'pending?':prompt,'events?':arr(event,64),'after?':id,'needs?':e('inspect','answer','status','reconcile','handoff'),...meta}
const node=o({'childFrame?':id,role:id,'depth?':uint,'frame?':id,'name?':s,'text?':s,'ref?':id,'href?':s,'link?':id,'replaceRef?':id,'box?':o({x:n,y:n,w:nonnegative,h:nonnegative}),'value?':s,'match?':b,'states?':arr(s),'grantMatch?':b,'selector?':s})
const focus=o({frame:id,role:s,receiver:s,'ref?':id,'editable?':b,'name?':s})
const artifact=o({artifact:id,bytes:uint,mime:id,'sha256?':{...s,pattern:'^[a-f0-9]{64}$'},'file?':s,'uri?':s,'expiresAt?':uint})
const resultPages=arr(o({item:id,retained:b,'tabId?':uint,'window?':uint,'group?':i(-1),'reason?':s,'disposition?':s,'detached?':b}))
const unmanaged=arr(o({tabId:uint,window:uint,group:i(-1)}))
const report=o({pages:resultPages,'delivered?':b,'unmanaged?':unmanaged,'pending?':arr(id)})
const payload={'more?':id,'gaps?':arr(s),'artifact?':artifact}
const receipt={key,receipt:id,effect:c('done'),'replayed?':b}
const applied={...receipt,page:id,...actionEvents}
const held={'task?':id,'item?':id,'page?':id}
const prefix={'completed?':uint,'failedIndex?':uint,'uncertainIndex?':uint,'total?':uint}
const effect=e('none','partial','unknown','done')
const recovery=e('fix','inspect','status','outcome','allow','choose','wait','reconcile','stop','review','handoff','answer','export')
const appendBatch=o({
 verified:b,results:arr(o({state:e('completed','failed','unknown'),'tabId?':uint,'code?':{...id,maxLength:32}}),16,1),
 'window?':uint,'groupId?':uint,'unmanagedCount?':uint
})
const failure=o({'batch?':appendBatch,ok:c(false),code:id,stage:id,effect,next:recovery,'key?':key,'receipt?':id,...held,...prefix,...actionEvents,'review?':id,'candidates?':arr(node,5),'report?':report,'artifact?':artifact,'reason?':s,'required?':id,'retryAfterMs?':uint,'gaps?':arr(s)})
const entry=o({'batch?':appendBatch,key,receipt:id,tool:id,state:e('queued','sent','pending','settled','expired'),effect,...held,...prefix,...actionEvents,'profile?':id,'stage?':id,'code?':id,'next?':recovery,'report?':report,'artifact?':artifact,'scope?':id,'expiresAt?':uint})
const start={...applied,...lease,recovery:e('connection','durable'),'expiresAt?':uint}
const filter=o({query:file,'regex?':b,...limit,'neighbors?':i(0,10)})
const groupName={...s,maxLength:100}
const placement=union({existing:id},o({'name?':groupName,'color?':color},{minProperties:1}),{none:c(true)})
const daily={'profile?':id,'window?':uint,'group?':placement}
const isolate={'preset?':id,'context?':union({fresh:c(true)},{same:id},{name:id})}
const life={'keep?':e('temporary','result')}
const groupInfo=o({ref:id,profile:id,id:uint,window:uint,title:s,color,collapsed:b,'shared?':b})
const tab=o({profile:id,tabId:uint,'tab?':id,window:uint,index:uint,group:i(-1),title:s,url:s,'pendingUrl?':s,active:b,incognito:b,pinned:b,discarded:b,'frozen?':b,status:s,'opener?':uint,'split?':i(-1),read:b,control:b,layout:b,'reason?':s,'owner?':o({id,own:b,access:e('control','layout','pending'),'name?':s})})
const rows=[]
function define(pack,name,description,input,outputs,example,authority,action,defaults,errors,compose){
 const inputSchema=input.type==='object'?input:o(input)
 const success=(Array.isArray(outputs)?outputs:[outputs]).map(fields=>o({ok:c(true),...fields}))
 const outputSchema=union(...success,failure)
 const annotations={readOnlyHint:action==='read',destructiveHint:action!=='read'&&action!=='stop',openWorldHint:true}
 const tool={name,description,inputSchema,outputSchema,annotations}
 rows.push({tool,pack,authority,action,defaults,errors,compose,example})
}

const W='core',T='manage',A='interact',G='diagnose',J='script',F='files',X='debug',Z='research'
const w={page:'P',key:'order.1'},p={page:'P'},k={key:'work.1'},t={...k,task:'T'},u={...t,item:'M'}
define(W,'tabs','List paired Chrome tabs, windows and native groups. Check coverage before using current.',
 union({'query?':s,'profile?':id,...limit},{cursor:id}),
 {scan:id,counts:o({tabs:uint,windows:uint,groups:uint,matched:uint}),coverage,'current?':id,windows:arr(o({profile:id,id:uint,focused:b,lastFocused:b,state:s,type:s,incognito:b})),groups:arr(groupInfo),tabs:arr(tab),...payload},
 {},'D','read','按已配对范围查找，50 项。唯一且可判时才给 current，不接受序号','OFFLINE 看 coverage，缺页或变化后重扫','read / attach / show / group')
define(W,'read','Read main-document text without taking control. Use inspect for a controlled page.',
 {tab:id,...cursor},{tab:id,document:id,text:s,signals:arr(s),...payload},
 {tab:'C'},'D','read','附着前读取，不唤醒冻结页，不抓子框架，翻页保留 tab','STALE_TAB 重扫，不代换为当前标签','tabs → read')
const baseOpen={key,'url?':one(...destination.oneOf,o({link:id}))}
define(W,'open','Open a new page, daily by default. Use mode isolated for a separate browser. Save key first.',
 union({...baseOpen,'mode?':c('daily'),...daily,...life},{...baseOpen,mode:c('isolated'),'task?':id,...isolate},{...baseOpen,task:id,'window?':uint,...life}),
 start,{...k,mode:'isolated',url:'https://example.org/'},'B [+G]','root','空白起步或直达。日用后台，保留结果。传 task 时继承，隔离显式可在日用任务内创建。隔离运行时拒绝 keep 与 window','NO_PROFILE 不换模式，部分创建查 outcome 再处置','inspect / fill / click / finish')
define(W,'attach','Control an existing tab or adopt a popup in its task. It is never reloaded on purpose.',
 {key,tab:id,'task?':id,'requireCurrent?':b},start,{...k,tab:'C'},'B','root','候选 tab 的身份和代次必验。requireCurrent 另验活动窗口与当前标签。popup 还需原 task，借页默认归还','STALE_TAB 重扫，BUSY 等原任务释放','tabs / status → attach → inspect')
const snap={
 'fragments?':arr(o({part:e('node','link','insert','frame','focus','title','url'),index:uint,offset:uint,data:{...s,minLength:1},last:b}),1,1),
 'frameGaps?':arr(o({code:e('FRAME_UNAVAILABLE','CROSS_ORIGIN_FRAME'),reason:e('detached','probe_failed','owner_missing','child_missing','subframe_omitted'),
   'frame?':id,'parent?':id,'ref?':id},{anyOf:[{required:['frame']},{required:['parent']}]}),4096,1),
 page:id,version:id,...meta,...payload,'signals?':arr(s),'focus?':focus,'frames?':arr(o({id,'parent?':id,'document?':id,'origin?':s,accessible:b})),'events?':arr(event,64),'after?':id}
const content={page:id,'cache?':b}
// Conditions on the very same accessible tree preserve an important 0.5 guarantee.
// A DOM visibility waiter and a second observation can miss a transient match.
const treeTest=union({text:file},{gone:file},{role:id},{host:id},{path:file},{url:file})
const sampled=o({conditions:arr(treeTest,64,1),'match?':e('all','any'),...timeout})
const tree={'kind?':c('tree'),'when?':sampled,'target?':ref,'depth?':i(0,512),'boxes?':b,'values?':b,'find?':filter}
define(W,'inspect','Inspect tree, text, links, exists or diff. Follow more with the same page. Join fragments by offset. Check childFrame and frameGaps.',
 defs(union({...content,...tree},{...content,kind:e('text','links'),'target?':ref},{page:id,kind:c('exists'),target:ref},{...content,kind:c('diff'),base:id},{page:id,cursor:id}),{target:nodeTarget}),
 [{...snap,kind:c('tree'),nodes:arr(node),'total?':uint},{...snap,kind:c('text'),text:s},{...snap,kind:c('links'),links:arr(o({text:s,link:id,'href?':s,'ref?':id}))},{...snap,kind:c('exists'),exists:b},{...snap,kind:c('diff'),base:id,changes:arr(o({index:uint,remove:uint,insert:arr(node)}))}],
 {...p,find:{query:'Invoice',limit:3}},'B [+V]','read','当前可访问树，值默认不返回。when 在本次未裁剪可访问树或文档 URL 上检查 conditions，默认 match=all，可见 DOM 等待单用 wait。find 为渲染行字面匹配，regex 另开。exists 指唯一连接节点。diff 绑定同投影、版本与页面，continuation 仅传原 page 和 cursor','AMBIGUOUS 缩小作用域。BASE_EXPIRED 重新取全量，不能拼新旧页','click / fill / open / export_file')
const term=union({text:file,'state?':e('visible','hidden','absent'),'match?':e('first','any','unique')},{target:nodeTarget,state:e('attached','detached','visible','hidden','enabled','editable')},{role:id},{url:file},{path:file},{host:id},{load:e('domcontentloaded','load')},{event:e('dialog','popup','chooser','download','navigation'),after:id})
const condition={$ref:'#/$defs/condition'}
define(W,'wait','Wait for visible text, a delay, or all (optionally any) conditions. Times in milliseconds. Returns matching indexes.',
 defs(union({...scope,text:file,...timeout},{...scope,conditions:arr(condition,8,1),'match?':e('all','any'),...timeout},{...scope,delayMs:duration}),{condition:term}),
 {page:id,matched:arr(uint,8),elapsedMs:uint,...actionEvents},{...p,text:'Saved',timeoutMs:3000},'B','read','text 简写取首项 DOM 可见，5 秒。conditions 同轮求值，默认 match=all，事件在 after 之后，delay 单独计时','TIMEOUT 仅表示条件未观察到。GAP 查状态，禁止重做动作','click → wait → inspect')

const buttons=e('left','middle','right')
const mods={...arr(e('Alt','Control','ControlOrMeta','Meta','Shift'),5),uniqueItems:true}
const aim={$ref:'#/$defs/aim'}
define(W,'click','Click a unique target once. A string is CSS, use {ref} for an observed node. Use the returned page next.',
 {...write,target:anyTarget,'button?':buttons,'count?':i(1,3),'modifiers?':mods,'delayMs?':i(0,1000),...timeout},
 applied,{...w,target:'#send'},'B','page','左键单击。不做 trial。原图可点时才能带 image 坐标，显式 count 按单个手势计数','AMBIGUOUS 选 ref。STALE_TARGET / IMAGE_CHANGED 停止观察，未知查 outcome','inspect / screenshot → click → answer / wait')
const selection=arr(one(s,o({value:s}),o({label:s}),o({index:uint})),256)
const value=one(piece,o({grant:id,'typing?':b,'clearFirst?':b},{if:{required:['clearFirst']},then:{required:['typing'],properties:{typing:c(true)}}}),o({checked:b}),o({slider:n}),o({select:selection}),o({type:piece,'clearFirst?':b,'delayMs?':i(0,1000)}))
const controlDefs={target:nodeTarget,value}
const field={target:ref,value:{$ref:'#/$defs/value'},'replaceRef?':id,'submit?':b}
define(W,'fill','Fill known values directly, including passwords and codes. Use grant for host-held values. Preserve drafts. Check completed.',
 defs(union({...write,...field,...timeout},{...write,fields:arr(o(field),32,1),...timeout}),controlDefs),
 {...applied,completed:uint},{...w,target:'#q',value:'pear'},'B [+G]','page','字符串填空，显式 type 或授权字段 typing=true 在光标逐字输入，clearFirst 表示先清空。覆盖事先存在的值需授权后由 inspect 返回的 replaceRef。select 字符串逐个 value 后 label，也可精确指定，[] 清空。仅最后文本项可 submit','USER_EDITED 停。PARTIAL 查看前缀与不确定项，核对后只做后缀','inspect → fill → press / click')
define(W,'press','Send a chord or known text to verified focus, including sensitive fields. Protect user drafts.',
 union({...write,chord:id},{...write,text:file,'enter?':b}),applied,{...w,chord:'Enter'},'B','page','不主动转移焦点。text 为插入，enter 另发按键，组合键按平台解析','FOCUS_CHANGED 重新确认，不改投其他输入框','fill → press → wait')
const to=one(...destination.oneOf,e('back','forward','reload'),o({link:nodeTarget,'where?':c('current')}),o({link:nodeTarget,where:c('new'),...life}))
define(W,'go','Navigate a page to an HTTP(S) URL, history direction, reload or a checked link.',
 {...write,to,'waitUntil?':e('commit','domcontentloaded','load'),...timeout},
 {...applied,'moved?':b,'httpStatus?':uint,'opened?':o({...lease,page:id})},{...w,to:'reload'},'B [+G]','page','默认 DOMContentLoaded，link 默认当前页，where=new 不改变原所有者。禁止非授权地址和打开者逃逸','NAVIGATION_FAILED 检查 document 与回执，beforeunload 用 answer','open / inspect → go → inspect')
const picture={...write,'area?':one(e('viewport','full'),o({clip:rect}),o({target:nodeTarget})),'scale?':e('css','device'),'omitBackground?':b,'grid?':i(20,400),'after?':o({receipt:id,'region?':rect,'ms?':duration}),'inline?':b}
define(W,'screenshot','Capture a masked screenshot. Clip uses viewport CSS pixels. after.region uses baseline image pixels. Fix invalid bounds with the same page and a new key.',
 o({...picture,'format?':e('png','jpeg','webp'),'quality?':i(1,100)},{if:{required:['quality']},then:{required:['format'],properties:{format:e('jpeg','webp')}}}),
 {...applied,image:id,width:uint,height:uint,pointable:b,'focus?':focus,'change?':e('none','changing','settled'),artifact},
 {...w,area:{target:'#card'}},'B','page','视口、CSS、PNG。JPEG/WebP 默认 90。触发滚动或改变几何，消耗票。内联图块按客户端策略，始终保留有限产物','GEOMETRY_CHANGED 重拍，pointable=false 禁止转坐标，导出失败仅重试导出','click / pointer / export_file')
const answer=union({accept:c(true),'text?':s},{accept:c(false)},{files:arr(file,32,1)},{cancel:c(true)},{clear:c(true)})
define(W,'answer','Answer one pending dialog or file chooser by its actual prompt ID. Cancel keeps the prior files.',
 {...write,prompt:id,answer},applied,{...w,prompt:'Q',answer:{accept:true,text:'blue'}},'B [+F]','page','必须是当前页上该提示。仅 prompt 接受文本，chooser 的取消与清空分离','STALE_PROMPT 查 status。遇下一提示取新 ID','click → answer → answer / wait')
const mem=o({item:id,access:e('control','layout','popup','lost'),'source?':s,'page?':id,'inspectPage?':id,'tab?':id,'tabId?':uint,'window?':uint,'group?':i(-1),'active?':b,'reason?':s,'placement?':s,'originKey?':key,'opener?':id,'context?':id,'mode?':modes,'pending?':prompt,'proof?':id,'review?':id,...meta})
const gateway={protocol:uint,coverage,tasks:arr(id),'preferred?':id,'install?':s,recovery:e('connection','durable')}
const details={...gateway,task:id,members:arr(mem),phase:e('ready','paused','review','stopping','finished','sealed','lost'),'sealed?':b,'released?':report,'events?':arr(event,128),'after?':id,'history?':arr(entry,64),...payload}
define(W,'status','Check tasks, prompts and members. Use inspectPage for read-only reconciliation. Request fresh proof before closing.',
 union({}, {task:id},{key,...cursor},{task:id,after:id,'waitMs?':duration},{task:id,from:key,'opener?':id,'waitMs?':duration},{task:id,proofFor:id},{task:id,cursor:id}),
 [{kind:c('summary'),...gateway},{kind:c('task'),...details},{kind:c('history'),...gateway,history:arr(entry,64),...payload}],
 {task:'T'},'D','read','默认摘要。task 读成员状态。from 按原键圈定观测期，opener 按成员筛选，不能由最近操作推定 originKey。proofFor 签发至多 30 秒证明。key 只查已授权根及后代索引，历史翻页保留 key，不给出重试许可','GAP 重扫。连接恢复先核身份，STOPPED 无法自动继续','outcome / review / close / attach')
const expected=o({tool:id,args:{type:'object',additionalProperties:true}})
define(W,'outcome','Look up an operation by key or receipt. Supply the entire original call as expect to check ownership. Never retry unknown.',
 union({key,'expect?':expected},{receipt:id,'expect?':expected}),
 {operation:entry,match:e('unchecked','same','different')},
 {key:'order.1',expect:{tool:'click',args:{...w,target:'#send'}}},'D','read','只查询。同一调用者下，expect 二次按原 tool 校验完整 args 并服务端核对规范摘要。unchecked / different 不得据此续写','NOT_FOUND / EXPIRED / unknown 核账，sent 只查询。匹配也不代表业务成功','status → outcome → inspect / handoff')
define(W,'review','After human return and inspection, acknowledge this conflict. Cannot unlock uncertain operations.',
 {...member,review:id},{...applied,task:id,item:id},{...u,review:'R'},'B','root','用户明确归还、重新观察且 review 代次相同，签发下一页票。不解除已停止或未决写入','HUMAN_ACTIVE 交还，UNRESOLVED 查 outcome','status → inspect → review')
define(W,'stop','Fence an entire task or one member immediately. Independent of ordinary write ordering.',
 {task:id,'item?':id},{receipt:id,effect:c('done'),report},
 {task:'T'},'D','stop','按永不复用 task 和可选 item 幂等。先止写，清理及在途结果另报，不主动关闭用户页','断线用扩展停止。停止已生效仍须对已派发操作核账','status / outcome')
define(W,'finish','Release a task. Verify sealed deliveries, retain results and return borrowed tabs.',
 task,{...receipt,report},t,'B','root','先阻止新写。归还借页，关闭可证明安全的临时页及隔离任务，报告逐项保留和未托管页','DELIVERY_MISMATCH 读 report，禁止按名称猜组，不自动重开','deliver → finish → outcome')
define(W,'show','Show the specified tab and focus its window once, only on explicit request.',
 {...root,tab:id},{...receipt,shown:b,active:b,focused:b,tabId:uint,window:uint,state:s,at:uint,'reason?':s},
 {...k,tab:'C'},'U','root','只展示一次，受控页面进入接管保护，at 是观测毫秒时间戳','FOCUS_UNCONFIRMED 查窗口状态，不循环抢回','tabs / status → show')

define(T,'begin','Create an empty task when layout or a preset is needed before opening pages.',
 union({key,'mode?':c('daily'),...daily},{key,mode:c('incognito'),'profile?':id,'window?':uint,'group?':union(...placement.oneOf.slice(0,2))},{key,mode:c('isolated'),'preset?':id}),
 {...receipt,task:id,mode:e('daily','isolated','incognito'),'profile?':id},
 {...k,group:{existing:'G'}},'B','root','默认日用，existing 需活的原生组引用。隐身仅允许既有授权的目录、阅读和布局，不允许接管或创建私有标签','PRIVATE_READ_ONLY 不切换至普通模式。STALE_GROUP 重扫','tabs → begin → group / open')
define(T,'group','Permanently append tab tickets in order to an existing native group in one call. Or manage a task with change.',
 union({...task,change:union({add:id,'moveWindow?':b,'permanent?':b,'name?':groupName,'color?':color},{remove:id},{update:o({'name?':groupName,'color?':color},{minProperties:1})},{keep:id})},
   {key,existing:id,append:{...arr(id,16,1),uniqueItems:true},'moveWindow?':b,'permanent?':b}),
 [{...receipt,'tab?':id,'item?':id,'group?':groupInfo,'groups?':arr(groupInfo),'name?':groupName,'color?':color,'window?':uint,'tabId?':uint,'removedWindow?':uint,'removedGroup?':i(-1),'reason?':s,'placement?':s,'disposition?':s},{...receipt,task:id,batch:appendBatch}],
 {...k,existing:'G',append:['A','B']},'L','root','add 接受 tab 或本任务 item。默认可还原、不跨窗口、不移动固定页，remove / keep 按 item','LAYOUT_CHANGED 重查，保留手动布局','begin / attach → group → deliver')
define(T,'deliver','Seal exactly these managed result items against the live native group. No editing after sealing.',
 {...task,expected:names,'includeBorrowed?':b},{...receipt,members:names,unmanaged,groups:arr(uint),sealed:c(true)},
 {...t,expected:['A','B']},'L','root','非空唯一 item 集，默认拒绝借入页。对所有管理项重查，单列未托管页并保留','DELIVERY_MISMATCH 先核差异，finish 再验','status → deliver → finish')
define(T,'release','Return a controlled member without destroying a daily tab.',member,{...receipt,report},u,
 'B','root','仅还原尚未受人工改变的布局。隔离解除控制留到任务结束','BUSY 查结果，需紧急介入走 stop','status → release → finish')
define(T,'close','Close exactly one member with a fresh identity proof.',
 {...member,proof:id},{...receipt,report},{...u,proof:'CP'},
 'B [+U]','root','核对成员、文档与布局。借入页另需明确关闭授权，保护人工草稿和 beforeunload','STALE_PROOF 复核意图，PROTECTED 归还','status.proofFor → close / release')

const sequence=arr(union({move:point},{down:buttons},{up:buttons},{pause:i(0,500)}),128,1)
define(A,'pointer','Hover, drag, wheel or send one balanced mouse path. For a plain click use click.',
 defs(o({...write,gesture:union({hover:aim},{drag:aim,to:aim,'steps?':i(1,120)},{wheel:o({dx:n,dy:n}),'at?':aim},{path:sequence}),...timeout}),{aim:anyTarget}),
 applied,{...w,gesture:{drag:'#from',to:'#to'}},'B','page','默认沿用 SDK 拖放。wheel 省略 at 不移动。路径总停顿 ≤2 秒且按下与释放必须平衡','UNBALANCED 派发前改参。释放未确认时停用输入通道','inspect / screenshot → pointer')
define(A,'drop','Drop approved files or typed drag data onto a target.',
 o({...write,target:nodeTarget,'files?':arr(file,32,1),'data?':arr(o({mime:id,value:piece}),16,1)},{minProperties:4}),
 applied,{...w,target:'#box',files:['a.txt']},'B [+F]','page','files 和 data 至少一个。数据 MIME 唯一，文件按受信根和类型解析','FILE_DENIED 核对根与字节预算','inspect → drop → wait')
define(A,'emulate','Set or reset page viewport and CSS media. Null resets the requested setting.',
 o({...write,'size?':one(size,nil),'colorScheme?':e('dark','light',null),'contrast?':e('more','no-preference',null),'media?':e('print','screen',null),'reducedMotion?':e('reduce','no-preference',null),'forcedColors?':e('active','none',null)},{minProperties:3}),
 applied,{...w,size:{width:900,height:700}},'B','page','省略保留，null 清空。失效所有图像命中凭据。归还恢复模拟设置','UNSUPPORTED 不改系统窗口','screenshot / inspect')
define(F,'export_file','Publish a cached artifact to a new approved file without replaying its producer.',
 {key,artifact:id,'path?':file,'format?':e('original','aria-yaml')},{...receipt,artifact},{...k,artifact:'A',path:'invoice.png'},
 'F','root','默认原格式、新名称。aria-yaml 仅从具备完整无障碍树的兼容快照发布。重新校验原读权限、输出根与剩余空间，独占发布','FILE_EXISTS 换名用新键，EXPIRED 不自动重建','inspect / screenshot / logs / evaluate → export_file')
define(F,'download','Save a captured download to an approved root. A download event alone does not prove completion.',
 {...task,download:id,'path?':file,...timeout},{...receipt,artifact},{...t,download:'DL'},
 'B F [+Y]','root','默认生成新名称，核对任务、事件来源、完成状态与大小。日用另需已验下载桥','NOT_CAPTURED 不重触发，FILE_EXISTS 仅重试发布','status → download')
const row=o({id,seq:uint,kind:e('console','pageerror','request','response','failure','redirect','navigation','worker','download'),'url?':s,'text?':s,'status?':uint,'statusText?':s,'type?':s,'level?':s,'line?':uint,'column?':uint,'method?':s,'frame?':id,'at?':uint,'duration?':n,'reason?':s,'index?':uint,'request?':id,'serviceWorker?':b})
const opts={page:id,'history?':b,'since?':id,'waitMs?':duration,'cache?':b}
define(G,'logs','Query console, errors or network events. Pass since to follow the stream. Use request for a body.',
 union({...opts,kind:c('console'),'level?':e('error','warning','info','debug')},{...opts,kind:c('network'),'static?':b,'filter?':file},{page:id,cursor:id}),
 {entries:arr(row),watermark:id,'lost?':uint,...payload},{...p,kind:'network',filter:'/facts'},'B','read','当前导航，日志 info 及更严重，网络排除成功静态资源。filter 有界正则，since 读水位之后，分页只带 cursor','GAP 报丢失范围。CONFIDENTIAL 不侧取','logs → click → logs → request')
const headers=arr(o({name:id,value:piece}),512)
const part=o({'headers?':headers,'body?':s,'encoding?':e('text','base64'),'size?':uint,'redacted?':b})
const detail={'part?':e('all','request-headers','response-headers','request-body','response-body'),'cache?':b}
define(G,'request','Read one recorded request by stable ID or current list index. Does not fetch again.',
 union({page:id,request:id,...detail},{page:id,index:i(1),'list?':id,...detail},{page:id,cursor:id}),
 {entry:row,'request?':part,'response?':part,...payload},
 {...p,index:7,part:'response-body'},'B [+V]','read','默认 all 受授权投影约束。index 绑定网络列表的 watermark，list 省略仅当本代只有一张列表，跨页或未明确选表拒绝。正文缺失明示 gaps','PENDING 等水位，EVICTED 不重发','logs → request → export_file')
const src={...s,minLength:1,maxLength:524288}
const serial={...applied,format:e('json','string','inspect'),result:s,...payload}
define(J,'evaluate','Run a page function, optionally on an element. It can have side effects even when it throws.',
 {...write,fn:src,'target?':nodeTarget,'format?':e('auto','json','string'),'cache?':b,...timeout},serial,
 {...w,fn:'() => document.title'},'J','page','仅目标文档，auto 优先 JSON，失败用 inspect 表示。结果和格式同时返回，超限需授权缓存','SCRIPT_ERROR / ENCODE_FAILED 派发后按未知或部分处理，禁止重跑','inspect → evaluate → export_file')
define('trusted','run_local','Unsafe host code with real Playwright access. Only on a dedicated, explicitly trusted connection.',
 union({...write,code:src,'cache?':b,...timeout},{...write,file,'cache?':b,...timeout}),serial,
 {...w,code:'async page => page.title()'},'H [+F]','page','隔离可信连接，代码与文件互斥。使用文件仍需读根。独占所在执行器，结果受投影预算限制','DENIED 不改走其他脚本。超时隔离进程并核账','outcome / finish')
define('pdf','pdf','Render a printable document to a PDF artifact. Printing may run page handlers.',
 {...write,'paper?':e('Letter','A4'),'background?':b},{...applied,artifact},
 {...w,paper:'A4'},'B [+V]','page','Letter，无背景。敏感或不支持打印的页面拒绝，只缓存','UNSUPPORTED 不用截图伪装。导出失败保留产物','export_file')
const verify=union({visible:ref},{text:file},{list:ref,items:arr(s)},{target:ref,value:one(s,b)},{locator:ref})
define('test','verify','Check a visible element, exact text, list, value or produce a locator. Inspect matched.',
 defs(o({...scope,check:verify,'language?':e('js','python','java','csharp'),...timeout}),{target:nodeTarget}),
 [{kind:c('check'),matched:b,'actual?':arr(s),'diff?':s,'codeSample?':s},{kind:c('locator'),matched:c(true),locator:id,'codeSample?':s}],{...p,check:{text:'Saved'}},'B [+V]','read','JS，默认 5 秒。条件不符给 matched=false，定位生成按语言适配，敏感值不外送','AMBIGUOUS 缩小范围，matched=false 不继续提交','inspect → verify')
const config=o({version:id,engine:id,mode:modes,actionMs:uint,navigationMs:uint,waitMs:uint,outputBytes:uint,idleMs:uint,packages:arr(id),grants:arr(id),'profile?':id,'preset?':id,'viewport?':size,'dpr?':n,'serviceWorkers?':e('allow','block')})
define('config','config','Read effective settings and availability. Sensitive paths and grant values are excluded.',
 {'task?':id},{settings:config,available:arr(id),unavailable:arr(o({name:id,reason:s}))},{},
 'D','read','默认连接范围。含生效版本、能力包与预算。只给授权种类与受限别名','UNSUPPORTED 查缺失包或环境，不推测授权','begin / open')

const area=e('local','session')
const origin={...scope,area}
const co={'domain?':s,'path?':s,'secure?':b,'httpOnly?':b,'expires?':n,'sameSite?':e('Strict','Lax','None'),'partitionKey?':s}
const data={name:id,value:piece,...co}

const cookieByURL={...data,url}
delete cookieByURL['domain?']
delete cookieByURL['path?']
const cookieAttributes={...co}
delete cookieAttributes['domain?']
delete cookieAttributes['path?']
const setCookie=union(cookieByURL,{...cookieAttributes,name:id,value:piece,domain:id,path:file})
define('storage','storage','Read local or session storage at the authorized top origin.',
 union({...origin,'name?':s},{...scope,cursor:id}),
 {entries:arr(o({name:s,'value?':s,'redacted?':b})),...payload},{...p,area:'local'},
 'O','read','当前顶层源，未命中返回空数组，值按授权返回','ORIGIN_CHANGED 重新审批，禁止隐式读取其他源','set_storage')
define('storage','set_storage','Change a storage key or clear an authorized area. Local changes affect peers.',
 {...write,area,change:union({set:s,value:piece},{remove:s},{clear:c(true)})},
 applied,{...w,area:'session',change:{set:'theme',value:'dark'}},'O!','page','单键，clear 额外批准。local 必须排除影响未授权同源页的风险','BUSY / ORIGIN_CHANGED 中止','storage → set_storage → storage')
define('storage','cookies','List authorized cookies in an isolated context.',
 union({...scope,'name?':id,'urls?':arr(url,64,1),'all?':c(false)},{page:id,all:c(true),'name?':id},{page:id,cursor:id}),
 {cookies:arr(o({name:id,'value?':s,...co,'redacted?':b})),...payload},
 {...p,name:'theme'},'C V','read','默认当前 URL。扩大 URL 或完整上下文另需授权，值缺失标记','SCOPE_UNAVAILABLE 不退回日用 Profile','set_cookies')
define('storage','set_cookies','Set or delete matching cookies in an isolated context.',
 {...write,change:union({set:setCookie},{remove:id,'domain?':id,'path?':file},{clear:c(true)})},
 {...applied,context:id},{...w,change:{set:{url:'https://example.org/',name:'theme',value:'light'}}},
 'C O!','page','set 在 url 与 domain + path 间二选一。clear 整体另批，更新上下文代次','INVALID_SCOPE 拒绝。部分变更先读回','cookies → set_cookies')
define('storage','state','Export isolated storage or restore into a new context after validating a file.',
 {...write,action:union({export:c(true),'indexedDB?':b},{restore:file})},
 [{...applied,action:c('export'),context:id,artifact},{...applied,action:c('restore'),context:id}],
 {...w,action:{export:true}},'C V F','page','默认不含 IndexedDB，缓存受限。恢复要求空白独占上下文，在新上下文验证后替换并推进代次','STATE_INVALID 丢弃新上下文，不污染原上下文','open → state → export_file / go')

const ruleScope=e('page','context')
const response=union({abort:id},{status:i(200,599),'body?':piece,'contentType?':id,'headers?':headers},{continue:c(true),'headers?':headers},{forward:c(true),'status?':i(200,599),'body?':piece,'headers?':headers})
const rule=o({glob:file,'method?':id,'type?':id,'times?':i(1,10000),response})
define('network','route','Install a bounded page or isolated context rule before a matching request.',
 {...write,'scope?':ruleScope,rule},
 {...applied,rule:id,scope:ruleScope,effectiveFrom:uint},
 {...w,scope:'context',rule:{glob:'**/score',response:{status:200,body:'82'}}},
 'N [+C]','page','默认 page。后装优先，达到次数、结束或卸载即失效。仅隔离可用 context 和转发，限制同源与重定向','SCOPE_UNAVAILABLE 不缩小为单页。先装再导航','open → route → go → logs')
define('network','routes','Inspect active owned request rules and counters.',
 {...scope,...cursor},{rules:arr(o({id,scope:ruleScope,glob:s,hits:uint,'remaining?':uint,'method?':s,'type?':s,'expiresAt?':uint})),...payload},p,
 'N','read','当前页及授权上下文的活动规则，排除已失效项','DENIED 查所有者与范围','route / unroute')
define('network','unroute','Remove one owned rule by ID. Drain handlers already running.',
 {...write,rule:id},{...applied,drained:uint},{...w,rule:'R1'},'N','page','按 ID 删除，不移除其他调用者的规则，等待已开始请求结算','DRAIN_TIMEOUT 保留隔离并查 logs','routes → unroute')
define('network','offline','Toggle connectivity across an authorized isolated context.',
 {...write,offline:b},{...applied,context:id},{...w,offline:true},'C N','page','显式开关，影响全上下文，其余页票失效','BUSY 等同一上下文其他操作结束','status / logs')
const capture=union({start:c(true),'screenshots?':b,'sources?':b,'snapshots?':b},{stop:id})
const recordResults=[{...applied,action:c('start'),recording:id},{...applied,action:c('stop'),artifact}]
define(X,'trace','Start or stop tracing in an owned isolated context.',
 {...write,action:capture},recordResults,{...w,action:{start:true}},'C X','page','隔离单实例，默认不采截图、快照、源码。stop 按记录 ID 收 ZIP','INCOMPLETE 不返回完整标志，BUSY 查状态','trace → go → trace → export_file')
const video=union({start:c(true),'size?':size,'format?':e('webm','mp4')},{stop:id},{chapter:id,title:id},{hints:id,visible:b})
define(X,'video','Record one page in isolation. Check the encoder, chapter and action capabilities first.',
 {...write,action:video},[...recordResults,{...applied,action:e('chapter','hints'),recording:id}],{...w,action:{start:true}},'C X','page','WebM，当前页，不叠加提示。编码和章节分别探测','UNSUPPORTED 不假装转换，失败产物注明缺失','video → click → video → export_file')
define(Z,'debug','Request an interactive overlay, annotation or a debugger resume.',
 {...write,action:union({highlight:nodeTarget},{hide:c(true)},{annotate:c(true)},{resume:id})},
 {...applied,'interaction?':id,'annotation?':s},{...w,action:{highlight:'#card'}},'U X','page','后续保留位。交互环境、当前页，人工意图与暂停代次必须匹配','UNSUPPORTED / USER_STOPPED 不自动恢复','status / inspect')
define(Z,'record','Record authorized human interactions and export a redacted action artifact.',
 {...write,action:union({start:c(true)},{stop:id})},recordResults,
 {...w,action:{start:true}},'U X','page','后续保留位。人工批准后启动，按返回 ID 停止，拒绝录制敏感来源','CONFIDENTIAL 丢弃，禁止自动重启','record → export_file')

export const catalog=rows
export const tools=rows.map(r=>r.tool)
export const standard=['core','manage','interact','diagnose','script','files']
export const packages=[...new Set(rows.map(r=>r.pack))]
export const optional=packages.filter(k=>![...standard,'trusted','research'].includes(k))
export const minimal=rows.filter(r=>r.pack===W).map(r=>r.tool)
export const byName=new Map(rows.map(r=>[r.tool.name,r]))
const preview=o({name:id,'enginePath?':file,'viewport?':size,'dpr?':{...n,minimum:0.5,maximum:4},'locale?':id,'timezone?':id,'userAgent?':file,'device?':id,'mobile?':b,'touch?':b,'serviceWorkers?':e('block','allow'),'proxyAlias?':id,'storageFile?':file,'grants?':arr(o({origin:url,permissions:names}),32),'sandbox?':c(true)})
export const settings=o({
 version:c(6),'preset?':e('minimal','standard'),'enable?':{...arr(e(...packages.filter(x=>!['research','trusted','core'].includes(x))),16),uniqueItems:true},
 'mode?':modes,'actionMs?':duration,'waitMs?':duration,'navigationMs?':duration,'idleMs?':i(30000,86400000),'outputBytes?':i(1024,65536),
 'cacheBytes?':i(1048576,1073741824),'images?':e('auto','omit','include'),'testId?':id,'consoleLevel?':e('debug','info','warning','error'),
 'redact?':arr(id,128),'allowOrigins?':arr(url,256),'denyOrigins?':arr(url,256),'isolation?':e('shared','fresh'),'presets?':arr(preview,32)
})
export const instructions='tabs → read or group(existing, append) for permanent ordered placement. open/attach → inspect. Use fill/press directly for known values. Each write needs a fresh key. Use the returned page next. Check isError, ok, pending and needs. Query outcome on interruption. Never retry unknown. Use status → inspectPage for unresolved pages. finish releases the task.'
// Exact contract used for validation. The smaller display schema below never changes inputs or approvals.
export const standardTools=rows.filter(r=>standard.includes(r.pack)).map(r=>r.tool)
export function discover(config={},grants={}){
 const flags=new Set(config.preset==='minimal'?[W]:standard)
 for(const name of config.enable??[])if(!['trusted','research'].includes(name))flags.add(name)
 if(grants.dedicatedHost===true)flags.add('trusted')
 const blocked=new Set(grants.unavailable??[])
 return rows.filter(r=>flags.has(r.pack)&&!blocked.has(r.tool.name)).map(r=>r.tool)
}

// A safe output supertype for MCP discovery. Preserve discriminators and fields used in recovery.
// Exact output validation remains mandatory even for older hosts that do not consume outputSchema.
const visible=new Set(('batch verified results tabId unmanagedCount inspectPage fragments frameGaps childFrame key receipt page task item tool code effect next completed failedIndex uncertainIndex total needs pending after events '+
 'current ref name match value href link text artifact more gaps request url status grantMatch reason '+
 'profile review proof delivered lost active tab window groupId download time format result expiresAt action locator replayed').split(' '))
function projection(x,level=0){
 if(x.oneOf)return {type:'object',oneOf:x.oneOf.map(v=>projection(v,level))}
 if(x.type==='array')return {type:'array',items:projection(x.items,level+1)}
 if(x.type==='object'){
   if(level>=3)return {type:'object'}
   const include=([k])=>x.required?.includes(k)||visible.has(k)||level===0&&k!=='candidates'&&x.properties.ok.const
   const properties=Object.fromEntries(Object.entries(x.properties).filter(include).map(([k,v])=>[k,projection(v,level+1)]))
   return {type:'object',properties,...x.required?{required:x.required}:{}}
 }
 if(x.enum||Object.hasOwn(x,'const'))return x
 return {type:x.type}
}
export const project=t=>{
 const outputSchema=projection(t.outputSchema)
 // The legacy success would otherwise accept the append variant as well.
 if(t.name==='group')outputSchema.oneOf[0].not={required:['batch']}
 return {...t,outputSchema}
}
export const expanded=standardTools.map(project)

// Keep the discriminated success variants. Compact only the displayed nested data.
const coreFields=new Set('batch verified results tabId unmanagedCount inspectPage fragments frameGaps childFrame key state receipt page task item tool code effect next completed failedIndex uncertainIndex needs pending after events current ref name text value match grantMatch href link artifact more gaps request url status review proof delivered tab window groupId active download replayed'.split(' '))
const short=(x,depth=0)=>{
 if(x.type==='array')return {type:'array',items:short(x.items,depth+1)}
 if(x.type==='object'){
   if(depth>2)return {type:'object'}
   const properties={}
   for(const [k,v] of Object.entries(x.properties??{})){
     if(x.required?.includes(k)||coreFields.has(k))properties[k]=short(v,depth+1)
   }
   return {type:'object',properties,...x.required?{required:x.required}:{}}
 }
 if(Object.hasOwn(x,'const'))return x
 if(x.enum)return x.enum.length>6?s:x
 return {type:x.type}
}
const simpleError=o({'batch?':appendBatch,'reason?':s,'retryAfterMs?':uint,ok:c(false),code:s,effect,stage:s,next:s,'key?':s,'receipt?':s,'page?':s,'completed?':uint,'failedIndex?':uint,'uncertainIndex?':uint})
// A partial success shape for discovery only. Preserve the union in the validator and declarations.
const trimmed=t=>{
 const cases=t.outputSchema.oneOf.slice(0,-1)
 const keepFields=new Set(['batch','inspectPage','fragments','frameGaps','childFrame','needs','pending','more','gaps','current','members','events','item','review','proof','nodes','entries','history','watermark','artifact','delivered','page','task','opened','link','after','replayed','sealed','report','focus','candidates','reason','value','matched','actual','changes','text','links','request','response','locator'])
 const itemExtraFields=new Set(['batch','results','verified','tabId','unmanagedCount','inspectPage','childFrame','frame','parent','reason','part','offset','data','last','id','role','access','kind','target','mode','read','control','title','seq','index','level','matched','opener','retain','originKey','message'])
 const properties={}
 for(const x of cases)for(const [k,v] of Object.entries(x.properties)){
   if(x.required?.includes(k)||keepFields.has(k)){
      if(v.type==='array'&&v.items.type==='object'){
         const child={}
         for(const [field,y] of Object.entries(v.items.properties??{})){
           if(!coreFields.has(field)&&!itemExtraFields.has(field))continue
           child[field]=short(y,2)
         }
         properties[k]={type:'array',items:{type:'object',properties:child}}
      }else properties[k]=short(v,1)
   }
 }
 for(const k of Object.keys(properties)){
   const variants=cases.map(v=>v.properties[k]).filter(Boolean)
   if(new Set(variants.map(a=>JSON.stringify(a))).size>1){
     properties[k]=variants.every(v=>v.const!==undefined)?e(...variants.map(x=>x.const)):{}
   }
 }
 const required=cases[0].required.filter(k=>cases.every(v=>v.required.includes(k)))
 const success={type:'object',properties,required}
 const trouble={...simpleError}
 delete trouble.additionalProperties
 return {...t,outputSchema:union(success,trouble)}
}
export const wire=standardTools.map(trimmed)
export const brief=t=>trimmed(t)
export const variants={strict:standardTools,expanded,brief:wire,input:standardTools.map(({outputSchema,...t})=>t)}
