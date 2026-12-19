// Offline schema, discovery and cross-field verification. No browser or service.
import fs from 'node:fs'
import {fileURLToPath} from 'node:url'
import {createRequire} from 'node:module'
import assert from 'node:assert/strict'
import {catalog,byName,tools,wire,project,brief,settings,discover,minimal} from './source.mjs'
import {policy,classify} from './invariants.mjs'
import {postconditions} from './postconditions.mjs'
const require=createRequire(import.meta.url)
const Ajv=require('ajv/dist/2020').default

// Exercise every tagged alternative in its original enclosing object, and the
// all-present and minimum-required variants. This is not a Cartesian proof.
export function cases(root){
 function walk(schema){
   if(schema.$ref)return walk(root.$defs[schema.$ref.split('/').at(-1)])
   if(schema.oneOf)return schema.oneOf.flatMap(walk)
   if(schema.enum)return schema.enum
   if(Object.hasOwn(schema,'const'))return [schema.const]
   if(schema.type==='string'){
     if(schema.pattern?.startsWith('^[Hh]'))return ['https://example.org/']
     if(schema.pattern?.includes('{64}'))return ['0'.repeat(64)]
     return schema.minLength?['x']:['','x']
   }
   if(schema.type==='boolean')return [true,false]
   if(schema.type==='integer'||schema.type==='number'){
      const x=schema.minimum??1
      return [x,schema.maximum??x+1]
   }
   if(schema.type==='array'){
     const values=walk(schema.items)
     return [...(schema.minItems?[]:[[]]),...values.map(v=>[v])]
   }
   assert.equal(schema.type,'object')
   const fields=Object.entries(schema.properties??{}).map(([k,v])=>[k,walk(v)])
   const pick=(k,opts)=>k==='format'&&schema.properties.quality?'jpeg':opts[0]
   const all=Object.fromEntries(fields.map(([k,x])=>[k,pick(k,x)]))
   const keys=new Set(schema.required??[])
   for(const [k] of fields)if(keys.size<(schema.minProperties??0))keys.add(k)
   const alternatives=schema.anyOf??[{required:[]}]
   const values=alternatives.map(({required})=>Object.fromEntries([...keys,...required].map(k=>[k,all[k]])))
   values.push(all)
   for(const [k,opts] of fields)for(const val of opts){
     const object={...all,[k]:val}
     if(object.format==='png')delete object.quality
     if(object.typing===false)delete object.clearFirst
     values.push(object)
   }
   return [...new Set(values.map(v=>JSON.stringify(v)))].map(v=>JSON.parse(v))
 }
 return walk(root)
}
const W={key:'K',page:'P'},T={task:'T',key:'K'},I={...T,item:'I'}
const one={target:'#one',value:'alice'}
const two={target:'#two',value:'jane'}
const fields=[one,two]
const invalid=[
 ['status',{key:'k',cursor:'C',from:'z'}],['status',{cursor:'C'}],
 ['request',{page:'P',list:'X',request:'R'}],['export_file',{key:'k',artifact:'A',format:'bogus'}],
 ['fill',{...W,target:'#pass',value:{grant:'TEST',typing:false,clearFirst:true}}],
 ['inspect',{page:'x',when:{conditions:[]}}],['inspect',{page:'x',cursor:'1',when:{conditions:[{text:'done'}]}}],
 ['inspect',{page:'x',kind:'exists',target:'#w',when:{conditions:[{role:'button'}]}}],
 ...[[],['a','a'],Array.from({length:17},(_,i)=>String(i))].map(append=>['group',{key:'k',existing:'g',append}]),
 ['group',{...T,change:{keep:'i'},existing:'g',append:['a']}],
 ['group',{key:'k',append:['a']}],['group',{key:'k',existing:'g'}],
 ['group',{...T,change:{update:{name:'x'.repeat(101)}}}],
 ['open',{}],['open',{...W,mode:'daily'}],['open',{key:'K',mode:'isolated',window:1}],['open',{key:'k',url:'file:///tmp/demo'}],
 ['begin',{key:'k',mode:'incognito',group:{none:true}}],['attach',{key:'x'}],['tabs',{cursor:'C',query:'u'}],['tabs',{limit:0}],
 ['status',{key:'k',task:'T'}],['status',{task:'T',proofFor:'i',after:'a'}],['close',I],['close',{...I,proof:''}],['stop',{}],
 ['review',I],['deliver',T],['deliver',{...T,expected:[]}],['deliver',{...T,expected:['i','i']}],
 ['inspect',{page:'x',kind:'diff'}],['inspect',{page:'x',kind:'exists'}],['inspect',{page:'x',kind:'links',cursor:'c'}],
 ['inspect',{page:'x',kind:'text',values:true}],['inspect',{page:'x',target:{ref:'A',css:'#x'}}],
 ['click',{}],['click',{page:'x',target:'#save'}],['click',{...W,target:{image:'i',x:-1,y:1}}],
 ['click',{...W,target:'#x',button:'auxiliary'}],['click',{...W,target:{ref:'a',x:1,y:2}}],
 ['click',{...W,target:'#x',modifiers:['Alt','Alt']}],['click',{...W,target:'#x',count:0}],
 ['fill',{...W,fields:[]}],['fill',{...W,fields,...one}],['fill',{...W,target:'a',value:{type:'x',checked:true}}],
 ['fill',{...W,target:'a',value:{select:[{value:'x',label:'a'}]}}],['fill',{...W,fields:Array(33).fill(one)}],
 ['press',{...W,chord:'Enter',text:'x'}],['answer',{...W,answer:{accept:true}}],
 ['answer',{...W,prompt:'p',answer:{accept:false,text:'abc'}}],['answer',{...W,prompt:'p',answer:{files:[]}}],
 ['answer',{...W,prompt:'p',answer:{files:['f'],cancel:true}}],['go',{...W,to:'javascript:void 0'}],
 ['screenshot',{...W,quality:80}],['screenshot',{...W,format:'png',quality:75}],['screenshot',{...W,format:'jpeg',quality:101}],
 ['screenshot',{...W,area:{clip:{x:-1,y:0,w:1,h:1}}}],['screenshot',{...W,area:{clip:{x:0,y:0,w:0,h:4}}}],
 ['pointer',{...W,gesture:{drag:'#x'}}],['wait',{page:'P',text:'ok',conditions:[{role:'button'}]}],['wait',{page:'P',delayMs:0}],
 ['wait',{page:'P',conditions:[{event:'popup'}]}],['wait',{page:'P',match:'any',conditions:[]}],['wait',{page:'P',cursor:'Q'}],
 ['drop',{...W,target:'x'}],['drop',{...W,target:'x',files:[]}],['emulate',W],['emulate',{...W,size:{width:0,height:2}}],
 ['run_local',{...W,code:'x',file:'x'}],['evaluate',W],['evaluate',{...W,fn:'f',file:'a.js'}],
 ['export_file',{key:'k',path:'x'}],['download',{download:'D',key:'K'}],
 ['route',{...W,rule:{glob:'**'}}],['route',{...W,rule:{glob:'**',response:{status:404,abort:'x'}}}],
 ['storage',{page:'x',area:'cookie'}],['set_storage',{...W,area:'local',change:{set:'a'}}],
 ['cookies',{page:'x',urls:['https://example.org/'],all:true}],
 ['set_cookies',{...W,change:{set:{name:'a',value:'b'}}}],
 ['set_cookies',{...W,change:{set:{name:'a',value:'b',domain:'example.org'}}}],
 ['set_cookies',{...W,change:{set:{name:'a',value:'b',domain:'example.org',url:'https://example.org/',path:'/'}}}],
 ['outcome',{key:'k',receipt:'r'}],['outcome',{key:'k',expect:{tool:'fill'}}],
 ['group',{...T,change:{update:{}}}],['group',{...T,change:{add:'tab',remove:'item'}}],
 ['request',{page:'P',index:0}],['request',{page:'P',index:1,request:'a'}],['logs',{page:'p',kind:'console',clear:true}],
 ['logs',{page:'P',cursor:'c',kind:'network'}],['trace',{...W,action:{start:true,stop:'r'}}]
]
const runtime=[
 ['pointer',{...W,gesture:{path:[{down:'left'}]}},'UNBALANCED'],
 ['pointer',{...W,gesture:{path:[{down:'left'},{down:'left'},{up:'left'}]}},'UNBALANCED'],
 ['pointer',{...W,gesture:{path:[{up:'right'}]}},'UNBALANCED'],
 ['pointer',{...W,gesture:{path:Array(5).fill({pause:500})}},'OVER_BUDGET'],
 ['fill',{...W,fields:[{...one,submit:true},two]},'INVALID_SUBMIT'],
 ['fill',{...W,target:'x',value:{checked:true},submit:true},'INVALID_SUBMIT'],
 ['drop',{...W,target:'x',data:[{mime:'text/plain',value:'a'},{mime:'Text/Plain',value:'b'}]},'INVALID_MIME'],
 ['outcome',{key:'k',expect:{tool:'fill',args:{}}},'INVALID_EXPECT'],
 ['outcome',{key:'K',expect:{tool:'fill',args:{...W,fields:[{...one,submit:true},two]}}},'INVALID_EXPECT'],
 ['outcome',{receipt:'R',expect:{tool:'click',args:{...W,target:'x',modifiers:['Meta','ControlOrMeta']}}},'INVALID_EXPECT'],
 ['outcome',{key:'K',expect:{tool:'pointer',args:{...W,gesture:{path:[{up:'right'}]}}}},'INVALID_EXPECT'],
 ['outcome',{key:'K',expect:{tool:'status',args:{}}},'INVALID_EXPECT'],
 ['outcome',{key:'k',expect:{tool:'fill',args:{...W,fields}}},'KEY_MISMATCH'],
 ['click',{...W,target:'#b',modifiers:['Meta','ControlOrMeta']},'DUPLICATE_MODIFIER'],
 ['set_cookies',{...W,change:{set:{domain:'example.org',path:'bad',name:'x',value:'x'}}},'INVALID_PATH']
]
const valid=[
 ['request',{page:'p',index:1,list:'X'}],['status',{key:'k',cursor:'C'}],
 ['export_file',{key:'k',artifact:'cached',format:'aria-yaml'}],
 ['begin',{key:'k',mode:'incognito',group:{existing:'G'}}],
 ['group',{...T,change:{update:{name:''}}}],
 ['group',{key:'k',existing:'g',append:['a','b'],moveWindow:true,permanent:false}],
 ['attach',{key:'C',tab:'old',requireCurrent:true}],
 ['fill',{...W,target:'#pass',value:{grant:'TEST',typing:true,clearFirst:true}}],
 ['inspect',{page:'p',when:{match:'any',conditions:[{role:'button'},{text:'Ship'},{gone:'Loading'}]}}],
 ['fill',{...W,target:'select',value:{select:[]}}],
 ['fill',{...W,target:'select',value:{select:[{label:'A'},{value:'B'},{index:2},'Z']}}],
 ['screenshot',{...W,area:{target:{role:'button',name:'Save'}},format:'jpeg',quality:90}],
 ['open',{key:'K',task:'T',mode:'isolated',context:{fresh:true}}],
 ['wait',{page:'p',conditions:[{event:'popup',after:'A'}]}],
 ['inspect',{page:'p',cursor:'Q'}],['drop',{...W,target:'x',data:[{mime:'text/plain',value:''}]}],
 ['pointer',{...W,gesture:{path:[{down:'left'},{pause:20},{up:'left'}]}}],
 ['set_cookies',{...W,change:{set:{domain:'example.org',path:'/',name:'x',value:'x'}}}],
 ['set_storage',{...W,area:'local',change:{set:'',value:''}}]
]

