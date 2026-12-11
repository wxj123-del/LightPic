const { groups } = require('../../miniprogram/utils/tool-directory');

async function findTool(home, tool) {
  const group = groups.find(item => item.tools.some(entry => entry.id === tool));
  if (!group) throw new Error('Unknown tool: ' + tool);
  const tabSelector = '.group-tab[data-group="' + group.id + '"]';
  await home.waitFor(tabSelector);
  const tab = await home.$(tabSelector);
  await tab.tap();
  const selector = '.tool[data-tool="' + tool + '"]';
  await home.waitFor(selector);
  return home.$(selector);
}

module.exports = { findTool };
