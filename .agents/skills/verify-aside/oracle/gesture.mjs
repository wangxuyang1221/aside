// Review model for one pre-authorized, single- or double-click intent. No browser or I/O.
// Pending ownership, normalized input, address and expected button are bound outside this model.
// Only the coordinator may advance the ordinal. The counterexample switches are for offline tests.
const events=['arm','move','down1','up1','down2','up2','confirm1','confirm2','mismatch','timeout',
    'stop','lost','reconnect','repeat','late','revoke','crash','expired','stale','sdkOK','query']
export const stimuli=Object.freeze(events)
export function initial(limit){
 if(![1,2].includes(limit))throw Error('BAD_LIMIT')
 return {limit,phase:'queued',effect:'none',sealed:false,moved:false,down:0,up:0,checked:0}
}
export function step(previous,input,defect=''){
 const s={...previous}
 const finish=()=>[s,null]
 const seal=()=>{
    s.sealed=true
    if(s.phase==='queued'||s.phase==='sent'){
       s.effect=s.phase==='queued'?'none':'unknown'
       s.phase='settled'
    }
    return finish()
 }
 if(['stop','revoke','mismatch','crash','timeout'].includes(input)){
    if(defect==='negative'&&s.phase==='sent')s.phase='queued'
    return seal()
 }
 if(input==='expired'&&s.phase==='settled'){
    s.sealed=true;s.phase='expired';s.effect='unknown'
    return finish()
 }
 // A lost reply, poll, client restart or duplicate submission cannot create a new authorization.
 if(input==='reconnect'&&defect==='resurrect'&&s.sealed&&s.phase==='settled')return [initial(s.limit),null]
 if(s.sealed||s.phase==='settled'||s.phase==='expired'){
    if(defect==='cleanup'&&input==='up1'&&s.down>s.up){s.up++;return [s,'up1']}
    return finish()
 }
 if(input==='arm'&&s.phase==='queued'){
    s.phase='sent';s.effect='unknown'
    return finish()
 }
 if(input==='move'&&(s.phase==='sent'||defect==='lateLog')&&!s.moved&&!s.down){
    s.moved=true
    return [s,'move']
 }
 if(s.phase!=='sent')return finish()
 if(input==='sdkOK'&&defect==='return'){
    s.phase='settled';s.effect='done'
    return finish()
 }
 if(input==='stale'&&defect==='address')return [s,'down1']
 const n=Number(input.at(-1))
 if(![1,2].includes(n)||n>s.limit||!s.moved)return finish()
 // A retry of the first press may not consume the second intended press.
 if(input.startsWith('down')&&s.down===s.up&&s.down===s.checked&&s.down<s.limit&&
       (n===s.down+1||(defect==='ordinal'&&n===1))){
    s.down++
    return [s,input]
 }
 if(input.startsWith('up')&&s.down===n&&s.up===n-1){
    s.up++
    return [s,input]
 }
 // confirmN means that both the input and the bound recipient were checked for ordinal N.
 if(input.startsWith('confirm')&&s.up===n&&s.checked===n-1){
    s.checked++
    if(n===s.limit){s.phase='settled';s.effect='done'}
 }
 return finish()
}

