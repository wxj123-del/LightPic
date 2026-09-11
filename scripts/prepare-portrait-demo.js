const fs = require('node:fs');
const path = require('node:path');
const { createCanvas, loadImage } = require('@napi-rs/canvas');
async function main() {
  const url = 'https://raw.githubusercontent.com/scikit-image/scikit-image/v0.19.3/skimage/data/astronaut.png';
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Demo download failed: ${response.status}`);
  const image = await loadImage(Buffer.from(await response.arrayBuffer()));
  const canvas = createCanvas(512, 512); canvas.getContext('2d').drawImage(image, 0, 0, 512, 512);
  const bytes = await canvas.encode('jpeg', 88);
  fs.writeFileSync(path.resolve(__dirname, '../miniprogram/images/portrait-demo.jpg'), bytes);
  console.log(`NASA public-domain demonstration portrait: ${bytes.length} bytes`);
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
