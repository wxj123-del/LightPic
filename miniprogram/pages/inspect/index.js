const engine=require('../../utils/image-engine');
const media=require('../../utils/media-access');
const session=require('../../utils/tool-session');
const { readToolPath } = require('../../utils/tool-directory');
Page({
  data:{source:null,busy:false,picking:false,color:null,error:'',format:'',ratio:'',marker:''},
  onLoad(query) {
    const path = readToolPath(query);
    if (path) this.importImage(path);
  },
  onReady(){this.createSelectorQuery().select('#colorCanvas').fields({node:true}).exec(nodes=>{if(!this._gone)this._canvas=nodes[0]&&nodes[0].node;});},
  onUnload(){this._gone=true;if(this._signal)this._signal.aborted=true;if(this._pickSignal)this._pickSignal.aborted=true;},
  async choose(){
    if(this.data.busy||this.data.picking||this._gone)return;this.setData({busy:true,error:''});const signal=this._signal={aborted:false};
    try{const paths=await media.chooseImages(1,{isActive:()=>!this._gone});await this.loadPaths(paths,signal);}
    catch(problem){if(!this._gone&&problem.code!=='CANCELLED')this.setData({error:problem.message||'无法读取图片'});}
    finally{if(!this._gone)this.setData({busy:false});}
  },
  useDemo() { return this.importImage('/images/sample.jpg'); },
  async importImage(path) {
    if (this.data.busy || this._gone) return;
    this.setData({ busy: true, error: '' });
    try { await this.loadPaths([path], this._signal = { aborted: false }); }
    catch (error) { if (!this._gone) this.setData({ error: error.message }); }
    finally { if (!this._gone) this.setData({ busy: false }); }
  },
  async loadPaths(paths,signal){
    const images=await session.readImages(paths,{signal}),source=images[0];
    const info=await session.call('getImageInfo',{src:source.path});session.active(signal);if(this._gone)return;
    this._source=source;const gcd=(a,b)=>b?gcd(b,a%b):a,divisor=gcd(source.width,source.height);
    this.setData({source,format:String(info.type||'图片').toUpperCase(),ratio:`${source.width/divisor}:${source.height/divisor}`,color:null,marker:''});
  },
  async pick(event){
    if(!this._source||!this._canvas||this.data.busy||this.data.picking||this._gone)return;
    const touch=event.changedTouches&&event.changedTouches[0]||event.detail;
    const x=touch.clientX===undefined?touch.x:touch.clientX,y=touch.clientY===undefined?touch.y:touch.clientY;
    const source=this._source;this.setData({picking:true,error:''});const signal=this._pickSignal={aborted:false};
    try{
      const box=await new Promise(resolve=>this.createSelectorQuery().select('.inspect-photo').boundingClientRect(resolve).exec());
      if(!box)throw new Error('图片尚未就绪');const scale=Math.min(box.width/source.width,box.height/source.height);
      const left=box.left+(box.width-source.width*scale)/2,top=box.top+(box.height-source.height*scale)/2;
      if(x<left||y<top||x>=left+source.width*scale||y>=top+source.height*scale)return;
      const color=await engine.readImagePixel(this._canvas,source,(x-left)/scale,(y-top)/scale,signal);
      if(this._gone||signal.aborted||source!==this._source)return;
      const hex='#'+color.rgba.slice(0,3).map(value=>value.toString(16).padStart(2,'0')).join('').toUpperCase();
      this.setData({color:{hex,rgb:color.rgba.slice(0,3).join(', '),alpha:Math.round(color.rgba[3]/255*100),x:color.x,y:color.y},marker:`left:${x-box.left}px;top:${y-box.top}px;`});
    }catch(problem){if(!this._gone)this.setData({error:problem.message||'取色失败，请重试'});}
    finally{if(!this._gone)this.setData({picking:false});}
  },
  async copy(e){if(!this.data.color||this._gone)return;const data=e.currentTarget.dataset.kind==='rgb'?`rgba(${this.data.color.rgb}, ${(this.data.color.alpha/100).toFixed(2)})`:this.data.color.hex;try{await session.call('setClipboardData',{data});}catch(problem){if(!this._gone)this.setData({error:problem.message});}},
  preview(){if(this._source)wx.previewImage({urls:[this._source.path],showmenu:false});},
  onShareAppMessage(){return{title:'LightPic Tool · 图片信息与取色',path:'/pages/inspect/index',imageUrl:'/images/logo.png'};},
});
