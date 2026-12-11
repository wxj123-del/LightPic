const engine = require('./image-engine');
const safety = require('./image-safety');
const failure = (message,code='TOOL_FAILED') => Object.assign(new Error(message),{code});
function active(signal) { if (signal && signal.aborted) throw failure('操作已取消','CANCELLED'); }
function call(name,args={}) {
  return new Promise((resolve,reject) => {
    if (typeof wx[name] !== 'function') { reject(failure('当前微信不支持此操作，请升级微信','UNSUPPORTED')); return; }
    wx[name](Object.assign({},args,{success:resolve,fail:(problem)=>reject(/cancel/i.test(problem.errMsg||'') ? failure('操作已取消','CANCELLED') : failure('操作失败，请检查权限后重试'))}));
  });
}
function formatBytes(size) { return size >= 1048576 ? (size/1048576).toFixed(2)+' MB' : Math.ceil(size/1024)+' KB'; }
function cleanup(paths) { for (const path of paths||[]) if (path) { try { wx.getFileSystemManager().unlink({filePath:path,fail(){}}); } catch (_) {} } }
async function readImages(paths,{signal,onProgress}={}) {
  active(signal);
  if (!Array.isArray(paths) || !paths.length || paths.length>9) throw failure('请选择 1 至 9 张图片');
  const images=[];
  for (const [index,path] of paths.entries()) {
    const image=await engine.getImageInfo(path); active(signal);
    images.push(Object.assign(image,{id:`${Date.now()}-${index}`,sizeText:formatBytes(image.size)}));
  }
  await safety.checkImages(images,{signal,onProgress}); active(signal); return images;
}
function fileInfo(path) {
  return new Promise((resolve,reject) => {
    const fs=wx.getFileSystemManager();
    const timer=setTimeout(()=>reject(failure('读取文件超时','TIMEOUT')),15000);
    try{fs.getFileInfo({filePath:path,digestAlgorithm:'md5',success:(value)=>{clearTimeout(timer);resolve(value);},fail:()=>{clearTimeout(timer);reject(failure('文件已失效，请重新生成','FILE_CHANGED'));}});}catch(_){clearTimeout(timer);reject(failure('无法校验本地文件，请升级微信','UNSUPPORTED'));}
  });
}
async function bindFile(file,images) {
  safety.assertReady(images);
  const info=await fileInfo(file.path);
  if (!info.size || !/^[0-9a-f]{32}$/i.test(info.digest||'')) throw failure('无法校验生成文件','UNVERIFIED');
  return Object.assign({},file,{size:info.size,digest:info.digest,images:images.map(image=>Object.assign({},image))});
}
async function verifyFile(file,{signal}={}) {
  active(signal);
  const compare=async()=>{const info=await fileInfo(file.path); if(info.size!==file.size||info.digest!==file.digest)throw failure('文件已变化，请重新生成','FILE_CHANGED');};
  await compare();
  try { safety.assertReady(file.images); } catch(problem) {
    if (!['UNVERIFIED','NOT_CHECKED'].includes(problem.code)) throw problem;
    await safety.checkImages(file.images,{signal});
  }
  active(signal); await compare(); active(signal);
}
module.exports={active,call,formatBytes,cleanup,readImages,fileInfo,bindFile,verifyFile};
