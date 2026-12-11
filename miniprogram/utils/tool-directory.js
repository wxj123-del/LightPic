const EDITOR = '/pages/editor/index?tool=';
const WORKFLOW = '/pages/workflow/index?mode=';
const SCREENSHOTS = '/packages/screenshots/pages/';

const groups = [
  { id: 'image', name: '图片编辑', entries: [
    ['compress', '图片压缩', '压缩 体积 大小 kb jpg'],
    ['crop', '自由裁剪', '裁剪 比例 截图'],
    ['resize', '修改尺寸', '尺寸 分辨率 像素 宽高'],
    ['convert', '格式转换', '转换 jpg jpeg png'],
    ['adjust', '调色滤镜', '亮度 对比度 饱和度 色温 自动修图 照片增强'],
    ['border', '边框留白', '扩图 画布 比例'],
    ['round', '圆角裁切', '圆形 透明 头像'],
    ['inspect', '图片信息', '取色 体积 尺寸 颜色 hex rgb', '/pages/inspect/index'],
  ] },
  { id: 'screenshots', name: '拼图标注', entries: [
    ['annotate', '截图标注', '标记 箭头 方框 文字 序号 遮盖', SCREENSHOTS + 'annotate/index'],
    ['redact', '局部打码', '马赛克 遮盖 隐私'],
    ['repair', '去水印', '去除水印 局部修补 橡皮擦', EDITOR + 'redact&effect=repair'],
    ['watermark', '添加水印', '文字 平铺'],
    ['collage', '图片拼接', '拼图 拼接 合并 长图'],
    ['stitch', '聊天长截图', '长图 拼接 去重 滚动截图 重叠 聊天记录', SCREENSHOTS + 'stitch/index'],
    ['grid', '九宫格', '四宫格 切图 分割'],
  ] },
  { id: 'people', name: '人像证件照', entries: [
    ['portrait', '人像抠图', '透明 换底 背景', '/pages/portrait/index'],
    ['photo', '照片规格', '一寸 二寸 证件照 头像 商品 主图'],
    ['idprint', '证件照排版', '一寸 二寸 六寸 打印 裁切线 人像换底', '/pages/portrait/index?mode=idprint'],
  ] },
  { id: 'export', name: '批量与文档', entries: [
    ['batch', '批量处理', '预设 多张', WORKFLOW + 'batch'],
    ['variants', '一图多规格', '多规格 头像 封面', WORKFLOW + 'variants'],
    ['pdf', '图片转PDF', 'pdf 文档 合并 a4', '/packages/documents/pages/pdf/index'],
    ['qrcode', '二维码', '扫码 条形码 链接 qr', '/pages/qrcode/index', false],
  ] },
  { id: 'creative', name: '动图与创作', entries: [
    ['motion', '视频 / GIF', '视频 动图 gif mp4 转换 互转', '/pages/motion/index', false],
    ['pixelate', '像素化', '像素块 马赛克'],
    ['beads', '拼豆图纸', '色卡 用豆', '/pages/beads/index'],
  ] },
].map(({ id, name, entries }) => ({
  id, name, tools: entries.map(([id, name, keywords, url = EDITOR + id, acceptsImage = true]) => ({ id, name, keywords, url, acceptsImage })),
}));

const tools = groups.reduce((all, group) => all.concat(group.tools), []);
const byId = new Map(tools.map(tool => [tool.id, tool]));

function searchTools(query) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return terms.length ? tools.filter(tool =>
    terms.every(term => (tool.name + ' ' + tool.keywords).toLowerCase().includes(term))) : [];
}

function toolUrl(id, path) {
  const tool = byId.get(id);
  if (!tool || (path && !tool.acceptsImage)) return '';
  return path ? tool.url + (tool.url.includes('?') ? '&' : '?') + 'path=' + encodeURIComponent(path) : tool.url;
}

function readToolPath(query = {}) {
  if (typeof query.path !== 'string') return '';
  try { return decodeURIComponent(query.path); } catch (_) { return ''; }
}

function select(title, items) {
  if (typeof wx.showActionSheet !== 'function') return Promise.resolve();
  return new Promise(resolve => wx.showActionSheet({
    alertText: title,
    itemList: items.map(item => item.name),
    success: ({ tapIndex }) => resolve(items[tapIndex]),
    fail: () => resolve(),
  }));
}

async function chooseNextTool(path, isActive = () => true) {
  if (!path || !isActive()) return;
  const group = await select('选择处理类型', groups);
  if (!group || !isActive()) return;
  const compatible = group.tools.filter(tool => tool.acceptsImage);
  // WeChat action sheets support at most six options.
  const first = compatible.length > 6 ? compatible.slice(0, 5).concat({ name: '更多图片工具' }) : compatible;
  let tool = await select(group.name, first);
  if (tool && !tool.id && isActive()) tool = await select(group.name, compatible.slice(5));
  if (!tool || !isActive()) return;
  const url = toolUrl(tool.id, path);
  if (!url) return;
  return new Promise(resolve => wx.navigateTo({
    url,
    success: resolve,
    fail: () => {
      wx.showToast({ title: '无法打开工具，请返回上一页后重试', icon: 'none' });
      resolve();
    },
  }));
}

module.exports = { groups, tools, searchTools, toolUrl, readToolPath, chooseNextTool };
