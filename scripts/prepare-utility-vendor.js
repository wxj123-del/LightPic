const fs = require('node:fs');
const path = require('node:path');
const base = path.resolve(__dirname,'../miniprogram');
const qr = path.dirname(require.resolve('qrcode-generator/package.json'));
const pdf = path.dirname(require.resolve('pdf-lib/package.json'));
const pdfTarget = path.join(base,'packages/documents/vendor');
fs.mkdirSync(pdfTarget,{recursive:true});
for (const [from,to] of [
  [path.join(qr,'qrcode.js'),path.join(base,'vendor/qrcode.js')],
  [path.join(pdf,'dist/pdf-lib.min.js'),path.join(pdfTarget,'pdf-lib.js')],
  [path.join(pdf,'LICENSE.md'),path.join(pdfTarget,'pdf-lib.LICENSE.txt')],
]) fs.copyFileSync(from,to);
fs.writeFileSync(path.join(base,'vendor/qrcode.LICENSE.txt'),`MIT License

Copyright (c) 2009 Kazuhiko Arase

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

Source: qrcode-generator 1.4.4, http://www.d-project.com/
`);
