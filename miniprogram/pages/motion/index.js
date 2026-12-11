const engine = require('../../utils/motion-engine');
const codec = require('../../utils/motion-codec');
const safety = require('../../utils/motion-safety');
const media = require('../../utils/media-access');
const imageCheck = require('../../utils/image-safety');
const sizeText = (bytes) => bytes >= 1048576 ? (bytes / 1048576).toFixed(2) + ' MB' : Math.ceil(bytes / 1024) + ' KB';
const call = (name, args) => new Promise((resolve, reject) => {
  if (typeof wx[name] !== 'function') { reject(new Error('当前微信不支持选择此文件，请升级微信')); return; }
  wx[name](Object.assign({}, args, { success: resolve, fail: reject }));
});

Page({
  data: {
    mode: 'video', source: null, options: Object.assign({}, codec.DEFAULTS),
    choosing: false, busy: false, saving: false, sharing: false, ready: false,
    progress: 0, progressLabel: '', error: '', result: null, supportReason: '',
    fpsValues: [5, 10, 15], edgeValues: [240, 360, 480],
    moreModes:[{mode:'optimize',name:'GIF 优化'},{mode:'snapshot',name:'视频截图'},{mode:'gifframes',name:'GIF 拆帧'}],
    modeName:'视频转 GIF',sourceIsVideo:true,speedValues:[.5,1,1.5,2],frameViews:[],framePage:0,framePages:0,exportStatus:'',
  },
  onLoad() {
    let device;
    try { device = typeof wx.getDeviceInfo === 'function' ? wx.getDeviceInfo() : wx.getSystemInfoSync(); } catch (_) { device = {}; }
    this._platform=device.platform;
    this.setData({supportReason:this.capabilityReason(this.data.mode)});
  },
  onReady() {
    this.createSelectorQuery().select('#motionCanvas').fields({ node: true }).exec((nodes) => {
      if (this._gone) return;
      this._canvas = nodes[0] && nodes[0].node;
      this.setData({ ready: !!this._canvas });
      if (!this._canvas) this.setData({ error: '画布初始化失败，请重新打开页面' });
    });
  },
  onHide() { if (this.data.busy && this._signal) this._signal.aborted = true; },
  onUnload() {
    this._gone = true;
    if (this._signal) this._signal.aborted = true;
    if (this._deliverySignal) this._deliverySignal.aborted = true;
    if (!(this.data.busy || this.data.saving || this.data.sharing)) this.clearResult();
  },
  locked() { return this._gone || this.data.choosing || this.data.busy || this.data.saving || this.data.sharing; },
  clearResult() {
    safety.revoke(this._result);
    if (this._result) engine.cleanup(this._result.files);
    this._result = null;
    if (!this._gone) this.setData({ result: null,frameViews:[],framePage:0,framePages:0,exportStatus:'' });
    if (wx.disableAlertBeforeUnload) wx.disableAlertBeforeUnload({ fail() {} });
  },
  switchMode(event) {
    if (this.locked()) return;
    const mode = event.currentTarget.dataset.mode;
    if (!['video', 'gif','optimize','snapshot','gifframes'].includes(mode) || mode === this.data.mode) return;
    this.clearResult(); this._source = null;
    const modeName=mode==='video'?'视频转 GIF':mode==='gif'?'GIF 转视频':this.data.moreModes.find(item=>item.mode===mode).name;
    this.setData({ mode,modeName,sourceIsVideo:['video','snapshot'].includes(mode),supportReason:this.capabilityReason(mode), source: null, options: Object.assign({}, codec.DEFAULTS), error: '' });
  },
  capabilityReason(mode){if(['optimize','gifframes'].includes(mode))return '';if(this._platform==='devtools')return '视频转换需在手机微信中使用';return typeof wx.createVideoDecoder!=='function'||mode==='gif'&&typeof wx.createMediaRecorder!=='function'?'请升级微信后使用视频转换':'';},
  chooseMore(e){const item=this.data.moreModes[Number(e.detail.value)];if(item)this.switchMode({currentTarget:{dataset:{mode:item.mode}}});},
  conversionOptions(){return Object.assign({},this.data.options,{operation:this.data.mode==='optimize'?'optimize':this.data.mode==='snapshot'?'snapshot':this.data.mode==='gifframes'?'frames':'convert'});},
  async chooseFile() {
    if (this.locked()) return;
    this.setData({ choosing: true, error: '' });
    try {
      const response = this.data.sourceIsVideo
        ? await call('chooseMedia', { count: 1, mediaType: ['video'], sourceType: ['album'], sizeType: ['original'], maxDuration: 60 })
        : await call('chooseMessageFile', { count: 1, type: 'file', extension: ['gif'] });
      if (this._gone) return;
      const file = response.tempFiles && response.tempFiles[0];
      if (!file) throw new Error('未选择文件');
      await this.loadFile(file.tempFilePath || file.path, file.name);
    } catch (problem) {
      if (!this._gone && !/cancel/i.test(problem.errMsg || problem.message || '')) this.setData({ error: problem.message || '无法选择文件，请检查微信的相册或文件权限' });
    } finally { if (!this._gone) this.setData({ choosing: false }); }
  },
  async loadFile(path, name) {
    const source = await engine.inspect(path, this.data.sourceIsVideo?'video':'gif', name);
    if (this._gone) return;
    this.clearResult(); this._source = source;
    const defaults={duration:Math.min(3,Math.floor(source.duration*100)/100)};
    if(this.data.mode==='optimize'&&source.gif)defaults.loop=source.gif.reader.loopCount()!==null;
    this.setData({ source: { name: source.name, width: source.width, height: source.height, durationText: source.duration.toFixed(2), sizeText: sizeText(source.size) },
      options: Object.assign({}, codec.DEFAULTS, defaults), error: '' });
  },
  changeOption(event) {
    if (this.locked()) return;
    const key = event.currentTarget.dataset.key;
    if (!['start', 'duration', 'fps', 'edge', 'loop', 'background','speed'].includes(key)) return;
    const raw = event.currentTarget.dataset.value === undefined ? event.detail.value : event.currentTarget.dataset.value;
    const value = ['start', 'duration', 'fps', 'edge','speed'].includes(key) ? Number(raw) : raw;
    this.clearResult(); this.setData({ [`options.${key}`]: value, error: '' });
  },
  reset() {
    if (this.locked()) return;
    this.clearResult(); this.setData({ options: Object.assign({}, codec.DEFAULTS, { duration: Math.min(3, this._source ? this._source.duration : 3) }), error: '' });
  },
  async generate() {
    if (this.locked() || !this._source || !this._canvas) return;
    let candidate;
    const signal = this._signal = { aborted: false };
    try {
      if (this.data.supportReason) throw new Error(this.data.supportReason);
      const options=this.conversionOptions();codec.settings(this._source, options);
      safety.ensureAvailable();
      this.clearResult(); this.setData({ busy: true, error: '', progress: 0, progressLabel: '准备转换' });
      candidate = await engine.convert(this._source, options, { canvas: this._canvas, signal, onProgress: ({ label, completed, total }) => {
        if (!this._gone) this.setData({ progressLabel: label, progress: Math.min(70, Math.round(completed / total * 70)) });
      } });
      const auditOptions={ signal, onProgress: ({ label, completed, total }) => {
        if (!this._gone) this.setData({ progressLabel: label, progress: 70 + Math.round(completed / total * 30) });
      }};
      if(candidate.format==='frames'){
        for(let offset=0;offset<candidate.frames.length;offset+=54)await imageCheck.checkImages(candidate.frames.slice(offset,offset+54),{signal,onProgress:value=>auditOptions.onProgress({label:value.label,completed:offset+value.completed,total:candidate.frames.length})});
        imageCheck.assertReady(candidate.frames);
      }else await safety.check(candidate,auditOptions);
      if (signal.aborted || this._gone) throw codec.failure('转换已取消', 'CANCELLED');
      this._result = candidate;
      this.setData({ result: { path: candidate.path, format: candidate.format, width: candidate.width, height: candidate.height,
        durationText: candidate.duration.toFixed(2), sizeText: sizeText(candidate.size), frameCount: candidate.frameCount,
        sizeChange:candidate.format==='gif'&&this.data.mode==='optimize'?(candidate.size<=this._source.size?'减少 '+Math.round((1-candidate.size/this._source.size)*100)+'%':'增加 '+Math.round((candidate.size/this._source.size-1)*100)+'%'):''}, progress: 100 });
      if(candidate.format==='frames')this.showFramePage(0);
      if (wx.enableAlertBeforeUnload) wx.enableAlertBeforeUnload({ message: '离开后将清理本次临时文件，请先导出成品', fail() {} });
      wx.pageScrollTo({ selector: '#motionResult', duration: 200 });
      candidate = null;
    } catch (problem) {
      if (candidate) { safety.revoke(candidate); engine.cleanup(candidate.files); }
      if (!this._gone) this.setData({ error: problem.message || '转换失败，请重试' });
    } finally {
      if (this._gone) this.clearResult();
      else this.setData({ busy: false, progressLabel: '' });
    }
  },
  cancel() { if (this._signal) this._signal.aborted = true; this.setData({ progressLabel: '正在取消' }); },
  showFramePage(index){if(!this._result||this._result.format!=='frames')return;const framePages=Math.ceil(this._result.frames.length/12);if(index<0||index>=framePages)return;this.setData({framePage:index,framePages,frameViews:this._result.frames.slice(index*12,index*12+12).map((frame,i)=>Object.assign({},frame,{index:index*12+i}))});},
  pageFrames(e){if(!this.locked())this.showFramePage(this.data.framePage+Number(e.currentTarget.dataset.direction));},
  previewFrames(e){if(!this._result||this._result.format!=='frames')return;const frame=this._result.frames[Number(e.currentTarget.dataset.index)];if(frame)wx.previewImage({current:frame.path,urls:this.data.frameViews.map(item=>item.path),showmenu:false});},
  async deliver(event) {
    if (this.locked() || !this._result) return;
    const save = event.currentTarget.dataset.action === 'save';
    if (save && !['mp4','frames'].includes(this._result.format)) return;
    const file = this._result, key = save ? 'saving' : 'sharing';
    const signal = this._deliverySignal = { aborted: false };
    this.setData({ [key]: true, error: '' });
    try {
      const options = { isActive: () => !this._gone && !signal.aborted, assertReady: (result) => safety.verify(result, { signal }) };
      let complete=true;
      if(file.format==='frames'){
        const index=Number(event.currentTarget.dataset.index),images=Number.isInteger(index)&&file.frames[index]?[file.frames[index]]:file.frames;
        try{imageCheck.assertReady(images);}catch(problem){if(!['UNVERIFIED','NOT_CHECKED'].includes(problem.code))throw problem;for(let offset=0;offset<images.length;offset+=54)await imageCheck.checkImages(images.slice(offset,offset+54),{signal});}
        const imageOptions={isActive:options.isActive,assertReady:imageCheck.assertReady,onSaved:count=>{if(!this._gone)this.setData({exportStatus:`已保存 ${count}/${images.length}`});}};
        if(save){await media.saveImages(images,imageOptions);if(!this._gone)wx.showToast({title:'已保存到相册',icon:'success'});}else await media.shareImage(images[0],imageOptions);
        complete=save&&images.length===file.frames.length;
      }
      else if (save) { await media.saveVideo(file, options); if (!this._gone) wx.showToast({ title: '已保存到相册', icon: 'success' }); }
      else await media.shareFile(Object.assign({}, file, { name: `LightPic-${file.width}x${file.height}.${file.format}` }), options);
      if (complete&&!this._gone && wx.disableAlertBeforeUnload) wx.disableAlertBeforeUnload({ fail() {} });
    } catch (problem) { if (!this._gone && problem.code !== 'CANCELLED') this.setData({ error: problem.message || '导出失败，请重试' }); }
    finally { if (this._gone) this.clearResult(); else this.setData({ [key]: false }); }
  },
  onShareAppMessage(){return{title:'LightPic Tool · 视频与GIF工具',path:'/pages/motion/index',imageUrl:'/images/logo.png'};},
});