export function check(){
 const ajv=new Ajv({strict:false,validateSchema:true,validateFormats:false})
 const inputs=new Map(tools.map(t=>[t.name,ajv.compile(t.inputSchema)]))
 const outputs=new Map(tools.map(t=>[t.name,ajv.compile(t.outputSchema)]))
 const validate=(parser,value,label)=>{
   if(!parser(value))throw Error(label+' '+JSON.stringify(value).slice(0,1300)+' '+JSON.stringify(parser.errors).slice(-510))
 }
 const stats={names:inputs.size,standard:wire.length,minimal:minimal.length,inputs:0,outputs:0,bad:invalid.length,policy:runtime.length}
 assert.equal(inputs.size,48)
 assert.equal(wire.length,31)
 assert.equal(minimal.length,18)
 assert.deepEqual(discover().map(x=>x.name),wire.map(x=>x.name))
 assert.deepEqual(discover({preset:'minimal'}),minimal)
 assert(!discover({enable:['trusted','research']}).some(t=>['run_local','debug','record'].includes(t.name)))
 assert(discover({}, {dedicatedHost:true}).some(t=>t.name==='run_local'))
 assert(!discover({enable:['storage']},{unavailable:['cookies']}).some(t=>t.name==='cookies'))
 const settingsOk=ajv.compile(settings)
 assert(settingsOk({version:6}))
 for(const enable of [['trusted'],['research'],['test','test'],['unknown']])assert(!settingsOk({version:6,enable}))
 for(const {tool:t,action,example} of catalog){
   const n=t.name
   assert.equal(byName.get(n).tool,t)
   assert.equal(t.annotations.readOnlyHint,action==='read')
   assert.equal(inputs.get(n)({}),['tabs','status','config'].includes(n),n+' empty input')
   assert(policy(n,example,inputs))
   assert(!inputs.get(n)({...example,unexpected:true}),n+' extra property')
   if(['root','page'].includes(action)){
     const {key,...rest}=example
     assert(key&&!inputs.get(n)(rest),n+' intent')
     if(action==='page'){
       const {page,...other}=example
       assert(page&&!inputs.get(n)(other),n+' page')
     }
   }
   for(const v of cases(t.inputSchema)){
     validate(inputs.get(n),v,n+' input')
     stats.inputs++
   }
   const view=[brief(t),project(t)].map(d=>{
     assert.deepEqual(d.inputSchema,t.inputSchema)
     assert.deepEqual(d.annotations,t.annotations)
     return ajv.compile(d.outputSchema)
   })
   for(const v of cases(t.outputSchema)){
     validate(outputs.get(n),v,n+' output')
     for(const schema of view)validate(schema,v,n+' discovery')
     stats.outputs++
   }
 }
 for(const [n,a] of valid)assert(policy(n,a,inputs),n)
 for(const [n,a] of invalid)assert.equal(inputs.get(n)(a),false,n+' accepted '+JSON.stringify(a))
 for(const [n,a,error] of runtime){
    validate(inputs.get(n),a,n+' should pass structural check')
    assert.throws(()=>policy(n,a,inputs),{message:error})
 }
 const inspect={ok:true,page:'P',version:'v'}
 for(const kind of ['tree','exists','diff','text','links'])assert(!outputs.get('inspect')({...inspect,kind}))
 assert(outputs.get('inspect')({...inspect,kind:'exists',exists:false}))
 const tree={...inspect,kind:'tree',nodes:[{role:'iframe',childFrame:'F'}]}
 const gap={code:'FRAME_UNAVAILABLE',reason:'probe_failed'}
 const fragment={part:'node',index:0,offset:0,data:'{',last:false}
 assert(outputs.get('inspect')({...tree,frameGaps:[{...gap,frame:'F'}],fragments:[fragment]}))
 for(const invalid of [{frameGaps:[gap]},{nodes:[{role:'iframe',childFrame:''}]},{fragments:[fragment,fragment]},
   {fragments:[{...fragment,data:''}]},{fragments:[{...fragment,offset:-1}]}])
   assert(!outputs.get('inspect')({...tree,...invalid}))
 assert(!outputs.get('verify')({ok:true,kind:'locator',matched:true}))
 assert(outputs.get('verify')({ok:true,kind:'check',matched:false}))
 assert(outputs.get('show')({ok:true,key:'k',receipt:'rc',effect:'done',active:true,shown:true,focused:true,tabId:5,window:2,state:'normal',at:1797635816134}))
 const request={task:'T',item:'I',tool:'fill',args:{...W,fields}}
 const operation={...I,tool:'fill',receipt:'R',page:'P2',state:'settled',effect:'partial',completed:1,failedIndex:1,total:2}
 const reply={ok:true,match:'same',operation}
 assert(outputs.get('outcome')(reply))
 assert.equal(classify(request,reply),'inspect-prefix')
 for(const match of ['unchecked','different'])assert.equal(classify(request,{...reply,match}),'reconcile')
 for(const alt of [{key:'other'},{tool:'click'},{task:'Q'},{item:'J'},{page:undefined},{page:'P'},{receipt:undefined},{uncertainIndex:1},{total:3},{state:'expired'},{effect:'unknown'}]){
    assert.equal(classify(request,{...reply,operation:{...operation,...alt}}),'reconcile')
 }
 const yes={ok:true,key:'K',receipt:'R',effect:'done',page:'P2'}
 const input= {page:'P',key:'K',fields}
 const no={ok:false,code:'WRONG',stage:'dispatch',effect:'unknown',next:'reconcile',receipt:'R',page:'P2',key:'K'}
 const inputCheck={key:'K',expect:{tool:'fill',args:input}}
 const suffix={...no,effect:'partial',completed:1,failedIndex:1,total:2}
 const frame={ok:true,page:'P',version:'v',kind:'tree',nodes:[]}
 const identity={key:'K',receipt:'R',tool:'fill'}
 const state=(state,effect,info={})=>({...reply,operation:{...identity,state,effect,...info}})
 const prompt={id:'d',kind:'dialog'}
 const answer={...W,prompt:'d',answer:{accept:false}}
 const waiting={page:'P',conditions:[{text:'send'},{text:'done'}]}
 const waited=matched=>({ok:true,page:'P',matched,elapsedMs:12})
 const history={ok:true,kind:'history',protocol:6,recovery:'durable',tasks:['T'],coverage:[],history:[operation]}
 const popup={item:'XX',access:'popup',opener:'I',tab:'Z',reason:'ORIGIN_UNCONFIRMED'}
 const scoped=members=>({ok:true,kind:'task',protocol:6,recovery:'durable',tasks:['T'],task:'T',phase:'ready',coverage:[],members,gaps:['ORIGIN_UNCONFIRMED']})
 const casesAfter=[
   ['outcome',inputCheck,state('sent','unknown')],
   ['outcome',inputCheck,state('queued','none')],
   ['outcome',inputCheck,state('pending','unknown',{pending:prompt,page:'P2'})],
   ['outcome',{key:'K'},{...state('expired','unknown'),match:'unchecked'}],
   ['outcome',inputCheck,{...state('settled','done'),match:'different'}],
   ['outcome',inputCheck,state('settled','done',{completed:2,page:'P2'})],
   ['outcome',inputCheck,state('sent','none'),'DISPATCH_EFFECT'],
   ['outcome',inputCheck,state('queued','unknown'),'QUEUED_EFFECT'],
   ['outcome',inputCheck,state('pending','unknown',{page:'P2'}),'MISSING_PROMPT'],
   ['outcome',inputCheck,state('pending','unknown',{pending:prompt}),'MISSING_PROMPT'],
   ['outcome',inputCheck,state('sent','unknown',{pending:prompt,page:'P2'}),'MISPLACED_PROMPT'],
   ['outcome',inputCheck,state('sent','unknown',{next:'fix'}),'UNSAFE_NEXT'],
   ['outcome',inputCheck,{...state('settled','done',{page:'P2'}),match:'different'},'CONFLICT_DETAIL'],
   ['outcome',inputCheck,{...reply,operation:{...operation,page:'P'}},'RECYCLED_PAGE'],
   ['outcome',{key:'K'},{...state('expired','unknown',{page:'P2'}),match:'unchecked'},'EXPIRED_DETAIL'],
   ['outcome',{key:'K'},{...state('expired','none'),match:'unchecked'},'DISPATCH_EFFECT'],
   ['outcome',{key:'K'},{...state('settled','none',{tool:'evaluate',code:'SCRIPT_ERROR'}),match:'unchecked'},'SCRIPT_HAS_RUN'],
   ['status',{key:'K'},history],
   ['status',{key:'K'},{...history,history:[state('pending','unknown').operation]},'MISSING_PROMPT'],
   ['status',{key:'K'},{...history,history:[state('sent','none').operation]},'DISPATCH_EFFECT'],
   ['status',{task:'T'},scoped([popup])],
   ['status',{task:'T'},scoped([popup,popup]),'DUPLICATE_MEMBER'],
   ['status',{task:'T'},scoped([{...popup,page:'P2'}]),'UNBOUND_CONTROL'],
   ['status',{task:'T'},scoped([{...popup,originKey:'K'}]),'ORIGIN_CLAIM'],
   ['answer',answer,{...yes,needs:'answer',pending:{...prompt,id:'new'}}],
   ['answer',answer,{...yes,needs:'answer',pending:prompt},'SAME_PROMPT'],
   ['answer',answer,{...yes,needs:'answer'},'PROMPT_HINT'],
   ['answer',answer,{...no,next:'answer',code:'PROMPT',effect:'none',pending:{...prompt,id:'new'}},'UNBOUND_PROMPT'],
   ['answer',answer,{...no,next:'answer',code:'PROMPT',pending:prompt},'SAME_PROMPT'],
   ['outcome',{key:'K',expect:{tool:'answer',args:answer}},state('pending','unknown',{tool:'answer',page:'P2',pending:prompt}),'SAME_PROMPT'],
   ['wait',waiting,waited([1,0])],
   ['wait',{...waiting,match:'any'},waited([1])],
   ['wait',{page:'P',delayMs:10},waited([])],
   ['wait',waiting,waited([0]),'MISSING_MATCH'],
   ['wait',{...waiting,match:'any'},waited([]),'MISSING_MATCH'],
   ['wait',waiting,waited([0,0]),'INVALID_MATCHES'],
   ['wait',waiting,waited([2,0]),'INVALID_MATCHES'],
   ['wait',{page:'P',delayMs:10},waited([0]),'INVALID_MATCHES'],
   ['fill',input,{...yes,completed:2}],
   ['fill',input,suffix],
   ['fill',input,{...no,effect:'partial',uncertainIndex:0,completed:0,total:2}],
   ['inspect',{page:'P'},frame],
   ['inspect',{page:'P',cache:true},{...frame,artifact:{artifact:'f',bytes:0,mime:'application/json'}}],
   ['outcome',inputCheck,reply],
   ['click',{...W,target:'#x'},{...no,code:'PROMPT',next:'answer',pending:{id:'x',kind:'dialog'}}],
   ['click',{...W,target:'#x'},{...yes,replayed:true},null,yes],
   ['fill',input,{...yes,completed:1},'INCOMPLETE_FILL'],
   ['fill',input,{...suffix,failedIndex:0},'INVALID_FAILED_INDEX'],
   ['fill',input,{...suffix,uncertainIndex:1},'TWO_FAILURES'],
   ['fill',input,{...suffix,effect:'none'},'NONE_WITH_EFFECT'],
   ['click',{...W,target:'#x'},{...yes,page:'P'},'RECYCLED_PAGE'],
   ['click',{...W,target:'#x'},{...yes,replayed:true},'REPLAY_MUTATED',{...yes,page:'X'}],
   ['click',{...W,target:'#x'},{...no,next:'fix'},'UNSAFE_NEXT'],
   ['click',{...W,target:'#x'},{...no,next:'answer'},'UNBOUND_PROMPT'],
   ['click',{...W,target:'#x'},{...yes,pending:{id:'p',kind:'dialog'}},'PROMPT_HINT'],
   ['evaluate',{...W,fn:'() => null'},{...no,code:'SCRIPT_ERROR',effect:'none'},'SCRIPT_HAS_RUN'],
   ['run_local',{...W,code:'async () => false'},{...no,code:'ENCODE_FAILED',effect:'none'},'SCRIPT_HAS_RUN'],
   ['inspect',{page:'P',cache:true},frame,'NOT_CACHED'],
   ['inspect',{page:'P',kind:'text'},frame,'OBSERVATION_KIND'],
   ['inspect',{page:'P'},{...frame,page:'X'},'READ_CONSUMED_PAGE'],
   ['inspect',{page:'P',kind:'diff',base:'B'},{...inspect,kind:'diff',base:'b',changes:[]},'BASE_MISMATCH'],
   ['verify',{page:'P',check:{locator:'button'}},{ok:true,kind:'check',matched:true},'WRONG_CHECK'],
   ['deliver',{...T,expected:['i']},{ok:true,key:'K',receipt:'R',members:['j'],sealed:true,groups:[3],unmanaged:[],effect:'done'},'WRONG_DELIVERY'],
   ['go',{...W,to:{where:'new',link:'a'}},yes,'WRONG_NEW_PAGE'],
   ['route',{...W,scope:'context',rule:{glob:'**',response:{status:200}}},{...yes,scope:'page',rule:'R',effectiveFrom:1},'WRONG_RULE_SCOPE'],
   ['state',{...W,action:{export:true}},{...yes,context:'C',action:'restore'},'WRONG_STATE'],
   ['video',{...W,action:{stop:'a'}},{...yes,action:'start',recording:'a'},'WRONG_RECORDING'],
   ['outcome',{key:'K'},reply,'MATCH_FLAG'],
   ['outcome',inputCheck,{...reply,operation:{...operation,key:'D'}},'WRONG_KEY'],
   ['outcome',inputCheck,{...reply,operation:{...operation,tool:'press'}},'WRONG_OPERATION'],
   ['outcome',inputCheck,{...reply,operation:{...operation,state:'expired'}},'EXPIRED_MATCH'],
   ['outcome',inputCheck,{...reply,operation:{...operation,state:'sent',effect:'done'}},'NONTERMINAL_DONE']
 ]
 for(const [tool,input,output,reason,prior] of casesAfter){
   validate(inputs.get(tool),input,tool+' request')
   validate(outputs.get(tool),output,tool+' response')
   const run=()=>postconditions(tool,input,output,prior)
   if(reason)assert.throws(run,{message:reason})
   else assert(run())
 }
 return {...stats,paired:casesAfter.length,violations:casesAfter.filter(t=>t[3]).length}
}
if(process.argv[1]&&fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url))console.log(check())
