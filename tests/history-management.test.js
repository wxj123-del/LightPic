const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
function setup(){
  const state={entries:[{id:'a',path:'/a.jpg',format:'JPG',size:10},{id:'b',path:'/b.png',format:'PNG',size:20}],saves:0,checks:[],deletes:[],verdict:'pass'};
  let definition,modal;
  const wx={showToast(){},pageScrollTo(){},showModal:value=>{modal=value;}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../miniprogram/pages/history/index'),'utf8'),{
    Page:page=>{definition=page;},wx,
    require:name=>name.includes('/history')?{listHistory:async()=>state.entries,removeHistory:async id=>{state.deletes.push(id);state.entries=state.entries.filter(item=>item.id!==id);}}:
      name.includes('image-engine')?{getImageInfo:async path=>({path,width:1,height:1,size:10})}:
      name.includes('image-safety')?{async checkImages(images){state.checks.push(images);if(state.verdict!=='pass')throw Object.assign(new Error('内容含违规信息'),{code:state.verdict});},assertReady(){}}:
      {async saveImages(images,options){if(state.saving)await state.saving;if(!options.isActive())return;state.saves+=images.length;for(let i=0;i<images.length;i++)options.onSaved(i+1);}},
  });
  const page={...definition,data:structuredClone(definition.data)};page.setData=values=>{assert.ok(!page._gone);Object.assign(page.data,values);};
  return{page,state,confirm:confirm=>modal.success({confirm})};
}
const event=format=>({currentTarget:{dataset:{format}}});
test('history filters and selection keep hidden records outside a bulk action',async()=>{
  const{page,state}=setup();await page.refresh();page.toggleManagement();page.setFilter(event('PNG'));page.selectAll();
  assert.deepEqual(Array.from(page.data.selectedIds),['b']);assert.equal(page.data.allSelected,true);
  await page.saveSelected();assert.equal(state.saves,1);assert.deepEqual(Array.from(state.checks[0],image=>image.path),['/b.png']);
  page.setFilter(event('all'));assert.equal(page.data.selectedCount,0);page.selectEntries({detail:{value:['a','missing']}});assert.deepEqual(Array.from(page.data.selectedIds),['a']);
});
test('bulk save checks the complete selection before any album write and preserves it after a rejection',async()=>{
  const{page,state}=setup();await page.refresh();page.toggleManagement();page.selectAll();state.verdict='REVIEW';
  await page.saveSelected();assert.equal(state.saves,0);assert.equal(state.checks[0].length,2);assert.equal(page.data.selectedCount,2);assert.equal(page.data.checkError,'内容含违规信息');assert.equal(page.data.busy,false);
});
test('bulk deletion requires confirmation and only removes the selected IDs',async()=>{
  const{page,state,confirm}=setup();await page.refresh();page.toggleManagement();page.toggleItem('b');page.removeSelected();await confirm(false);assert.equal(state.deletes.length,0);
  page.removeSelected();await confirm(true);assert.deepEqual(state.deletes,['b']);assert.equal(page.data.entries.length,1);assert.equal(page.data.selectedCount,0);
});
test('leaving during a bulk album action prevents native writes and stale UI updates',async()=>{
  const{page,state}=setup();await page.refresh();page.toggleManagement();page.selectAll();let finish;state.saving=new Promise(resolve=>{finish=resolve;});
  const pending=page.saveSelected();await new Promise(setImmediate);page.onUnload();finish();await pending;assert.equal(state.saves,0);
});
