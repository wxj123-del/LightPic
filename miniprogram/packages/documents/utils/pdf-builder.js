const {PDFDocument}=require('../vendor/pdf-lib');
async function build(images,options={}){
  const orientation=options.orientation||'portrait',margin=options.margin===undefined?24:Number(options.margin);
  if(!Array.isArray(images)||!images.length||images.length>9)throw new Error('请选择 1 至 9 张图片');
  if(!['portrait','landscape'].includes(orientation)||![0,12,24,40].includes(margin))throw new Error('PDF 页面设置无效');
  if(images.reduce((sum,image)=>sum+image.bytes.byteLength,0)>20*1048576)throw new Error('图片总量超过 20 MB，请先压缩图片');
  const pdf=await PDFDocument.create();pdf.setProducer('LightPic Tool');pdf.setCreator('LightPic Tool');pdf.setTitle('LightPic images');
  const width=orientation==='portrait'?595.28:841.89,height=orientation==='portrait'?841.89:595.28;
  for(const source of images){
    const image=await pdf.embedJpg(source.bytes),page=pdf.addPage([width,height]);
    const scale=Math.min((width-margin*2)/image.width,(height-margin*2)/image.height);
    const w=image.width*scale,h=image.height*scale;
    page.drawImage(image,{x:(width-w)/2,y:(height-h)/2,width:w,height:h});
  }
  const bytes=await pdf.save({useObjectStreams:false});
  if(bytes.byteLength>25*1048576)throw new Error('PDF 超过 25 MB，请减少图片或先压缩');
  return bytes;
}
module.exports={build};
