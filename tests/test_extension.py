"""Testa a extensão de verdade num Chrome limpo, com um player que imita o do Rumble. Nada sai da máquina.

    pip install playwright   (e o Google Chrome e o ffmpeg do sistema)
    python tests/test_extension.py [pasta da extensão]
"""
import asyncio
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from playwright.async_api import async_playwright

HERE = Path(__file__).parent
EXTENSION = Path(sys.argv[1] if len(sys.argv) > 1 else HERE.parent).resolve()
DEFAULTS = {"speed": 1, "volume": 100, "playbackEnabled": True, "resolution": "auto"}
TESTS = []


def test(function):
    TESTS.append(function)
    return function


class Rig:
    """Um navegador próprio por teste."""

    def __init__(self, playwright, media):
        self.playwright, self.media = playwright, media

    async def __aenter__(self):
        self.profile = tempfile.mkdtemp()
        self.context = await self.playwright.chromium.launch_persistent_context(
            self.profile, channel="chrome", headless=True, ignore_default_args=["--disable-extensions"],
            args=["--enable-unsafe-extension-debugging", "--autoplay-policy=no-user-gesture-required",
                  "--host-resolver-rules=MAP * ~NOTFOUND"])
        cdp = await self.context.browser.new_browser_cdp_session()
        self.id = (await cdp.send("Extensions.loadUnpacked", {"path": str(EXTENSION)}))["id"]
        await self.context.route("**/*", self.serve)
        self.popup = await self.context.new_page()
        await self.popup.goto(f"chrome-extension://{self.id}/index.html")
        await self.popup.locator("#rumble_resolution option").last.wait_for(state="attached")
        return self

    async def __aexit__(self, *_error):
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
        page = await self.context.new_page()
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
        await page.close()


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
        got = await page.evaluate("() => { try { new AudioContext().createMediaElementSource(video); return false } catch (e) { return true } }")
        equal(got, routed, f"som passando pelo ganho em {query or 'mesmo site'}")
        equal((await state(page))["volume"], 1, "volume do player")
        await page.close()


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
    await popup.click("#btsend")
    await popup.wait_for_timeout(300)
    saved = await popup.evaluate("chrome.storage.local.get('rumbleSettings')")
    equal(saved["rumbleSettings"], {**DEFAULTS, "speed": 0.25, "volume": 150, "resolution": "480"}, "o que foi salvo")
    await popup.reload()
    await popup.locator("#rumble_resolution option").last.wait_for(state="attached")
    equal((await popup.input_value("#rumble_speed_value"), await popup.input_value("#rumble_resolution")), ("0.25", "480"), "ao reabrir")
    equal(errors, [], "erros na janela")


async def main():
    with tempfile.TemporaryDirectory() as folder:
        file = Path(folder, "a.webm")
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=s=160x90:r=10:d=90", "-f", "lavfi", "-i", "sine=d=90",
                        "-c:v", "libvpx", "-b:v", "60k", "-deadline", "realtime", "-c:a", "libopus", str(file)], check=True)
        media = file.read_bytes()
    gate, failed = asyncio.Semaphore(5), []
    async with async_playwright() as playwright:
        async def run(function):
            async with gate:
                try:
                    async with Rig(playwright, media) as rig:
                        await asyncio.wait_for(function(rig), 45)
                    print("ok    ", function.__name__)
                except Exception as error:
                    failed.append(function)
                    print("FALHOU", function.__name__, "—", str(error).splitlines()[0][:230] if str(error) else type(error).__name__)
        await asyncio.gather(*map(run, TESTS))
    print(f"{len(TESTS) - len(failed)} de {len(TESTS)} certos")
    return bool(failed)


sys.exit(asyncio.run(main()))
