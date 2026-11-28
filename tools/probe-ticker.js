const puppeteer = require('puppeteer');
(async () => {
  const b = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
  for (const id of process.argv.slice(2)) {
    const p = await b.newPage();
    const hits = {};
    p.on('response', async r => {
      const u = r.url();
      if (u.includes('api.cricheroes.in') && r.request().method() === 'GET') {
        try { const t = await r.text(); if (t) hits[u.split('/v1/')[1]] = t; } catch (e) {}
      }
    });
    await p.goto(`https://webticker.cricheroes.com/midnight-fire/${id}/`, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise(r => setTimeout(r, 25000));
    console.log('=== ID', id, 'TITLE', await p.title());
    for (const [k, v] of Object.entries(hits)) console.log('--', k, '\n', v.slice(0, k.includes('mini') ? 6000 : 300));
    await p.close();
  }
  await b.close();
})();
