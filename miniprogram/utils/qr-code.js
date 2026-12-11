const qrcode = require('../vendor/qrcode');
qrcode.stringToBytes = qrcode.stringToBytesFuncs['UTF-8'];
function matrix(text) {
  if (typeof text !== 'string' || !text.trim() || Array.from(text).length>100) throw new Error('请输入 1 至 100 个字符');
  if(Array.from(text).some(character=>{const value=character.codePointAt(0);return value>=0xd800&&value<=0xdfff;}))throw new Error('文本含无效字符，请重新输入');
  const qr=qrcode(0,'M'); qr.addData(text,'Byte'); qr.make();
  return {size:qr.getModuleCount(),dark:(row,column)=>qr.isDark(row,column)};
}
function draw(context,text,size) {
  const qr=matrix(text), scale=Math.floor(size/(qr.size+8));
  if (scale<1) throw new Error('二维码尺寸过小');
  context.fillStyle='#ffffff';context.fillRect(0,0,size,size);
  context.fillStyle='#000000';const offset=Math.floor((size-qr.size*scale)/2);
  for(let y=0;y<qr.size;y++)for(let x=0;x<qr.size;x++)if(qr.dark(y,x))context.fillRect(offset+x*scale,offset+y*scale,scale,scale);
}
module.exports={matrix,draw};
