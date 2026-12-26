"""Lembrete vencido continua lembrete depois de recarregar (26/12/2026): antes o app perdia o tipo e ele virava atrasada.
  python tests/lembrete_navegador.py [webkit|chromium]
"""
import json, sys
from pathlib import Path
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright
sys.stdout.reconfigure(encoding="utf-8")
RAIZ = Path(__file__).resolve().parent.parent; BASE = "https://lgrsv.github.io/agenda-iphone/"
TIPOS = {".js": "text/javascript", ".html": "text/html", ".css": "text/css", ".json": "application/json", ".png": "image/png"}
T = [{"id": "a", "text": "Vencida", "date": "2026-01-05", "time": "", "tag": "pessoal", "reminder": -1, "done": False, "syncRev": 5},
     {"id": "b", "text": "Lembrete velho", "date": "2026-01-05", "time": "", "tag": "pessoal", "reminder": -1, "done": False, "kind": "lembrete", "syncRev": 5}]
def rota(r):
    u = urlparse(r.request.url)
    if not r.request.url.startswith(BASE): return r.abort()
    f = RAIZ / (u.path.replace("/agenda-iphone/", "") or "index.html")
    return r.fulfill(status=200, content_type=TIPOS.get(f.suffix, "application/octet-stream"), body=f.read_bytes()) if f.is_file() else r.fulfill(status=404, body="")
with sync_playwright() as p:
    nav = getattr(p, (sys.argv[1:] or ["webkit"])[0]).launch(); c = nav.new_context(viewport={"width": 402, "height": 874}, service_workers="block"); c.route("**/*", rota)
    pg = c.new_page(); pg.goto(BASE); pg.evaluate("t=>localStorage.setItem('agenda_lagares_v3',JSON.stringify(t))", T)
    for _ in range(2): pg.reload(); pg.wait_for_timeout(1500)
    k = pg.evaluate("Object.fromEntries(JSON.parse(localStorage.getItem('agenda_lagares_v3')).filter(t=>t.id=='a'||t.id=='b').map(t=>[t.id,t.kind||'']))")
    pg.evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Lista').click()"); pg.evaluate("document.querySelector('[data-filter=late]').click()"); pg.wait_for_timeout(400)
    tela = pg.evaluate("[...document.querySelectorAll('.task-card.overdue')].map(x=>x.innerText)"); nav.close()
ok = k == {"a": "", "b": "lembrete"} and any("Vencida" in x for x in tela) and not any("Lembrete velho" in x for x in tela)
print("ok" if ok else "FALHOU", k, [x.replace("\n", " ")[:40] for x in tela]); sys.exit(not ok)
