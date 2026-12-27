// Bagunça a página sem parar, de um jeito repetível (a semente decide), como um site que muda sem avisar.
window.chaos = (seed, ms) => new Promise(done => {
  const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = list => list[Math.floor(random() * list.length)];
  const any = selector => pick([...document.querySelectorAll(selector), document.createElement('div')]);
  const names = ['', ' ', 'Playback settings', 'Configurações', 'Toggle theater mode', 'Cinema', '設定', 'x'.repeat(300), 'null', '2×', 'auto'];
  const parts = '#videoPlayer, #videoPlayer *, #theaterVideoPlayer, .js-media-subscribe, .video-footer-buttons, .rumbles-count, .rumble-ext-download-btn, rum-icon, .rum-shorts__screen__action, li';
  const actions = [
    () => { const el = any(parts), parent = el.parentNode, next = el.nextSibling; el.remove();
            setTimeout(() => parent && parent.insertBefore(el, next && next.parentNode === parent ? next : null), random() * 900); },
    () => any(parts).setAttribute(pick(['title', 'aria-label', 'id', 'class', 'data-js']), pick(names)),
    () => any('#videoPlayer *').removeAttribute(pick(['title', 'aria-label', 'style'])),
    () => { any(parts).textContent = pick(names); },
    () => any(parts).append(document.createElementNS('http://www.w3.org/2000/svg', 'svg')),
    () => { const li = document.createElement('li'); li.textContent = pick(['2×', 'auto', '1×', 'Velocidade', 'Velocidade 1×', 'Qualidade auto', '1x1, 0 kbps', '12, 3 mbps', '']); any(parts).append(li); },
    () => any('#icon, #theater-icon, .rumble-ext-download-btn, li').dispatchEvent(new MouseEvent('click', { bubbles: true })),
    () => { const v = any('video'); if (v.pause) pick([() => v.pause(), () => v.play().catch(() => {}), () => v.removeAttribute('src'), () => v.load(), () => { v.src = '/b.webm'; }, () => { v.playbackRate = 1.25; }])(); },
    () => { if (document.querySelectorAll('video').length > 3) return void any('video').remove();
            const v = document.createElement('video'); v.muted = true; v.src = '/c.webm'; any('#videoPlayer, #theaterVideoPlayer, body').append(v); v.play().catch(() => {}); },
    () => { const v = any('video'); any('#theaterVideoPlayer, #videoPlayer').append(v); },
    () => history.pushState({}, '', pick(['/', '/v3-x.html', '/shorts', '/v4-y.html?a=1'])),
    () => document.body.classList.toggle('theater-mode'),
  ];
  const timer = setInterval(() => { try { pick(actions)(); } catch (e) { /* erro da bagunça, não da extensão */ } }, 25);
  setTimeout(() => { clearInterval(timer); done(); }, ms);
});
