const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const revision = 'be49485c8e027524be38591817fc5cd31bd9d00e';
const expected = '3241ac4ad8aa35bdaf33946776db29f7c283a413aa0b0dacb9483594b4531aad';
async function main() {
  const response = await fetch(`https://huggingface.co/onnx-community/mediapipe_selfie_segmentation/resolve/${revision}/onnx/model.onnx`);
  if (!response.ok) throw new Error(`Model download failed: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length !== 462352 || crypto.createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('Model checksum mismatch');
  const directory = path.resolve(__dirname, '../miniprogram/models');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'selfie-segmentation.json'), JSON.stringify({
    sha256: expected, bytes: bytes.length, revision,
    notice: fs.readFileSync(path.join(directory, 'NOTICE.txt'), 'utf8'),
    license: fs.readFileSync(path.join(directory, 'LICENSE.txt'), 'utf8'),
    base64: bytes.toString('base64'),
  }));
  console.log(`Verified portrait model: ${bytes.length} bytes, SHA256 ${expected}`);
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
