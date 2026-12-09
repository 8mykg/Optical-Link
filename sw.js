/**
 * Optical Link Service Worker (Air-Gapped Offline Cache)
 * Precaches all local HTML, transport engines, vendor QR libs, and icons
 * so the app boots and transfers files even in Airplane Mode.
 */
const CACHE_NAME = 'optical-link-v21';
const PRECACHE_ASSETS = [
    './',
    './index.html',
    './Calculation.js',
    './FountainTransport.js',
    './ColorMultiplex.js',
    './OpticalSimulator.js',
    './AcousticModem.js',
    './WebRtcTransport.js',
    './vendor/qrcode.min.js',
    './vendor/jsQR.min.js',
    './manifest.json',
    './icons/icon.svg',
    './icons/icon-192.png',
    './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then((cache) => cache.addAll(PRECACHE_ASSETS))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(
                keys
                    .filter((key) => key !== CACHE_NAME)
                    .map((key) => caches.delete(key))
            ))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;

    const url = new URL(req.url);
    if (url.origin !== self.location.origin) return;

    event.respondWith(
        caches.match(req).then((cached) => {
            if (cached) {
                // Background refresh when online so updates propagate smoothly while still instant offline
                event.waitUntil(
                    fetch(req).then((fresh) => {
                        if (fresh && fresh.ok && fresh.type === 'basic') {
                            return caches.open(CACHE_NAME).then((cache) => cache.put(req, fresh.clone()));
                        }
                    }).catch(() => { })
                );
                return cached;
            }

            return fetch(req).then((response) => {
                if (response && response.ok && response.type === 'basic') {
                    const copy = response.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
                }
                return response;
            }).catch(() => {
                if (req.mode === 'navigate') {
                    return caches.match('./index.html');
                }
                return new Response('Offline', { status: 503, statusText: 'Offline' });
            });
        })
    );
});
