const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
function setup(){
  const state={digest:'a'.repeat(32),size:100,expired:false,verdict:'pass',checks:0,reads:0};
  const safety={assertReady(){if(state.expired)throw Object.assign(new Error('expired'),{code:'UNVERIFIED'});},async checkImages(images){state.checks+=images.length;if(state.verdict!=='pass')throw Object.assign(new Error('blocked'),{code:state.verdict});state.expired=false;if(state.afterCheck)state.afterCheck();}};
  const module={exports:{}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../miniprogram/utils/tool-session'),'utf8'),{module,setTimeout,clearTimeout,
    wx:{getFileSystemManager:()=>({getFileInfo(args){state.reads++;args.success({size:state.size,digest:state.digest});}})},
    require:name=>name==='./image-safety'?safety:{getImageInfo:async path=>{if(state.afterInfo)state.afterInfo();return{path,width:1,height:1,size:10};}},
  });
  return{session:module.exports,state};
}
test('utility imports return images only after complete approval and honor cancellation before uploads',async()=>{
  const{session,state}=setup();assert.equal((await session.readImages(['/a.png','/b.png'])).length,2);assert.equal(state.checks,2);
  state.verdict='REVIEW';await assert.rejects(session.readImages(['/a.png']),{code:'REVIEW'});
  const signal={aborted:false};state.afterInfo=()=>{signal.aborted=true;};const before=state.checks;
  await assert.rejects(session.readImages(['/a.png'],{signal}),{code:'CANCELLED'});assert.equal(state.checks,before);
  await assert.rejects(session.readImages([]));await assert.rejects(session.readImages(Array(10).fill('/a.png')));
});
test('derived PDF delivery binds the actual file digest and renews expired image approvals',async()=>{
  const{session,state}=setup(),record=await session.bindFile({path:'/output.pdf'},[{path:'/page.jpg'}]);
  await session.verifyFile(record);state.expired=true;await session.verifyFile(record);assert.equal(state.checks,1);
  state.digest='b'.repeat(32);await assert.rejects(session.verifyFile(record),{code:'FILE_CHANGED'});
});
test('derived files remain blocked on service failures or mutations during rechecking',async()=>{
  const{session,state}=setup(),record=await session.bindFile({path:'/output.pdf'},[{path:'/page.jpg'}]);
  state.expired=true;state.verdict='UNAVAILABLE';await assert.rejects(session.verifyFile(record),{code:'UNAVAILABLE'});
  state.verdict='pass';state.afterCheck=()=>{state.digest='c'.repeat(32);};await assert.rejects(session.verifyFile(record),{code:'FILE_CHANGED'});
});
test('cancelled derived-file delivery stops before reading or exporting the file',async()=>{
  const{session,state}=setup(),record=await session.bindFile({path:'/output.pdf'},[{path:'/page.jpg'}]),before=state.reads;
  await assert.rejects(session.verifyFile(record,{signal:{aborted:true}}),{code:'CANCELLED'});assert.equal(state.reads,before);
});
