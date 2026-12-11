const builder=require('../../utils/pdf-builder');
const engine=require('../../../../utils/image-engine');
const safety=require('../../../../utils/image-safety');
const media=require('../../../../utils/media-access');
const session=require('../../../../utils/tool-session');
const { readToolPath } = require('../../../../utils/tool-directory');
Page({
  data:{images:[],orientation:'portrait',margin:24,margins:[{value:0,name:'无'},{value:12,name:'窄'},{value:24,name:'标准'},{value:40,name:'宽'}],ready:false,importing:false,busy:false,delivering:false,status:'',error:'',result:null},
  onLoad(query) {
    const path = readToolPath(query);
    if (path) this.importImage(path);
  },
  onReady(){this.createSelectorQuery().select('#pdfCanvas').fields({node:true}).exec(nodes=>{if(this._gone)return;this._canvas=nodes[0]&&nodes[0].node;this.setData({ready:!!this._canvas});});},
  onHide(){if(this.data.busy&&this._signal)this._signal.aborted=true;},
  onUnload(){this._gone=true;if(this._signal)this._signal.aborted=true;if(this._deliverySignal)this._deliverySignal.aborted=true;if(!this.data.busy&&!this.data.delivering)this.clearResult();},
  locked(){return this._gone||this.data.importing||this.data.busy||this.data.delivering;},
  clearResult(){session.cleanup(this._owned);this._owned=[];this._result=null;if(!this._gone)this.setData({result:null});if(wx.disableAlertBeforeUnload)wx.disableAlertBeforeUnload({fail(){}});},
  async choose(){if(this.locked()||this.data.images.length>=9)return;this.setData({importing:true,error:''});const signal=this._signal={aborted:false};try{const paths=await media.chooseImages(9-this.data.images.length,{isActive:()=>!this._gone});await this.loadPaths(paths,signal,true);}catch(problem){if(!this._gone&&problem.code!=='CANCELLED')this.setData({error:problem.message});}finally{if(!this._gone)this.setData({importing:false,status:''});}},
  useDemo() { return this.importImage('/images/sample.jpg'); },
  async importImage(path) {
    if (this.locked()) return;
    this.setData({ importing: true, error: '' });
    try { await this.loadPaths([path], this._signal = { aborted: false }); }
    catch (error) { if (!this._gone) this.setData({ error: error.message }); }
    finally { if (!this._gone) this.setData({ importing: false, status: '' }); }
  },
  async loadPaths(paths,signal,append=false){
    const images=await session.readImages(paths,{signal,onProgress:value=>{if(!this._gone)this.setData({status:value.label});}});if(this._gone)return;
    const next=append?this.data.images.concat(images):images;if(next.length>9)throw new Error('一次最多九张图片');this.clearResult();this.setData({images:next,error:''});
  },
  move(e){if(this.locked())return;const from=Number(e.currentTarget.dataset.index),to=from+Number(e.currentTarget.dataset.direction);if(to<0||to>=this.data.images.length)return;const images=this.data.images.slice();[images[from],images[to]]=[images[to],images[from]];this.clearResult();this.setData({images});},
  remove(e){if(this.locked())return;const index=Number(e.currentTarget.dataset.index);this.clearResult();this.setData({images:this.data.images.filter((_,i)=>i!==index)});},
  change(e){if(this.locked())return;const key=e.currentTarget.dataset.key,value=key==='margin'?Number(e.currentTarget.dataset.value):e.currentTarget.dataset.value;if(!['margin','orientation'].includes(key))return;this.clearResult();this.setData({[key]:value});},
  cancel(){if(this._signal)this._signal.aborted=true;},
  async generate(){
    if(this.locked()||!this.data.images.length||!this._canvas)return;
    const signal=this._signal={aborted:false};let outputs=[];this.clearResult();this.setData({busy:true,error:'',status:'正在检查原图'});
    try{
      await safety.checkImages(this.data.images,{signal});session.active(signal);
      try{outputs=await engine.processImages(this._canvas,this.data.images,{tool:'convert',format:'jpg',quality:85,background:'#ffffff',signal},value=>{if(!this._gone)this.setData({status:value.label});});}
      catch(problem){outputs=problem.partialResults||[];throw problem;}
      this._owned.push(...outputs.map(image=>image.path));
      await safety.checkImages(outputs,{signal,sources:this.data.images,onProgress:value=>{if(!this._gone)this.setData({status:value.label});}});session.active(signal);
      if(!this._gone)this.setData({status:'正在生成 PDF'});
      const fs=wx.getFileSystemManager(),bytes=await builder.build(outputs.map(image=>({bytes:new Uint8Array(fs.readFileSync(image.path))})),{orientation:this.data.orientation,margin:this.data.margin});
      session.active(signal);const path=wx.env.USER_DATA_PATH+'/lightpic-pdf-'+Date.now()+'.pdf';this._owned.push(path);fs.writeFileSync(path,bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength));
      const result=await session.bindFile({path,name:'LightPic-images.pdf'},outputs);session.active(signal);if(this._gone)return;
      this._result=result;this.setData({result:{pages:outputs.length,sizeText:session.formatBytes(result.size)}},()=>{if(!this._gone)wx.pageScrollTo({selector:'.pdf-result',duration:200});});
      if(wx.enableAlertBeforeUnload)wx.enableAlertBeforeUnload({message:'离开后会清理本次临时 PDF，请先导出',fail(){}});
    }catch(problem){session.cleanup(outputs.map(image=>image.path));this.clearResult();if(!this._gone)this.setData({error:problem.message||'PDF 生成失败'});}
    finally{if(this._gone)this.clearResult();else this.setData({busy:false,status:''});}
  },
  async deliver(e){
    if(this.locked()||!this._result)return;const signal=this._deliverySignal={aborted:false};this.setData({delivering:true,error:''});
    try{const verify=()=>session.verifyFile(this._result,{signal});
      if(e.currentTarget.dataset.action==='preview'){await verify();session.active(signal);await session.call('openDocument',{filePath:this._result.path,fileType:'pdf',showMenu:false});}
      else{await media.shareFile(this._result,{isActive:()=>!this._gone&&!signal.aborted,assertReady:verify});if(!this._gone&&wx.disableAlertBeforeUnload)wx.disableAlertBeforeUnload({fail(){}});}
    }catch(problem){if(!this._gone&&problem.code!=='CANCELLED')this.setData({error:problem.message||'PDF 导出失败'});}
    finally{if(this._gone)this.clearResult();else this.setData({delivering:false});}
  },
  onShareAppMessage(){return{title:'LightPic Tool · 图片转 PDF',path:'/packages/documents/pages/pdf/index',imageUrl:'/images/logo.png'};},
});
