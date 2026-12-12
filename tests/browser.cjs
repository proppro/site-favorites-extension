const { chromium } = require('playwright');

module.exports = async function withExtension(dir, run) {
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true,
    args: ['--disable-extensions-except=' + dir, '--load-extension=' + dir]
  });
  try {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    await worker.evaluate(async () => {
      const start = performance.now();
      while (!(await chrome.storage.local.get('favorites')).favorites) {
        if (performance.now() - start > 5000) throw Error('installation timed out');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    });
    return await run(worker, context);
  } finally {
    await context.close();
  }
};
