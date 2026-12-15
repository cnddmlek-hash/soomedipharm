/* 수메디팜 방명록 — 오프라인에서도 열리도록 앱 화면만 캐시합니다.
   문서(navigate) 요청은 항상 네트워크를 먼저 보고, 실패할 때만 캐시를 씁니다. */
var CACHE = 'smp-guestbook-v1';
var SHELL = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png', './icon-180.png'];

self.addEventListener('install', function(e){
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(function(c){
    return Promise.all(SHELL.map(function(u){
      return c.add(new Request(u, { cache:'reload' })).catch(function(){});
    }));
  }));
});

self.addEventListener('activate', function(e){
  e.waitUntil(
    caches.keys().then(function(keys){
      return Promise.all(keys.filter(function(k){ return k !== CACHE; }).map(function(k){ return caches.delete(k); }));
    }).then(function(){ return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function(e){
  var req = e.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== location.origin) return;

  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req).then(function(r){
        if (r && r.ok) {
          var copy = r.clone();
          caches.open(CACHE).then(function(c){ c.put('./index.html', copy); });
        }
        return r;
      }).catch(function(){
        return caches.match('./index.html').then(function(hit){ return hit || caches.match('./'); });
      })
    );
    return;
  }

  if (/\.(png|webmanifest|js|json)$/.test(url.pathname)) {
    e.respondWith(
      caches.match(req).then(function(hit){
        if (hit) return hit;
        return fetch(req).then(function(r){
          if (r && r.ok) {
            var copy = r.clone();
            caches.open(CACHE).then(function(c){ c.put(req, copy); });
          }
          return r;
        });
      }).catch(function(){})
    );
  }
});
