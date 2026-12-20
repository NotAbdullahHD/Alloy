/* Alloy page-side API:  const alloy = new Alloy(); alloy.frame(iframe).go('example.com') */
(function () {
  class Alloy {
    constructor(opts = {}) {
      this.base = opts.base || '/alloy/';
      this.search = opts.search || 'https://duckduckgo.com/?q=%s';
      this.ready = this._register();
    }

    async _register() {
      if (!('serviceWorker' in navigator)) throw new Error('Alloy: service workers unavailable (use https or localhost)');
      await navigator.serviceWorker.register(this.base + 'sw.js', { scope: '/', updateViaCache: 'none' });
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise((res) => {
          navigator.serviceWorker.addEventListener('controllerchange', res, { once: true });
          setTimeout(res, 2000);
        });
      }
    }

    encode(url) { return AlloyCodec.encode(url, this.base); }
    decode(path) { return AlloyCodec.decode(path, this.base); }

    // Address-bar text -> real URL (URL or search query).
    resolve(input) {
      input = String(input).trim();
      if (/^https?:\/\//i.test(input)) return input;
      if (/^[^\s/]+\.[^\s/]{2,}(\/\S*)?$/.test(input) || /^localhost(:\d+)?(\/\S*)?$/.test(input)) return 'https://' + input;
      return this.search.replace('%s', encodeURIComponent(input));
    }

    frame(iframe) {
      const self = this;
      return {
        async go(input) { await self.ready; iframe.src = self.encode(self.resolve(input)); },
        get url() {
          try { const l = iframe.contentWindow.location; return self.decode(l.pathname + l.search + l.hash); } catch { return null; }
        },
        back() { iframe.contentWindow.history.back(); },
        forward() { iframe.contentWindow.history.forward(); },
        reload() { iframe.contentWindow.location.reload(); },
      };
    }
  }
  window.Alloy = Alloy;
})();
