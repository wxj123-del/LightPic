const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
function setup(kind){
  const state={checks:0,cleaned:[],writes:[],renders:0,rejectText:false,rejectImage:0};let definition;
  const source={path:'/source.png',width:2,height:2,size:20},output={path:'/render.jpg',width:2,height:2,size:30};
  const session={active(signal){if(signal&&signal.aborted)throw Object.assign(new Error('cancelled'),{code:'CANCELLED'});},cleanup:paths=>state.cleaned.push(...(paths||[])),formatBytes:()=> '100 KB',async bindFile(file){return{...file,size:100};}};
  const safety={async checkText(){if(state.rejectText)throw new Error('内容含违规信息');},async checkImages(){state.checks++;if(state.checks===state.rejectImage)throw new Error('内容含违规信息');if(state.review)await state.review;},assertReady(){}};
  const engine={async renderCanvasImage(){state.renders++;return{...output,format:'png'};},async processImages(){state.renders++;return[output];}};
  const file=kind==='pdf'?'../miniprogram/packages/documents/pages/pdf/index':'../miniprogram/pages/qrcode/index';
  vm.runInNewContext(fs.readFileSync(require.resolve(file),'utf8'),{Page:page=>{definition=page;},
    wx:{pageScrollTo(){},getFileSystemManager:()=>({readFileSync:()=>new Uint8Array([1,2]).buffer,writeFileSync:path=>state.writes.push(path)})},
    require:name=>name.endsWith('tool-session')?session:name.endsWith('image-safety')?safety:name.endsWith('image-engine')?engine:name.endsWith('pdf-builder')?{async build(){if(state.building)await state.building;return new Uint8Array([1,2,3]);}}:name.endsWith('qr-code')?{matrix(){},draw(){}}:{},
  });
  const page={...definition,data:structuredClone(definition.data),_canvas:{}};
  page.setData=values=>{assert.ok(!page._gone,'no stale page updates');Object.assign(page.data,values);};
  if(kind==='pdf')page.data.images=[source];else page.data.text='二维码文本';
  return{page,state,source,output};
}
test('QR generation rejects text before rendering and rejected PNG results never become visible',async()=>{
  const f=setup('qr');f.state.rejectText=true;await f.page.generate();assert.equal(f.state.renders,0);assert.equal(f.page.data.result,null);
  f.state.rejectText=false;f.state.rejectImage=1;await f.page.generate();assert.equal(f.page.data.result,null);assert.ok(f.state.cleaned.includes('/render.jpg'));
});
test('leaving QR generation during review discards late output and never updates the unloaded page',async()=>{
  const{page,state}=setup('qr');let finish;state.review=new Promise(resolve=>{finish=resolve;});const pending=page.generate();await new Promise(setImmediate);page.onUnload();finish();await pending;assert.equal(page.data.result,null);assert.ok(state.cleaned.includes('/render.jpg'));
});
test('PDF rendering starts only after source approval and unapproved page images cannot be embedded',async()=>{
  const f=setup('pdf');f.state.rejectImage=1;await f.page.generate();assert.equal(f.state.renders,0);assert.equal(f.state.writes.length,0);
  const g=setup('pdf');g.state.rejectImage=2;await g.page.generate();assert.equal(g.state.writes.length,0);assert.equal(g.page.data.result,null);assert.ok(g.state.cleaned.includes('/render.jpg'));assert.ok(!g.state.cleaned.includes('/source.png'));
});
test('leaving while assembling a PDF cancels before file delivery and cleans rendered pages',async()=>{
  const{page,state}=setup('pdf');let finish;state.building=new Promise(resolve=>{finish=resolve;});const pending=page.generate();await new Promise(setImmediate);page.onUnload();finish();await pending;assert.equal(state.writes.length,0);assert.equal(page.data.result,null);assert.ok(state.cleaned.includes('/render.jpg'));
});
