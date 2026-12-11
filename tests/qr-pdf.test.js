const test=require('node:test');
const assert=require('node:assert/strict');
const {createCanvas}=require('@napi-rs/canvas');
const jsQR=require('jsqr');
const {PDFDocument}=require('pdf-lib');
const qr=require('../miniprogram/utils/qr-code');
const pdf=require('../miniprogram/packages/documents/utils/pdf-builder');
test('QR codes independently decode exact UTF-8 content at all supported output sizes',()=>{
  for(const text of ['https://example.com/test?a=1&b=2','LightPic 图片工具','中文与 emoji \u{1f4f7}'])for(const size of [256,512,1024]){
    const canvas=createCanvas(size,size),context=canvas.getContext('2d');qr.draw(context,text,size);
    const decoded=jsQR(context.getImageData(0,0,size,size).data,size,size);
    assert.ok(decoded,'QR must be independently readable');assert.equal(decoded.data,text);
    assert.deepEqual(Array.from(context.getImageData(0,0,1,1).data),[255,255,255,255]);
  }
  assert.throws(()=>qr.matrix(''));assert.throws(()=>qr.matrix('x'.repeat(101)));
});
test('PDF output is parseable, contains each JPEG and has real A4 page sizes in both orientations',async()=>{
  const canvas=createCanvas(80,40),ctx=canvas.getContext('2d');ctx.fillStyle='#ff0000';ctx.fillRect(0,0,80,40);
  const bytes=new Uint8Array(canvas.toBuffer('image/jpeg'));
  for(const orientation of ['portrait','landscape']){
    const output=await pdf.build([{bytes},{bytes}],{orientation,margin:24});
    assert.equal(Buffer.from(output.slice(0,5)).toString(),'%PDF-');
    const document=await PDFDocument.load(output);assert.equal(document.getPageCount(),2);
    for(const page of document.getPages()){
      const size=page.getSize();assert.ok(Math.abs(size.width-(orientation==='portrait'?595.28:841.89))<.01);
      assert.ok(Math.abs(size.height-(orientation==='portrait'?841.89:595.28))<.01);
      assert.ok(page.node.Resources().get(require('pdf-lib').PDFName.of('XObject')),'page contains an embedded image');
    }
  }
  await assert.rejects(pdf.build([]));await assert.rejects(pdf.build(Array(10).fill({bytes})));
  await assert.rejects(pdf.build([{bytes}],{margin:999}));await assert.rejects(pdf.build([{bytes:new Uint8Array([1,2,3])}]));
});
