import { createServer } from 'node:http';

// Local SDD §6 sample, not a production export endpoint.
export function app(permissions, stale) {
  const ids = Array.from({ length: 120 }, (_, i) => i + 1);
  return createServer(async (req, res) => {
    const user = req.headers.cookie;
    if (req.url === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><button id="next">下一页</button><button id="filter">换筛选</button>
        <button id="batch" disabled>导出</button><a href="/single/17" id="single">单条</a><output></output><section></section>
        <script>
        const selected=new Set();
        function sync(){document.querySelector('output').value=selected.size;batch.disabled=!selected.size}
        function show(start){
          ${stale ? '' : 'selected.clear();'}
          document.querySelector('output').value='0';batch.disabled=true;const section=document.querySelector('section');section.replaceChildren();
          for(let id=start;id<start+50;id++){
            const box=document.createElement('input');box.type='checkbox';box.value=id;
            box.onchange=()=>{if(box.checked)selected.add(id);else selected.delete(id);sync()};section.append(box);
          }
        }
        next.onclick=()=>show(51); filter.onclick=()=>show(21); show(1);
        batch.onclick=async()=>{const response=await fetch('/exports/selected',{method:'POST',body:JSON.stringify({ids:[...selected]})});
          if(response.ok){const a=document.createElement('a');a.download='selected.csv';a.href=URL.createObjectURL(await response.blob());a.click()}
          document.body.dataset.finished='true';};
        </script>`);
      return;
    }
    let requested;
    if (req.url === '/single/17') requested = [17];
    else if (req.method === 'POST' && req.url === '/exports/selected') {
      let body = '';
      for await (const chunk of req) body += chunk;
      requested = JSON.parse(body).ids;
    } else {
      res.writeHead(404).end();
      return;
    }
    if (!requested.length) {
      res.writeHead(400).end();
      return;
    }
    const rows = ids.filter((id) => requested.includes(id) && permissions.get(user)?.has(id));
    if (rows.length !== requested.length) {
      res.writeHead(403).end('Forbidden');
      return;
    }
    res.writeHead(200, {
      'Content-Disposition': 'attachment; filename=rows.csv',
      'Content-Type': 'text/csv',
    });
    res.end(['id,name', ...rows.map((id) => `${id},row-${id}`)].join('\n'));
  });
}
