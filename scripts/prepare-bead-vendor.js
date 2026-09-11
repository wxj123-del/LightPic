const fs = require('node:fs');
const path = require('node:path');

const source = path.dirname(require.resolve('quantize/package.json'));
const target = path.join(__dirname, '..', 'miniprogram', 'vendor');
fs.mkdirSync(target, { recursive: true });
for (const [from, to] of [['quantize.js', 'quantize.js'], ['LICENSE', 'quantize.LICENSE.txt']]) {
  fs.writeFileSync(path.join(target, to), fs.readFileSync(path.join(source, from), 'utf8').replace(/[\t ]+$/gm, ''));
}
