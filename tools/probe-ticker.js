const puppeteer = require('puppeteer');
(async () => {
  const url = process.argv[2];
  const b = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
  const p = await b.newPage();
  await p.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36');
  const hits = [];
  p.on('response', async r => {
    if (r.url().includes('api.cricheroes.in')) {
      let body = ''; try { body = (await r.text()).slice(0, 400); } catch (e) {}
      hits.push({ url: r.url(), status: r.status(), body });
    }
  });
  const res = await p.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
  await new Promise(r => setTimeout(r, 8000));
  console.log('PAGE', res.status(), await p.title());
  console.log(JSON.stringify(hits, null, 1));
  console.log('TEXT', (await p.evaluate(() => document.body.innerText)).slice(0, 500));
  await b.close();
})();
