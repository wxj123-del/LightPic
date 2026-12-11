const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {createCanvas,loadImage}=require('@napi-rs/canvas');
const jsQR=require('jsqr');
const {PDFDocument}=require('pdf-lib');
const codec=require('../miniprogram/utils/motion-codec');
const automator=require('./helpers/ui-automator');
const { findTool } = require('./helpers/home-tools');
const directory=path.resolve(__dirname,'../artifacts/utilities');
let app;const exceptions=[];
async function until(check,label){const end=Date.now()+45000;while(Date.now()<end){if(await check())return;await new Promise(resolve=>setTimeout(resolve,100));}throw new Error(label+' timed out');}
async function settled(page,key='busy'){await until(async()=>!(await page.data(key)),key);}
async function capture(name){await app.callWxMethod('hideToast');await(await app.currentPage()).waitFor(200);await app.screenshot({path:path.join(directory,name+'.png')});}
const event=dataset=>({currentTarget:{dataset}});
async function outputFile(file){return Buffer.from(await app.evaluate(file=>wx.getFileSystemManager().readFileSync(file,'base64'),file),'base64');}
async function main(){
  fs.mkdirSync(directory,{recursive:true});
  app=await automator.connect({wsEndpoint:process.env.WECHAT_AUTOMATION_ENDPOINT||'ws://127.0.0.1:9420'});app.on('exception',error=>exceptions.push(error));
  await app.evaluate(()=>{
    const content=require('utils/content-safety.js');
    const state=getApp().__utilitiesSmoke={content,initialize:content.initialize,original:{},saves:[],shares:[],clipboard:[]};
    for(const name of ['getSetting','saveImageToPhotosAlbum','shareFileMessage','openDocument','scanCode','setClipboardData'])state.original[name]=wx[name];
    content.initialize=()=>true;
    wx.getSetting=args=>args.success({authSetting:{'scope.writePhotosAlbum':true}});
    wx.saveImageToPhotosAlbum=args=>{state.saves.push(args.filePath);args.success({});};
    wx.shareFileMessage=args=>{state.shares.push(args.filePath);args.fail({errMsg:'shareFileMessage:fail cancel'});};
    wx.openDocument=args=>args.success({});
    wx.scanCode=args=>args.success({result:'扫码本地结果',scanType:'QR_CODE'});
    wx.setClipboardData=args=>{state.clipboard.push(args.data);args.success({});};
  });

  const home=await app.reLaunch('/pages/index/index');
  assert.equal((await home.$$('.tool')).length,8);await capture('01-home');
  await(await findTool(home, 'qrcode')).tap();await until(async()=>(await app.currentPage()).path==='pages/qrcode/index','QR route');
  let page=await app.currentPage();await until(async()=>!!await page.data('ready'),'QR canvas');
  await page.callMethod('changeText',{detail:{value:'LightPic 图片工具'}});await page.callMethod('generate');
  await until(async()=>{const data=await page.data();if(data.error&&!data.busy)throw new Error(data.error);return!data.busy&&!!data.result;},'QR generation');
  const qrPath=await app.evaluate(()=>getCurrentPages().slice(-1)[0]._result.path),qrBytes=await outputFile(qrPath);
  fs.writeFileSync(path.join(directory,'qrcode.png'),qrBytes);
  const qrImage=await loadImage(qrBytes),qrCanvas=createCanvas(qrImage.width,qrImage.height),qrContext=qrCanvas.getContext('2d');qrContext.drawImage(qrImage,0,0);
  assert.equal(jsQR(qrContext.getImageData(0,0,qrImage.width,qrImage.height).data,qrImage.width,qrImage.height).data,'LightPic 图片工具');
  await app.evaluate(file=>wx.getFileSystemManager().copyFileSync(file,wx.env.USER_DATA_PATH+'/lightpic-utility-qr-fixture.png'),qrPath);
  await capture('02-qrcode');await page.callMethod('deliver',event({action:'save'}));await settled(page,'saving');
  await page.callMethod('setMode',event({mode:'scan'}));await page.callMethod('scan');await settled(page,'scanning');
  assert.equal(await page.data('scanResult'),'扫码本地结果');await page.callMethod('copyScan');await capture('03-scan');

  page=await app.reLaunch('/pages/inspect/index');await page.callMethod('useDemo');
  await until(async()=>!!await page.data('source')&&!await page.data('busy'),'image inspector import');
  const rect=await app.evaluate(()=>new Promise(resolve=>getCurrentPages().slice(-1)[0].createSelectorQuery().select('.inspect-photo').boundingClientRect(resolve).exec()));
  await page.callMethod('pick',{detail:{x:rect.left+rect.width/2,y:rect.top+rect.height/2}});
  await until(async()=>!!await page.data('color')&&!await page.data('picking'),'pixel inspection');
  const color=await page.data('color');assert.match(color.hex,/^#[0-9A-F]{6}$/);assert.ok(Math.abs(color.x-600)<=1);assert.ok(Math.abs(color.y-400)<=1);
  await page.callMethod('copy',event({kind:'hex'}));await capture('04-inspector');

  page=await app.reLaunch('/packages/documents/pages/pdf/index');await until(async()=>!!await page.data('ready'),'PDF subpackage');
  await page.callMethod('useDemo');await until(async()=>(await page.data('images')).length===1&&!await page.data('importing'),'PDF sample');
  await page.callMethod('loadPaths',['/images/portrait-demo.jpg'],{aborted:false},true);await until(async()=>(await page.data('images')).length===2,'second PDF page');
  await page.callMethod('move',event({index:1,direction:-1}));assert.match((await page.data('images'))[0].path,/portrait-demo/);
  await page.callMethod('change',event({key:'orientation',value:'landscape'}));await page.callMethod('generate');
  await until(async()=>{const data=await page.data();if(data.error&&!data.busy)throw new Error(data.error);return!data.busy&&!!data.result;},'PDF creation');
  const pdfPath=await app.evaluate(()=>getCurrentPages().slice(-1)[0]._result.path),pdfBytes=await outputFile(pdfPath);fs.writeFileSync(path.join(directory,'images.pdf'),pdfBytes);
  const pdf=await PDFDocument.load(pdfBytes);assert.equal(pdf.getPageCount(),2);assert.ok(pdf.getPage(0).getWidth()>pdf.getPage(0).getHeight());
  await capture('05-pdf');await page.callMethod('deliver',event({action:'file'}));await settled(page,'delivering');assert.ok(await page.data('result'),'cancelled export preserves PDF');
  await page.callMethod('clearResult');

  const sample=await loadImage(path.resolve(__dirname,'../miniprogram/images/sample.jpg')),frameCanvas=createCanvas(64,48),frameContext=frameCanvas.getContext('2d');
  const gifWriter=codec.gifWriter({width:64,height:48},codec.settings({duration:.5},{duration:.5,fps:10}));
  for(let i=0;i<5;i++){frameContext.drawImage(sample,i*20,0,sample.width-i*40,sample.height,0,0,64,48);gifWriter.write(new Uint8Array(frameContext.getImageData(0,0,64,48).data));}
  const gif=gifWriter.finish();fs.writeFileSync(path.join(directory,'input.gif'),gif);
  await app.evaluate(bytes=>wx.getFileSystemManager().writeFileSync(wx.env.USER_DATA_PATH+'/lightpic-utility-input.gif',bytes,'base64'),Buffer.from(gif).toString('base64'));
  const gifPath=await app.evaluate(()=>wx.env.USER_DATA_PATH+'/lightpic-utility-input.gif');
  page=await app.reLaunch('/pages/motion/index');await until(async()=>!!await page.data('ready'),'GIF canvas');
  await page.callMethod('switchMode',event({mode:'optimize'}));assert.equal(await page.data('supportReason'),'');
  await page.callMethod('loadFile',gifPath,'测试动图.gif');await until(async()=>!!await page.data('source'),'GIF import');
  await page.callMethod('changeOption',event({key:'speed',value:2}));await page.callMethod('generate');
  await until(async()=>{const data=await page.data();if(data.error&&!data.busy)throw new Error(data.error);return!data.busy&&!!data.result;},'GIF optimization');
  const optimized=await page.data('result');assert.equal(optimized.format,'gif');assert.equal(optimized.frameCount,2);assert.equal(optimized.durationText,'0.25');
  fs.writeFileSync(path.join(directory,'optimized.gif'),await outputFile(optimized.path));await capture('06-gif-optimize');
  await page.callMethod('switchMode',event({mode:'gifframes'}));await page.callMethod('loadFile',gifPath,'测试动图.gif');await until(async()=>!!await page.data('source'),'GIF frames import');
  await page.callMethod('generate');await until(async()=>{const data=await page.data();if(data.error&&!data.busy)throw new Error(data.error);return!data.busy&&!!data.result;},'GIF frame extraction');
  assert.equal((await page.data('result')).frameCount,5);assert.equal((await page.data('frameViews')).length,5);await capture('07-gif-frames');
  await page.callMethod('deliver',event({action:'save'}));await settled(page,'saving');
  await page.callMethod('switchMode',event({mode:'snapshot'}));assert.match(await page.data('supportReason'),/手机微信/);

  page=await app.reLaunch('/pages/history/index');await until(async()=>!await page.data('loading'),'history read');
  const fixtures=await app.evaluate(async()=>{
    const engine=require('utils/image-engine.js'),first=await engine.getImageInfo('/images/sample.jpg'),second=await engine.getImageInfo(wx.env.USER_DATA_PATH+'/lightpic-utility-qr-fixture.png');
    return[{...first,id:'utility-first',label:'示例照片',format:'JPG',dateText:'本次测试',sizeText:'JPG'},{...second,id:'utility-second',label:'二维码',format:'PNG',dateText:'本次测试',sizeText:'PNG'}];
  });
  await page.setData({entries:fixtures,loading:false,formatFilter:'all',selectedIds:[]});await page.callMethod('updateView');
  await page.callMethod('setFilter',event({format:'PNG'}));assert.equal((await page.data('visibleEntries')).length,1);
  await page.callMethod('toggleManagement');await page.callMethod('selectAll');assert.equal(await page.data('selectedCount'),1);await capture('08-history-selection');
  const before=await app.evaluate(()=>getApp().__utilitiesSmoke.saves.length);await page.callMethod('saveSelected');await until(async()=>!await page.data('busy'),'history batch save');
  assert.equal(await app.evaluate(()=>getApp().__utilitiesSmoke.saves.length),before+1);
  await app.evaluate(()=>{getApp().__moderationSmoke.mode='unavailable';});
  await page.callMethod('saveSelected');await until(async()=>!await page.data('busy')&&!!await page.data('checkError'),'history blocked batch');
  assert.equal(await app.evaluate(()=>getApp().__utilitiesSmoke.saves.length),before+1);await capture('09-history-blocked');
  const calls=await app.evaluate(()=>({album:getApp().__utilitiesSmoke.saves.length,files:getApp().__utilitiesSmoke.shares.length,clipboard:getApp().__utilitiesSmoke.clipboard}));
  assert.equal(exceptions.length,0,JSON.stringify(exceptions));
  fs.writeFileSync(path.join(directory,'report.json'),JSON.stringify({system:await app.systemInfo(),exceptions,calls,qrIndependentlyDecoded:true,pdfPages:2,gifFrames:5,limitation:'Moderation, scanner, clipboard, PDF viewer, album and chat export callbacks are simulated. Image pixel rendering, QR encoding, PDF generation and GIF processing are real; no files are sent or deleted from history.'},null,2));
  console.log('QR, original-pixel sampling, two-page PDF subpackage, GIF optimization/extraction and history batch guards verified.');
}
main().catch(error=>{console.error(error.stack||error);process.exitCode=1;}).finally(async()=>{
  if(!app)return;
  try{await app.reLaunch('/pages/index/index');await app.evaluate(()=>{const state=getApp().__utilitiesSmoke;if(state){state.content.initialize=state.initialize;Object.assign(wx,state.original);delete getApp().__utilitiesSmoke;}for(const name of ['lightpic-utility-qr-fixture.png','lightpic-utility-input.gif']){try{wx.getFileSystemManager().unlinkSync(wx.env.USER_DATA_PATH+'/'+name);}catch(_){}}});}
  finally{await app.disconnect();}
});
