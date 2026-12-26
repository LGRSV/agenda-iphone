"""Marcar tarefa como concluída enquanto a sincronização baixa/envia (26/12/2026): a marcação não pode sumir.
Abre o index.html de verdade no WebKit (motor do iPhone) com um servidor do PC falso e lento.
  python tests/concluir_navegador.py [webkit|chromium] [cenário...]     (precisa do playwright do Python)
"""
import json, sys, time
from datetime import date
from pathlib import Path
from urllib.parse import urlparse, parse_qs
from playwright.sync_api import sync_playwright

sys.stdout.reconfigure(encoding="utf-8")
RAIZ = Path(__file__).resolve().parent.parent
BASE, PC = "https://lgrsv.github.io/agenda-iphone/", "https://pc-teste.trycloudflare.com"
DONO = "718266ce-ac47-4ab9-ac39-4fde8344c9d7"
HOJE = date.today().isoformat()
TIPOS = {".js": "text/javascript", ".html": "text/html", ".css": "text/css", ".json": "application/json", ".png": "image/png"}


def tarefa(i, **x):
    return {"id": f"t{i}", "text": f"Tarefa {i}", "date": HOJE, "time": f"{8 + i:02d}:00", "tag": "pessoal", "reminder": -1,
            "done": False, "flag": "", "syncRev": 1000 + i, **x}


def novo_servidor():
    return {"docs": {"tasks": {"payload": [tarefa(i) for i in range(1, 6)], "version": 7}, "notes": {"payload": {"t1": {"detail": "n"}}, "version": 2},
                     "settings": {"payload": {"tema": "x"}, "version": 1}, "trash": {"payload": [{"id": "x", "at": 1, "task": {"id": "x"}}], "version": 1}},
            "atraso": 0.0, "log": []}


def cenario(nav, nome, conhecidas, passos):
    srv = novo_servidor()
    ctx = nav.new_context(viewport={"width": 402, "height": 874}, service_workers="block")

    def rota(r):
        q = r.request; u = urlparse(q.url)
        cab = {"access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*"}
        if q.url.startswith(PC):
            if q.method == "OPTIONS":
                return r.fulfill(status=204, headers=cab)
            p = u.path
            resp = lambda st, b: r.fulfill(status=st, headers=cab, content_type="application/json", body=json.dumps(b))
            if p == "/api/aguardar":
                return None                      # long-poll: fica pendurado
            srv["log"].append(f"{q.method} {p}")
            if p == "/api/versoes":
                return resp(200, {"documentos": [{"document_key": k, "version": d["version"]} for k, d in srv["docs"].items()]})
            if p == "/api/docs":
                ch = parse_qs(u.query).get("chaves", [None])[0]
                docs = [{"document_key": k, **d} for k, d in srv["docs"].items() if not ch or k in ch.split(",")]
                return atrasar(lambda b=json.loads(json.dumps(docs)): resp(200, {"documentos": b}))
            if p.startswith("/api/docs/"):
                k = p.rsplit("/", 1)[1]; d = srv["docs"].get(k)
                if q.method == "GET":
                    return atrasar(lambda b=json.loads(json.dumps(d)): resp(200, b) if b else resp(404, {"erro": "nao_existe", "version": 0}))
                b = json.loads(q.post_data); v = d["version"] if d else 0
                if b.get("base_version") not in (None, v):
                    return resp(409, {"erro": "versao_mudou", "version": v})
                srv["docs"][k] = {"payload": b["payload"], "version": v + 1}
                return resp(200, {"document_key": k, "version": v + 1})
            return resp(200, {"donos": [], "dono": {"nome": "joao", "user_id": DONO}, "usuario": {"nome": "joao", "user_id": DONO}})
        if q.url.startswith(BASE):
            f = RAIZ / (u.path.replace("/agenda-iphone/", "") or "index.html")
            return r.fulfill(status=200, content_type=TIPOS.get(f.suffix, "application/octet-stream"), body=f.read_bytes()) if f.is_file() else r.fulfill(status=404, body="")
        return r.abort()

    fila = []
    def atrasar(f):
        fila.append((time.time() + srv["atraso"], f))
    ctx.route("**/*", rota)
    pg = ctx.new_page()
    erros = []
    pg.on("pageerror", lambda e: erros.append(str(e)[:160]))

    def esperar(seg):
        fim = time.time() + seg
        while time.time() < fim:
            for x in [x for x in fila if x[0] <= time.time()]:
                fila.remove(x); x[1]()
            pg.wait_for_timeout(50)

    local = novo_servidor()["docs"]
    ini = {"agenda_supabase_config_v1": {"url": "https://x.supabase.co", "publishableKey": "pk", "workspaceOwnerId": DONO, "username": "jalms2", "deviceId": "teste", "lastSyncAt": "2026-12-01T00:00:00Z"},
           "agenda_pc_servidor_v1": {"token": "pc_teste_token_1234567890", "urlManual": PC, "url": PC, "pronto": True, "dono": {"nome": "joao", "user_id": DONO}, "usuario": {"nome": "joao", "user_id": DONO}},
           "agenda_lagares_v3": local["tasks"]["payload"], "agenda_notas_v1": local["notes"]["payload"], "agenda_lixeira_v1": local["trash"]["payload"],
           "agenda_shared_versions_v1": {"owner": "pc:" + DONO, "v": conhecidas}}
    pg.add_init_script("if(!localStorage.getItem('__t')){localStorage.setItem('__t','1');const d=" + json.dumps(ini) + ";for(const k in d)localStorage.setItem(k,JSON.stringify(d[k]))}")
    # não dá para usar pg.goto esperando 'load' com a fila de atrasos: basta o DOM
    pg.goto(BASE + f"?view=day&date={HOJE}", wait_until="domcontentloaded")

    def marcar(i):
        pg.evaluate("id=>{const b=document.querySelector('.check[data-id=\"'+id+'\"]');if(!b)throw new Error('sem botão '+id);b.click()}", f"t{i}")

    passos(srv, esperar, marcar)
    na_tela = {t["id"]: t["done"] for t in pg.evaluate("JSON.parse(localStorage.getItem('agenda_lagares_v3'))")}
    no_pc = {t["id"]: t["done"] for t in srv["docs"]["tasks"]["payload"]}
    ctx.close()
    return na_tela, no_pc, erros, srv["log"]


