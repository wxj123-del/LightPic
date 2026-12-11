const { listHistory, removeHistory, clearHistory } = require('../../utils/history');
const imageCheck = require('../../utils/image-safety');
const engine = require('../../utils/image-engine');
const media = require('../../utils/media-access');

function showFailure(error, fallback) {
  wx.showToast({ title: error.message || fallback, icon: 'none' });
}

Page({
  data: { entries: [],visibleEntries:[],formatFilter:'all',selecting:false,selectedIds:[],selectedCount:0,allSelected:false, totalSize: '0 KB', loading: true, loadError: '', busy: false, checking: false, checkLabel: '', checkError: '' },
  onShow() { this.refresh(); },
  onUnload() { this._gone = true; if (this._checkSignal) this._checkSignal.aborted = true; },
  async refresh() {
    if (this._gone) return;
    this.setData({ loading: true, loadError: '' });
    try {
      const entries = await listHistory();
      if (this._gone) return;
      const bytes = entries.reduce((sum, entry) => sum + entry.size, 0);
      const totalSize = bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + ' MB' : Math.round(bytes / 1024) + ' KB';
      this.setData({ entries, totalSize });
      this.updateView();
    } catch (_) { if (!this._gone) this.setData({ loadError: '读取记录失败，请重试' }); }
    finally { if (!this._gone) this.setData({ loading: false }); }
  },
  preview(event) {
    if(this.data.selecting){this.toggleItem(event.currentTarget.dataset.id);return;}
    wx.previewImage({ current: event.currentTarget.dataset.path, urls: this.data.entries.map((entry) => entry.path), showmenu: false });
  },
  edit(event) {
    if (this.data.busy) return;
    wx.navigateTo({ url: '/pages/editor/index?tool=compress&path=' + encodeURIComponent(event.currentTarget.dataset.path) });
  },
  save(event) { return this.useImage(event, 'save'); },
  share(event) { return this.useImage(event, 'share'); },
  async useImage(event, action) {
    if (this.data.busy || this._gone) return;
    this._checkSignal = { aborted: false };
    this.setData({ busy: true, checking: true, checkLabel: '正在检查图片', checkError: '' });
    try {
      const path = event.currentTarget.dataset.path;
      if (!this.data.entries.some((entry) => entry.path === path)) throw new Error('图片记录不存在，请刷新后重试');
      const image = await engine.getImageInfo(path);
      await imageCheck.checkImages([image], { signal: this._checkSignal, onProgress: ({ label }) => {
        if (!this._gone) this.setData({ checkLabel: label });
      } });
      if (this._gone || this._checkSignal.aborted) return;
      this.setData({ checking: false });
      const options = { isActive: () => !this._gone && !this._checkSignal.aborted, assertReady: imageCheck.assertReady };
      if (action === 'share') await media.shareImage(image, options);
      else {
        await media.saveImages([image], options);
        if (!this._gone) wx.showToast({ title: '已保存到相册', icon: 'success' });
      }
    } catch (error) {
      if (this._gone) return;
      if (error.code === 'CANCELLED') return;
      this.setData({ checkError: error.message || (action === 'share' ? '分享失败，请重试' : '保存失败，请重试') }, () => {
        if (!this._gone) wx.pageScrollTo({ selector: '.check-error', duration: 200 });
      });
    } finally { if (!this._gone) this.setData({ busy: false, checking: false }); }
  },
  cancelCheck() { if (this._checkSignal) this._checkSignal.aborted = true; },
  updateView(){
    if(this._gone)return;
    const visible=this.data.entries.filter(entry=>this.data.formatFilter==='all'||String(entry.format).toUpperCase()===this.data.formatFilter);
    const valid=new Set(visible.map(entry=>entry.id)),selectedIds=this.data.selectedIds.filter(id=>valid.has(id)),selected=new Set(selectedIds);
    this.setData({selectedIds,selectedCount:selectedIds.length,allSelected:visible.length>0&&selectedIds.length===visible.length,visibleEntries:visible.map(entry=>Object.assign({},entry,{selected:selected.has(entry.id)}))});
  },
  setFilter(event){if(this.data.busy||this._gone)return;const format=event.currentTarget.dataset.format;if(!['all','JPG','PNG'].includes(format))return;this.setData({formatFilter:format,selectedIds:[]});this.updateView();},
  toggleManagement(){if(this.data.busy||this._gone)return;this.setData({selecting:!this.data.selecting,selectedIds:[],checkError:''});this.updateView();},
  selectEntries(event){if(this.data.busy||this._gone)return;this.setData({selectedIds:event.detail.value});this.updateView();},
  toggleItem(id){if(this.data.busy||this._gone||!id)return;const ids=new Set(this.data.selectedIds);if(ids.has(id))ids.delete(id);else ids.add(id);this.setData({selectedIds:Array.from(ids)});this.updateView();},
  selectAll(){if(this.data.busy||this._gone)return;this.setData({selectedIds:this.data.allSelected?[]:this.data.visibleEntries.map(entry=>entry.id)});this.updateView();},
  async saveSelected(){
    if(this.data.busy||this._gone||!this.data.selectedIds.length)return;
    const selected=new Set(this.data.selectedIds),entries=this.data.entries.filter(entry=>selected.has(entry.id));
    if(!entries.length)return;const signal=this._checkSignal={aborted:false};let saved=0;
    this.setData({busy:true,checking:true,checkLabel:'正在检查所选图片',checkError:''});
    try{
      const images=[];for(const entry of entries){if(signal.aborted||this._gone)return;images.push(await engine.getImageInfo(entry.path));}
      await imageCheck.checkImages(images,{signal,onProgress:value=>{if(!this._gone)this.setData({checkLabel:value.label});}});
      if(signal.aborted||this._gone)return;this.setData({checking:false});
      saved=await media.saveImages(images,{isActive:()=>!this._gone&&!signal.aborted,assertReady:imageCheck.assertReady,onSaved:count=>{saved=count;if(!this._gone)this.setData({checkLabel:`已保存 ${count}/${images.length} 张`});}});
      if(!this._gone)wx.showToast({title:`已保存 ${saved} 张`,icon:'success'});
    }catch(problem){if(!this._gone&&problem.code!=='CANCELLED')this.setData({checkError:(problem.message||'批量保存失败')+(!['REJECTED','REVIEW'].includes(problem.code)&&saved?`（已保存 ${saved}/${entries.length} 张）`:'')});}
    finally{if(!this._gone)this.setData({busy:false,checking:false});}
  },
  removeSelected(){
    if(this.data.busy||this._gone||!this.data.selectedIds.length)return;
    const ids=this.data.selectedIds.filter(id=>this.data.entries.some(entry=>entry.id===id));if(!ids.length)return;
    wx.showModal({title:`删除所选 ${ids.length} 条记录？`,content:'将清理对应本地结果，已保存到相册的图片不受影响。',confirmText:'删除',confirmColor:'#c94e4e',success:async answer=>{
      if(!answer.confirm||this.data.busy||this._gone)return;this.setData({busy:true});let removed=0;
      try{for(const id of ids){if(this._gone)return;await removeHistory(id);removed++;}if(!this._gone){this.setData({selectedIds:[],selecting:false});await this.refresh();if(!this._gone)wx.showToast({title:`已删除 ${removed} 条`,icon:'success'});}}
      catch(problem){if(!this._gone){await this.refresh();if(!this._gone)showFailure(new Error((problem.message||'删除失败')+(removed?`，已删除 ${removed} 条`:'')),'删除失败');}}
      finally{if(!this._gone)this.setData({busy:false});}
    }});
  },
  remove(event) {
    if (this.data.busy) return;
    const id = event.currentTarget.dataset.id;
    wx.showModal({
      title: '删除这条记录？', content: '同时清理这份本地结果，已保存到相册的图片不受影响。', confirmText: '删除', confirmColor: '#c94e4e',
      success: async (result) => {
        if (!result.confirm || this.data.busy || this._gone) return;
        this.setData({ busy: true });
        try {
          await removeHistory(id);
          await this.refresh();
          if (!this._gone) wx.showToast({ title: '已删除', icon: 'success' });
        } catch (error) { if (!this._gone) showFailure(error, '删除失败，请重试'); }
        finally { if (!this._gone) this.setData({ busy: false }); }
      },
    });
  },
  clear() {
    if (this.data.busy || !this.data.entries.length) return;
    wx.showModal({
      title: '清空所有处理记录？', content: '将清理 ' + this.data.entries.length + ' 份本地结果，已保存到相册的图片不受影响。', confirmText: '清空', confirmColor: '#c94e4e',
      success: async (result) => {
        if (!result.confirm || this.data.busy || this._gone) return;
        this.setData({ busy: true });
        try {
          await clearHistory();
          await this.refresh();
          if (!this._gone) wx.showToast({ title: '已清空', icon: 'success' });
        } catch (error) { if (!this._gone) showFailure(error, '清空失败，请重试'); }
        finally { if (!this._gone) this.setData({ busy: false }); }
      },
    });
  },
  startEditing() { wx.navigateTo({ url: '/pages/editor/index?tool=compress' }); },
});
