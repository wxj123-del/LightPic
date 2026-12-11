const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load(name) {
  let page; const previews = [];
  const filename = path.resolve(__dirname, `../miniprogram/pages/${name}/index.js`);
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    Page: (value) => { page = value; },
    wx: { previewImage: (options) => previews.push(options) },
    require: (id) => require(path.resolve(path.dirname(filename), id)),
  });
  const image = { path: '/unverified-history.jpg', width: 1, height: 1, size: 1 };
  Object.assign(page.data, { results: [image], result: image, recent: [image], entries: [image], images: [image] });
  return { page, previews, event: { currentTarget: { dataset: { index: 0, path: image.path } } } };
}

test('native previews never offer an unchecked save or share route, including legacy history', () => {
  for (const [name, methods] of [
    ['index', ['previewRecent']], ['history', ['preview']], ['editor', ['previewResult']],
    ['workflow', ['previewSource', 'previewResult']], ['beads', ['previewResult']], ['portrait', ['previewResult']],
  ]) {
    const { page, previews, event } = load(name);
    for (const method of methods) page[method](event);
    assert.equal(previews.length, methods.length, name);
    for (const preview of previews) assert.equal(preview.showmenu, false, name);
  }
});

test('mini-program cards use the bundled logo and never an automatic screenshot of user content', () => {
  for (const name of ['index', 'beads', 'portrait']) {
    const { page } = load(name);
    const card = page.onShareAppMessage();
    assert.equal(card.imageUrl, '/images/logo.png', name);
    assert.equal(card.path, `/pages/${name}/index`);
  }
});
test('new utility cards use fixed logo images and never carry local file paths',()=>{
  for(const[name,target]of[['qrcode','/pages/qrcode/index'],['inspect','/pages/inspect/index'],['motion','/pages/motion/index'],['../packages/documents/pages/pdf','/packages/documents/pages/pdf/index']]){
    const{page}=load(name),card=page.onShareAppMessage();assert.equal(card.imageUrl,'/images/logo.png');assert.equal(card.path,target);assert.ok(!card.path.includes('wxfile'));
  }
});