def conferir(nome, r, feitas):
    tela, pc, erros, log = r
    ok = all(tela.get(f"t{i}") and pc.get(f"t{i}") for i in feitas) and all(f"t{i}" in tela and f"t{i}" in pc for i in range(1, 6))
    print(("ok    " if ok else "FALHOU"), nome, "| aparelho:", sorted(k for k, v in tela.items() if v), "| PC:", sorted(k for k, v in pc.items() if v), "| erros:", erros[:2])
    return ok


ATUAL = {"tasks": 7, "notes": 2, "settings": 1, "trash": 1}


def simples(srv, esperar, marcar):
    esperar(1.5); marcar(1); esperar(4)


def baixando(srv, esperar, marcar):            # abriu o app, a lista nova ainda está chegando, e ele já marca
    srv["atraso"] = 3; esperar(1.2); marcar(1); esperar(9)


def em_sequencia(srv, esperar, marcar):        # marca uma, o envio começa, e ele marca outras
    esperar(1.5); srv["atraso"] = 2; marcar(1); esperar(2.6); marcar(2); esperar(1.2); marcar(3); esperar(14)


def jarvis_grava(srv, esperar, marcar):        # o Jarvis grava no PC no meio do toque; nada dele pode se perder
    esperar(1.5); srv["atraso"] = 2; marcar(1)
    d = srv["docs"]["tasks"]; srv["docs"]["tasks"] = {"payload": d["payload"] + [tarefa(9, text="Do Jarvis")], "version": d["version"] + 1}
    esperar(2.6); marcar(2); esperar(12)
    assert any(t["id"] == "t9" for t in srv["docs"]["tasks"]["payload"]), "tarefa do Jarvis sumiu"


def durante_envio(srv, esperar, marcar):       # marca outra durante o envio e para; depois o Jarvis grava e o app baixa
    esperar(1.5); srv["atraso"] = 2; marcar(1); esperar(2.6); marcar(2); esperar(7)
    d = srv["docs"]["tasks"]; srv["docs"]["tasks"] = {"payload": d["payload"] + [tarefa(9, text="Do Jarvis")], "version": d["version"] + 1}
    esperar(1); marcar(3); esperar(8)
    assert any(t["id"] == "t9" for t in srv["docs"]["tasks"]["payload"]), "tarefa do Jarvis sumiu"


def desmarcar(srv, esperar, marcar):           # marcar e desmarcar também vale
    srv["atraso"] = 2; esperar(1.2); marcar(1); marcar(2); esperar(1.5); marcar(2); esperar(9)
    assert not next(t for t in srv["docs"]["tasks"]["payload"] if t["id"] == "t2")["done"], "desmarcada voltou"


CENARIOS = {"parado": (ATUAL, simples, [1]), "baixando": ({**ATUAL, "tasks": 6}, baixando, [1]), "sequencia": (ATUAL, em_sequencia, [1, 2, 3]),
            "jarvis": (ATUAL, jarvis_grava, [1, 2]), "envio": (ATUAL, durante_envio, [1, 2, 3]), "desmarcar": ({**ATUAL, "tasks": 6}, desmarcar, [1])}

if __name__ == "__main__":
    motor = sys.argv[1] if len(sys.argv) > 1 else "webkit"
    with sync_playwright() as p:
        nav = getattr(p, motor).launch()
        res = [conferir(n, cenario(nav, n, *CENARIOS[n][:2]), CENARIOS[n][2]) for n in (sys.argv[2:] or CENARIOS)]
        nav.close()
    sys.exit(0 if all(res) else 1)
