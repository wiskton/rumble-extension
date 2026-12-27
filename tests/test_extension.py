"""Testa a extensão de verdade num Chrome limpo, com um player que imita o do Rumble. Nada sai da máquina.

    pip install playwright   (e o Google Chrome e o ffmpeg do sistema)
    python tests/test_extension.py [pasta da extensão] [parte do nome do teste]

No fim mostra a cobertura: cada trecho de js/ que nenhum teste executou.
"""
import asyncio
import json
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from playwright.async_api import async_playwright

HERE = Path(__file__).parent
EXTENSION = Path(sys.argv[1] if len(sys.argv) > 1 else HERE.parent).resolve()
DEFAULTS = {"speed": 1, "volume": 100, "playbackEnabled": True, "resolution": "auto", "theaterMode": False}
TESTS = []
FILES = ("common.js", "inject.js", "popup.js", "background.js")
SOURCES = {name: (EXTENSION / "js" / name).read_text(encoding="utf-8") for name in FILES}
COVERED = {name: bytearray(len(source.encode("utf-16-le")) // 2) for name, source in SOURCES.items()}


def test(function):
    TESTS.append(function)
    return function


class Rig:
    """Um navegador próprio por teste."""

    def __init__(self, playwright, media, autoplay):
        self.playwright, self.media, self.autoplay = playwright, media, autoplay

    async def __aenter__(self):
        self.profile = tempfile.mkdtemp()
        self.context = await self.playwright.chromium.launch_persistent_context(
            self.profile, channel="chrome", headless=True, ignore_default_args=["--disable-extensions"],
            args=["--enable-unsafe-extension-debugging", *(["--autoplay-policy=no-user-gesture-required"] if self.autoplay else []),
                  "--host-resolver-rules=MAP * ~NOTFOUND"])
        self.browser = await self.context.browser.new_browser_cdp_session()
        self.id = (await self.browser.send("Extensions.loadUnpacked", {"path": str(EXTENSION)}))["id"]
        await self.context.route("**/*", self.serve)
        self.open_pages, self.errors = [], []
        self.popup = await self.new_page(f"chrome-extension://{self.id}/index.html")
        await self.popup.locator("#rumble_resolution option").last.wait_for(state="attached")
        return self

    async def new_page(self, url="about:blank"):
        page = await self.context.new_page()
        await page.goto(url)
        cdp = await self.context.new_cdp_session(page)
        # Tudo o que o Chrome mostraria no botão "Erros" da extensão.
        cdp.on("Runtime.exceptionThrown", lambda e: self.note(e["exceptionDetails"]))
        cdp.on("Log.entryAdded", lambda e: self.note(e["entry"]))
        await cdp.send("Runtime.enable")
        await cdp.send("Log.enable")
        await cdp.send("Profiler.enable")
        await cdp.send("Profiler.startPreciseCoverage", {"callCount": True, "detailed": True})
        self.open_pages.append((page, cdp))
        if url != "about:blank":
            await page.reload()  # só o que carrega depois de ligar a medição é medido trecho a trecho
        return page

    def note(self, problem):
        if "chrome-extension://" in json.dumps(problem):
            self.errors.append(problem.get("exception", {}).get("description") or problem["text"])

    async def collect(self, page):
        """Junta o que o navegador diz ter executado desta página."""
        cdp = next(c for p, c in self.open_pages if p is page)
        for script in (await cdp.send("Profiler.takePreciseCoverage"))["result"]:
            name = script["url"].rsplit("/", 1)[-1]
            if not script["url"].startswith("chrome-extension://") or name not in COVERED:
                continue
            ran = bytearray(len(COVERED[name]))
            for function in script["functions"]:  # de fora para dentro: o trecho interno corrige o externo
                if not function["isBlockCoverage"] and function["ranges"][0]["count"] and self.has_branches(name, function, script["functions"]):
                    continue  # sem detalhe dos trechos internos: não conta como testada
                for r in function["ranges"]:
                    ran[r["startOffset"]:r["endOffset"]] = bytes([r["count"] > 0]) * (min(r["endOffset"], len(ran)) - r["startOffset"])
            COVERED[name] = bytearray(a | b for a, b in zip(COVERED[name], ran))

    @staticmethod
    def has_branches(name, function, functions):
        """O navegador só detalha funções com desvios; sem desvio, ter rodado já é ter rodado inteira."""
        whole = function["ranges"][0]
        text = list(SOURCES[name][whole["startOffset"]:whole["endOffset"]])
        for other in functions:
            inner = other["ranges"][0]
            if other is not function and whole["startOffset"] <= inner["startOffset"] and inner["endOffset"] <= whole["endOffset"]:
                start, end = inner["startOffset"] - whole["startOffset"], inner["endOffset"] - whole["startOffset"]
                text[start:end] = " " * (end - start)
        code = re.sub(r'//.*|"[^"\n]*"', "", "".join(text))
        return bool(re.search(r"\b(if|for|while|switch|catch)\b|\?|&&|\|\|", code))

    async def close(self, page):
        await self.collect(page)
        self.open_pages = [item for item in self.open_pages if item[0] is not page]
        await page.close()

    async def __aexit__(self, *_error):
        for page, _cdp in self.open_pages:
            try:
                await self.collect(page)
            except Exception as error:
                print("aviso: cobertura de uma página perdida:", str(error)[:120])
        await self.context.close()
        shutil.rmtree(self.profile, ignore_errors=True)

    async def serve(self, route):
        url = route.request.url
        if url.startswith("chrome-extension://"):
            await route.continue_()
        elif ".webm" in url:
            await route.fulfill(body=self.media, content_type="video/webm", headers={"Access-Control-Allow-Origin": "*"})
        elif url.startswith("https://rumble.com/"):
            await route.fulfill(body=(HERE / "player.html").read_text(encoding="utf-8"), content_type="text/html; charset=utf-8")
        else:
            await route.abort()

    async def save(self, **settings):
        await self.popup.evaluate("s => chrome.storage.local.set({rumbleSettings: s})", {**DEFAULTS, **settings})

    async def watch(self, query="", wait=3000, **settings):
        await self.save(**settings)
        page = await self.new_page()
        await page.goto("https://rumble.com/v1-teste.html" + query)
        await page.wait_for_timeout(wait)
        return page


async def state(page):
    return await page.evaluate("state()")


def equal(got, expected, what):
    assert got == expected, f"{what}: esperado {expected!r}, veio {got!r}"


@test
async def resolucao_escolhida_e_aplicada(rig):
    page = await rig.watch(resolution="360")
    now = await state(page)
    equal(now["quality"], "640x360, 700 kbps", "qualidade")
    equal((now["open"], now["visibility"]), (False, "visible"), "menu fechado e visível para a pessoa")
    equal(await page.evaluate("log.visibleOpens"), 0, "vezes que o menu piscou na tela")


@test
async def velocidade_e_resolucao_juntas_com_menu_que_fecha_sozinho(rig):
    page = await rig.watch("?closes", speed=2, resolution="highest", wait=4000)
    now = await state(page)
    equal((now["rate"], now["speed"], now["quality"], now["open"]), (2, "2×", "1920x1080, 6.1 mbps", False), "player")
    equal(len(await page.evaluate("log.rows")), 2, "cliques no menu (repetido recarrega o vídeo)")


@test
async def velocidade_fora_do_menu_do_rumble(rig):
    page = await rig.watch(speed=2.25)
    equal((await state(page))["rate"], 2.25, "velocidade")


@test
async def proximo_video_sem_recarregar_a_pagina(rig):
    page = await rig.watch(speed=1.5, resolution="720")
    await page.evaluate("nextVideo()")
    await page.wait_for_timeout(3000)
    now = await state(page)
    equal((now["rate"], now["speed"], now["quality"]), (1.5, "1.5×", "1280x720, 2.1 mbps"), "segundo vídeo")


@test
async def voltar_para_automatica(rig):
    page = await rig.watch(resolution="720")
    await rig.save(resolution="auto")
    await page.wait_for_timeout(2500)
    equal((await state(page))["quality"], "auto", "qualidade")


@test
async def automatica_que_o_video_nao_oferece(rig):
    page = await rig.watch("?semauto", resolution="720")
    await rig.save(resolution="auto")
    await page.wait_for_timeout(6500)
    now = await state(page)
    equal((now["quality"], now["open"]), ("1280x720, 2.1 mbps", False), "player")


@test
async def sem_nada_escolhido_nao_mexe_no_player(rig):
    page = await rig.watch()
    equal(await page.evaluate("log.opens"), 0, "vezes que abriu o menu")


@test
async def volume_e_velocidade_mudados_no_player_ficam(rig):
    for settings in ({}, {"speed": 2, "volume": 50}):
        page = await rig.watch(**settings)
        await page.click("#manual")
        await page.wait_for_timeout(1200)
        await page.evaluate("document.body.append(document.createElement('i'))")
        await page.wait_for_timeout(1500)
        now = await state(page)
        equal((round(now["volume"], 2), now["rate"]), (0.3, 1.25), f"player com {settings}")
        await rig.close(page)


@test
async def desligado_nao_atrapalha_a_velocidade_do_rumble(rig):
    page = await rig.watch(speed=2)
    await rig.save(speed=2, playbackEnabled=False)
    await page.wait_for_timeout(2000)
    equal((await state(page))["rate"], 1, "velocidade ao desligar")
    await page.evaluate("video.playbackRate = 1.5; document.body.append(document.createElement('i'))")
    await page.wait_for_timeout(1000)
    equal((await state(page))["rate"], 1.5, "velocidade escolhida no Rumble")


@test
async def site_que_muda_a_velocidade_sozinho_e_corrigido(rig):
    page = await rig.watch(speed=2)
    await page.evaluate("video.playbackRate = 1; document.body.append(document.createElement('i'))")
    await page.wait_for_timeout(800)
    equal((await state(page))["rate"], 2, "velocidade")


@test
async def volume_do_rumble_e_respeitado_em_100(rig):
    page = await rig.watch("?volume")
    equal(round((await state(page))["volume"], 2), 0.4, "volume que a pessoa já usava")


@test
async def qualidade_escolhida_a_mao_fica(rig):
    page = await rig.watch(resolution="360")
    await page.locator("#icon").click()
    await page.locator("li", has_text="1920x1080").click()
    await page.wait_for_timeout(2500)
    now = await state(page)
    equal((now["quality"], now["open"]), ("1920x1080, 6.1 mbps", True), "qualidade e menu da pessoa")


THEATER = "document.body.classList.contains('theater-mode')"


@test
async def teatro_abre_e_respeita_quem_sai(rig):
    page = await rig.watch(theaterMode=True, speed=2, resolution="360", wait=4500)
    now = await state(page)
    equal((await page.evaluate(THEATER), now["rate"], now["speed"], now["quality"]), (True, 2, "2×", "640x360, 700 kbps"), "teatro com o resto")
    await page.click("#theater svg")
    await page.evaluate("setInterval(() => document.body.append(document.createElement('i')), 300)")
    await page.wait_for_timeout(2500)
    equal(await page.evaluate(THEATER), False, "teatro depois que a pessoa sai")
    await page.evaluate("nextVideo()")
    await page.wait_for_timeout(2500)
    equal(await page.evaluate(THEATER), True, "teatro no próximo vídeo")
    await rig.save(theaterMode=False)
    await page.wait_for_timeout(1000)
    equal(await page.evaluate(THEATER), False, "teatro ao desligar a opção")


@test
async def teatro_em_outras_montagens_do_botao(rig):
    for query in ("?porfora", "?semclasse"):
        page = await rig.watch(query, theaterMode=True, speed=2, wait=5000)
        equal(await page.evaluate("[!!document.querySelector('#theaterVideoPlayer video'), log.theater]"), [True, 1], f"teatro e cliques com {query}")
        await rig.close(page)


@test
async def teatro_com_a_barra_de_controles_escondida(rig):
    page = await rig.watch("?escondida", theaterMode=True, speed=2, resolution="720", wait=5000)
    now = await state(page)
    equal((await page.evaluate("[document.body.classList.contains('theater-mode'), log.theater, document.getElementById('bar').style.display]"),
           now["speed"], now["quality"]), ([True, 1, "none"], "2×", "1280x720, 2.1 mbps"), "teatro com a barra escondida")
    await rig.save(theaterMode=False)
    await page.wait_for_timeout(1000)
    equal(await page.evaluate(THEATER), False, "teatro ao desligar a opção, com a barra escondida")


@test
async def teatro_com_nome_desconhecido_ou_sem_nome(rig):
    for query in ("?escondida&outronome", "?semnome"):
        page = await rig.watch(query, theaterMode=True)
        equal(await page.evaluate("[document.body.classList.contains('theater-mode'), log.theater]"), [True, 1], f"teatro com {query}")
        await rig.close(page)


@test
async def teatro_que_o_rumble_desativou(rig):
    page = await rig.watch("?desativado", theaterMode=True)
    equal(await page.evaluate("log.theater"), None, "cliques no botão que o Rumble tirou")


@test
async def teatro_espera_o_anuncio_acabar(rig):
    page = await rig.watch("?anuncio", theaterMode=True, speed=2, wait=7000)
    equal(await page.evaluate("[log.duringAd, log.opens]"), [None, 0], "cliques durante o anúncio")
    await page.evaluate("endAd()")
    await page.wait_for_timeout(3000)
    equal((await page.evaluate(THEATER), (await state(page))["speed"]), (True, "2×"), "teatro depois do anúncio")


@test
async def teatro_com_botao_que_demora_a_funcionar(rig):
    page = await rig.watch("?deaf", theaterMode=True)
    equal(await page.evaluate(THEATER), True, "teatro")


@test
async def teatro_e_tela_cheia_da_pessoa_ficam_com_a_opcao_desligada(rig):
    page = await rig.watch()
    await page.click("#theater svg")
    await page.evaluate("setInterval(() => document.body.append(document.createElement('i')), 300)")
    await page.wait_for_timeout(1500)
    equal(await page.evaluate(THEATER), True, "teatro escolhido pela pessoa")
    await page.evaluate("document.getElementById('manual').addEventListener('click', () => video.requestFullscreen())")
    await page.click("#manual")
    await page.wait_for_timeout(1500)
    equal(await page.evaluate("!!document.fullscreenElement"), True, "tela cheia")


@test
async def volume_zero_e_mudo(rig):
    page = await rig.watch(volume=0)
    equal((await state(page))["volume"], 0, "volume")


@test
async def configuracao_vale_com_chat_ao_vivo(rig):
    page = await rig.watch("?chat", speed=2)
    await page.evaluate("document.querySelector('.rumbles-count').remove()")
    await page.wait_for_timeout(1000)
    equal(await page.locator(".rumbles-count").count(), 1, "indicador embaixo do player")
    equal(await page.locator(".js-media-subscribe + .rumble-ext-download-btn").count(), 1, "botão de baixar")


@test
async def pagina_parada_nao_gasta_processador(rig):
    page = await rig.watch(speed=2)
    before = await page.evaluate("log.domChanges")
    await page.wait_for_timeout(2500)
    equal(await page.evaluate("log.domChanges") - before, 0, "mudanças na página sem ninguém mexer")


@test
async def aumentar_volume_nunca_deixa_mudo(rig):
    """Áudio de outro site sem CORS sai mudo se passar pelo ganho; nesse caso fica no volume normal."""
    for query, routed in (("?cdn", False), ("?cdn&cors", True), ("", True)):
        page = await rig.watch(query, volume=200)
        await page.mouse.click(700, 600)
        await page.wait_for_timeout(1000)
        got = await page.evaluate("() => { try { new AudioContext().createMediaElementSource(video); return false } catch (e) { return true } }")
        equal(got, routed, f"som passando pelo ganho em {query or 'mesmo site'}")
        equal((await state(page))["volume"], 1, "volume do player")
        await rig.close(page)


@test
async def botao_de_baixar(rig):
    page = await rig.watch()
    equal(await page.locator(".rumble-ext-download-btn").count(), 2, "botões")
    shorts = page.locator(".rum-shorts__screen__action.rumble-ext-download-btn")
    equal(await shorts.evaluate("e => getComputedStyle(e).display"), "flex", "ícone centralizado nos Shorts")
    await page.evaluate("document.querySelectorAll('.rumble-ext-download-btn').forEach(e => e.remove())")
    await page.wait_for_timeout(1000)
    equal(await page.locator(".rumble-ext-download-btn").count(), 2, "botões depois que o site redesenha a página")
    # O pedido fica só anotado; o nome é conferido pelo próprio Chrome com um arquivo vazio.
    worker = rig.context.service_workers[0]
    await worker.evaluate("""() => { const real = chrome.downloads.download.bind(chrome.downloads);
        chrome.downloads.download = (o, done) => { self.pedido = o; real({ ...o, url: 'data:text/plain,' }, id => {
            self.erro = chrome.runtime.lastError?.message || null; done(id); }); }; }""")
    for title in ("..: Vídeo? 100% / teste. - Rumble", ".oculto - Rumble", "~a\u200bb. ", "..."):
        await page.evaluate("t => { document.title = t }", title)
        await page.locator(".js-media-subscribe + .rumble-ext-download-btn").click()
        await page.wait_for_timeout(500)
        equal(await worker.evaluate("[self.pedido.url, self.erro]"), ["https://rumble.com/a.webm", None], f"download de {title!r}")
    equal(await worker.evaluate("self.pedido.filename"), "rumble-video.webm", "nome quando não sobra título")


@test
async def pessoa_abre_o_menu(rig):
    page = await rig.watch(speed=2)
    await page.locator("#icon").click()
    await page.wait_for_timeout(1200)
    now = await state(page)
    equal((now["open"], now["visibility"]), (True, "visible"), "menu aberto pela pessoa")


@test
async def janela_da_extensao(rig):
    popup = rig.popup
    errors = []
    popup.on("pageerror", lambda e: errors.append(str(e)))
    await popup.fill("#rumble_speed_value", "0")
    await popup.fill("#rumble_volume_value", "150")
    await popup.select_option("#rumble_resolution", "480")
    await popup.click("label.setting")
    await popup.click("#btsend")
    await popup.wait_for_timeout(300)
    saved = await popup.evaluate("chrome.storage.local.get('rumbleSettings')")
    equal(saved["rumbleSettings"], {**DEFAULTS, "speed": 0.25, "volume": 150, "resolution": "480", "theaterMode": True}, "o que foi salvo")
    await rig.collect(popup)
    await popup.reload()
    await popup.locator("#rumble_resolution option").last.wait_for(state="attached")
    equal((await popup.input_value("#rumble_speed_value"), await popup.input_value("#rumble_resolution")), ("0.25", "480"), "ao reabrir")
    equal(errors, [], "erros na janela")


@test
async def velocidade_que_ja_esta_certa_com_menu_sem_cabecalho(rig):
    page = await rig.watch("?semcabecalho&semsvg", speed=2, resolution="lowest")
    now = await state(page)
    equal((now["speed"], now["quality"], now["open"]), ("2×", "640x360, 220 kbps", False), "player")


@test
async def rumble_em_portugues(rig):
    page = await rig.watch("?pt", speed=2, resolution="720", theaterMode=True, wait=5500)
    now = await state(page)
    equal((now["speed"], now["quality"], now["rate"]), ("2×", "1280x720, 2.1 mbps", 2), "menu do Rumble")
    equal(await page.evaluate("[document.body.classList.contains('theater-mode'), location.hash]"), [True, ""], "teatro, sem clicar em outro vídeo")
    await page.click("#icon")
    equal(await page.locator("#panel b").all_inner_texts(), ["2×", "2.1 mbps"], "o que a pessoa vê no menu")
    await rig.save(speed=1, resolution="auto", theaterMode=True)
    await page.click("#icon")
    await page.wait_for_timeout(2500)
    await page.click("#icon")
    equal(await page.locator("#panel b").all_inner_texts(), ["1×", "auto"], "de volta ao normal")


@test
async def velocidade_que_o_rumble_nao_tem_aparece_no_menu(rig):
    page = await rig.watch("?pt", speed=10)
    await page.click("#icon")
    await page.wait_for_timeout(700)
    equal(await page.locator("#panel b").all_inner_texts(), ["10×", "auto"], "menu")
    await page.locator("li", has_text="1.5×").click()
    await page.wait_for_timeout(700)
    equal((await page.locator("#panel b").first.inner_text(), (await state(page))["rate"]), ("1.5×", 1.5), "escolha da pessoa")


@test
async def rumble_em_idioma_desconhecido_aprende_a_engrenagem(rig):
    page = await rig.watch("?outro", speed=2, resolution="360")
    equal((await state(page))["quality"], "auto", "antes de a pessoa abrir o menu")
    await page.click("#icon")
    await page.wait_for_timeout(700)
    await page.click("#icon")
    await page.wait_for_timeout(2500)
    now = await state(page)
    equal((now["quality"], now["speed"], now["open"]), ("640x360, 700 kbps", "2×", False), "depois")


@test
async def menu_que_nao_abre_desiste(rig):
    page = await rig.watch("?morto", speed=2, resolution="720", wait=4500)
    opens = await page.evaluate("log.opens")
    await page.wait_for_timeout(1200)
    equal((opens, await page.evaluate("log.opens"), (await state(page))["rate"]), (6, 6, 2), "tentativas, depois, velocidade")


@test
async def engrenagem_que_some(rig):
    page = await rig.watch("?some", speed=2)
    now = await page.evaluate("video.playbackRate")
    equal(now, 2, "velocidade")


@test
async def engrenagem_vazia(rig):
    page = await rig.watch("?vazia", speed=2)
    equal(await page.evaluate("video.playbackRate"), 2, "velocidade")


@test
async def menu_que_pausa_o_video(rig):
    page = await rig.watch("?pausa", speed=2)
    equal(await page.evaluate("video.paused"), False, "vídeo pausado")


@test
async def navegador_que_recusa_continuar_o_video(rig):
    page = await rig.new_page()
    errors = []
    page.on("console", lambda m: m.type == "error" and errors.append(m.text))
    await rig.save(speed=2)
    await page.goto("https://rumble.com/v1-teste.html?pausa&comsom")
    await page.wait_for_timeout(3000)
    now = await state(page)
    equal((now["speed"], now["open"], errors), ("2×", False, []), "player e erros")


navegador_que_recusa_continuar_o_video.blocked = True


@test
async def video_sem_lista_de_qualidade(rig):
    page = await rig.watch("?semqualidade", speed=2, resolution="720", wait=8000)
    now = await state(page)
    equal((now["speed"], now["open"], now["visibility"]), ("2×", False, "visible"), "player")


@test
async def pessoa_clica_na_engrenagem_enquanto_a_extensao_usa(rig):
    page = await rig.watch("?semqualidade", speed=2, resolution="720", wait=1500)
    equal((await state(page))["visibility"], "hidden", "menu em uso pela extensão")
    await page.click("#icon")
    await page.wait_for_timeout(1000)
    now = await state(page)
    equal((now["open"], now["visibility"]), (True, "visible"), "menu que a pessoa abriu")


@test
async def espera_a_pessoa_fechar_o_menu(rig):
    page = await rig.watch()
    await page.click("#icon")
    await rig.save(speed=1.5)
    await page.wait_for_timeout(1000)
    now = await state(page)
    equal((now["open"], now["speed"], now["rate"]), (True, "Normal", 1.5), "com o menu aberto")
    await page.click("#icon")
    await page.wait_for_timeout(1500)
    now = await state(page)
    equal((now["open"], now["speed"]), (False, "1.5×"), "depois de fechar")


@test
async def video_que_nunca_carrega(rig):
    page = await rig.watch("?semvideo", speed=2, volume=200, resolution="720", wait=20000)
    equal(await page.evaluate("log.opens"), 0, "vezes que abriu o menu")
    equal(await page.locator(".rumble-ext-download-btn:visible").count(), 0, "botão de baixar à vista")


@test
async def volume_aumenta_diminui_e_volta(rig):
    page = await rig.watch("?volume", volume=200)
    await page.mouse.click(700, 600)
    await page.wait_for_timeout(1000)
    for volume, expected in ((150, 1), (50, 0.5), (100, 0.4)):
        await rig.save(volume=volume)
        await page.wait_for_timeout(400)
        equal(round((await state(page))["volume"], 2), expected, f"volume em {volume}%")


@test
async def som_ja_usado_por_outro_programa(rig):
    page = await rig.watch(volume=100)
    messages = []
    page.on("console", lambda m: messages.append(m.text))
    await page.evaluate("localStorage.rumbleToolkitDebug = 1; window.c = new AudioContext(); c.createMediaElementSource(video).connect(c.destination)")
    await page.mouse.click(700, 600)
    await rig.save(volume=200)
    await page.wait_for_timeout(1000)
    equal((await state(page))["volume"], 1, "volume")
    assert any("Rumble Toolkit" in m for m in messages), f"registro no console: {messages}"


@test
async def aumento_espera_o_primeiro_clique(rig):
    page = await rig.watch(volume=200)
    routed = "() => { try { new AudioContext().createMediaElementSource(video); return false } catch (e) { return true } }"
    equal(await page.evaluate("video.paused"), False, "vídeo mudo pausado")
    await page.mouse.click(700, 600)
    await page.wait_for_timeout(1000)
    equal(await page.evaluate(routed), True, "som passando pelo ganho depois do clique")


aumento_espera_o_primeiro_clique.blocked = True  # navegador com o bloqueio normal de som


@test
async def teatro_com_botao_quebrado_ou_ausente(rig):
    page = await rig.watch("?deaf&quebrado", theaterMode=True, wait=7500)
    equal(await page.evaluate("log.theater"), 3, "tentativas que chegam ao ícone (as outras 3 vão no botão)")
    await rig.close(page)
    page = await rig.watch("?semteatro", theaterMode=True, speed=2)
    equal((await state(page))["speed"], "2×", "velocidade")


@test
async def video_fora_do_player(rig):
    page = await rig.watch(theaterMode=True, speed=2, wait=2500)
    await page.evaluate("""() => { const v = document.createElement('video'); v.id = 'solto'; v.muted = true; v.src = '/c.webm'; document.body.append(v); v.play(); }""")
    await page.wait_for_timeout(1200)
    equal(await page.evaluate("[document.getElementById('solto').playbackRate, log.theater]"), [2, 1], "velocidade e cliques no teatro")


@test
async def pagina_sem_video(rig):
    page = await rig.watch()
    await page.evaluate("video.remove(); document.body.insertAdjacentHTML('beforeend', '<button class=\"rumble-ext-download-btn\">antigo</button>')")
    await page.wait_for_timeout(1000)
    equal(await page.locator(".rumble-ext-download-btn:visible").count(), 0, "botões à vista")


@test
async def sem_barra_embaixo_do_video(rig):
    page = await rig.watch(speed=2)
    await page.evaluate("document.querySelector('.video-footer-buttons').remove()")
    await page.wait_for_timeout(1000)
    equal((await state(page))["rate"], 2, "velocidade")


@test
async def baixar_com_problema_avisa(rig):
    page = await rig.watch()
    alerts = []

    async def on_dialog(dialog):
        alerts.append(dialog.message)
        await dialog.dismiss()
    page.on("dialog", on_dialog)
    button = page.locator(".js-media-subscribe + .rumble-ext-download-btn")
    worker = rig.context.service_workers[0]
    await worker.evaluate("""() => { self.pedidos = 0; const real = chrome.downloads.download.bind(chrome.downloads);
        chrome.downloads.download = (o, done) => { self.pedidos++; real({ url: 'data:text/plain,', filename: '../fora' }, done); }; }""")
    await button.evaluate("b => { b.click(); b.click(); }")
    await page.wait_for_timeout(700)
    equal((await worker.evaluate("self.pedidos"), len(alerts)), (1, 1), "clique duplo: pedidos e avisos")

    await page.locator("span.rumble-ext-download-btn").press("Tab")
    await page.locator("span.rumble-ext-download-btn").press("Enter")
    await page.wait_for_timeout(700)
    equal((await worker.evaluate("self.pedidos"), len(alerts)), (2, 2), "pelo teclado nos Shorts")

    await page.evaluate("video.src = 'blob:https://rumble.com/live'; document.querySelector('.js-media-subscribe + *').click()")
    await page.wait_for_timeout(300)
    equal(len(alerts), 3, "aviso em vídeo sem arquivo")

    await page.evaluate("load('/arquivo?.webm=1')")
    await page.wait_for_timeout(1200)
    await rig.close(rig.popup)
    await rig.browser.send("Extensions.uninstall", {"id": rig.id})
    await page.wait_for_timeout(500)
    await button.click()
    await page.wait_for_timeout(500)
    equal(alerts[3:], ["Download failed. Reload the page and try again."], "aviso com a extensão atualizada")


@test
async def controles_da_janela(rig):
    popup = rig.popup
    speed, volume = popup.locator("#rumble_speed_value"), popup.locator("#rumble_volume_value")
    await popup.click(".presets button:nth-child(3)")
    equal((await speed.input_value(), await popup.input_value("#rumble_speed")), ("1.5", "1.5"), "botão rápido")
    equal(await popup.locator(".presets [aria-pressed=true]").all_inner_texts(), ["1.5x"], "botão marcado")
    await popup.locator("#rumble_volume").focus()
    await popup.keyboard.press("End")
    equal(await volume.input_value(), "300", "número acompanha a barra")
    await speed.fill("")
    await volume.fill("999")
    await popup.click("#btsend")
    await popup.wait_for_timeout(200)
    equal((await speed.input_value(), await volume.input_value()), ("1", "300"), "valores fora do limite")
    label = await popup.inner_text("#btsend")
    await popup.wait_for_timeout(2000)
    assert label != await popup.inner_text("#btsend"), "o botão deveria voltar a dizer Salvar"
    await popup.click("label.feature")
    equal((await speed.is_disabled(), await popup.locator(".presets button").first.is_disabled()), (True, True), "desligado")
    address = await popup.inner_text("#btc-address")
    await popup.evaluate("navigator.clipboard.writeText = async t => { window.copiado = t }")
    await popup.click("#btc-copy")
    equal(await popup.evaluate("window.copiado"), address, "endereço copiado")


@test
async def extensao_recarregada_com_o_rumble_aberto(rig):
    page = await rig.watch("?pt", speed=2, theaterMode=True)
    label = await page.locator(".rumbles-count").inner_text()
    await rig.browser.send("Extensions.loadUnpacked", {"path": str(EXTENSION)})
    await page.evaluate("setInterval(() => document.body.append(document.createElement('i')), 300)")
    await page.wait_for_timeout(1500)
    await page.evaluate("nextVideo()")
    await page.wait_for_timeout(2500)
    equal(((await state(page))["rate"], await page.locator(".rumbles-count").inner_text()), (2, label), "a página antiga continua funcionando")
    rig.open_pages = [item for item in rig.open_pages if item[0] is not rig.popup]  # a janela fecha junto


async def mess(rig, seed):
    """Página bagunçada com a pessoa clicando e mudando as opções. Nada pode dar erro."""
    page = await rig.watch(("", "?pt", "?closes", "?semqualidade")[seed % 4], wait=100, speed=2, resolution="720", theaterMode=True)
    page.on("dialog", lambda dialog: asyncio.ensure_future(dialog.dismiss()))
    await page.evaluate((HERE / "chaos.js").read_text(encoding="utf-8"))

    async def person():
        for turn in range(9):
            await rig.save(speed=(2, 10, 1, 0.5)[turn % 4], volume=(200, 0, 100)[turn % 3], resolution=("auto", "highest", "360")[turn % 3],
                           theaterMode=turn % 2 == 0, playbackEnabled=turn % 5 != 4)
            await page.mouse.click(30 + 40 * (turn % 8), 20 + 25 * (turn % 7))
            await asyncio.sleep(0.8)
    await asyncio.gather(person(), page.evaluate("s => chaos(s, 8000)", seed))
    await rig.close(page)
    equal(rig.errors, [], f"erros na bagunça {seed}")
    page = await rig.watch("?pt", speed=2, resolution="720", wait=4000)
    now = await state(page)
    equal((now["speed"], now["quality"]), ("2×", "1280x720, 2.1 mbps"), "página normal depois da bagunça")


def add_messes():
    for seed in range(1, 9):
        async def run(rig, seed=seed):
            await mess(rig, seed)
        run.__name__ = f"pagina_baguncada_{seed}"
        TESTS.append(run)


add_messes()


@test
async def todos_os_idiomas_completos_e_cabendo_na_janela(rig):
    texts = {f.parent.name: {k: v["message"] for k, v in json.loads(f.read_text(encoding="utf-8")).items()}
             for f in (EXTENSION / "_locales").glob("*/messages.json")}
    equal(sorted(texts), ["de", "en", "es", "fr", "ja", "ko", "pt_BR", "ru"], "idiomas")
    for language, messages in texts.items():
        equal(sorted(messages), sorted(texts["en"]), f"textos em {language}")
        assert all(messages.values()) and len(messages["extDescription"]) <= 132, f"texto vazio ou descrição longa em {language}"
        page = await rig.context.new_page()
        await page.set_viewport_size({"width": 340, "height": 640})
        await page.add_init_script(f"chrome.i18n.getMessage = key => ({json.dumps(messages)})[key]")
        await page.goto(f"chrome-extension://{rig.id}/index.html")
        await page.locator("#rumble_resolution option").last.wait_for(state="attached")
        cut = await page.evaluate("[...document.querySelectorAll('body, label, button, p, span')].filter(e => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline').map(e => e.id || e.className || e.tagName)")
        equal(cut, [], f"textos que não cabem em {language}")
        await page.close()


@test
async def trocar_o_idioma_na_janela(rig):
    popup = rig.popup
    page = await rig.watch(speed=2)
    download = page.locator(".js-media-subscribe + .rumble-ext-download-btn")
    original = await download.inner_text()
    await popup.fill("#rumble_speed_value", "1.75")  # ainda não salvo: trocar o idioma não pode perder
    await popup.click("#language")
    equal(await popup.locator("#language-menu button").count(), 9, "opções")
    await popup.get_by_text("한국어").click()
    await popup.wait_for_timeout(700)
    equal((await popup.inner_text("#btsend"), await popup.evaluate("document.documentElement.lang")), ("저장", "ko"), "janela")
    equal((await popup.input_value("#rumble_speed_value"), await download.inner_text()), ("1.75", "다운로드"), "valor digitado e botão no Rumble")
    equal(await page.locator(".rumbles-count").inner_text(), "속도: 2x", "indicador no Rumble")
    await rig.collect(popup)
    await popup.reload()
    await popup.wait_for_timeout(400)
    equal(await popup.inner_text("#btsend"), "저장", "janela reaberta")

    await popup.click("#language")
    for key in ("ArrowDown", "ArrowUp", "ArrowUp", "Tab", "Escape"):
        await popup.keyboard.press(key)
    equal(await popup.locator("#language-menu").is_visible(), False, "menu fechado com Esc")
    await popup.click("#language")
    await popup.click("#app-title")
    equal(await popup.locator("#language-menu").is_visible(), False, "menu fechado ao clicar fora")

    await popup.click("#language")
    await popup.locator("#language-menu button").first.click()
    await popup.wait_for_timeout(700)
    equal(await download.inner_text(), original, "de volta ao automático")
    equal(await popup.evaluate("Promise.all([...document.images].map(i => i.decode().then(() => i.naturalWidth > 0)))"),
          [True] * await popup.evaluate("document.images.length"), "bandeiras carregadas")


@test
async def atualizacao_renova_os_textos_do_idioma(rig):
    popup = rig.popup
    await popup.evaluate("""() => { chrome.runtime.onInstalled.addListener = f => { window.atualizou = f }; window.importScripts = () => {};
        return chrome.storage.local.set({ rumbleLanguage: { code: 'de', texts: { saveButton: 'velho' } } }); }""")
    await popup.add_script_tag(url=f"chrome-extension://{rig.id}/js/background.js")
    await popup.evaluate("atualizou()")
    await popup.wait_for_timeout(600)
    await rig.collect(popup)
    equal(await popup.evaluate("chrome.storage.local.get().then(s => s.rumbleLanguage.texts.saveButton)"), "Speichern", "texto")


@test
async def configuracao_de_versoes_antigas(rig):
    read = "new Promise(done => rumbleGetSettings(done))"
    for stored, expected in (({"key": "1.75"}, {"speed": 1.75}), ({"key": "x"}, {}), (
            {"rumbleSettings": {"speed": 0, "volume": "a", "resolution": "9999"}}, {}), ({"rumbleSettings": {"speed": 50}}, {"speed": 10})):
        await rig.popup.evaluate("async s => { await chrome.storage.local.clear(); await chrome.storage.local.set(s) }", stored)
        equal(await rig.popup.evaluate(read), {**DEFAULTS, **expected}, f"lendo {stored}")


@test
async def icone_da_barra_e_pedidos_de_download(rig):
    """O background.js roda também dentro da janela, porque a cobertura do original não é visível daqui."""
    popup = rig.popup
    # No Firefox o ícone da barra se chama browserAction.
    await popup.evaluate("""() => { chrome.runtime.onInstalled.addListener = f => { window.atualizou = f }; window.importScripts = () => {}; const icon = chrome.action;
        Object.defineProperty(chrome, 'action', { value: undefined, configurable: true }); chrome.browserAction = icon; }""")
    await popup.add_script_tag(url=f"chrome-extension://{rig.id}/js/background.js")
    await rig.collect(popup)  # já: o navegador descarta logo o que só roda uma vez
    for settings, text in (({"speed": 1.5}, "1.5x"), ({"playbackEnabled": False}, "OFF")):
        await rig.save(**settings)
        await popup.wait_for_timeout(300)
        equal(await popup.evaluate("chrome.browserAction.getBadgeText({})"), text, "texto no ícone")
        await rig.collect(popup)
    send = "m => new Promise(done => { chrome.runtime.sendMessage(m, r => done([r, chrome.runtime.lastError?.message])) })"
    other = await rig.new_page()
    await other.goto(f"chrome-extension://{rig.id}/index.html")
    ok, _ = await other.evaluate(send, {"type": "rumbleDownloadVideo", "url": "data:text/plain,", "filename": "a.mp4"})
    equal(ok["ok"], True, "download aceito")
    bad, _ = await other.evaluate(send, {"type": "rumbleDownloadVideo", "url": "data:text/plain,", "filename": "../a.mp4"})
    equal(bad, {"ok": False, "error": "Invalid filename"}, "download recusado")
    nothing, _ = await other.evaluate(send, {"type": "outra coisa"})
    equal(nothing, None, "mensagem desconhecida")


def coverage():
    missing = 0
    for name, source in SOURCES.items():
        units, ran, line, gaps = source.encode("utf-16-le"), COVERED[name], 1, {}
        code = 0
        for i in range(len(ran)):
            char = units[2 * i:2 * i + 2].decode("utf-16-le", "replace")
            if not char.isspace() and char not in "{}();":
                code += 1
                if not ran[i]:
                    gaps[line] = gaps.get(line, 0) + 1
            line += char == "\n"
        lost = sum(gaps.values())
        missing += lost
        print(f"cobertura {name:14} {100 * (code - lost) / code:6.2f}%")
        for number in gaps:
            print(f"    linha {number}: {source.splitlines()[number - 1].strip()[:110]}")
    return bool(missing)


async def main():
    only = sys.argv[2] if len(sys.argv) > 2 else ""
    chosen = [t for t in TESTS if only in t.__name__]
    with tempfile.TemporaryDirectory() as folder:
        file = Path(folder, "a.webm")
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=s=160x90:r=10:d=90", "-f", "lavfi", "-i", "sine=d=90",
                        "-c:v", "libvpx", "-b:v", "60k", "-deadline", "realtime", "-c:a", "libopus", str(file)], check=True)
        media = file.read_bytes()
    gate, failed = asyncio.Semaphore(6), []
    async with async_playwright() as playwright:
        async def run(function):
            async with gate:
                try:
                    async with Rig(playwright, media, not hasattr(function, "blocked")) as rig:
                        await asyncio.wait_for(function(rig), 45)
                        equal(rig.errors, [], "erros que o Chrome mostraria")
                    print("ok    ", function.__name__)
                except Exception as error:
                    failed.append(function)
                    print("FALHOU", function.__name__, "—", str(error).splitlines()[0][:230] if str(error) else type(error).__name__)
        await asyncio.gather(*map(run, sorted(chosen, key=lambda f: f.__name__ != "video_que_nunca_carrega")))
    print(f"{len(chosen) - len(failed)} de {len(chosen)} certos")
    return bool(failed) if only else coverage() or bool(failed)


sys.exit(asyncio.run(main()))
