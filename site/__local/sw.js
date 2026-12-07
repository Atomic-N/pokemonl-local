/* 把游戏去 GitHub / YouTube 拉的东西改走本机缓存，第二次打开就不需要外网。 */
const EXTRA_HOSTS = ["raw.githubusercontent.com", "i.ytimg.com", "img.youtube.com"];

self.addEventListener("install", (e) => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const req = event.request;
  let url;
  try { url = new URL(req.url); } catch (e) { return; }
  if (!EXTRA_HOSTS.includes(url.hostname)) return;
  const local = "/__cdn/?u=" + encodeURIComponent(url.href);
  event.respondWith(
    fetch(local).then((res) => {
      if (res && res.ok) return res;
      return fetch(req).catch(() => res);
    }).catch(() => fetch(req)),
  );
});
