// Advertising. This is what the slot renders, in order of preference:
//   ADS_TAG    a network's own https tag URL, shown as a frame;
//   ADS_CLIENT plus ADS_UNITS  your AdSense publisher id and 10-digit unit ids;
//   ADS_PATH   a Google Ad Manager ad unit path.
// Nothing is wired: with all of these empty the slot stays closed, because there
// is no inventory that belongs to this site to show. Google's own test units
// (/6355419/..., /21775744923/...) fill a frame but earn nothing and may serve a
// blank creative, so they are not a stand-in for a real placement.
//
// To show a real ad, paste one of these, then reload the page:
//   window.ADS_CLIENT = 'ca-pub-1234567890123456';   // your AdSense publisher id
//   window.ADS_UNITS = ['1234567890'];               // its 10-digit display unit
// or  window.ADS_PATH = '/1234567/my_unit';         // your Ad Manager unit path
// or  window.ADS_TAG = 'https://network.example/tag';  // a network's own tag frame
// or  window.ADS_SCRIPT = 'https://network.example/tag.js';  // its own script tag
window.ADS_CLIENT = '';
window.ADS_UNITS = [];
window.ADS_PATH = '';
window.ADS_TAG = '';
window.ADS_SCRIPT = '';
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
