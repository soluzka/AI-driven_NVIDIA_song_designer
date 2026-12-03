// Advertising. This is what the slot renders, in order of preference:
//   ADS_TAG    a network's own https tag URL, shown as a frame;
//   ADS_CLIENT plus ADS_UNITS  your AdSense publisher id and 10-digit unit ids;
//   ADS_PATH   a Google Ad Manager ad unit path.
// The path below is Google's own demo unit, /21775744923/example/fixed-size-banner,
// so a real test ad renders before any account exists. It is not yours: replace it
// with your network's unit path, or fill in your AdSense ids, before expecting it
// to be attributed to you.
window.ADS_CLIENT = '';
window.ADS_UNITS = ['0000000000'];
window.ADS_PATH = '/21775744923/example/fixed-size-banner';
window.ADS_TAG = '';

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
