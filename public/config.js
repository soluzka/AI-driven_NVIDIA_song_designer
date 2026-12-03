// Where the download backend lives.
//
// Empty means this page's own origin, which is what the desktop app wants: it
// serves both the page and /api/download on 127.0.0.1:5001.
//
// The deployed copy of this page is served from Cloudflare, which cannot run
// yt-dlp. Rather than sending every visitor through a hosted downloader, the
// page asks the desktop app on the same machine: a browser is allowed to reach
// http://127.0.0.1 from an https page, and the app answers CORS for any origin.
// So the download button works on the deployed site whenever the app is running
// there, and falls back to opening the video's original page when it is not.
//
// Point this somewhere else only to use a separate downloader service (no
// trailing slash):
//
//   window.DOWNLOAD_API = 'https://dl.example.com';
//
//
// On another device - a Surface, a phone - 127.0.0.1 is that device, not this
// PC. A page the app itself serves (localhost or a LAN address) therefore
// downloads from its own origin: the app answers /api/download there. Only a
// page served from somewhere else has to be pointed back at this PC.
const _onLocalMachine = /^(127\.|localhost$|\[::1\]$)/.test(location.hostname);
const _onLocalNetwork = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(location.hostname);
window.DOWNLOAD_API = (_onLocalMachine || _onLocalNetwork) ? '' : 'http://127.0.0.1:5001';

// Real ads: paste the publisher's own ids here to show sponsored placements.
//
// Empty keeps the page's own panels: no script is fetched from an ad company, no
// unit is requested, and no advertising cookie is set. ADS_CLIENT is the page's
// AdSense publisher id (ca-pub-…); ADS_SLOT is the display placement in the panel
// low on the right; ADS_PREROLL_SLOT is the unit shown in the player before a video
// starts. AdSense serves display units only - a skippable video ad of its own needs
// an ad server such as Google Ad Manager, which is a different integration.
window.ADS_CLIENT = '';
window.ADS_SLOT = '';
window.ADS_PREROLL_SLOT = '';

// Third-party inventory: paste an ad tag here - the https URL a network gives you
// for a placement - and the slot loads it in a sandboxed frame. This is how
// inventory that is not AdSense arrives (a partner's tag, a network's own JS
// placement). An empty URL loads nothing. The same values can be pasted in the
// page's "Connect a network" panel, which keeps them in that browser.
window.ADS_TAG = '';
window.ADS_TAG_PREROLL = '';

// Where the song service lives, when not on this origin.
//
// Same reasoning as above: song_service/app.py runs ACE-Step and the lyric model
// on this machine's GPU and answers CORS, so the deployed page asks it directly
// at http://127.0.0.1:8090 instead of depending on a tunnel address that changes
// every time it restarts. Set this only to point at a service somewhere else
// (no trailing slash):
//
//   window.SONG_API = 'https://songs.example.com';
//
window.SONG_API = 'http://127.0.0.1:8090';
