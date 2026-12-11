const qr=require('../../utils/qr-code');
const engine=require('../../utils/image-engine');
const safety=require('../../utils/image-safety');
const media=require('../../utils/media-access');
const session=require('../../utils/tool-session');
Page({
  data:{mode:'generate',text:'',size:512,sizes:[256,512,1024],ready:false,busy:false,scanning:false,saving:false,result:null,error:'',scanResult:''},
  onReady(){this.createSelectorQuery().select('#qrCanvas').fields({node:true}).exec(nodes=>{if(this._gone)return;this._canvas=nodes[0]&&nodes[0].node;this.setData({ready:!!this._canvas});});},
  onUnload(){this._gone=true;if(this._signal)this._signal.aborted=true;if(!this.data.busy&&!this.data.saving)this.clearResult();},
  locked(){return this._gone||this.data.busy||this.data.saving||this.data.scanning;},
  clearResult(){if(this._result)session.cleanup([this._result.path]);this._result=null;if(!this._gone)this.setData({result:null});},
  setMode(e){if(!this.locked()&&['generate','scan'].includes(e.currentTarget.dataset.mode))this.setData({mode:e.currentTarget.dataset.mode,error:''});},
  changeText(e){if(this.locked())return;this.clearResult();this.setData({text:e.detail.value,error:''});},
  setSize(e){if(this.locked())return;const size=Number(e.currentTarget.dataset.size);if(!this.data.sizes.includes(size))return;this.clearResult();this.setData({size});},
  async generate(){
    if(this.locked()||!this._canvas)return;
    let output;const signal=this._signal={aborted:false};this.setData({busy:true,error:''});
    try{
      qr.matrix(this.data.text);await safety.checkText(this.data.text,{signal});session.active(signal);
      this.clearResult();const size=this.data.size;
      output=await engine.renderCanvasImage(this._canvas,{width:size,height:size},context=>qr.draw(context,this.data.text,size),signal);
      await safety.checkImages([output],{signal});session.active(signal);
      if(this._gone)return;
      this._result=output;output=null;this.setData({result:{path:this._result.path,sizeText:session.formatBytes(this._result.size),width:size}},()=>{if(!this._gone)wx.pageScrollTo({selector:'.qr-result',duration:200});});
    }catch(problem){if(!this._gone)this.setData({error:problem.message||'生成失败，请重试'});}
    finally{if(output)session.cleanup([output.path]);if(this._gone)this.clearResult();else this.setData({busy:false});}
  },
  async deliver(e){
    if(this.locked()||!this._result)return;this.setData({saving:true,error:''});
    try{const options={isActive:()=>!this._gone,assertReady:safety.assertReady};
      if(e.currentTarget.dataset.action==='share')await media.shareImage(this._result,options);
      else{await media.saveImages([this._result],options);if(!this._gone)wx.showToast({title:'已保存到相册',icon:'success'});}
    }catch(problem){if(!this._gone&&problem.code!=='CANCELLED')this.setData({error:problem.message||'导出失败'});}
    finally{if(this._gone)this.clearResult();else this.setData({saving:false});}
  },
  async scan(){
    if(this.locked())return;this.setData({scanning:true,error:''});
    try{const result=await session.call('scanCode',{scanType:['qrCode','barCode'],onlyFromCamera:false});if(!this._gone)this.setData({scanResult:String(result.result||'')});}
    catch(problem){if(!this._gone&&problem.code!=='CANCELLED')this.setData({error:problem.message});}
    finally{if(!this._gone)this.setData({scanning:false});}
  },
  async copyScan(){if(this.locked()||!this.data.scanResult)return;try{await session.call('setClipboardData',{data:this.data.scanResult});}catch(problem){if(!this._gone)this.setData({error:problem.message});}},
  onShareAppMessage(){return{title:'LightPic Tool · 二维码',path:'/pages/qrcode/index',imageUrl:'/images/logo.png'};},
});
