const fs = require('node:fs');
const path = require('node:path');
const target = path.resolve(__dirname, '../miniprogram/vendor');
fs.mkdirSync(target, { recursive: true });
for (const [name, source, license] of [
  ['gifenc', 'dist/gifenc.js', 'LICENSE.md'],
  ['omggif', 'omggif.js', 'README'],
]) {
  const root = path.dirname(require.resolve(`${name}/package.json`));
  fs.copyFileSync(path.join(root, source), path.join(target, `${name}.js`));
  const licenseFile = path.join(root, license);
  if (!fs.existsSync(licenseFile)) throw new Error(`Missing ${name} license`);
  fs.copyFileSync(licenseFile, path.join(target, `${name}.LICENSE.txt`));
}
